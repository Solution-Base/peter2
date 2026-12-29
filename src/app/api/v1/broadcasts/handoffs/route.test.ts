import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ calls: [] as { op: string; table: string; args: unknown[] }[], insertResult: {} as unknown }));
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acc-1',
    supabase: {
      from: (table: string) => {
        const chain: Record<string, (...args: unknown[]) => unknown> = {};
        for (const op of ['delete', 'eq', 'lt', 'insert', 'select']) {
          chain[op] = (...args: unknown[]) => {
            db.calls.push({ op, table, args });
            return chain;
          };
        }
        chain.single = async () => db.insertResult;
        chain.then = (...args: unknown[]) => (args[0] as (v: unknown) => void)({ error: null });
        return chain;
      },
    },
  }),
}));

import { POST } from './route';

const TEMPLATE = { name: 'ekk_news', language: 'id', category: 'Utility', body_text: 'Halo' };

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/v1/broadcasts/handoffs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  db.calls = [];
  db.insertResult = { data: { id: 'h-1', expires_at: '2027-01-05T00:00:00Z' }, error: null };
});

describe('POST /api/v1/broadcasts/handoffs', () => {
  it("saves the prepared broadcast for the account and returns its id", async () => {
    const res = await post({ name: 'News', template: TEMPLATE, recipients: [{ to: '+6281234567890' }] });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: { id: 'h-1', expires_at: '2027-01-05T00:00:00Z' } });
    const insert = db.calls.find((c) => c.op === 'insert');
    expect(insert?.args[0]).toMatchObject({
      account_id: 'acc-1',
      payload: { name: 'News', recipients: [{ phone: '+6281234567890' }] },
    });
    // Old hand-offs of this account are cleared first.
    expect(db.calls.slice(0, 3).map((c) => c.op)).toEqual(['delete', 'eq', 'lt']);
  });

  it('refuses a template Meta would not take, saving nothing', async () => {
    const res = await post({ template: { ...TEMPLATE, category: 'Authentication' } });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(db.calls.some((c) => c.op === 'insert')).toBe(false);
  });
});
