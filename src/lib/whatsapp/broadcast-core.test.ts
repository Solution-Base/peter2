import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createBroadcast,
  planBroadcastRetry,
  planBroadcastSend,
  planBroadcastStart,
  planBroadcastResume,
  findStalledBroadcasts,
  settleBroadcastRun,
  takeSendLease,
  deliverBroadcast,
  stopBroadcast,
  appendBroadcastRecipients,
  replaceBroadcastRecipients,
  rescheduleBroadcast,
  BroadcastError,
  type BroadcastPlan,
} from './broadcast-core';
import { buildSendComponents } from './template-send-builder';
import { phoneVariants } from './phone-utils';
import { BATCH_DELIVER_BUDGET_MS, DELIVER_BUDGET_MS, SEND_LEASE_MS } from './broadcast-limits';

vi.mock('@/lib/whatsapp/broadcast-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-limits')>()),
  DELIVER_BUDGET_MS: 90_000,
  BATCH_MAX_ROWS: 5,
}));

const DEFAULT_RECIPIENT_LIMIT = Math.floor(DELIVER_BUDGET_MS / 50);

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
}));

const sendTemplateMessage = vi.hoisted(() => vi.fn());
// Defaults to resolving `null` (lookup unknown/unavailable) so every
// existing test keeps getting the conservative default pacing unless
// it explicitly mocks a tier — matching getSendPacing's own fallback.
const getPhoneNumberThroughput = vi.hoisted(() =>
  vi.fn(async (): Promise<{ level: string } | null> => null)
);
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage,
  getPhoneNumberThroughput,
}));

// Media headers are always sent by Meta media id; the URL → id upload is
// mocked so no test touches the network or DNS.
const uploadMediaFromUrl = vi.hoisted(() => vi.fn());
vi.mock('@/lib/whatsapp/media-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/media-upload')>()),
  uploadMediaFromUrl,
}));

// ============================================================
// Minimal chainable Supabase double.
//
// Records every write so tests can assert on what was persisted, and
// answers reads from a per-table fixture. Only the query shapes
// broadcast-core actually uses are supported.
// ============================================================

interface Write {
  table: string;
  op: 'update' | 'insert' | 'delete';
  values: Record<string, unknown>;
  filters: [string, unknown][];
}

interface Fixture {
  /** Rows returned by a select on this table. */
  rows?: Record<string, unknown>[];
  /**
   * Rows an update should report as affected. Defaults to echoing the
   * filters, which models "the compare-and-set won". Return [] to model
   * losing the race.
   */
  onUpdate?: (filters: [string, unknown][]) => Record<string, unknown>[];
  /** Makes an update fail with this error (the write is still recorded). */
  updateError?: (filters: [string, unknown][], values: Record<string, unknown>) => { message: string } | null;
}

/**
 * `serverMaxRows` models PostgREST's `max_rows` (1,000 by default on
 * Supabase): whatever window a query asks for — `limit` or `range` — the
 * response is silently clipped to it. Off by default, so existing tests
 * keep their unbounded behaviour.
 */
function makeDb(
  fixtures: Record<string, Fixture>,
  opts: { serverMaxRows?: number } = {}
) {
  const writes: Write[] = [];
  /** Table name per resolved SELECT — lets tests bound round trips. */
  const reads: string[] = [];
  let insertSeq = 0;

  function builder(table: string) {
    const filters: [string, unknown][] = [];
    let op: 'select' | 'update' | 'insert' | 'delete' = 'select';
    let values: Record<string, unknown> = {};
    let rowMode: 'many' | 'single' = 'many';
    // PostgREST semantics: `limit` bounds the returned window, while
    // `count: 'exact'` reports how many rows matched in total. Modelling
    // both is what lets tests catch a `remaining` derived from the
    // window instead of the count.
    let limitN: number | null = null;
    let rangeWindow: [number, number] | null = null;
    let wantCount = false;
    // PostgREST `or=(a,b,c)`. Only the `phone.like.*<suffix>` shape the
    // bulk contact resolver emits is modelled.
    let orSuffixes: string[] | null = null;

    const resolve = () => {
      const fixture = fixtures[table] ?? {};
      if (op === 'delete') {
        writes.push({ table, op, values: {}, filters: [...filters] });
        return { data: null, error: null };
      }
      if (op === 'update' || op === 'insert') {
        writes.push({ table, op, values, filters: [...filters] });
        const failure = fixture.updateError?.(filters, values);
        if (failure) return { data: null, error: failure };
        if (fixture.onUpdate) {
          return { data: fixture.onUpdate(filters), error: null };
        }
        // A bulk insert echoes its rows back with synthetic ids, so a
        // caller that `.select()`s the result can map ids to inputs —
        // which is how the bulk contact resolver learns what it created.
        if (op === 'insert' && Array.isArray(values.batch)) {
          const data = (values.batch as Record<string, unknown>[]).map(
            (row) => ({ id: `new-${insertSeq++}`, ...row })
          );
          return { data, error: null };
        }
        // A batch update (`.in('id', ids)`) wins every row it names.
        const id = filters.find(([c]) => c === 'id')?.[1] ?? 'row';
        const echoed = Array.isArray(id) ? id.map((each) => ({ id: each })) : [{ id }];
        return { data: rowMode === 'single' ? echoed[0] : echoed, error: null };
      }
      reads.push(table);
      let rows = fixture.rows ?? [];
      for (const [col, val] of filters) {
        if (col === 'dispatch_started_at not is') {
          rows = rows.filter((row) => row.dispatch_started_at != null);
          continue;
        }
        if (col.endsWith(' <')) {
          const column = col.slice(0, -2);
          rows = rows.filter((row) => !(column in row) ||
            (row[column] != null && String(row[column]) < String(val)));
          continue;
        }
        rows = rows.filter((r) => !(col in r) || r[col] === val);
      }
      if (orSuffixes) {
        const suffixes = orSuffixes;
        rows = rows.filter((r) =>
          suffixes.some((s) =>
            String(r.phone ?? '')
              .replace(/\D/g, '')
              .endsWith(s)
          )
        );
      }
      const matched = rows.length;
      if (rangeWindow !== null)
        rows = rows.slice(rangeWindow[0], rangeWindow[1] + 1);
      if (limitN !== null) rows = rows.slice(0, limitN);
      if (opts.serverMaxRows !== undefined)
        rows = rows.slice(0, opts.serverMaxRows);
      return rowMode === 'single'
        ? { data: rows[0] ?? null, error: null }
        : {
            data: rows,
            error: null,
            ...(wantCount ? { count: matched } : {}),
          };
    };

    const chain = {
      select: (_columns?: string, opts?: { count?: string }) => {
        if (opts?.count) wantCount = true;
        return chain;
      },
      insert: (v: Record<string, unknown> | Record<string, unknown>[]) => {
        op = 'insert';
        values = Array.isArray(v) ? { batch: v } : v;
        return chain;
      },
      update: (v: Record<string, unknown>) => {
        op = 'update';
        values = v;
        return chain;
      },
      delete: () => {
        op = 'delete';
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push([`${col} is`, val]);
        return chain;
      },
      not: (col: string, operator: string, val: unknown) => {
        filters.push([`${col} not ${operator}`, val]);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        if (op !== 'select') filters.push([col, vals]);
        return chain;
      },
      lte: (col: string, val: unknown) => {
        if (op !== 'select') filters.push([`${col} <=`, val]);
        return chain;
      },
      lt: (col: string, val: unknown) => {
        filters.push([`${col} <`, val]);
        return chain;
      },
      or: (expr: string) => {
        if (op === 'update') {
          filters.push(['or', expr]);
          return chain;
        }
        orSuffixes = expr
          .split(',')
          .map((atom) => atom.replace(/^phone(?:_normalized)?\.like\.\*/, ''));
        return chain;
      },
      order: () => chain,
      limit: (n?: number) => {
        if (typeof n === 'number') limitN = n;
        return chain;
      },
      range: (from: number, to: number) => {
        rangeWindow = [from, to];
        return chain;
      },
      maybeSingle: () => {
        rowMode = 'single';
        return Promise.resolve(resolve());
      },
      single: () => {
        rowMode = 'single';
        return Promise.resolve(resolve());
      },
      then: (onOk: (v: unknown) => unknown) =>
        Promise.resolve(resolve()).then(onOk),
    };
    return chain;
  }

  return {
    db: {
      rpc: vi.fn(async () => ({ data: null, error: null })),
      from: (table: string) => builder(table),
    } as unknown as SupabaseClient,
    writes,
    reads,
  };
}

function savedRecipients(writes: Write[]) {
  return writes
    .filter((w) => w.table === 'broadcast_recipients' && w.op === 'insert')
    .flatMap((w) => w.values.batch as Record<string, unknown>[]);
}

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'promo',
  language: 'en_US',
  body_text: 'Hi {{1}}, your code is {{2}}',
};

const TEMPLATE_NO_VARS = { ...TEMPLATE_ROW, body_text: 'Hi there' };

const CONFIG_ROW = { phone_number_id: 'pn-1', access_token: 'tok' };

function failedRow(over: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    contact_id: 'c-1',
    status: 'failed',
    attempt_count: 1,
    template_params: null,
    contact: { id: 'c-1', phone: '14155550123', name: 'Jane' },
    ...over,
  };
}

function sentBroadcast(over: Record<string, unknown> = {}) {
  return {
    id: 'b-1',
    template_name: 'promo',
    template_language: 'en_US',
    template_variables: null,
    header_media_url: null,
    status: 'sent',
    ...over,
  };
}

beforeEach(() => {
  sendTemplateMessage.mockReset();
  sendTemplateMessage.mockResolvedValue({ messageId: 'wamid.new' });
  uploadMediaFromUrl.mockReset();
  uploadMediaFromUrl.mockResolvedValue({ id: 'meta-media-1' });
});

describe('createBroadcast validation', () => {
  // These assertions all fire in the pure validation prologue, before
  // any Supabase call — a bare stub is enough.
  const db = {} as SupabaseClient;

  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  // There used to be a "rejects more recipients than one pass can
  // deliver" test here. That cap is gone: createBroadcast now accepts
  // an audience of any size; whatever one pass can't send is
  // retried by hand, as many times as it takes (see the comment above
  // loadSendContext's call site) — see
  // "createBroadcast contact resolution > accepts an audience larger
  // than one pass can deliver" below for the coverage that replaced it.
});

