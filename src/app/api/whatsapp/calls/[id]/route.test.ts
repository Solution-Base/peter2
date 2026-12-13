import { beforeEach, expect, it, vi } from 'vitest';

import { requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { createFakeDb, type FakeDb } from '@/lib/calls/fake-db';
import { sendCallAction } from '@/lib/whatsapp/calling-api';
import { POST } from './route';

let db: FakeDb;

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => db.client,
}));
vi.mock('@/lib/calls/config', () => ({
  loadPhoneConfig: async () => ({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
  }),
}));
vi.mock('@/lib/whatsapp/calling-api', () => ({ sendCallAction: vi.fn() }));

function signIn(userId: string, role: string) {
  vi.mocked(requireRole).mockResolvedValue({
    accountId: 'acc-1',
    userId,
    role,
    supabase: {},
  } as unknown as Awaited<ReturnType<typeof requireRole>>);
}

function call(overrides: Record<string, unknown> = {}) {
  return {
    id: 'call-1',
    account_id: 'acc-1',
    conversation_id: null,
    message_id: null,
    wa_call_id: 'wacid.1',
    direction: 'inbound',
    status: 'ringing',
    offer_sdp: 'v=0 offer',
    answer_sdp: null,
    handled_by: null,
    answered_at: null,
    ended_at: null,
    duration_seconds: null,
    error: null,
    ...overrides,
  };
}

function post(body: unknown, id = 'call-1') {
  return POST(
    new Request(`http://localhost/api/whatsapp/calls/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  db = createFakeDb({ calls: [call()] });
  vi.mocked(sendCallAction).mockResolvedValue();
  signIn('user-1', 'replier');
});

it('claims a ringing call and pre-accepts it with our answer', async () => {
  const response = await post({ action: 'answer', sdp: 'v=0 answer' });
  expect(response.status).toBe(200);
  expect(db.tables.calls[0]).toMatchObject({
    status: 'connecting',
    handled_by: 'user-1',
    answer_sdp: 'v=0 answer',
  });
  expect(sendCallAction).toHaveBeenCalledWith({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
    callId: 'wacid.1',
    action: 'pre_accept',
    sdp: 'v=0 answer',
  });
});

it('tells the second person someone else answered', async () => {
  await post({ action: 'answer', sdp: 'v=0 answer' });
  signIn('user-2', 'agent');
  const response = await post({ action: 'answer', sdp: 'v=0 other' });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: 'call_changed' });
  expect(sendCallAction).toHaveBeenCalledTimes(1);
});

it('refuses an answer that is not an SDP', async () => {
  const response = await post({ action: 'answer', sdp: 'hello' });
  expect(response.status).toBe(400);
  expect(db.tables.calls[0].status).toBe('ringing');
});

it('marks the call failed when Meta refuses the pre-accept', async () => {
  vi.mocked(sendCallAction).mockRejectedValueOnce(
    new Error('(#138000) Call not found')
  );
  const response = await post({ action: 'answer', sdp: 'v=0 answer' });
  expect(response.status).toBe(502);
  expect(db.tables.calls[0]).toMatchObject({
    status: 'failed',
    error: '(#138000) Call not found',
  });
});

it('accepts with the stored answer once audio is up', async () => {
  db = createFakeDb({
    calls: [
      call({
        status: 'connecting',
        handled_by: 'user-1',
        answer_sdp: 'v=0 answer',
      }),
    ],
  });
  const response = await post({ action: 'accept' });
  expect(response.status).toBe(200);
  expect(sendCallAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'accept', sdp: 'v=0 answer' })
  );
  expect(db.tables.calls[0].status).toBe('active');
  expect(db.tables.calls[0].answered_at).toEqual(expect.any(String));
});

it('only lets the person who answered accept', async () => {
  db = createFakeDb({
    calls: [
      call({
        status: 'connecting',
        handled_by: 'user-2',
        answer_sdp: 'v=0 answer',
      }),
    ],
  });
  expect((await post({ action: 'accept' })).status).toBe(409);
  expect(sendCallAction).not.toHaveBeenCalled();
});

it('declines a ringing call', async () => {
  const response = await post({ action: 'decline' });
  expect(response.status).toBe(200);
  expect(db.tables.calls[0]).toMatchObject({
    status: 'declined',
    handled_by: 'user-1',
  });
  expect(sendCallAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'reject' })
  );
});

it('ends an active call', async () => {
  db = createFakeDb({
    calls: [call({ status: 'active', handled_by: 'user-1' })],
  });
  const response = await post({ action: 'end' });
  expect(response.status).toBe(200);
  expect(sendCallAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'terminate' })
  );
  expect(db.tables.calls[0].status).toBe('ended');
});

it("doesn't let a replier end someone else's call", async () => {
  db = createFakeDb({
    calls: [call({ status: 'active', handled_by: 'user-2' })],
  });
  expect((await post({ action: 'end' })).status).toBe(403);
  expect(sendCallAction).not.toHaveBeenCalled();
});

it('rejects unknown actions and calls', async () => {
  expect((await post({ action: 'transfer' })).status).toBe(400);
  expect((await post({ action: 'decline' }, 'missing')).status).toBe(404);
});
