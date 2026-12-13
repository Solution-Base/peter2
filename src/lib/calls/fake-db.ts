/**
 * Just enough of the Supabase query builder for the call store's
 * tests: select/insert/update/upsert/delete with eq/in filters, single/maybeSingle,
 * and the unique (account_id, wa_call_id) key on calls. Test-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;

export interface FakeDb {
  client: SupabaseClient;
  tables: Record<string, Row[]>;
}

let nextId = 1;

/** Column defaults the real tables set, so new rows look the same. */
const DEFAULTS: Record<string, Row> = {
  push_devices: { ring_calls: true },
};

export function createFakeDb(seed: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = {
    calls: [],
    messages: [],
    conversations: [],
    profiles: [],
    ...structuredClone(seed),
  };

  function from(table: string) {
    tables[table] ??= [];
    let op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let conflictKey = 'id';
    let payload: Row | null = null;
    const filters: Array<(row: Row) => boolean> = [];

    const run = (): {
      data: Row[] | null;
      error: { code?: string; message: string } | null;
    } => {
      const rows = tables[table];
      if (op === 'insert') {
        const row: Row = {
          id: `${table}-${nextId++}`,
          ...DEFAULTS[table],
          ...payload,
        };
        if (
          table === 'calls' &&
          rows.some(
            (r) =>
              r.account_id === row.account_id && r.wa_call_id === row.wa_call_id
          )
        ) {
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
          };
        }
        rows.push(row);
        return { data: [structuredClone(row)], error: null };
      }
      if (op === 'upsert') {
        const existing = rows.find(
          (r) => r[conflictKey] === payload?.[conflictKey]
        );
        if (existing) {
          Object.assign(existing, payload);
          return { data: [structuredClone(existing)], error: null };
        }
        const row: Row = {
          id: `${table}-${nextId++}`,
          ...DEFAULTS[table],
          ...payload,
        };
        rows.push(row);
        return { data: [structuredClone(row)], error: null };
      }
      const matched = rows.filter((row) => filters.every((f) => f(row)));
      if (op === 'update') {
        for (const row of matched) Object.assign(row, payload);
      }
      if (op === 'delete') {
        tables[table] = rows.filter((row) => !matched.includes(row));
      }
      return { data: matched.map((row) => structuredClone(row)), error: null };
    };

    const query = {
      select: () => query,
      insert: (row: Row) => {
        op = 'insert';
        payload = row;
        return query;
      },
      upsert: (row: Row, options?: { onConflict?: string }) => {
        op = 'upsert';
        payload = row;
        conflictKey = options?.onConflict ?? 'id';
        return query;
      },
      delete: () => {
        op = 'delete';
        return query;
      },
      update: (patch: Row) => {
        op = 'update';
        payload = patch;
        return query;
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return query;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return query;
      },
      gte: (column: string, value: string) => {
        filters.push((row) => String(row[column]) >= value);
        return query;
      },
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      },
      single: async () => {
        const { data, error } = run();
        if (error) return { data: null, error };
        if (!data || data.length !== 1)
          return { data: null, error: { message: 'not exactly one row' } };
        return { data: data[0], error: null };
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown
      ) => Promise.resolve(run()).then(resolve, reject),
    };
    return query;
  }

  return { client: { from } as unknown as SupabaseClient, tables };
}