describe('createBroadcast contact resolution', () => {
  it.each(['081234567890', '81234567890'])('standardizes local recipient %s before persisting', async (phone) => {
    const { db, writes } = contactsDb([]);
    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo', recipients: [{ to: phone }],
    });
    const contact = writes.find((write) => write.table === 'contacts' && write.op === 'insert');
    expect(contact?.values.batch).toEqual([expect.objectContaining({
      phone: '+6281234567890', phone_conversion: { input: phone, countryCode: '62' },
    })]);
    expect(plan.accepted).toBe(1);
  });
  function contactsDb(existing: Record<string, unknown>[] = []) {
    return makeDb({
      contacts: { rows: existing },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_NO_VARS] },
      broadcasts: { rows: [{ id: 'b-1' }] },
    });
  }

  it('resolves N recipients in a constant number of round trips', async () => {
    // The point of the bulk resolver. Previously this was one (often
    // two) sequential SELECTs per recipient, inline in the request —
    // 50 recipients meant 50+ serial round trips before any send.
    const { db, reads, writes } = contactsDb();
    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: Array.from({ length: 50 }, (_, i) => ({
        to: `+1415555${String(i).padStart(4, '0')}`,
      })),
    });

    expect(plan.accepted).toBe(50);
    expect(plan.rejected).toBe(0);
    expect(new Set(savedRecipients(writes).map((r) => r.contact_id)).size).toBe(50);

    // All 50 suffixes fit one filter chunk, so exactly one lookup.
    expect(reads.filter((t) => t === 'contacts')).toHaveLength(1);
  });

  it('accepts an audience larger than one pass can deliver instead of rejecting it', async () => {
    // There used to be a hard `recipients.length > recipientLimitForTier(...)`
    // 400 here. It's gone: a broadcast this size is now accepted in full
    // and what one pass can't send is retried by hand
    // (deliverBroadcast marks whatever doesn't fit the time budget as
    // 'failed', and the retry endpoint picks those back up) — see the
    // comment above loadSendContext's call site in createBroadcast.
    const { db } = contactsDb();
    const size = DEFAULT_RECIPIENT_LIMIT + 5;
    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: Array.from({ length: size }, (_, i) => ({
        to: `+1415555${String(i).padStart(4, '0')}`,
      })),
    });

    expect(plan.accepted).toBe(size);
    expect(plan.rejected).toBe(0);
  });

  it('uploads a media-header template image to Meta once and sends every recipient by id', async () => {
    const { db, writes } = makeDb({
      contacts: { rows: [] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [
          {
            ...TEMPLATE_NO_VARS,
            header_type: 'image',
            header_media_url: 'https://cdn/template-default.jpg',
          },
        ],
      },
      // The saved broadcast (the fake gives an insert the id 'row') and its
      // two recipients, as the start reads them back.
      broadcasts: {
        rows: [sentBroadcast({ id: 'row', status: 'sending', header_media_id: 'meta-media-1' })],
      },
      broadcast_recipients: {
        rows: [pendingRow({ id: 'rec-1' }), pendingRow({ id: 'rec-2', contact_id: 'c-2' })],
      },
    });
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550101' }, { to: '+14155550102' }],
    });

    expect(uploadMediaFromUrl).toHaveBeenCalledTimes(1);
    expect(plan.accepted).toBe(2);
    expect(plan.plan?.planned).toHaveLength(2);
    for (const p of plan.plan!.planned) {
      expect(p.messageParams).toEqual({ headerMediaId: 'meta-media-1' });
    }
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        op: 'insert',
        values: expect.objectContaining({ header_media_url: 'https://cdn/template-default.jpg' }),
      })
    );
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        op: 'update',
        values: expect.objectContaining({ status: 'draft', header_media_id: 'meta-media-1' }),
      })
    );
  });

  it('removes the broadcast again when the media upload fails', async () => {
    uploadMediaFromUrl.mockRejectedValue(new Error('Meta says no'));
    const { db, writes } = makeDb({
      contacts: { rows: [] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [
          {
            ...TEMPLATE_NO_VARS,
            header_type: 'image',
            header_media_url: 'https://cdn/t.jpg',
          },
        ],
      },
      broadcasts: { rows: [{ id: 'b-1' }] },
    });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550101' }],
      })
    ).rejects.toMatchObject({ code: 'media_upload_failed', status: 502 });
    expect(writes.filter((w) => w.table === 'broadcasts').map((w) => w.op)).toEqual([
      'insert',
      'delete',
    ]);
    expect(writes.some((w) => w.table === 'broadcast_recipients')).toBe(false);
  });

  it('reuses an existing contact instead of creating a duplicate', async () => {
    const { db, writes } = contactsDb([
      { id: 'c-existing', account_id: 'acc', phone: '14155550123' },
    ]);

    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(plan.accepted).toBe(1);
    const contactInserts = writes.filter(
      (w) => w.table === 'contacts' && w.op === 'insert'
    );
    expect(contactInserts).toHaveLength(0);
  });

  it('reuses a formatted local contact for an international API recipient', async () => {
    const { db, writes } = contactsDb([
      { id: 'c-local', account_id: 'acc', phone: '0812 3456 7890' },
    ]);
    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: [{ to: '+6281234567890' }],
    });
    expect(plan.accepted).toBe(1);
    expect(
      writes.filter(
        (write) => write.table === 'contacts' && write.op === 'insert'
      )
    ).toHaveLength(0);
  });

  it('matches a trunk-prefix variant the same way the single-row helper does', async () => {
    // phonesMatch tolerates a trunk 0: 370063949836 ↔ 37063949836.
    const { db, writes } = contactsDb([
      { id: 'c-lt', account_id: 'acc', phone: '37063949836' },
    ]);

    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: [{ to: '+370063949836' }],
    });

    expect(plan.accepted).toBe(1);
    expect(
      writes.filter((w) => w.table === 'contacts' && w.op === 'insert')
    ).toHaveLength(0);
  });

  it('collapses duplicate phones into one recipient row', async () => {
    const { db, writes } = contactsDb();

    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: [
        { to: '+14155550123' },
        { to: '+14155550123' },
        { to: '+14155550124' },
      ],
    });

    // Two contacts, and crucially only two rows in the bulk insert —
    // inserting the duplicate would trip the unique index from 022.
    expect(plan.accepted).toBe(2);
    const insert = writes.find(
      (w) => w.table === 'contacts' && w.op === 'insert'
    );
    expect((insert!.values.batch as unknown[]).length).toBe(2);
  });

  it('counts invalid phones as rejected without resolving them', async () => {
    const { db } = contactsDb();

    const plan = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }, { to: 'nonsense' }, { to: '' }],
    });

    expect(plan.accepted).toBe(1);
    expect(plan.rejected).toBe(2);
  });
});

describe('createBroadcast from the dashboard', () => {
  function dashboardDb(extra: Record<string, Fixture> = {}) {
    return makeDb({
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_NO_VARS] },
      ...extra,
    });
  }

  it("saves each contact once, with its own values, and leaves a draft unsent", async () => {
    const { db, writes } = dashboardDb();
    const created = await createBroadcast(db, 'acc', 'user', {
      draft: true,
      name: 'Christmas',
      templateName: 'promo',
      contacts: [
        { contactId: 'c-1', params: ['Jane'], buttonParams: ['jane'], headerText: 'Hi Jane' },
        { contactId: 'c-1', params: ['Jane again'] },
        { contactId: 'c-2', params: ['Ann'] },
      ],
    });
    expect(created).toMatchObject({ status: 'draft', accepted: 2, plan: null });
    expect(savedRecipients(writes)).toEqual([
      expect.objectContaining({
        contact_id: 'c-1',
        template_params: ['Jane'],
        template_button_params: ['jane'],
        template_header_text: 'Hi Jane',
      }),
      expect.objectContaining({ contact_id: 'c-2', template_params: ['Ann'] }),
    ]);
    const insert = writes.find((w) => w.table === 'broadcasts' && w.op === 'insert');
    expect(insert?.values).toMatchObject({ name: 'Christmas', status: 'preparing', total_recipients: 0 });
    // Saved first so it shows in the list, then made a draft once its people are in.
    const updates = writes.filter((w) => w.table === 'broadcasts' && w.op === 'update');
    expect(updates.map((w) => w.values)).toEqual([
      expect.objectContaining({ status: 'draft', total_recipients: 2 }),
    ]);
  });

  it("keeps the wizard's template, waiting for its review", async () => {
    const { db, writes } = dashboardDb();
    await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      template: { id: 'tpl-1', category: 'Utility' },
      handoffId: 'h-1',
      contacts: [{ contactId: 'c-1', params: [] }],
    });
    const insert = writes.find((w) => w.table === 'broadcasts' && w.op === 'insert');
    expect(insert?.values).toMatchObject({
      handoff_id: 'h-1',
      template_id: 'tpl-1',
      template_category: 'Utility',
      template_review: 'pending',
    });
  });

  it('refuses to start a reviewed template broadcast directly', async () => {
    const { db, writes } = dashboardDb();
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        template: { id: 'tpl-1', category: 'Utility' },
        contacts: [{ contactId: 'c-1', params: [] }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(writes).toEqual([]);
  });

  it('answers 409 when the same broadcast id is saved twice', async () => {
    const { db } = dashboardDb({
      broadcasts: { updateError: () => ({ code: '23505', message: 'duplicate key' } as { message: string }) },
    });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        id: 'b-1',
        draft: true,
        templateName: 'promo',
        contacts: [{ contactId: 'c-1', params: [] }],
      })
    ).rejects.toMatchObject({ code: 'already_saved', status: 409 });
  });

  it('is saved as preparing before its audience is looked up', async () => {
    const { db, writes } = dashboardDb();
    let savedFirst = false;
    await createBroadcast(db, 'acc', 'user', {
      draft: true,
      templateName: 'promo',
      contacts: async () => {
        savedFirst = writes.some((w) => w.table === 'broadcasts' && w.values.status === 'preparing');
        return [{ contactId: 'c-1', params: [] }];
      },
    });
    expect(savedFirst).toBe(true);
  });

  it('removes the broadcast again when its people cannot be saved', async () => {
    const { db, writes } = dashboardDb({
      broadcast_recipients: { updateError: () => ({ message: 'boom' }) },
    });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        draft: true,
        templateName: 'promo',
        contacts: [{ contactId: 'c-1', params: [] }],
      })
    ).rejects.toMatchObject({ code: 'internal', status: 500 });
    expect(writes.filter((w) => w.table === 'broadcasts').map((w) => w.op)).toEqual([
      'insert',
      'delete',
    ]);
  });

  it('refuses to start an audience with nobody in it', async () => {
    const { db, writes } = dashboardDb();
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', contacts: [] })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(writes.map((w) => w.op)).toEqual(['insert', 'delete']);
  });
});

