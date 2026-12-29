import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  broadcast: null as unknown,
  handoff: null as unknown,
  filters: [] as { table: string; op: string; args: unknown[] }[],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acc-1',
    supabase: {
      from: (table: string) => {
        const chain: Record<string, unknown> = {};
        for (const op of ['select', 'eq', 'gt', 'order', 'limit']) {
          chain[op] = (...args: unknown[]) => {
            state.filters.push({ table, op, args });
            return chain;
          };
        }
        chain.maybeSingle = async () => ({
          data: table === 'broadcasts' ? state.broadcast : state.handoff,
          error: null,
        });
        return chain;
      },
    },
  }),
}));

import { GET } from './route';

const ID = '5b6c1f1e-0d0e-4f7a-9c1b-2a3b4c5d6e7f';
const get = (id = ID) =>
  GET(new Request(`http://localhost/api/v1/broadcasts/handoffs/${id}`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  state.broadcast = null;
  state.handoff = null;
  state.filters = [];
});

describe('GET /api/v1/broadcasts/handoffs/{id}', () => {
  it('gives the broadcast saved from it, with when it first began sending', async () => {
    state.broadcast = {
      id: 'b-1', name: 'Invitation', status: 'sent', scheduled_at: null, first_started_at: '2026-12-30T02:00:00Z',
    };
    const res = await get();
    expect(await res.json()).toEqual({
      data: {
        handoff_id: ID, broadcast_id: 'b-1', name: 'Invitation', status: 'sent', scheduled_at: null,
        started_at: '2026-12-30T02:00:00Z',
      },
    });
    expect(state.filters).toContainEqual({ table: 'broadcasts', op: 'eq', args: ['account_id', 'acc-1'] });
    expect(state.filters).toContainEqual({ table: 'broadcasts', op: 'eq', args: ['handoff_id', ID] });
    // Answered from the broadcast, so it works after the hand-off expires.
    expect(state.filters.some((f) => f.table === 'broadcast_handoffs')).toBe(false);
  });

  it('answers with no broadcast while the hand-off waits to be saved', async () => {
    state.handoff = { id: ID };
    const body = await (await get()).json();
    expect(body.data).toMatchObject({ handoff_id: ID, broadcast_id: null, started_at: null });
  });

  it('answers 404 for one that expired unsaved, another account, or a bad id', async () => {
    expect((await get()).status).toBe(404);
    expect((await get('nope')).status).toBe(404);
  });
});
