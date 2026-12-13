import { beforeEach, expect, it, vi } from 'vitest';

import { requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { createFakeDb, type FakeDb } from '@/lib/calls/fake-db';
import { loadCallTarget } from '@/lib/calls/target';
import { startCall } from '@/lib/whatsapp/calling-api';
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
vi.mock('@/lib/calls/target', () => ({ loadCallTarget: vi.fn() }));
vi.mock('@/lib/whatsapp/calling-api', () => ({ startCall: vi.fn() }));

beforeEach(() => {
  __resetRateLimitForTests();
  db = createFakeDb({
    conversations: [{ id: 'conv-1', last_message_text: 'hi' }],
    profiles: [{ user_id: 'user-1', full_name: 'Dewi' }],
  });
  vi.mocked(requireRole).mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'replier',
    supabase: {},
  } as unknown as Awaited<ReturnType<typeof requireRole>>);
  vi.mocked(loadCallTarget).mockResolvedValue({
    conversationId: 'conv-1',
    contactId: 'contact-1',
    phone: '+62 812-34',
    windowOpen: true,
  });
  vi.mocked(startCall).mockResolvedValue({ callId: 'wacid.out' });
});

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/whatsapp/calls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

it('rings the customer and puts the call in the chat', async () => {
  const response = await post({ conversationId: 'conv-1', sdp: 'v=0 offer' });
  expect(response.status).toBe(201);
  expect(startCall).toHaveBeenCalledWith({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
    to: '+62 812-34',
    sdp: 'v=0 offer',
  });
  const [call] = db.tables.calls;
  expect(call).toMatchObject({
    wa_call_id: 'wacid.out',
    direction: 'outbound',
    status: 'ringing',
    handled_by: 'user-1',
  });
  expect(db.tables.messages[0]).toMatchObject({
    sender_type: 'agent',
    sender_id: 'user-1',
    content_type: 'call',
    content_text: 'Outgoing voice call',
    call_summary: { handled_by_name: 'Dewi' },
  });
});

it("settles the call when Meta won't start it", async () => {
  vi.mocked(startCall).mockRejectedValueOnce(
    new Error('(#138006) No approved call permission')
  );
  const response = await post({ conversationId: 'conv-1', sdp: 'v=0 offer' });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({
    error: '(#138006) No approved call permission',
  });
  expect(db.tables.calls[0]).toMatchObject({ status: 'failed' });
  expect(db.tables.messages).toHaveLength(0);
});

it('checks the request', async () => {
  expect((await post({ sdp: 'v=0 offer' })).status).toBe(400);
  expect((await post({ conversationId: 'conv-1', sdp: 'nope' })).status).toBe(
    400
  );
  vi.mocked(loadCallTarget).mockResolvedValueOnce(null);
  expect(
    (await post({ conversationId: 'other', sdp: 'v=0 offer' })).status
  ).toBe(404);
  expect(startCall).not.toHaveBeenCalled();
});