describe('planBroadcastRetry', () => {
  it('404s on a broadcast outside the account', async () => {
    const { db } = makeDb({ broadcasts: { rows: [] } });
    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
  });

  it('409s while the broadcast is still sending', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
    });
    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
  });

  it('plans only failed rows and claims them with a compare-and-set', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: [
          failedRow({ template_params: ['Jane', '#1'] }),
          // Must be left alone — retrying a delivered recipient would
          // double-message someone who already got it.
          failedRow({ id: 'rec-sent', status: 'sent', contact_id: 'c-2' }),
          failedRow({
            id: 'rec-deliv',
            status: 'delivered',
            contact_id: 'c-3',
          }),
          failedRow({ id: 'rec-pend', status: 'pending', contact_id: 'c-4' }),
        ],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.isRetry).toBe(true);
    expect(plan.planned).toHaveLength(1);
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['rec-1']);
    // Nothing was written against the non-failed rows.
    expect(
      writes.filter((w) =>
        w.filters.some(([c, v]) => c === 'id' &&
          [v].flat().some((id) => id !== 'rec-1' && id !== 'b-1'))
      )
    ).toHaveLength(0);
    expect(plan.planned[0]).toMatchObject({
      recipientRowId: 'rec-1',
      phone: '14155550123',
      params: ['Jane', '#1'],
    });

    // The claim must be conditional on status='failed' — that is what
    // makes a concurrent retry safe — and must reset to 'pending' so
    // the webhook ladder accepts the new send's callbacks.
    const claim = writes.find(
      (w) => w.table === 'broadcast_recipients' && w.values.status === 'pending'
    );
    expect(claim).toBeDefined();
    expect(claim!.filters).toContainEqual(['status', 'failed']);
    expect(claim!.values).toMatchObject({
      error_message: null,
      attempt_count: 2,
    });
  });

  it('claims every failed row regardless of count — no artificial ceiling', async () => {
    // Regression (two-part): `remaining` used to be derived from a
    // `limit(CAP + 1)` window, so it could only ever be 0 or 1 — the UI
    // told a user with hundreds of failures that "1 more" was left,
    // every single retry. The claim itself was also capped at the
    // default recipient limit; it no longer is (see the comment
    // above this query in planBroadcastRetry) — a retry now claims
    // everything in one pass, however many failed, and `remaining` is
    // genuinely 0.
    const overflow = DEFAULT_RECIPIENT_LIMIT + 25;
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: Array.from({ length: overflow }, (_, i) =>
          failedRow({
            id: `rec-${i}`,
            contact_id: `c-${i}`,
            template_params: ['Jane', '#1'],
            contact: { id: `c-${i}`, phone: '14155550123', name: 'Jane' },
          })
        ),
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(overflow);
    expect(plan.remaining).toBe(0);
  });

  it("claims past the server's 1,000-row page clip without losing any", async () => {
    // Without fetchAllRows's paging, a plain `.limit()`/select is
    // clipped to the server's `max_rows` (1,000 by default) regardless
    // of how high the caller asks — every retry beyond the first 1,000
    // failures would silently claim nothing further.
    const overflow = DEFAULT_RECIPIENT_LIMIT + 25;
    const { db } = makeDb(
      {
        broadcasts: { rows: [sentBroadcast()] },
        broadcast_recipients: {
          rows: Array.from({ length: overflow }, (_, i) =>
            failedRow({
              id: `rec-${i}`,
              contact_id: `c-${i}`,
              template_params: ['Jane', '#1'],
              contact: { id: `c-${i}`, phone: '14155550123', name: 'Jane' },
            })
          ),
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [TEMPLATE_ROW] },
      },
      { serverMaxRows: 1000 }
    );

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(overflow);
    expect(plan.remaining).toBe(0);
  });

  it('reports remaining as 0 when every failed row is claimed', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: Array.from({ length: 3 }, (_, i) =>
          failedRow({
            id: `rec-${i}`,
            contact_id: `c-${i}`,
            template_params: ['Jane', '#1'],
            contact: { id: `c-${i}`, phone: '14155550123', name: 'Jane' },
          })
        ),
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(3);
    expect(plan.remaining).toBe(0);
  });

  it('plans nothing when the claim loses the race', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: [failedRow({ template_params: [] })],
        onUpdate: () => [], // another retry got there first
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_NO_VARS] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned).toHaveLength(0);
  });

  it('re-records an orphaned contact instead of planning it', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: [failedRow({ contact_id: null, contact: null })],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(0);
    expect(writes).toContainEqual(
      expect.objectContaining({
        values: expect.objectContaining({
          status: 'failed',
          error_message: 'Contact no longer exists',
        }),
      })
    );
  });

  it('re-resolves params from template_variables when none are stored', async () => {
    const { db } = makeDb({
      broadcasts: {
        rows: [
          sentBroadcast({
            template_variables: {
              '1': { type: 'field', value: 'name' },
              '2': { type: 'static', value: 'SAVE20' },
            },
          }),
        ],
      },
      broadcast_recipients: { rows: [failedRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
      contact_custom_values: { rows: [] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].params).toEqual(['Jane', 'SAVE20']);
  });

  it('prefers stored template_params over re-resolution', async () => {
    const { db } = makeDb({
      broadcasts: {
        rows: [
          sentBroadcast({
            template_variables: { '1': { type: 'field', value: 'name' } },
          }),
        ],
      },
      broadcast_recipients: {
        rows: [failedRow({ template_params: ['AS SENT'] })],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].params).toEqual(['AS SENT']);
  });

  it('retries the contact’s NEW number after an edit', async () => {
    const { db } = makeDb({
      broadcasts: {
        rows: [
          sentBroadcast({
            template_variables: { '1': { type: 'field', value: 'phone' } },
          }),
        ],
      },
      broadcast_recipients: {
        rows: [
          failedRow({
            phone_attempted: '14155550123',
            contact: { id: 'c-1', phone: '14155559999', name: 'Jane' },
          }),
        ],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
      contact_custom_values: { rows: [] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].phone).toBe('14155559999');
    // A {{phone}} variable re-resolves to the new number too.
    expect(plan.planned[0].params).toEqual(['14155559999']);
  });

  it('resolves to no params when the template has no placeholders', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: { rows: [failedRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_NO_VARS] },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].params).toEqual([]);
  });

  it('refuses unrecoverable params without claiming any row', async () => {
    // A legacy API broadcast: no stored params, no variable mapping,
    // but the template needs {{1}}/{{2}}.
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: { rows: [failedRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'params_unrecoverable',
      status: 422,
    });

    // The whole point: a refusal must not consume the failures.
    expect(writes.filter((w) => w.values.status === 'pending')).toHaveLength(0);
  });

  it('uploads the stored source URL to Meta and sends by media id, not link', async () => {
    const { db, writes } = makeDb({
      broadcasts: {
        rows: [sentBroadcast({ header_media_url: 'https://cdn/x.jpg' })],
      },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'image' }],
      },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].messageParams).toEqual({
      headerMediaId: 'meta-media-1',
    });
    expect(uploadMediaFromUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://cdn/x.jpg',
        kind: 'image',
        phoneNumberId: 'pn-1',
        accessToken: 'tok',
      })
    );
    // Keeps the URL as the re-upload source alongside the new id.
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        values: {
          header_media_id: 'meta-media-1',
          header_media_uploaded_at: expect.any(String),
          header_media_url: 'https://cdn/x.jpg',
        },
      })
    );
  });

  it('asks for the media URL rather than reusing the template default', async () => {
    // The template HAS a usable URL — the point is that we must not
    // silently fall back to it, because it may not be what this
    // broadcast originally sent.
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast({ header_media_url: null })] },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [
          {
            ...TEMPLATE_NO_VARS,
            header_type: 'image',
            header_media_url: 'https://cdn/template-default.jpg',
          },
        ],
      },
    });

    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'header_media_required',
      status: 422,
    });
    expect(writes.filter((w) => w.values.status === 'pending')).toHaveLength(0);
  });

  it('uses a supplied media URL and stores it for next time', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast({ header_media_url: null })] },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'image' }],
      },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1', {
      headerMediaUrl: 'https://cdn/chosen.jpg',
    });

    expect(plan.planned[0].messageParams).toEqual({
      headerMediaId: 'meta-media-1',
    });
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        values: {
          header_media_id: 'meta-media-1',
          header_media_uploaded_at: expect.any(String),
          header_media_url: 'https://cdn/chosen.jpg',
        },
      })
    );
  });

  it('rejects a non-http media URL', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ header_media_url: null })] },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'image' }],
      },
    });

    await expect(
      planBroadcastRetry(db, 'acc', 'b-1', {
        headerMediaUrl: 'javascript:alert(1)',
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  describe('stored Meta media id expiry (30-day retention)', () => {
    const daysAgo = (d: number) =>
      new Date(Date.now() - d * 86_400_000).toISOString();
    const imageDb = (broadcast: Record<string, unknown>) =>
      makeDb({
        broadcasts: { rows: [sentBroadcast(broadcast)] },
        broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: {
          rows: [{ ...TEMPLATE_NO_VARS, header_type: 'image' }],
        },
      });

    it('reuses a stored media id that is still fresh', async () => {
      const { db } = imageDb({
        header_media_id: 'media-1',
        header_media_uploaded_at: daysAgo(5),
        created_at: daysAgo(5),
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1');
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'media-1',
      });
    });

    it('refuses an expired id instead of sending it, and consumes no failures', async () => {
      const { db, writes } = imageDb({
        header_media_id: 'media-1',
        header_media_uploaded_at: daysAgo(40),
        created_at: daysAgo(40),
      });
      await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'header_media_expired',
        status: 422,
        details: { headerType: 'image' },
      });
      expect(writes.filter((w) => w.values.status === 'pending')).toHaveLength(
        0
      );
    });

    it('falls back to created_at when the upload time was never recorded', async () => {
      const { db } = imageDb({
        header_media_id: 'media-1',
        header_media_uploaded_at: null,
        created_at: daysAgo(40),
      });
      await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'header_media_expired',
      });
    });

    it('does not block when no time is known at all', async () => {
      const { db } = imageDb({
        header_media_id: 'media-1',
        header_media_uploaded_at: null,
        created_at: null,
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1');
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'media-1',
      });
    });

    it('accepts a freshly uploaded id in place of an expired one and stamps it', async () => {
      const { db, writes } = imageDb({
        header_media_id: 'old',
        header_media_uploaded_at: daysAgo(40),
        created_at: daysAgo(40),
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1', {
        headerMediaId: 'fresh',
      });
      expect(plan.planned[0].messageParams).toEqual({ headerMediaId: 'fresh' });
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcasts',
          values: expect.objectContaining({
            header_media_id: 'fresh',
            header_media_url: null,
            header_media_uploaded_at: expect.any(String),
          }),
        })
      );
    });

    it('replaces an expired id with a fresh upload from a supplied URL', async () => {
      const { db, writes } = imageDb({
        header_media_id: 'old',
        header_media_uploaded_at: daysAgo(40),
        created_at: daysAgo(40),
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1', {
        headerMediaUrl: 'https://cdn/new.jpg',
      });
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'meta-media-1',
      });
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcasts',
          values: {
            header_media_id: 'meta-media-1',
            header_media_uploaded_at: expect.any(String),
            header_media_url: 'https://cdn/new.jpg',
          },
        })
      );
    });

    it('re-uploads an expired id from the stored source URL without asking anyone', async () => {
      const { db } = imageDb({
        header_media_id: 'old',
        header_media_url: 'https://cdn/source.jpg',
        header_media_uploaded_at: daysAgo(40),
        created_at: daysAgo(40),
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1');
      expect(uploadMediaFromUrl).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://cdn/source.jpg' })
      );
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'meta-media-1',
      });
    });

    it('does not re-upload while the stored id is still fresh', async () => {
      const { db } = imageDb({
        header_media_id: 'media-1',
        header_media_url: 'https://cdn/source.jpg',
        header_media_uploaded_at: daysAgo(3),
        created_at: daysAgo(3),
      });
      const plan = await planBroadcastRetry(db, 'acc', 'b-1');
      expect(uploadMediaFromUrl).not.toHaveBeenCalled();
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'media-1',
      });
    });

    it('fails the retry (502) rather than falling back to a link, and consumes no failures', async () => {
      uploadMediaFromUrl.mockRejectedValue(new Error('Meta says no'));
      const { db, writes } = imageDb({
        header_media_id: 'old',
        header_media_url: 'https://cdn/source.jpg',
        header_media_uploaded_at: daysAgo(40),
        created_at: daysAgo(40),
      });
      await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'media_upload_failed',
        status: 502,
      });
      expect(writes.filter((w) => w.values.status === 'pending')).toHaveLength(
        0
      );
    });
  });

  it('refuses when the template is gone rather than sending a degraded message', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: { rows: [failedRow({ template_params: ['x'] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [] },
    });

    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'template_missing',
      status: 422,
    });
    expect(writes.filter((w) => w.values.status === 'pending')).toHaveLength(0);
  });

  it('omits messageParams for a text-header template', async () => {
    const { db } = makeDb({
      broadcasts: {
        rows: [sentBroadcast({ header_media_url: 'https://cdn/x.jpg' })],
      },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'text' }],
      },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');
    expect(plan.planned[0].messageParams).toBeUndefined();
  });
});

function pendingRow(over: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    contact_id: 'c-1',
    status: 'pending',
    template_params: ['Jane', '1234'],
    contact: { id: 'c-1', phone: '14155550123', name: 'Jane' },
    ...over,
  };
}

