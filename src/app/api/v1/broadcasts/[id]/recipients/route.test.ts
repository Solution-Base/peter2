import { beforeEach, describe, expect, it, vi } from 'vitest';

const after = vi.hoisted(() => vi.fn());
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after,
}));
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({ supabase: {}, accountId: 'acc-1' }),
}));
vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: async () => 'user-1',
}));

const appendBroadcastRecipients = vi.hoisted(() => vi.fn());
const replaceBroadcastRecipients = vi.hoisted(() => vi.fn());
const deliverBroadcast = vi.hoisted(() => vi.fn());
vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  appendBroadcastRecipients,
  replaceBroadcastRecipients,
  deliverBroadcast,
}));

import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { POST, PUT } from './route';

function call(handler: typeof POST, body: unknown) {
  return handler(
    new Request('http://localhost/api/v1/broadcasts/b-1/recipients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'b-1' }) }
  );
}

beforeEach(() => {
  after.mockReset();
  appendBroadcastRecipients.mockReset();
  replaceBroadcastRecipients.mockReset();
});

describe('POST /api/v1/broadcasts/{id}/recipients', () => {
  it('queues people on a scheduled broadcast without sending', async () => {
    appendBroadcastRecipients.mockResolvedValue({ status: 'queued', accepted: 2, rejected: 0, plan: null });
    const res = await call(POST, { recipients: [{ to: '+6281', params: ['A'] }, { to: '+6282' }] });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      data: { broadcast_id: 'b-1', status: 'queued', accepted: 2, rejected: 0 },
    });
    expect(appendBroadcastRecipients).toHaveBeenCalledWith({}, 'acc-1', 'user-1', 'b-1', [
      { to: '+6281', params: ['A'] },
      { to: '+6282', params: undefined },
    ]);
    expect(after).not.toHaveBeenCalled();
  });

  it('sends after the response when the broadcast already went out', async () => {
    const plan = { broadcastId: 'b-1', planned: [{}] };
    appendBroadcastRecipients.mockResolvedValue({ status: 'sending', accepted: 1, rejected: 0, plan });
    const res = await call(POST, { recipients: [{ to: '+6281' }] });

    expect(res.status).toBe(202);
    expect(after).toHaveBeenCalledTimes(1);
    after.mock.calls[0][0]();
    expect(deliverBroadcast).toHaveBeenCalledWith({}, plan, { requestStartedAt: expect.any(Number) });
  });

  it('passes a busy refusal through as 409', async () => {
    appendBroadcastRecipients.mockRejectedValue(
      new BroadcastError('broadcast_busy', 'still sending', 409)
    );
    const res = await call(POST, { recipients: [{ to: '+6281' }] });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('broadcast_busy');
  });

  it('rejects a missing or empty list', async () => {
    expect((await call(POST, {})).status).toBe(400);
    expect((await call(POST, { recipients: [] })).status).toBe(400);
    expect(appendBroadcastRecipients).not.toHaveBeenCalled();
  });
});

describe('PUT /api/v1/broadcasts/{id}/recipients', () => {
  it('replaces the list, and accepts an empty one', async () => {
    replaceBroadcastRecipients.mockResolvedValue({ accepted: 0, rejected: 0 });
    const res = await call(PUT, { recipients: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { broadcast_id: 'b-1', status: 'replaced', accepted: 0, rejected: 0 },
    });
  });

  it('passes a started refusal through as 409', async () => {
    replaceBroadcastRecipients.mockRejectedValue(new BroadcastError('conflict', 'started', 409));
    expect((await call(PUT, { recipients: [{ to: '+6281' }] })).status).toBe(409);
  });
});
