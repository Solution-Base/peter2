import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { exclusionRows, saveExclusions } from './exclusions';

function db(tables: Record<string, Record<string, unknown>[]>) {
  const inserts: { table: string; rows: unknown }[] = [];
  const updates: { table: string; values: unknown }[] = [];
  const client = {
      from: (table: string) => {
        const chain = {
          select: () => chain,
          in: () => chain,
          eq: () => chain,
          insert: (rows: unknown) => {
            inserts.push({ table, rows });
            return Promise.resolve({ error: null });
          },
          update: (values: unknown) => {
            updates.push({ table, values });
            return chain;
          },
          then: (ok: (v: unknown) => unknown) =>
            Promise.resolve({ data: tables[table] ?? [], error: null }).then(ok),
        };
        return chain;
      },
  };
  return {
    inserts,
    updates,
    raw: client,
    client: client as unknown as SupabaseClient,
  };
}

describe('exclusionRows', () => {
  it('records each excluded contact with its number and its exclude tags', async () => {
    const { client } = db({
      contacts: [
        { id: 'c1', name: 'Budi', profile_name: null, phone: '+62 811' },
        { id: 'c2', name: null, profile_name: null, phone: '+62 822' },
      ],
      contact_tags: [
        { contact_id: 'c1', tag_id: 't-vip' },
        { contact_id: 'c1', tag_id: 't-staff' },
      ],
    });

    const rows = await exclusionRows(
      client,
      'b-1',
      { kind: 'ids', ids: ['c1', 'c2'] },
      ['t-vip', 't-staff']
    );

    expect(rows).toEqual([
      { broadcast_id: 'b-1', contact_id: 'c1', phone: '+62 811', name: 'Budi', tag_ids: ['t-vip', 't-staff'] },
      { broadcast_id: 'b-1', contact_id: 'c2', phone: '+62 822', name: null, tag_ids: [] },
    ]);
  });

  it('records left-out CSV rows by their number and name', async () => {
    const { client } = db({});
    expect(
      await exclusionRows(client, 'b-1', { kind: 'csv', contacts: [{ phone: '+1 555', name: ' Ann ' }] }, ['t'])
    ).toEqual([{ broadcast_id: 'b-1', contact_id: null, phone: '+1 555', name: 'Ann', tag_ids: [] }]);
  });

  it('records nothing when nobody was excluded', async () => {
    expect(await exclusionRows(db({}).client, 'b-1', undefined, ['t'])).toEqual([]);
  });
});

describe('saveExclusions', () => {
  it('saves the rows and the count on the broadcast', async () => {
    const fake = db({});
    const rows = [{ broadcast_id: 'b-1', contact_id: 'c1', phone: '+1', name: null, tag_ids: [] }];

    expect(await saveExclusions(fake.client, 'b-1', rows)).toBe(true);
    expect(fake.inserts).toEqual([{ table: 'broadcast_exclusions', rows }]);
    expect(fake.updates).toEqual([{ table: 'broadcasts', values: { excluded_count: 1 } }]);
  });

  it('leaves the count unset when the list could not be saved', async () => {
    const fake = db({});
    const original = fake.raw.from;
    fake.raw.from = (table: string) => ({
      ...original(table),
      insert: () => Promise.resolve({ error: { message: 'denied' } }) as never,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await saveExclusions(fake.client, 'b-1', [{ broadcast_id: 'b-1', contact_id: null, phone: '+1', name: null, tag_ids: [] }])).toBe(false);
    expect(fake.updates).toEqual([]);
  });
});