describe('planBroadcastSend', () => {
  it('plans every pending recipient even when the server clips responses to 1,000 rows', async () => {
    // Regression: the read asked for `limit(recipientLimitForTier(...).limit)`, but
    // PostgREST clamps any response to its `max_rows` (1,000 by default),
    // so a 2,500-recipient broadcast planned only the first 1,000 and left
    // the other 1,500 'pending' forever — a state nothing ever picks up.
    const total = 2500;
    const { db } = makeDb(
      {
        broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
        broadcast_recipients: {
          rows: Array.from({ length: total }, (_, i) =>
            pendingRow({
              id: `rec-${i}`,
              contact_id: `c-${i}`,
              contact: { id: `c-${i}`, phone: '14155550123', name: 'Jane' },
            })
          ),
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
      },
      { serverMaxRows: 1000 }
    );

    const plan = await planBroadcastSend(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(total);
    expect(plan.planned[0].recipientRowId).toBe('rec-0');
    expect(plan.planned[total - 1].recipientRowId).toBe(`rec-${total - 1}`);
  });

  it('errors when the broadcast does not exist (or belongs to another account)', async () => {
    const { db } = makeDb({ broadcasts: { rows: [] } });
    await expect(planBroadcastSend(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it.each(['scheduled', 'draft', 'sent'])(
    'refuses a %s broadcast, so nothing sends by accident',
    async (status) => {
      const { db, writes } = makeDb({
        broadcasts: { rows: [sentBroadcast({ status })] },
        broadcast_recipients: { rows: [pendingRow()] },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
      });

      await expect(planBroadcastSend(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'conflict',
        status: 409,
      });
      expect(writes).toHaveLength(0);
    }
  );

  it('plans every pending recipient, replaying its stored template_params', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: {
        rows: [
          pendingRow(),
          pendingRow({
            id: 'rec-2',
            contact_id: 'c-2',
            template_params: ['Bo', '5678'],
            contact: { id: 'c-2', phone: '14155550124', name: 'Bo' },
          }),
        ],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(2);
    expect(plan.planned[0]).toMatchObject({
      recipientRowId: 'rec-1',
      phone: '14155550123',
      params: ['Jane', '1234'],
    });
    expect(plan.planned[1]).toMatchObject({
      recipientRowId: 'rec-2',
      phone: '14155550124',
      params: ['Bo', '5678'],
    });
  });

  it('does not re-resolve params — a row with none sends empty, never falls back to variable resolution', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: {
        rows: [pendingRow({ template_params: null })],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');
    expect(plan.planned[0].params).toEqual([]);
  });

  it('fails an orphaned row (contact deleted) instead of planning it', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: {
        rows: [pendingRow({ contact: null })],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');
    expect(plan.planned).toHaveLength(0);

    const orphanWrite = writes.find(
      (w) => w.table === 'broadcast_recipients' && w.op === 'update'
    );
    expect(orphanWrite?.values).toMatchObject({
      status: 'failed',
      error_message: 'Contact no longer exists',
    });
  });

  describe('media headers are always sent by Meta media id', () => {
    const imageTemplate = { ...TEMPLATE_ROW, header_type: 'image' };
    const sendDb = (
      broadcast: Record<string, unknown>,
      template: Record<string, unknown> = imageTemplate
    ) =>
      makeDb({
        broadcasts: {
          rows: [sentBroadcast({ status: 'sending', ...broadcast })],
        },
        broadcast_recipients: { rows: [pendingRow()] },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [template] },
      });

    it('uploads the broadcast-stored URL and stores the id', async () => {
      const { db, writes } = sendDb({ header_media_url: 'https://cdn/x.jpg' });
      const plan = await planBroadcastSend(db, 'acc', 'b-1');
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'meta-media-1',
      });
      expect(uploadMediaFromUrl).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://cdn/x.jpg', kind: 'image' })
      );
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcasts',
          values: {
            header_media_id: 'meta-media-1',
            header_media_uploaded_at: expect.any(String),
            header_media_url: 'https://cdn/x.jpg',
          },
        })
      );
    });

    it("does not fall back to the template's default image; it fails the rows instead", async () => {
      const { db, writes } = sendDb(
        { header_media_url: null },
        {
          ...imageTemplate,
          header_media_url: 'https://cdn/template-default.jpg',
        }
      );
      await expect(planBroadcastSend(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'header_media_required',
      });
      expect(uploadMediaFromUrl).not.toHaveBeenCalled();
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcast_recipients',
          values: expect.objectContaining({ status: 'failed' }),
          filters: expect.arrayContaining([['status', 'pending']]),
        })
      );
    });

    it('reuses a fresh stored id without uploading again', async () => {
      const { db } = sendDb({
        header_media_id: 'media-1',
        header_media_uploaded_at: new Date().toISOString(),
      });
      const plan = await planBroadcastSend(db, 'acc', 'b-1');
      expect(uploadMediaFromUrl).not.toHaveBeenCalled();
      expect(plan.planned[0].messageParams).toEqual({
        headerMediaId: 'media-1',
      });
    });

    it('fails the pending rows and closes the broadcast when the upload fails', async () => {
      uploadMediaFromUrl.mockRejectedValue(new Error('Meta says no'));
      const { db, writes } = sendDb({ header_media_url: 'https://cdn/x.jpg' });
      await expect(planBroadcastSend(db, 'acc', 'b-1')).rejects.toMatchObject({
        code: 'media_upload_failed',
        status: 502,
      });
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcast_recipients',
          values: expect.objectContaining({ status: 'failed' }),
          filters: expect.arrayContaining([['status', 'pending']]),
        })
      );
      expect(writes).toContainEqual(
        expect.objectContaining({
          table: 'broadcasts',
          values: expect.objectContaining({ status: 'failed' }),
        })
      );
    });
  });

  it('returns an empty plan without touching Meta config when nothing is pending', async () => {
    const { db, reads } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: { rows: [] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');
    expect(plan.planned).toHaveLength(0);
    expect(reads).not.toContain('whatsapp_config');
  });

  it("carries the account's connection_type through to the plan", async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: { rows: [pendingRow()] },
      whatsapp_config: {
        rows: [{ ...CONFIG_ROW, connection_type: 'embedded_signup' }],
      },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');
    expect(plan.connectionType).toBe('embedded_signup');
  });
});

describe('planBroadcastStart', () => {
  // `claimed` models the compare-and-set: the row the flip returns, or
  // none when someone else got there first.
  const scheduledDb = (
    over: Record<string, unknown> = {},
    template: Record<string, unknown> = {
      ...TEMPLATE_ROW,
      header_type: 'text',
    },
    claimed = true
  ) => {
    const row = sentBroadcast({
      status: 'sending',
      created_at: new Date().toISOString(),
      ...over,
    });
    return makeDb({
      broadcasts: { rows: [row], onUpdate: () => (claimed ? [row] : []) },
      broadcast_recipients: { rows: [pendingRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [template] },
    });
  };

  it('flips scheduled to sending, then plans the pending recipients', async () => {
    const { db, writes } = scheduledDb();

    const plan = await planBroadcastStart(db, 'acc', 'b-1');

    expect(plan.planned).toHaveLength(1);
    expect(plan.planned[0]).toMatchObject({
      recipientRowId: 'rec-1',
      params: ['Jane', '1234'],
    });
    const claim = writes.find((w) => w.table === 'broadcasts');
    expect(claim!.values).toEqual({ status: 'sending', scheduled_at: null });
    expect(claim!.filters).toEqual(
      expect.arrayContaining([
        ['id', 'b-1'],
        ['account_id', 'acc'],
        ['status', ['scheduled']],
      ])
    );
  });

  it('only starts a scheduled broadcast by default — never a cancelled one (the cron)', async () => {
    const { db, writes } = scheduledDb();

    await planBroadcastStart(db, 'acc', 'b-1');

    const claim = writes.find((w) => w.table === 'broadcasts');
    expect(claim!.filters).toContainEqual(['status', ['scheduled']]);
    expect(JSON.stringify(claim!.filters)).not.toContain('draft');
  });

  it('claims only a broadcast whose time has come when the caller says when it is due (the cron)', async () => {
    const { db, writes } = scheduledDb();
    const dueBy = new Date().toISOString();

    await planBroadcastStart(db, 'acc', 'b-1', ['scheduled'], dueBy);

    const claim = writes.find((w) => w.table === 'broadcasts');
    expect(claim!.filters).toContainEqual(['scheduled_at <=', dueBy]);
  });

  it('puts no time condition on a start without a due time (Start now)', async () => {
    const { db, writes } = scheduledDb();

    await planBroadcastStart(db, 'acc', 'b-1', ['scheduled', 'draft']);

    const claim = writes.find((w) => w.table === 'broadcasts');
    expect(JSON.stringify(claim!.filters)).not.toContain('scheduled_at');
  });

  it('also starts a draft when the caller allows it (Start now on a cancelled schedule)', async () => {
    const { db, writes } = scheduledDb();

    const plan = await planBroadcastStart(db, 'acc', 'b-1', [
      'scheduled',
      'draft',
    ]);

    expect(plan.planned).toHaveLength(1);
    const claim = writes.find((w) => w.table === 'broadcasts');
    expect(claim!.filters).toContainEqual(['status', ['scheduled', 'draft']]);
  });

  it.each([
    ['a text template', {}, { ...TEMPLATE_ROW, header_type: 'text' }],
    [
      'an image template with a stored media id',
      {
        header_media_id: 'media-1',
        header_media_uploaded_at: new Date().toISOString(),
      },
      { ...TEMPLATE_ROW, header_type: 'image' },
    ],
  ])(
    'plans exactly what the old send planned for the same draft (%s)',
    async (_name, broadcast, template) => {
      const asSending = sentBroadcast({
        status: 'sending',
        created_at: new Date().toISOString(),
        ...broadcast,
      });
      const old = await planBroadcastSend(
        makeDb({
          broadcasts: { rows: [asSending] },
          broadcast_recipients: { rows: [pendingRow()] },
          whatsapp_config: { rows: [CONFIG_ROW] },
          message_templates: { rows: [template] },
        }).db,
        'acc',
        'b-1'
      );

      const { db } = scheduledDb(broadcast, template);
      const started = await planBroadcastStart(db, 'acc', 'b-1', [
        'scheduled',
        'draft',
      ]);

      expect(started).toEqual(old);
    }
  );

  it('refuses a broadcast that has fewer saved recipients than it expects, and changes nothing', async () => {
    // total_recipients 3, only 1 row saved: still being saved, or cut off.
    const { db, writes } = scheduledDb({ total_recipients: 3 });

    await expect(
      planBroadcastStart(db, 'acc', 'b-1', ['scheduled', 'draft'])
    ).rejects.toMatchObject({ code: 'incomplete', status: 409 });
    expect(writes).toHaveLength(0);
  });

  it('refuses a broadcast whose total is still 0 while recipients are being saved', async () => {
    const { db, writes } = scheduledDb({ total_recipients: 0 });

    await expect(
      planBroadcastStart(db, 'acc', 'b-1', ['scheduled', 'draft'])
    ).rejects.toMatchObject({ code: 'incomplete', status: 409 });
    expect(writes).toHaveLength(0);
  });

  it('starts when every expected recipient is saved', async () => {
    const { db } = scheduledDb({ total_recipients: 1 });

    const plan = await planBroadcastStart(db, 'acc', 'b-1', [
      'scheduled',
      'draft',
    ]);

    expect(plan.planned).toHaveLength(1);
  });

  it('409s and touches nothing else when it lost the race (started, cancelled)', async () => {
    const { db, writes } = scheduledDb({}, undefined, false);

    await expect(planBroadcastStart(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    expect(writes).toHaveLength(1);
  });

  it('fails the pending rows and closes the broadcast when planning fails', async () => {
    const row = sentBroadcast({ status: 'sending' });
    const { db, writes } = makeDb({
      broadcasts: { rows: [row], onUpdate: () => [row] },
      broadcast_recipients: { rows: [pendingRow()] },
      whatsapp_config: { rows: [] },
    });

    await expect(planBroadcastStart(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'whatsapp_not_configured',
    });

    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcast_recipients',
        values: expect.objectContaining({
          status: 'failed',
          error_message: expect.stringContaining('WhatsApp not configured'),
        }),
        filters: expect.arrayContaining([
          ['broadcast_id', 'b-1'],
          ['status', 'pending'],
        ]),
      })
    );
    expect(writes[writes.length - 1]).toMatchObject({
      table: 'broadcasts',
      values: expect.objectContaining({ status: 'failed' }),
    });
  });
});

