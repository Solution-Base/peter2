import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  row: null as Record<string, unknown> | null,
  filters: [] as [string, unknown][],
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: vi.fn(() => {
    const query = {
      from: () => query,
      select: () => query,
      eq: (column: string, value: unknown) => (mocks.filters.push([column, value]), query),
      maybeSingle: () => Promise.resolve({ data: mocks.row, error: null }),
    };
    return query;
  }),
}));

import { GET } from './route';

const get = () =>
  GET(new Request('http://localhost/api/contacts/import/job-1'), {
    params: Promise.resolve({ id: 'job-1' }),
  });

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue({ accountId: 'acc' });
  mocks.filters.length = 0;
});

describe('GET /api/contacts/import/{id}', () => {
  it("reads only the caller's account", async () => {
    mocks.row = { status: 'running', progress: { stage: 'adding', done: 1 }, result: null, updated_at: new Date().toISOString() };
    const res = await get();
    expect(await res.json()).toEqual({ status: 'running', progress: { stage: 'adding', done: 1 }, result: null });
    expect(mocks.filters).toEqual([['id', 'job-1'], ['account_id', 'acc']]);
  });

  it('reports an import that went quiet as stopped', async () => {
    mocks.row = { status: 'running', progress: null, result: null, updated_at: '2020-01-01T00:00:00Z' };
    expect((await (await get()).json()).status).toBe('stopped');
  });

  it('returns 404 for an unknown import', async () => {
    mocks.row = null;
    expect((await get()).status).toBe(404);
  });
});
