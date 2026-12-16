import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rescheduleBroadcast: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() => Response.json({ error: 'auth failed' }, { status: 403 })),
}));
vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  rescheduleBroadcast: mocks.rescheduleBroadcast,
}));

import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { PATCH } from './route';

const context = { supabase: { name: 'scoped-client' }, accountId: 'account-1', userId: 'user-1' };
const params = { params: Promise.resolve({ id: 'b-1' }) };

function patch(body: unknown) {
  return PATCH(
    new Request('http://localhost/api/broadcasts/b-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params
  );
}

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue(context);
  mocks.rescheduleBroadcast.mockReset().mockResolvedValue({ status: 'scheduled' });
});

describe('PATCH /api/broadcasts/[id]', () => {
  it('moves the schedule through the shared reschedule', async () => {
    const when = new Date(Date.now() + 86_400_000).toISOString();
    const res = await patch({ scheduled_at: when });

    expect(res.status).toBe(200);
    expect(mocks.rescheduleBroadcast).toHaveBeenCalledWith(context.supabase, 'account-1', 'b-1', when);
  });

  it('passes null through to take it off the schedule', async () => {
    await patch({ scheduled_at: null });

    expect(mocks.rescheduleBroadcast).toHaveBeenCalledWith(context.supabase, 'account-1', 'b-1', null);
  });

  it('needs scheduled_at in the body', async () => {
    const res = await patch({});

    expect(res.status).toBe(400);
    expect(mocks.rescheduleBroadcast).not.toHaveBeenCalled();
  });

  it('answers 409 when the broadcast already went out', async () => {
    mocks.rescheduleBroadcast.mockRejectedValue(new BroadcastError('conflict', 'Already sent', 409));
    const res = await patch({ scheduled_at: null });

    expect(res.status).toBe(409);
  });
});