describe('deliverBroadcast', () => {
  function plan(over: Partial<BroadcastPlan> = {}): BroadcastPlan {
    return {
      broadcastId: 'b-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: [
        {
          recipientRowId: 'rec-1',
          attemptCount: 1,
          phone: '14155550123',
          params: ['Jane'],
        },
      ],
      rejected: 0,
      ...over,
    };
  }

  it('records the dialled variant, not the input phone', async () => {
    // First variant rejected as "not in allowed list", second accepted.
    // The point is that the *variant* is what gets recorded — which
    // one it happens to be is phoneVariants' business, so derive it.
    const input = '370063949836';
    const accepted = phoneVariants(input)[1];

    sendTemplateMessage
      .mockRejectedValueOnce(new Error('131030 recipient not in allowed list'))
      .mockResolvedValueOnce({ messageId: 'wamid.1' });

    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 1 }] },
    });
    await deliverBroadcast(
      db,
      plan({
        planned: [
          {
            recipientRowId: 'rec-1',
            attemptCount: 1,
            phone: input,
            params: [],
          },
        ],
      })
    );

    const stamp = writes.find((w) => w.values.status === 'sent');
    expect(sendTemplateMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ to: accepted })
    );
    expect(stamp!.values.phone_attempted).toBe(`+${accepted}`);
    expect(stamp!.values.phone_attempted).not.toBe(input);
  });

  it('records the last variant tried when every one fails', async () => {
    sendTemplateMessage.mockRejectedValue(
      new Error('131030 recipient not in allowed list')
    );

    const input = '370063949836';
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 0 }] },
    });
    await deliverBroadcast(
      db,
      plan({
        planned: [
          {
            recipientRowId: 'rec-1',
            attemptCount: 1,
            phone: input,
            params: [],
          },
        ],
      })
    );

    const variants = phoneVariants(input);
    const stamp = writes.find((w) => w.values.status === 'failed');
    expect(stamp!.values.phone_attempted).toBe(`+${variants[variants.length - 1]}`);
  });

  it('stores the params it sent so a second retry can replay them', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 1 }] },
    });
    await deliverBroadcast(db, plan());

    const stamp = writes.find((w) => w.values.status === 'sent');
    expect(stamp!.values.template_params).toEqual(['Jane']);
  });

  it('fails a throttled recipient outright rather than re-sending', async () => {
    // Throttling has no in-loop backoff: the row carries Meta's message
    // and the retry endpoint is the recovery path, same as any other
    // failure. A second attempt inside the invocation would spend budget
    // to arrive at this same row.
    sendTemplateMessage.mockRejectedValue(new Error('130429 rate limit hit'));

    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 0 }] },
    });
    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    const stamp = writes.find((w) => w.values.status === 'failed');
    expect(stamp!.values.error_message).toMatch(/130429/);
  });

  const recipients = Array.from(
    { length: 4 },
    (_, i) => ({
      recipientRowId: `rec-${i}`,
      attemptCount: 1,
      phone: '14155550123',
      params: [] as string[],
    })
  );

  it('starts each timed send while earlier Meta requests are still in flight', async () => {
    vi.useFakeTimers({ now: 10_000 });
    try {
      const at: number[] = [];
      sendTemplateMessage.mockImplementation(async () => {
        at.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return { messageId: 'wamid.x' };
      });
      const { db, writes } = makeDb({});
      const result = deliverBroadcast(db, plan({ planned: recipients }));
      await vi.runAllTimersAsync();
      await result;

      expect(at).toEqual([10_000, 10_500, 11_000, 11_500]);
      expect(writes.filter((write) => write.table === 'broadcast_recipients' &&
        write.values.status === 'sent')).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['STANDARD', false, null, 500],
    ['STANDARD', false, 4, 250],
    ['HIGH', true, 400, 50],
    ['HIGH', false, 400, 3],
  ] as const)('paces %s sends (coexistence %s, workspace speed %s)', async (level, coexistence, sendMps, interval) => {
    vi.useFakeTimers({ now: 10_000 });
    try {
      getPhoneNumberThroughput.mockResolvedValueOnce({ level });
      const at: number[] = [];
      sendTemplateMessage.mockImplementation(async () => {
        at.push(Date.now());
        return { messageId: 'wamid.x' };
      });
      const { db } = makeDb({});
      const result = deliverBroadcast(db, plan({
        planned: recipients, sendMps, connectionType: coexistence ? 'coexistence' : 'manual',
      }));
      await vi.runAllTimersAsync();
      await result;
      expect(at).toEqual([10_000, 10_000 + interval, 10_000 + interval * 2, 10_000 + interval * 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a partly-successful broadcast "sent" when every retry fails', async () => {
    sendTemplateMessage.mockRejectedValue(new Error('boom'));

    // 90 recipients already sent before this retry; the trigger-owned
    // sent_count is what must decide the terminal status.
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 90 }] },
    });
    await deliverBroadcast(db, plan({ isRetry: true }));

    const final = writes.find(
      (w) => w.table === 'broadcasts' && 'status' in w.values
    );
    expect(final!.values.status).toBe('sent');
  });

  it('marks a broadcast failed when nothing has ever sent', async () => {
    sendTemplateMessage.mockRejectedValue(new Error('boom'));

    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 0 }] },
    });
    await deliverBroadcast(db, plan({ isRetry: true }));

    const final = writes.find(
      (w) => w.table === 'broadcasts' && 'status' in w.values
    );
    expect(final!.values.status).toBe('failed');
  });
});

describe('deliverBroadcast deadline guard', () => {
  afterEach(() => vi.useRealTimers());

  it('fails unsent rows explicitly rather than stranding them pending', async () => {
    // Jump the clock past the budget after the first send so the guard
    // trips on the second iteration. Derived from DELIVER_BUDGET_MS
    // rather than hard-coded — a hard-coded advance silently stops
    // exercising the guard the moment the budget is raised.
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += DELIVER_BUDGET_MS + 1_000;
      return { messageId: 'wamid.x' };
    });

    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 1 }] },
    });
    await deliverBroadcast(db, {
      broadcastId: 'b-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: [
        {
          recipientRowId: 'rec-1',
          attemptCount: 1,
          phone: '14155550123',
          params: [],
        },
        {
          recipientRowId: 'rec-2',
          attemptCount: 1,
          phone: '14155550124',
          params: [],
        },
      ],
      rejected: 0,
    });

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    const stranded = writes.find((w) => w.values.status === 'failed' &&
      w.filters.some(([c, v]) => c === 'id' && v === 'rec-2')
    );
    expect(stranded!.values).toMatchObject({
      status: 'failed',
      error_message: 'Send window elapsed — retry again',
    });
  });
});

describe('stopBroadcast', () => {
  it('fails the unsent rows so retry can resume them, then closes the broadcast', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ id: 'b-1', status: 'sending', sent_count: 3 }] },
    });

    await stopBroadcast(db, 'acct-1', 'b-1');

    const recipients = writes.find((w) => w.table === 'broadcast_recipients');
    expect(recipients!.values).toMatchObject({
      status: 'failed',
      error_message: 'Stopped — retry to resume',
    });
    expect(recipients!.filters).toEqual(
      expect.arrayContaining([
        ['broadcast_id', 'b-1'],
        ['status', 'pending'],
      ])
    );
    const closed = writes.find((w) => w.table === 'broadcasts');
    expect(closed!.values.status).toBe('sent');
  });

  it('refuses a broadcast that is not sending', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [{ id: 'b-1', status: 'sent', sent_count: 3 }] },
    });
    await expect(stopBroadcast(db, 'acct-1', 'b-1')).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
  });

  it('keeps retry closed until the in-flight recipient settles', async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const broadcast = { id: 'b-1', status: 'sending', sent_count: 0, started_at: '1970-01-01T00:01:39Z' };
      const recipient = {
        id: 'rec-1', broadcast_id: 'b-1', status: 'pending',
        dispatch_started_at: '1970-01-01T00:01:40Z',
      };
      const { db, writes } = makeDb({
        broadcasts: { rows: [broadcast] },
        broadcast_recipients: { rows: [recipient] },
      });

      const stopped = stopBroadcast(db, 'acct-1', 'b-1');
      await vi.advanceTimersByTimeAsync(500);
      expect(writes.find((write) => write.table === 'broadcasts')).toBeUndefined();
      expect(writes[0].filters).toContainEqual([
        'or', 'dispatch_started_at.is.null,dispatch_started_at.lt.1970-01-01T00:00:40.000Z',
      ]);

      recipient.status = 'sent';
      broadcast.sent_count = 1;
      await vi.advanceTimersByTimeAsync(250);
      await stopped;
      const terminal = writes.find((write) => write.table === 'broadcasts');
      expect(terminal?.values.status).toBe('sent');
      expect(terminal?.filters).toContainEqual(['started_at', broadcast.started_at]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('404s on an unknown broadcast', async () => {
    const { db } = makeDb({ broadcasts: { rows: [] } });
    await expect(stopBroadcast(db, 'acct-1', 'b-1')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
  });
});

describe('deliverBroadcast stop check', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stops sending once the broadcast is no longer sending', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += 3_000;
      return { messageId: 'wamid.x' };
    });

    const { db } = makeDb({
      broadcasts: { rows: [{ status: 'failed', sent_count: 1 }] },
    });
    await deliverBroadcast(db, {
      broadcastId: 'b-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: [
        {
          recipientRowId: 'rec-1',
          attemptCount: 1,
          phone: '14155550123',
          params: [],
        },
        {
          recipientRowId: 'rec-2',
          attemptCount: 1,
          phone: '14155550124',
          params: [],
        },
      ],
      rejected: 0,
    });

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });
});

describe('attempt numbers in the plans', () => {
  it('a retry plans each row with the attempt it just claimed', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sent' })] },
      broadcast_recipients: { rows: [failedRow({ attempt_count: 2 })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'text' }],
      },
    });

    const plan = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(plan.planned[0].attemptCount).toBe(3);
  });

  it('a send plans the saved workspace speed and each existing attempt number', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
      broadcast_recipients: {
        rows: [pendingRow(), pendingRow({ id: 'rec-2', attempt_count: 2 })],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      accounts: { rows: [{ id: 'acc', broadcast_send_mps: 35 }] },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    const plan = await planBroadcastSend(db, 'acc', 'b-1');

    expect(plan.sendMps).toBe(35);
    expect(plan.planned.map((p) => p.attemptCount)).toEqual([1, 2]);
  });
});

describe('deliverBroadcast only sends rows that are still waiting for it', () => {
  const claimed = (filters: [string, unknown][]) =>
    filters.some(([col]) => col === 'dispatch_started_at is');

  function plan(over: Partial<BroadcastPlan> = {}): BroadcastPlan {
    return {
      broadcastId: 'b-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: [
        {
          recipientRowId: 'rec-1',
          attemptCount: 2,
          phone: '14155550123',
          params: [],
        },
        {
          recipientRowId: 'rec-2',
          attemptCount: 2,
          phone: '14155550124',
          params: [],
        },
      ],
      rejected: 0,
      ...over,
    };
  }

  it('checks the row (still pending, same attempt) right before each send', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 2 }] },
    });

    await deliverBroadcast(db, plan());

    const checks = writes.filter((w) => claimed(w.filters));
    expect(checks).toHaveLength(2);
    expect(checks[0].filters).toEqual(
      expect.arrayContaining([
        ['id', 'rec-1'],
        ['status', 'pending'],
        ['attempt_count', 2],
      ])
    );
    expect(sendTemplateMessage).toHaveBeenCalledTimes(2);
  });

  it('ends at the first row a stop or a newer retry took, sending nothing more', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ status: 'sending', sent_count: 0 }] },
      broadcast_recipients: {
        onUpdate: (filters) => (claimed(filters) ? [] : [{ id: 'x' }]),
      },
    });

    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(writes.filter((w) => w.values.status === 'sent')).toHaveLength(0);
  });

  it('keeps what it already sent, stops at the first lost row, and leaves the status to whoever took over', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ status: 'sending', sent_count: 1 }] },
      broadcast_recipients: {
        // rec-1 is still ours; rec-2 was taken.
        onUpdate: (filters) =>
          claimed(filters) && filters.some(([, v]) => v === 'rec-2')
            ? []
            : [{ id: 'x' }],
      },
    });

    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(sendTemplateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: '14155550123' })
    );
    // No terminal status: a stop already set it, or a newer send owns it.
    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(0);
  });

  it('still sets the terminal status when nothing was taken from it', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 2 }] },
    });

    await deliverBroadcast(db, plan());

    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(1);
  });

  it('fails the row instead of sending when it cannot be checked', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ sent_count: 0 }] },
      broadcast_recipients: {
        updateError: (_filters, values) =>
          values.dispatch_started_at ? { message: 'db down' } : null,
      },
    });

    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcast_recipients',
        values: expect.objectContaining({
          status: 'failed',
          error_message: expect.stringContaining('db down'),
        }),
      })
    );
  });
});

