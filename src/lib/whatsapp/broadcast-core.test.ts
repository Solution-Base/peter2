import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  closeStalledBroadcasts,
  createBroadcast,
  planBroadcastRetry,
  planBroadcastSend,
  planBroadcastStart,
  deliverBroadcast,
  stopBroadcast,
  BroadcastError,
  type BroadcastPlan,
} from './broadcast-core';
import { buildSendComponents } from './template-send-builder';
import { phoneVariants } from './phone-utils';
import { DELIVER_BUDGET_MS } from './broadcast-limits';

vi.mock('@/lib/whatsapp/broadcast-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-limits')>()),
  DELIVER_BUDGET_MS: 90_000,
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
  op: 'update' | 'insert';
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
    let op: 'select' | 'update' | 'insert' = 'select';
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
        return {
          data: [{ id: filters.find(([c]) => c === 'id')?.[1] ?? 'row' }],
          error: null,
        };
      }
      reads.push(table);
      let rows = fixture.rows ?? [];
      for (const [col, val] of filters) {
        if (col === 'dispatch_started_at not is') {
          rows = rows.filter((row) => row.dispatch_started_at != null);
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
      templateName: 'promo', recipients: [{ to: phone }],
    });
    const contact = writes.find((write) => write.table === 'contacts' && write.op === 'insert');
    expect(contact?.values.batch).toEqual([expect.objectContaining({
      phone: '+6281234567890', phone_conversion: { input: phone, countryCode: '62' },
    })]);
    expect(plan.planned[0].phone).toBe('+6281234567890');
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
    const { db, reads } = contactsDb();
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: Array.from({ length: 50 }, (_, i) => ({
        to: `+1415555${String(i).padStart(4, '0')}`,
      })),
    });

    expect(plan.planned).toHaveLength(50);
    expect(plan.rejected).toBe(0);
    expect(new Set(plan.planned.map((p) => p.recipientRowId)).size).toBe(50);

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
      templateName: 'promo',
      recipients: Array.from({ length: size }, (_, i) => ({
        to: `+1415555${String(i).padStart(4, '0')}`,
      })),
    });

    expect(plan.planned).toHaveLength(size);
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
      broadcasts: { rows: [{ id: 'b-1' }] },
    });
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550101' }, { to: '+14155550102' }],
    });

    expect(uploadMediaFromUrl).toHaveBeenCalledTimes(1);
    expect(plan.planned).toHaveLength(2);
    for (const p of plan.planned) {
      expect(p.messageParams).toEqual({ headerMediaId: 'meta-media-1' });
    }
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        op: 'insert',
        values: expect.objectContaining({
          header_media_id: 'meta-media-1',
          header_media_url: 'https://cdn/template-default.jpg',
        }),
      })
    );
  });

  it('persists nothing when the media upload fails', async () => {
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
    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(0);
  });

  it('reuses an existing contact instead of creating a duplicate', async () => {
    const { db, writes } = contactsDb([
      { id: 'c-existing', account_id: 'acc', phone: '14155550123' },
    ]);

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(plan.planned).toHaveLength(1);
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
      templateName: 'promo',
      recipients: [{ to: '+6281234567890' }],
    });
    expect(plan.planned).toHaveLength(1);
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
      templateName: 'promo',
      recipients: [{ to: '+370063949836' }],
    });

    expect(plan.planned).toHaveLength(1);
    expect(
      writes.filter((w) => w.table === 'contacts' && w.op === 'insert')
    ).toHaveLength(0);
  });

  it('collapses duplicate phones into one recipient row', async () => {
    const { db, writes } = contactsDb();

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123' },
        { to: '+14155550123' },
        { to: '+14155550124' },
      ],
    });

    // Two contacts, and crucially only two rows in the bulk insert —
    // inserting the duplicate would trip the unique index from 022.
    expect(plan.planned).toHaveLength(2);
    const insert = writes.find(
      (w) => w.table === 'contacts' && w.op === 'insert'
    );
    expect((insert!.values.batch as unknown[]).length).toBe(2);
  });

  it('counts invalid phones as rejected without resolving them', async () => {
    const { db } = contactsDb();

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }, { to: 'nonsense' }, { to: '' }],
    });

    expect(plan.planned).toHaveLength(1);
    expect(plan.rejected).toBe(2);
  });

  it("carries the account's connection_type onto the plan", async () => {
    const { db } = contactsDb();
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });
    // CONFIG_ROW has no connection_type — falls back to the
    // pacing-conservative default, not the faster profile.
    expect(plan.connectionType).toBe('coexistence');
  });

  it('threads a Cloud-API connection_type through instead of defaulting', async () => {
    const { db } = makeDb({
      contacts: { rows: [] },
      whatsapp_config: { rows: [{ ...CONFIG_ROW, connection_type: 'manual' }] },
      message_templates: { rows: [TEMPLATE_NO_VARS] },
      broadcasts: { rows: [{ id: 'b-1' }] },
    });
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });
    expect(plan.connectionType).toBe('manual');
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
        w.filters.some(([c, v]) => c === 'id' && v !== 'rec-1' && v !== 'b-1')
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
      // A late status report for the previous try must not match the
      // new one, or it could move the row off 'pending' before it sends.
      whatsapp_message_id: null,
      dispatch_started_at: null,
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

  it.each([2, 10])(
    'keeps %s per second when every WhatsApp send takes 3 seconds',
    async (sendMps) => {
      vi.useFakeTimers({ now: 10_000 });
      try {
        const at: number[] = [];
        sendTemplateMessage.mockImplementation(async () => {
          at.push(Date.now());
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          return { messageId: 'wamid.x' };
        });
        const many = Array.from({ length: 40 }, (_, i) => ({
          recipientRowId: `rec-${i}`,
          attemptCount: 1,
          phone: '14155550123',
          params: [] as string[],
        }));
        const { db, writes } = makeDb({});
        const result = deliverBroadcast(db, plan({ planned: many, sendMps }));
        await vi.runAllTimersAsync();
        await result;

        // 40 sends at the set speed: the last one starts 39 gaps after
        // the first, however slow each send is.
        expect(at).toHaveLength(40);
        expect(at[39] - at[0]).toBe((39 * 1000) / sendMps);
        expect(
          writes.filter(
            (w) => w.table === 'broadcast_recipients' && w.values.status === 'sent'
          )
        ).toHaveLength(40);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('picks up a speed changed on the broadcast while it is sending', async () => {
    vi.useFakeTimers({ now: 10_000 });
    try {
      const at: number[] = [];
      sendTemplateMessage.mockImplementation(async () => {
        at.push(Date.now());
        return { messageId: 'wamid.x' };
      });
      const many = Array.from({ length: 20 }, (_, i) => ({
        recipientRowId: `rec-${i}`,
        attemptCount: 1,
        phone: '14155550123',
        params: [] as string[],
      }));
      // Saved as 10 per second after the send started at 2 per second.
      const { db } = makeDb({
        broadcasts: { rows: [{ status: 'sending', send_mps: 10, sent_count: 20 }] },
      });
      const result = deliverBroadcast(db, plan({ planned: many, sendMps: 2 }));
      await vi.runAllTimersAsync();
      await result;

      const gaps = at.slice(1).map((time, i) => time - at[i]);
      expect(gaps.slice(0, 4)).toEqual([500, 500, 500, 500]);
      expect(gaps.slice(-5)).toEqual([100, 100, 100, 100, 100]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['STANDARD', false, null, 500],
    ['STANDARD', false, 4, 250],
    ['HIGH', true, 400, 50],
    ['HIGH', false, 400, 2.5],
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
      // Slots keep their fractional spacing, so 400 per second averages
      // 2.5 ms rather than rounding every gap up to 3 ms.
      expect(at).toEqual([0, 1, 2, 3].map((i) => Math.ceil(10_000 + interval * i)));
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

  it("a broadcast's own speed wins over the workspace speed", async () => {
    const { db } = makeDb({
      broadcasts: { rows: [sentBroadcast({ status: 'sending', send_mps: 12 })] },
      broadcast_recipients: { rows: [pendingRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      accounts: { rows: [{ id: 'acc', broadcast_send_mps: 35 }] },
      message_templates: { rows: [{ ...TEMPLATE_ROW, header_type: 'text' }] },
    });

    expect((await planBroadcastSend(db, 'acc', 'b-1')).sendMps).toBe(12);

    const retryDb = makeDb({
      broadcasts: { rows: [sentBroadcast({ send_mps: 7 })] },
      broadcast_recipients: { rows: [failedRow()] },
      whatsapp_config: { rows: [CONFIG_ROW] },
      accounts: { rows: [{ id: 'acc', broadcast_send_mps: 35 }] },
      message_templates: { rows: [{ ...TEMPLATE_NO_VARS, header_type: 'text' }] },
    });
    expect((await planBroadcastRetry(retryDb.db, 'acc', 'b-1')).sendMps).toBe(7);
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

  it('skips a row that moved on and still sends the rest (a late status report must not stall the send)', async () => {
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ status: 'sending', sent_count: 1 }] },
      broadcast_recipients: {
        // rec-1 was moved off pending (e.g. by a late status report for
        // the previous try); rec-2 is still ours.
        onUpdate: (filters) =>
          claimed(filters) && filters.some(([, v]) => v === 'rec-1')
            ? []
            : [{ id: 'x' }],
      },
    });

    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(sendTemplateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: '14155550124' })
    );
    // The run still closes the broadcast, so it can't sit on "Sending".
    expect(
      writes.filter((w) => w.table === 'broadcasts' && 'status' in w.values)
    ).toHaveLength(1);
  });

  it('stops without setting a status once the broadcast was stopped', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += 3_000;
      return { messageId: 'wamid.x' };
    });
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ status: 'failed', sent_count: 1 }] },
    });

    await deliverBroadcast(db, plan());

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('records that a long send is still alive, so the cron does not close it', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += 31_000;
      return { messageId: 'wamid.x' };
    });
    const { db, writes } = makeDb({
      broadcasts: { rows: [{ status: 'sending', sent_count: 2 }] },
    });

    await deliverBroadcast(db, plan());

    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        values: { send_heartbeat_at: expect.any(String) },
      })
    );
    vi.restoreAllMocks();
  });

  it('stops without setting a status once a newer run started', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += 3_000;
      return { messageId: 'wamid.x' };
    });
    const { db, writes } = makeDb({
      broadcasts: {
        rows: [{ status: 'sending', started_at: '2026-12-20T02:00:00Z', sent_count: 1 }],
      },
    });

    await deliverBroadcast(db, plan({ runStartedAt: '2026-12-20T01:00:00Z' }));

    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(0);
    vi.restoreAllMocks();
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

