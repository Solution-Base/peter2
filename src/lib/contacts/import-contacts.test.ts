import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toMetaPhone } from '@/lib/whatsapp/phone-utils';
import { importContacts, type ImportProgress } from './import-contacts';

const tagCalls: unknown[] = [];
const valueCalls: unknown[] = [];

vi.mock('@/lib/contacts/prepare-phones', () => ({
  prepareContactPhones: vi.fn(async () => {}),
}));
vi.mock('@/lib/contacts/resolve-import-tags', () => ({
  resolveImportTagIds: vi.fn(async (_db, { tagNames }: { tagNames: string[] }) => ({
    tagIdByKey: new Map(tagNames.map((name) => [name.toLowerCase(), `tag-${name}`])),
    skippedNames: [],
  })),
  assignImportedContactTags: vi.fn(
    async (_db, assignments: { contactId: string; tagNames: string[] }[]) => {
      tagCalls.push(assignments);
      return {
        assigned: assignments.reduce((sum, a) => sum + a.tagNames.length, 0),
        contactIds: new Set(assignments.map((a) => a.contactId)),
        failed: new Map(),
      };
    }
  ),
}));
vi.mock('@/lib/contacts/import-custom-values', () => ({
  saveImportedCustomValues: vi.fn(
    async (_db, rows: { contactId: string; values: Record<string, string> }[]) => {
      valueCalls.push(rows);
      return {
        saved: new Map(
          rows
            .filter((row) => Object.keys(row.values).length)
            .map((row) => [row.contactId, Object.keys(row.values)])
        ),
        failed: new Map(),
      };
    }
  ),
}));

type Row = Record<string, unknown>;

/** Just enough of PostgREST for the import: filters, paging, insert, update. */
function fakeDb(
  tables: Record<string, Row[]>,
  opts: { failLookup?: boolean; badPhone?: string } = {}
) {
  let nextId = 1;
  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | Row[] = [];
    let range: [number, number] | null = null;
    let single = false;
    const rows = () => (tables[table] ??= []);
    const run = () => {
      if (mode === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        if (list.some((row) => row.phone === opts.badPhone)) {
          return { data: null, error: { message: 'bad row' }, status: 400 };
        }
        const saved = list.map((row) => ({
          ...row,
          id: `c${nextId++}`,
          phone_normalized: toMetaPhone(String(row.phone), '62'),
        }));
        rows().push(...saved);
        return { data: single ? saved[0] : saved, error: null };
      }
      const matched = rows().filter((row) => filters.every((f) => f(row)));
      if (mode === 'update') {
        matched.forEach((row) => Object.assign(row, payload));
        return { data: null, error: null };
      }
      if (table === 'contacts' && opts.failLookup) {
        return { data: null, error: { message: 'permission denied' }, status: 403 };
      }
      return { data: range ? matched.slice(range[0], range[1] + 1) : matched, error: null };
    };
    const query = {
      select: () => query,
      insert: (value: Row | Row[]) => ((mode = 'insert'), (payload = value), query),
      update: (value: Row) => ((mode = 'update'), (payload = value), query),
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), query),
      in: (column: string, values: unknown[]) => (
        filters.push((row) => values.includes(row[column])), query
      ),
      order: () => query,
      range: (start: number, end: number) => ((range = [start, end]), query),
      single: () => ((single = true), query),
      then: (resolve: (value: unknown) => unknown, reject: (err: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };
    return query;
  };
  return { from } as unknown as SupabaseClient;
}

const base = {
  accountId: 'acc',
  userId: 'user',
  countryCode: '62',
  canCreateTags: true,
  skipped: [],
  renameFailed: (error: string) => `Couldn't rename: ${error}`,
};

describe('importContacts', () => {
  beforeEach(() => {
    tagCalls.length = 0;
    valueCalls.length = 0;
  });

  it('adds new numbers and updates the ones already saved', async () => {
    const tables = {
      contacts: [{ id: 'old', account_id: 'acc', phone: '+6281234567801', phone_normalized: '6281234567801', name: 'Old name' }],
      tags: [{ id: 't1', account_id: 'acc', name: 'VIP' }],
      contact_tags: [{ id: 'ct', contact_id: 'old', tag_id: 't1' }],
      custom_fields: [{ id: 'f1', account_id: 'acc', field_name: 'City' }],
    };
    const progress: ImportProgress[] = [];
    const result = await importContacts(
      fakeDb(tables),
      {
        ...base,
        rows: [
          { phone: '081234567802', name: 'Ana', tagNames: ['Choir'], customValues: { f1: 'Jakarta', other: 'x' } },
          { phone: '+6281234567801', name: 'New name', tagNames: [] },
        ],
      },
      (p) => void progress.push(p)
    );

    expect(result.partial).toBe(false);
    expect(result.report.imported.map((r) => r.name)).toEqual(['Ana']);
    expect(result.report.imported[0].customFields).toEqual(['City']);
    expect(result.report.updated).toEqual([
      expect.objectContaining({
        phone: '+6281234567801',
        existingTags: ['VIP'],
        rename: { from: 'Old name', to: 'New name' },
      }),
    ]);
    expect(tables.contacts.find((c) => c.id === 'old')?.name).toBe('New name');
    expect(tables.contacts).toContainEqual(
      expect.objectContaining({ account_id: 'acc', user_id: 'user', phone: '081234567802', name: 'Ana' })
    );
    // Another account's field id from the browser is dropped.
    expect(valueCalls[0]).toContainEqual({ contactId: expect.any(String), values: { f1: 'Jakarta' } });
    expect(result.tagsAssigned).toBe(1);
    expect(progress[0]).toEqual({ stage: 'checking', done: 0, total: 2 });
    expect(progress.map((p) => p.stage)).toContain('fields');
  });

  it('saves the rest of a chunk when one row fails', async () => {
    const tables: Record<string, Row[]> = {};
    const result = await importContacts(fakeDb(tables, { badPhone: '081234567804' }), {
      ...base,
      rows: [
        { phone: '081234567803', tagNames: [] },
        { phone: '081234567804', tagNames: [] },
      ],
    });
    expect(result.report.imported.map((r) => r.phone)).toEqual(['081234567803']);
    expect(result.report.failed).toEqual([{ phone: '081234567804', name: undefined, error: 'bad row' }]);
  });

  it('stops and keeps the report when existing contacts cannot be looked up', async () => {
    const dropped = { phone: '081234567805', reason: 'file_duplicate' as const };
    const result = await importContacts(fakeDb({}, { failLookup: true }), {
      ...base,
      skipped: [dropped],
      rows: [{ phone: '081234567803', tagNames: [] }],
    });
    expect(result.partial).toBe(true);
    expect(result.error).toContain('permission denied');
    expect(result.report.imported).toEqual([]);
    expect(result.report.skipped).toEqual([dropped]);
  });
});