describe('broadcast text header snapshots', () => {
  it.each(['start', 'retry'] as const)(
    'replays the saved named header on %s after the contact is renamed',
    async (action) => {
      const { db } = makeDb({
        broadcasts: {
          rows: [
            sentBroadcast({ status: action === 'start' ? 'sending' : 'sent' }),
          ],
        },
        broadcast_recipients: {
          rows: [
            (action === 'start' ? pendingRow : failedRow)({
              template_params: [],
              template_header_text: 'Original name',
              contact: {
                id: 'c-1',
                phone: '14155550123',
                name: 'Changed name',
              },
            }),
          ],
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: {
          rows: [
            {
              ...TEMPLATE_NO_VARS,
              header_type: 'text',
              header_content: 'Hello {{name}}',
            },
          ],
        },
      });
      const plan = await (
        action === 'start' ? planBroadcastSend : planBroadcastRetry
      )(db, 'acc', 'b-1');
      expect(plan.planned[0].params).toEqual([]);
      expect(plan.planned[0].messageParams?.headerText).toBe('Original name');
    }
  );

  it('refuses a retry with a missing header value before claiming any rows', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: { rows: [failedRow({ template_params: [] })] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: {
        rows: [
          {
            ...TEMPLATE_NO_VARS,
            header_type: 'text',
            header_content: 'Hello {{name}}',
          },
        ],
      },
    });
    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'params_unrecoverable',
    });
    expect(
      writes.filter((write) => write.values.status === 'pending')
    ).toHaveLength(0);
  });
});

describe('broadcast button parameter snapshots', () => {
  const buttonTemplate = {
    ...TEMPLATE_NO_VARS,
    buttons: [
      { type: 'QUICK_REPLY', text: 'Help' },
      { type: 'URL', text: 'Order', url: 'https://example.com/orders/{{1}}' },
      {
        type: 'URL',
        text: 'Invoice',
        url: 'https://example.com/invoices/{{1}}',
      },
    ],
  };
  it.each(['start', 'retry'] as const)(
    'sends the original button values on %s',
    async (action) => {
      const { db } = makeDb({
        broadcasts: {
          rows: [
            sentBroadcast({ status: action === 'start' ? 'sending' : 'sent' }),
          ],
        },
        broadcast_recipients: {
          rows: [
            (action === 'start' ? pendingRow : failedRow)({
              template_params: [],
              template_button_params: {
                1: 'original-order',
                2: 'original-invoice',
              },
              contact: {
                id: 'c-1',
                phone: '14155550123',
                name: 'Changed contact',
              },
            }),
          ],
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [buttonTemplate] },
      });
      const plan = await (
        action === 'start' ? planBroadcastSend : planBroadcastRetry
      )(db, 'acc', 'b-1');
      expect(
        buildSendComponents(plan.templateRow!, plan.planned[0].messageParams)
      ).toEqual([
        {
          type: 'button',
          sub_type: 'url',
          index: '1',
          parameters: [{ type: 'text', text: 'original-order' }],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '2',
          parameters: [{ type: 'text', text: 'original-invoice' }],
        },
      ]);
    }
  );
  it('refuses a retry before claiming rows if any dynamic button has no saved value', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: [
          failedRow({
            template_params: [],
            template_button_params: { 1: 'order' },
          }),
        ],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [buttonTemplate] },
    });
    await expect(planBroadcastRetry(db, 'acc', 'b-1')).rejects.toMatchObject({
      code: 'params_unrecoverable',
    });
    expect(
      writes.filter((write) => write.values.status === 'pending')
    ).toHaveLength(0);
  });
});

// ============================================================
// Scheduling and adding people later (API callers such as Ekklesia)
// ============================================================

const IN_A_DAY = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

function scheduleDb(extra: Record<string, Fixture> = {}) {
  return makeDb({
    contacts: { rows: [] },
    whatsapp_config: { rows: [CONFIG_ROW] },
    message_templates: { rows: [TEMPLATE_NO_VARS] },
    broadcasts: { rows: [{ id: 'b-1', account_id: 'acc' }] },
    ...extra,
  });
}

describe('createBroadcast with scheduledAt', () => {
  it('saves a scheduled broadcast with its recipients and plans no send', async () => {
    const { db, writes } = scheduleDb();
    const when = IN_A_DAY();
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+6281234567890' }, { to: '+6281234567891' }],
      scheduledAt: when,
    });
    expect(plan.plan).toBeNull();
    expect(plan.status).toBe('scheduled');
    expect(plan.accepted).toBe(2);
    expect(plan.scheduledAt).toBe(when);
    const insert = writes.find((w) => w.table === 'broadcasts' && w.op === 'insert');
    expect(insert?.values).toMatchObject({ status: 'preparing' });
    const updates = writes.filter((w) => w.table === 'broadcasts' && w.op === 'update');
    expect(updates.map((w) => w.values)).toEqual([
      expect.objectContaining({ status: 'draft', total_recipients: 2 }),
      { status: 'scheduled', scheduled_at: when },
    ]);
    const rows = writes.find((w) => w.table === 'broadcast_recipients' && w.op === 'insert');
    expect(rows?.values.batch).toHaveLength(2);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('accepts an empty list when scheduled, so people can be added later', async () => {
    const { db, writes } = scheduleDb();
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [],
      scheduledAt: IN_A_DAY(),
    });
    expect(plan.accepted).toBe(0);
    expect(plan.scheduledAt).toBeDefined();
    expect(writes.some((w) => w.table === 'broadcast_recipients')).toBe(false);
  });

  it('keeps the media URL and does not upload it until the send starts', async () => {
    const { db, writes } = scheduleDb({
      message_templates: {
        rows: [{ ...TEMPLATE_NO_VARS, header_type: 'image', header_media_url: 'https://cdn.example.com/a.jpg' }],
      },
    });
    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+6281234567890' }],
      scheduledAt: IN_A_DAY(),
    });
    expect(uploadMediaFromUrl).not.toHaveBeenCalled();
    const insert = writes.find((w) => w.table === 'broadcasts' && w.op === 'insert');
    expect(insert?.values).toMatchObject({ header_media_url: 'https://cdn.example.com/a.jpg' });
    const ready = writes.find((w) => w.table === 'broadcasts' && w.op === 'update');
    expect(ready?.values).toMatchObject({ header_media_id: null });
  });

  it.each([
    ['not a time', 'tomorrow'],
    ['a past time', new Date(Date.now() - 60_000).toISOString()],
    ['more than a year ahead', new Date(Date.now() + 400 * 24 * 60 * 60 * 1000).toISOString()],
  ])('rejects %s with a 400 before writing anything', async (_label, when) => {
    const { db, writes } = scheduleDb();
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+6281234567890' }],
        scheduledAt: when,
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(writes).toEqual([]);
  });
});