describe('closeStalledBroadcasts', () => {
  const NOW = Date.parse('2026-12-20T10:00:00Z');

  function stalledDb(opts: { stalled: Record<string, unknown>[]; claimWins?: boolean }) {
    const calls: { table: string; op: string; values?: Record<string, unknown>; filters: unknown[][] }[] = [];
    const db = {
      from: (table: string) => {
        const call: (typeof calls)[number] = { table, op: 'select', filters: [] };
        calls.push(call);
        const chain: Record<string, unknown> = {};
        const record = (name: string) => (...args: unknown[]) => {
          call.filters.push([name, ...args]);
          return chain;
        };
        Object.assign(chain, {
          select: (cols?: string) => {
            call.filters.push(['select', cols]);
            return chain;
          },
          update: (values: Record<string, unknown>) => {
            call.op = 'update';
            call.values = values;
            return chain;
          },
          eq: record('eq'),
          lt: record('lt'),
          or: record('or'),
          not: record('not'),
          limit: record('limit'),
          maybeSingle: () => Promise.resolve({ data: { sent_count: 4 }, error: null }),
          then: (ok: (v: unknown) => unknown) => {
            let result: unknown = { data: [], error: null };
            if (table === 'broadcasts' && call.op === 'select') result = { data: opts.stalled, error: null };
            if (table === 'broadcasts' && call.op === 'update' && 'send_heartbeat_at' in (call.values ?? {}))
              result = { data: opts.claimWins === false ? [] : [{ id: 'b-1' }], error: null };
            return Promise.resolve(result).then(ok);
          },
        });
        return chain;
      },
    } as unknown as SupabaseClient;
    return { db, calls };
  }

  it('finds sends silent for 5 minutes and closes them like a stop, with a resume message', async () => {
    const { db, calls } = stalledDb({
      stalled: [{ id: 'b-1', started_at: '2026-12-20T09:00:00Z' }],
    });

    expect(await closeStalledBroadcasts(db, NOW)).toBe(1);

    const scan = calls[0];
    const cutoff = '2026-12-20T09:55:00.000Z';
    expect(scan.filters).toContainEqual(['eq', 'status', 'sending']);
    expect(scan.filters).toContainEqual(['lt', 'started_at', cutoff]);
    expect(scan.filters).toContainEqual([
      'or',
      `send_heartbeat_at.is.null,send_heartbeat_at.lt.${cutoff}`,
    ]);
    const failed = calls.find(
      (c) => c.table === 'broadcast_recipients' && c.op === 'update'
    );
    expect(failed!.values).toMatchObject({
      status: 'failed',
      error_message: 'Interrupted — retry to resume',
    });
    expect(failed!.filters).toContainEqual(['eq', 'status', 'pending']);
    const final = calls.find(
      (c) => c.table === 'broadcasts' && c.op === 'update' && c.values && 'status' in c.values
    );
    expect(final!.values!.status).toBe('sent');
    // Only the run that stalled is closed, not a newer one.
    expect(final!.filters).toContainEqual(['eq', 'started_at', '2026-12-20T09:00:00Z']);
  });

  it('leaves a send alone when another run or a fresh heartbeat got there first', async () => {
    const { db, calls } = stalledDb({
      stalled: [{ id: 'b-1', started_at: '2026-12-20T09:00:00Z' }],
      claimWins: false,
    });

    expect(await closeStalledBroadcasts(db, NOW)).toBe(0);
    expect(calls.some((c) => c.table === 'broadcast_recipients')).toBe(false);
  });
});
