import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handoff: null as unknown,
  template: null as unknown,
  filters: [] as unknown[][],
}));

function chain(result: () => unknown) {
  const c: Record<string, unknown> = {};
  for (const op of ['select', 'eq', 'gt', 'neq']) {
    c[op] = (...args: unknown[]) => {
      state.filters.push([op, ...args]);
      return c;
    };
  }
  c.maybeSingle = async () => ({ data: result(), error: null });
  return c;
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: { from: () => chain(() => state.template) },
  }),
  toErrorResponse: () => Response.json({ error: 'failed' }, { status: 500 }),
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ from: () => chain(() => state.handoff && { payload: state.handoff }) }),
}));

import { GET } from './route';

const TEMPLATE = { name: 'ekk_news', language: 'id', category: 'Utility', body_text: 'Halo' };

function get() {
  return GET(new Request('http://localhost/api/broadcasts/handoffs/h-1'), {
    params: Promise.resolve({ id: 'h-1' }),
  });
}

beforeEach(() => {
  state.filters = [];
  state.template = null;
  state.handoff = { name: 'News', template: TEMPLATE, recipients: [], variables: {}, headerMediaUrl: null, source: null };
});

describe('GET /api/broadcasts/handoffs/{id}', () => {
  it("opens a new template written for the broadcast when the account has none by that name", async () => {
    const body = await (await get()).json();
    expect(body).toMatchObject({ name: 'News', draft: true, template: { ...TEMPLATE, status: 'DRAFT', user_id: 'user-1' } });
    expect(state.filters).toContainEqual(['eq', 'account_id', 'acc-1']);
  });

  it("uses the account's own template of the same name and language", async () => {
    state.template = { id: 't-9', ...TEMPLATE, status: 'APPROVED' };
    const body = await (await get()).json();
    expect(body).toMatchObject({ draft: false, template: { id: 't-9', status: 'APPROVED' } });
  });

  it('answers 404 once it has expired or for another account', async () => {
    state.handoff = null;
    expect((await get()).status).toBe(404);
  });
});