describe('appendBroadcastRecipients', () => {
  function appendDb(rpcResult: unknown, extra: Record<string, Fixture> = {}) {
    const made = scheduleDb(extra);
    (made.db.rpc as ReturnType<typeof vi.fn>).mockResolvedValue({ data: rpcResult, error: null });
    return made;
  }

  it('saves people on a scheduled broadcast without sending', async () => {
    const { db } = appendDb([{ result: 'queued', run_started_at: null }]);
    const result = await appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [
      { to: '+6281234567890', params: ['Ana', 'https://x.test/g/abc'] },
    ]);
    expect(result).toMatchObject({ status: 'queued', accepted: 1, rejected: 0, plan: null });
    expect(db.rpc).toHaveBeenCalledWith('append_broadcast_recipients', {
      p_account_id: 'acc',
      p_broadcast_id: 'b-1',
      p_rows: [{ contact_id: expect.any(String), params: ['Ana', 'https://x.test/g/abc'] }],
    });
  });

  it('collapses the same number given twice into one recipient', async () => {
    const { db } = appendDb([{ result: 'queued', run_started_at: null }]);
    const result = await appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [
      { to: '+6281234567890' },
      { to: '081234567890' },
    ]);
    expect(result.accepted).toBe(1);
  });

  it('plans a send for just the new people when the broadcast already went out', async () => {
    const { db } = appendDb([{ result: 'sending', run_started_at: '2026-12-14T00:00:00Z' }], {
      broadcasts: {
        rows: [{ ...sentBroadcast({ status: 'sending' }), account_id: 'acc', started_at: '2026-12-14T00:00:00Z' }],
      },
      broadcast_recipients: {
        rows: [
          {
            id: 'rec-new',
            contact_id: 'c-9',
            status: 'pending',
            attempt_count: 0,
            template_params: [],
            contact: { id: 'c-9', phone: '+6281234567890' },
          },
        ],
      },
    });
    const result = await appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [{ to: '+6281234567890' }]);
    expect(result.status).toBe('sending');
    expect(result.plan?.planned).toEqual([
      expect.objectContaining({ recipientRowId: 'rec-new', phone: '+6281234567890' }),
    ]);
    expect(result.plan?.runStartedAt).toBe('2026-12-14T00:00:00Z');
  });

  it('closes the run it opened when nothing is left to send', async () => {
    const { db, writes } = appendDb([{ result: 'sending', run_started_at: 'run-1' }], {
      broadcasts: { rows: [{ ...sentBroadcast({ status: 'sending' }), account_id: 'acc', started_at: 'run-1' }] },
      broadcast_recipients: { rows: [] },
    });
    const result = await appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [{ to: '+6281234567890' }]);
    expect(result.plan).toBeNull();
    const close = writes.find((w) => w.table === 'broadcasts' && w.op === 'update');
    expect(close?.filters).toEqual(
      expect.arrayContaining([
        ['status', 'sending'],
        ['started_at', 'run-1'],
      ])
    );
  });

  it('refuses while the broadcast is still sending its last run', async () => {
    const { db } = appendDb([{ result: 'busy', run_started_at: null }]);
    await expect(
      appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [{ to: '+6281234567890' }])
    ).rejects.toMatchObject({ code: 'broadcast_busy', status: 409 });
  });

  it("answers 404 for another account's broadcast before creating contacts", async () => {
    const { db, writes } = appendDb([{ result: 'queued' }], { broadcasts: { rows: [] } });
    await expect(
      appendBroadcastRecipients(db, 'acc', 'user', 'b-x', [{ to: '+6281234567890' }])
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(writes).toEqual([]);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('rejects an empty list and a list with no valid number', async () => {
    const { db } = appendDb([{ result: 'queued' }]);
    await expect(appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [])).rejects.toMatchObject({ status: 400 });
    await expect(
      appendBroadcastRecipients(db, 'acc', 'user', 'b-1', [{ to: 'abc' }])
    ).rejects.toMatchObject({ status: 400 });
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe('replaceBroadcastRecipients', () => {
  it('replaces the list and reports how many were kept', async () => {
    const { db } = scheduleDb();
    (db.rpc as ReturnType<typeof vi.fn>).mockResolvedValue({ data: 'replaced', error: null });
    const result = await replaceBroadcastRecipients(db, 'acc', 'user', 'b-1', [
      { to: '+6281234567890', params: ['Ana'] },
      { to: 'not a phone' },
    ]);
    expect(result).toEqual({ accepted: 1, rejected: 1 });
  });

  it('clears the list when given an empty one', async () => {
    const { db } = scheduleDb();
    (db.rpc as ReturnType<typeof vi.fn>).mockResolvedValue({ data: 'replaced', error: null });
    await replaceBroadcastRecipients(db, 'acc', 'user', 'b-1', []);
    expect(db.rpc).toHaveBeenCalledWith('replace_broadcast_recipients', {
      p_account_id: 'acc',
      p_broadcast_id: 'b-1',
      p_rows: [],
    });
  });

  it('refuses once the broadcast has started', async () => {
    const { db } = scheduleDb();
    (db.rpc as ReturnType<typeof vi.fn>).mockResolvedValue({ data: 'started', error: null });
    await expect(
      replaceBroadcastRecipients(db, 'acc', 'user', 'b-1', [{ to: '+6281234567890' }])
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
  });
});

describe('rescheduleBroadcast', () => {
  it('moves the time of a scheduled broadcast', async () => {
    const { db, writes } = scheduleDb();
    const when = IN_A_DAY();
    await expect(rescheduleBroadcast(db, 'acc', 'b-1', when)).resolves.toEqual({
      status: 'scheduled',
      scheduled_at: when,
    });
    const update = writes.find((w) => w.table === 'broadcasts' && w.op === 'update');
    expect(update?.values).toMatchObject({ status: 'scheduled', scheduled_at: when });
    expect(update?.filters).toContainEqual(['status', ['draft', 'scheduled']]);
  });

  it('takes it off the schedule with null', async () => {
    const { db } = scheduleDb();
    await expect(rescheduleBroadcast(db, 'acc', 'b-1', null)).resolves.toEqual({
      status: 'draft',
      scheduled_at: null,
    });
  });

  it('refuses once the broadcast has started', async () => {
    const { db } = scheduleDb({
      broadcasts: { rows: [{ id: 'b-1', account_id: 'acc' }], onUpdate: () => [] },
    });
    await expect(rescheduleBroadcast(db, 'acc', 'b-1', IN_A_DAY())).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
  });

  it('rejects a past time', async () => {
    const { db } = scheduleDb();
    await expect(
      rescheduleBroadcast(db, 'acc', 'b-1', new Date(Date.now() - 1000).toISOString())
    ).rejects.toMatchObject({ status: 400 });
  });
});

// ============================================================
// Batched delivery (BROADCAST_DELIVERY_MODE=batched): short runs under a
// send lease, continued by the broadcast cron.
// ============================================================

describe('batched delivery', () => {
  beforeEach(() => {
    process.env.BROADCAST_DELIVERY_MODE = 'batched';
  });
  afterEach(() => {
    delete process.env.BROADCAST_DELIVERY_MODE;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function recipient(i: number, attemptCount = 1) {
    return {
      recipientRowId: `rec-${i}`,
      attemptCount,
      phone: '14155550123',
      params: [] as string[],
    };
  }

  function plan(count: number, over: Partial<BroadcastPlan> = {}): BroadcastPlan {
    return {
      broadcastId: 'b-1',
      runStartedAt: '2026-12-11T00:00:00.000Z',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      templateRow: null,
      planned: Array.from({ length: count }, (_, i) => recipient(i + 1)),
      rejected: 0,
      ...over,
    };
  }

  const leaseWrites = (writes: Write[]) =>
    writes.filter((w) => w.table === 'broadcasts' && 'send_lease_until' in w.values);
  const statusWrites = (writes: Write[]) =>
    writes.filter((w) => w.table === 'broadcasts' && 'status' in w.values);
  const rowWrites = (writes: Write[], id: string) =>
    writes.filter((w) => w.table === 'broadcast_recipients' &&
      w.filters.some(([c, v]) => c === 'id' && v === id));

  describe('the send lease', () => {
    it('is taken before anything is sent, only while sending and unheld or run out', async () => {
      const order: string[] = [];
      sendTemplateMessage.mockImplementation(async () => {
        order.push('send');
        return { messageId: 'wamid.1' };
      });
      const { db, writes } = makeDb({
        broadcasts: { rows: [{ sent_count: 1 }] },
      });
      const tracked = new Proxy(db, {
        get(target, key) {
          if (key !== 'from') return Reflect.get(target, key);
          return (table: string) => {
            order.push(table);
            return target.from(table);
          };
        },
      });

      const before = Date.now();
      await deliverBroadcast(tracked, plan(1));

      const [lease] = leaseWrites(writes);
      expect(order[0]).toBe('broadcasts');
      expect(order.indexOf('broadcasts')).toBeLessThan(order.indexOf('send'));
      expect(lease.filters).toContainEqual(['id', 'b-1']);
      expect(lease.filters).toContainEqual(['status', 'sending']);
      const or = lease.filters.find(([c]) => c === 'or')![1] as string;
      expect(or).toMatch(/^send_lease_until\.is\.null,send_lease_until\.lt\./);
      const until = Date.parse(lease.values.send_lease_until as string);
      expect(until).toBeGreaterThanOrEqual(before + SEND_LEASE_MS);
    });

    it('sends nothing and closes nothing when another run holds it, or the broadcast was stopped', async () => {
      const { db, writes } = makeDb({
        broadcasts: { onUpdate: () => [] },
      });

      await deliverBroadcast(db, plan(2));

      expect(sendTemplateMessage).not.toHaveBeenCalled();
      expect(writes.filter((w) => w.table === 'broadcast_recipients')).toHaveLength(0);
      expect(statusWrites(writes)).toHaveLength(0);
    });

    it('still sends when the lease cannot be written: each row is claimed on its own anyway', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { db, writes } = makeDb({
        broadcasts: {
          rows: [{ sent_count: 1 }],
          updateError: (_f, values) => ('send_lease_until' in values && !('status' in values)
            && writes.filter((w) => 'send_lease_until' in w.values).length === 1
            ? { message: 'db hiccup' } : null),
        },
      });

      await deliverBroadcast(db, plan(1));

      expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalled();
    });

    it('is not taken again by a run the cron started holding it', async () => {
      const { db, writes } = makeDb({ broadcasts: { rows: [{ sent_count: 1 }] } });

      await deliverBroadcast(db, plan(1), { leaseHeld: true });

      expect(leaseWrites(writes)).toHaveLength(0);
      expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    });

    it('takeSendLease for a resume only takes a lease that has run out, never an unset one', async () => {
      const { db, writes } = makeDb({});

      expect(await takeSendLease(db, 'b-1', true)).toBe('taken');

      const [lease] = leaseWrites(writes);
      expect(lease.filters).toContainEqual(['send_lease_until <', expect.any(String)]);
      expect(lease.filters.find(([c]) => c === 'or')).toBeUndefined();
    });
  });

  describe('at the deadline', () => {
    it('records requests already with Meta, hands claimed rows back unsent, leaves the rest pending, and lets the cron continue', async () => {
      // Fake only the clock: pacing still runs on real timers.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_000_000);
      let now = Date.now();
      // The first request is still with Meta when the deadline passes.
      sendTemplateMessage.mockImplementation(async () => {
        now += BATCH_DELIVER_BUDGET_MS + 1_000;
        vi.setSystemTime(now);
        return { messageId: 'wamid.1' };
      });
      const { db, writes } = makeDb({
        broadcasts: { rows: [{ sent_count: 1 }] },
        broadcast_recipients: { rows: [{ broadcast_id: 'b-1', status: 'pending' }] },
      });

      // 4 workers at the default 2 messages per second: rows 5 and 6 are
      // never reached.
      await deliverBroadcast(db, plan(6), { requestStartedAt: now });

      expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
      expect(rowWrites(writes, 'rec-1').at(-1)!.values).toMatchObject({
        status: 'sent',
        whatsapp_message_id: 'wamid.1',
        dispatch_started_at: null,
      });
      for (const id of ['rec-2', 'rec-3', 'rec-4']) {
        const handBack = rowWrites(writes, id).at(-1)!;
        // Back as it was: still pending, same attempt number, no error.
        expect(handBack.values).toEqual({ dispatch_started_at: null });
        expect(handBack.filters).toContainEqual(['status', 'pending']);
        expect(handBack.filters).toContainEqual(['attempt_count', 1]);
      }
      expect(rowWrites(writes, 'rec-5')).toHaveLength(0);
      expect(rowWrites(writes, 'rec-6')).toHaveLength(0);
      expect(writes.some((w) => w.values.status === 'failed')).toBe(false);

      // Not closed: the lease is set to now so the next cron tick picks it up.
      expect(statusWrites(writes)).toHaveLength(0);
      const release = leaseWrites(writes).at(-1)!;
      expect(Date.parse(release.values.send_lease_until as string)).toBe(now);
      expect(release.filters).toContainEqual(['status', 'sending']);
    });

    it('counts the deadline from the start of the request, not of the fan-out', async () => {
      const { db, writes } = makeDb({
        broadcasts: { rows: [{ sent_count: 0 }] },
        broadcast_recipients: { rows: [{ broadcast_id: 'b-1', status: 'pending' }] },
      });

      await deliverBroadcast(db, plan(2), {
        requestStartedAt: Date.now() - BATCH_DELIVER_BUDGET_MS - 1,
      });

      expect(sendTemplateMessage).not.toHaveBeenCalled();
      expect(writes.filter((w) => w.table === 'broadcast_recipients')).toHaveLength(0);
      expect(statusWrites(writes)).toHaveLength(0);
    });

    it('closes the broadcast from the stored count once nothing is left pending', async () => {
      // This run's only send fails, but earlier runs sent 5.
      sendTemplateMessage.mockRejectedValue(new Error('boom'));
      const { db, writes } = makeDb({
        broadcasts: { rows: [{ sent_count: 5 }] },
        broadcast_recipients: { rows: [] },
      });

      await deliverBroadcast(db, plan(1));

      const [final] = statusWrites(writes);
      expect(final.values.status).toBe('sent');
      expect(final.filters).toContainEqual(['status', 'sending']);
      expect(final.filters).toContainEqual(['started_at', '2026-12-11T00:00:00.000Z']);
    });
  });

  describe('settleBroadcastRun', () => {
    it('pauses rather than closes when it cannot tell what is left', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { db, writes } = makeDb({});
      const failing = new Proxy(db, {
        get(target, key) {
          if (key !== 'from') return Reflect.get(target, key);
          return (table: string) => {
            const chain = target.from(table);
            if (table !== 'broadcast_recipients') return chain;
            return { ...chain, select: () => ({ eq: () => ({ eq: async () => ({ count: null, error: { message: 'down' } }) }) }) };
          };
        },
      });

      expect(await settleBroadcastRun(failing, { broadcastId: 'b-1' }, 0)).toBe('paused');
      expect(statusWrites(writes)).toHaveLength(0);
      expect(leaseWrites(writes)).toHaveLength(1);
      expect(error).toHaveBeenCalled();
    });
  });

  describe('planBroadcastSend', () => {
    it('plans only one run’s worth of rows; the cron plans the rest', async () => {
      const { db } = makeDb({
        broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
        broadcast_recipients: {
          rows: Array.from({ length: 8 }, (_, i) => pendingRow({ id: `rec-${i}` })),
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
      });

      const planned = await planBroadcastSend(db, 'acc', 'b-1');

      // BATCH_MAX_ROWS is mocked to 5 in this file.
      expect(planned.planned.map((p) => p.recipientRowId)).toEqual(
        ['rec-0', 'rec-1', 'rec-2', 'rec-3', 'rec-4']
      );
    });

    it('plans every row in continuous mode', async () => {
      process.env.BROADCAST_DELIVERY_MODE = 'continuous';
      const { db } = makeDb({
        broadcasts: { rows: [sentBroadcast({ status: 'sending' })] },
        broadcast_recipients: {
          rows: Array.from({ length: 8 }, (_, i) => pendingRow({ id: `rec-${i}` })),
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
      });

      expect((await planBroadcastSend(db, 'acc', 'b-1')).planned).toHaveLength(8);
    });
  });

  describe('continuing a stalled broadcast', () => {
    const stalled = (msAgo = 120_000) => ({
      id: 'b-1',
      account_id: 'acc',
      send_lease_until: new Date(Date.now() - msAgo).toISOString(),
    });

    function resumeDb(over: Record<string, Fixture> = {}) {
      return makeDb({
        broadcasts: {
          rows: [sentBroadcast({ status: 'sending', started_at: '2026-12-11T00:00:00.000Z' })],
        },
        broadcast_recipients: {
          rows: [
            pendingRow({ id: 'rec-1', attempt_count: 2 }),
            pendingRow({ id: 'rec-2', attempt_count: 1 }),
          ],
        },
        whatsapp_config: { rows: [CONFIG_ROW] },
        message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
        ...over,
      });
    }

    it('finds sending broadcasts whose lease ran out, longest waiting first', async () => {
      const { db } = makeDb({
        broadcasts: {
          rows: [
            { id: 'old', status: 'sending', send_lease_until: '2026-12-11T00:00:00.000Z' },
            { id: 'held', status: 'sending', send_lease_until: '2999-01-01T00:00:00.000Z' },
            { id: 'legacy', status: 'sending', send_lease_until: null },
          ],
        },
      });

      expect((await findStalledBroadcasts(db, 10)).map((b) => b.id)).toEqual(['old']);
    });

    it('takes the lease, fails rows a dead run had claimed, and plans the rest without a new attempt', async () => {
      const { db, writes } = resumeDb();

      const next = await planBroadcastResume(db, stalled());

      const [lease] = leaseWrites(writes);
      expect(lease.filters).toContainEqual(['send_lease_until <', expect.any(String)]);
      const interrupted = writes.find((w) => w.table === 'broadcast_recipients' &&
        w.filters.some(([c]) => c === 'dispatch_started_at not is'))!;
      expect(interrupted.values).toMatchObject({ status: 'failed', dispatch_started_at: null });
      expect(interrupted.values.error_message).toMatch(/may already have gone out/);
      expect(interrupted.filters).toContainEqual(['status', 'pending']);
      // Never resent automatically: the plan holds only rows still pending
      // and unclaimed, each at its stored attempt number.
      expect(next!.planned.map((p) => [p.recipientRowId, p.attemptCount])).toEqual([
        ['rec-1', 2],
        ['rec-2', 1],
      ]);
      expect(writes.some((w) => w.table === 'broadcast_recipients' &&
        'attempt_count' in w.values)).toBe(false);
      expect(next!.runStartedAt).toBe('2026-12-11T00:00:00.000Z');
    });

    it('does nothing when another tick took the lease first', async () => {
      const { db, writes } = resumeDb({ broadcasts: { onUpdate: () => [] } });

      expect(await planBroadcastResume(db, stalled())).toBeNull();
      expect(writes.filter((w) => w.table === 'broadcast_recipients')).toHaveLength(0);
    });

    it('closes a broadcast paused longer than the late limit instead of sending at a surprising time', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.BROADCAST_MAX_LATE_HOURS = '1';
      const { db, writes } = resumeDb({
        broadcasts: { rows: [sentBroadcast({ status: 'sending', sent_count: 3 })] },
      });

      try {
        expect(await planBroadcastResume(db, stalled(2 * 3_600_000))).toBeNull();
      } finally {
        delete process.env.BROADCAST_MAX_LATE_HOURS;
      }

      expect(sendTemplateMessage).not.toHaveBeenCalled();
      const failed = writes.find((w) => w.table === 'broadcast_recipients' && w.values.status === 'failed')!;
      expect(failed.values.error_message).toMatch(/paused for too long/);
      // Every pending row, claimed or not: no run owns them any more.
      expect(failed.filters.find(([c]) => c === 'dispatch_started_at not is')).toBeUndefined();
      expect(statusWrites(writes).at(-1)!.values.status).toBe('sent');
    });

    it('returns nothing for a broadcast stopped since the scan', async () => {
      const { db } = resumeDb({ broadcasts: { rows: [sentBroadcast({ status: 'sent' })] } });

      expect(await planBroadcastResume(db, stalled())).toBeNull();
    });

    it('fails what is left with the reason and closes it when it cannot be planned', async () => {
      const { db, writes } = resumeDb({ whatsapp_config: { rows: [] } });

      await expect(planBroadcastResume(db, stalled())).rejects.toBeInstanceOf(Error);

      const failed = writes.filter((w) => w.table === 'broadcast_recipients' && w.values.status === 'failed');
      expect(failed.at(-1)!.filters.find(([c]) => c === 'dispatch_started_at not is')).toBeUndefined();
      expect(statusWrites(writes)).toHaveLength(1);
    });

    it('pauses without planning when the claimed rows cannot be failed, so none is sent twice', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { db, writes } = resumeDb({
        broadcast_recipients: {
          rows: [pendingRow()],
          updateError: () => ({ message: 'db hiccup' }),
        },
      });

      expect(await planBroadcastResume(db, stalled())).toBeNull();
      expect(error).toHaveBeenCalled();
      expect(statusWrites(writes)).toHaveLength(0);
      // Taken, then let go for the next tick.
      expect(leaseWrites(writes)).toHaveLength(2);
    });
  });
});

describe('planBroadcastRetry claims', () => {
  it('claims rows with stored params in batches per attempt number, and stores resolved params on the rest', async () => {
    const stored = Array.from({ length: 150 }, (_, i) =>
      failedRow({ id: `s-${i}`, contact_id: `c-s${i}`, template_params: ['A', '1'],
        contact: { id: `c-s${i}`, phone: '14155550123', name: 'A' } }));
    const { db, writes } = makeDb({
      broadcasts: {
        rows: [sentBroadcast({ template_variables: { '1': { type: 'field', value: 'name' }, '2': { type: 'static', value: 'x' } } })],
      },
      broadcast_recipients: {
        rows: [
          ...stored,
          failedRow({ id: 'second', contact_id: 'c-2', attempt_count: 2, template_params: ['B', '2'] }),
          failedRow({ id: 'legacy', contact_id: 'c-3', attempt_count: null, template_params: ['C', '3'] }),
          failedRow({ id: 'unresolved', contact_id: 'c-4', template_params: null,
            contact: { id: 'c-4', phone: '14155550123', name: 'Dee' } }),
        ],
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
      contact_custom_values: { rows: [] },
    });

    const result = await planBroadcastRetry(db, 'acc', 'b-1');

    const claims = writes.filter((w) => w.table === 'broadcast_recipients' && w.values.status === 'pending');
    const batched = claims.filter((w) => Array.isArray(w.filters.find(([c]) => c === 'id')![1]));
    // 150 attempt-1 rows in two requests, one for attempt 2, one for no number.
    expect(batched.map((w) => (w.filters.find(([c]) => c === 'id')![1] as string[]).length))
      .toEqual([100, 50, 1, 1]);
    for (const claim of batched) expect(claim.filters).toContainEqual(['status', 'failed']);
    expect(batched[0].filters).toContainEqual(['attempt_count', 1]);
    expect(batched[0].values.attempt_count).toBe(2);
    expect(batched[2].filters).toContainEqual(['attempt_count', 2]);
    expect(batched[2].values.attempt_count).toBe(3);
    expect(batched[3].filters).toContainEqual(['attempt_count is', null]);
    expect(batched[3].values.attempt_count).toBe(2);
    // Resolved here, so stored on the row for a later batched run.
    const single = claims.find((w) => w.filters.some(([c, v]) => c === 'id' && v === 'unresolved'))!;
    expect(single.values.template_params).toEqual(['Dee', 'x']);

    expect(result.planned).toHaveLength(153);
    expect(result.planned.find((p) => p.recipientRowId === 'second')).toMatchObject({
      attemptCount: 3, params: ['B', '2'],
    });
    // Planned in the order the rows were read.
    expect(result.planned[0].recipientRowId).toBe('s-0');
  });

  it('plans only the rows its batch claim actually won', async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast()] },
      broadcast_recipients: {
        rows: [
          failedRow({ id: 'a', template_params: ['A', '1'] }),
          failedRow({ id: 'b', contact_id: 'c-2', template_params: ['B', '2'] }),
        ],
        onUpdate: (filters) => {
          const ids = filters.find(([c]) => c === 'id')?.[1];
          return Array.isArray(ids) ? [{ id: 'b' }] : [{ id: 'b-1' }];
        },
      },
      whatsapp_config: { rows: [CONFIG_ROW] },
      message_templates: { rows: [TEMPLATE_ROW] },
    });

    const result = await planBroadcastRetry(db, 'acc', 'b-1');

    expect(result.planned.map((p) => p.recipientRowId)).toEqual(['b']);
  });
});

// ============================================================
// Template review during sending: a reviewed template that loses its
// approval mid-run pauses the broadcast instead of sending on.
// ============================================================

describe('deliverBroadcast with a reviewed template', () => {
  afterEach(() => {
    delete process.env.BROADCAST_DELIVERY_MODE;
  });

  const reviewedPlan = (count: number): BroadcastPlan => ({
    broadcastId: 'b-1',
    runStartedAt: '2026-12-11T00:00:00.000Z',
    reviewedTemplateId: 'tpl-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
    templateRow: null,
    planned: Array.from({ length: count }, (_, i) => ({
      recipientRowId: `rec-${i + 1}`,
      attemptCount: 1,
      phone: '14155550123',
      params: [] as string[],
    })),
    rejected: 0,
  });

  // The per-row claim reads the broadcast through the join; every other
  // recipient update echoes as usual.
  function reviewDb(campaign: Record<string, unknown>) {
    return makeDb({
      broadcasts: { rows: [{ sent_count: 0 }] },
      broadcast_recipients: {
        rows: [],
        onUpdate: (filters) => {
          const id = filters.find(([c]) => c === 'id')?.[1];
          return filters.some(([c]) => c === 'dispatch_started_at is')
            ? [{ id, broadcasts: campaign }]
            : [{ id }];
        },
      },
    });
  }

  it('sends while the template stays approved', async () => {
    const { db, writes } = reviewDb({ status: 'sending', template_id: 'tpl-1', template_review: 'ready' });

    await deliverBroadcast(db, reviewedPlan(2));

    expect(sendTemplateMessage).toHaveBeenCalledTimes(2);
    const final = writes.filter((w) => w.table === 'broadcasts' && 'status' in w.values);
    expect(final.at(-1)!.values.status).toBe('sent');
  });

  it.each(['continuous', 'batched'])(
    'hands claimed rows back unsent and waits for the template once every worker settles (%s)',
    async (mode) => {
      process.env.BROADCAST_DELIVERY_MODE = mode;
      const { db, writes } = reviewDb({ status: 'sending', template_id: 'tpl-1', template_review: 'pending' });

      await deliverBroadcast(db, reviewedPlan(6));

      expect(sendTemplateMessage).not.toHaveBeenCalled();
      const claims = writes.filter((w) => w.table === 'broadcast_recipients' &&
        w.filters.some(([c]) => c === 'dispatch_started_at is'));
      expect(claims.length).toBeGreaterThan(0);
      // Fewer than all six: the first failed check stops further claims.
      expect(claims.length).toBeLessThan(6);
      for (const claim of claims) {
        const id = claim.filters.find(([c]) => c === 'id')![1];
        const handBack = writes.filter((w) => w.table === 'broadcast_recipients' &&
          w !== claim && w.filters.some(([c, v]) => c === 'id' && v === id));
        expect(handBack).toHaveLength(1);
        expect(handBack[0].values).toEqual({ dispatch_started_at: null });
        expect(handBack[0].filters).toContainEqual(['status', 'pending']);
      }
      expect(writes.some((w) => w.values.status === 'failed')).toBe(false);

      const statuses = writes.filter((w) => w.table === 'broadcasts' && 'status' in w.values);
      expect(statuses).toHaveLength(1);
      expect(statuses[0].values).toEqual({ status: 'awaiting_template' });
      expect(statuses[0].filters).toContainEqual(['status', 'sending']);
      expect(statuses[0].filters).toContainEqual(['template_id', 'tpl-1']);
      // The awaiting status is written after the last claim settled.
      expect(writes.indexOf(statuses[0])).toBe(writes.length - 1);
    }
  );

  it('leaves the status alone when the broadcast moved to another template', async () => {
    const { db, writes } = reviewDb({ status: 'sending', template_id: 'tpl-2', template_review: 'ready' });

    await deliverBroadcast(db, reviewedPlan(3));

    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(writes.filter((w) => w.table === 'broadcasts' && 'status' in w.values)).toHaveLength(0);
  });
});
