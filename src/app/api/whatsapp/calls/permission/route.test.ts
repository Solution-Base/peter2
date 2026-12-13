import { beforeEach, expect, it, vi } from 'vitest';

import { requireRole } from '@/lib/auth/account';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { createFakeDb, type FakeDb } from '@/lib/calls/fake-db';
import { loadCallTarget } from '@/lib/calls/target';
import {
  getCallPermission,
  sendCallPermissionRequest,
} from '@/lib/whatsapp/calling-api';
import { GET, POST } from './route';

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
vi.mock('@/lib/whatsapp/calling-api', () => ({
  getCallPermission: vi.fn(),
  sendCallPermissionRequest: vi.fn(),
}));

beforeEach(() => {
  __resetRateLimitForTests();
  db = createFakeDb({ conversations: [{ id: 'conv-1' }] });
  vi.mocked(requireRole).mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'replier',
    supabase: {},
  } as unknown as Awaited<ReturnType<typeof requireRole>>);
  vi.mocked(loadCallTarget).mockResolvedValue({
    conversationId: 'conv-1',
    contactId: 'contact-1',
    phone: '6281234',
    windowOpen: true,
  });
  vi.mocked(getCallPermission).mockResolvedValue({
    status: 'none',
    expiresAt: null,
    canCall: false,
    canRequest: true,
  });
  vi.mocked(sendCallPermissionRequest).mockResolvedValue({
    messageId: 'wamid.req',
  });
});

function ask(body: unknown) {
  return POST(
    new Request('http://localhost/api/whatsapp/calls/permission', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

it('reports whether the customer can be called, and the window', async () => {
  const response = await GET(
    new Request(
      'http://localhost/api/whatsapp/calls/permission?conversationId=conv-1'
    )
  );
  expect(await response.json()).toEqual({
    permission: 'none',
    expiresAt: null,
    canCall: false,
    canRequest: true,
    windowOpen: true,
  });
  expect(getCallPermission).toHaveBeenCalledWith({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
    userWaId: '6281234',
  });
});

it("sends the request in the agent's words and shows it in the chat", async () => {
  const response = await ask({
    conversationId: 'conv-1',
    text: '  May we call you?  ',
  });
  expect(response.status).toBe(201);
  expect(sendCallPermissionRequest).toHaveBeenCalledWith({
    phoneNumberId: 'phone-1',
    accessToken: 'token',
    to: '6281234',
    bodyText: 'May we call you?',
  });
  expect(db.tables.messages[0]).toMatchObject({
    conversation_id: 'conv-1',
    sender_type: 'agent',
    content_type: 'interactive',
    content_text: 'May we call you?',
    message_id: 'wamid.req',
  });
  expect(db.tables.conversations[0].last_message_text).toBe('May we call you?');
});

it("doesn't ask outside the 24-hour window or without words", async () => {
  vi.mocked(loadCallTarget).mockResolvedValueOnce({
    conversationId: 'conv-1',
    contactId: 'contact-1',
    phone: '6281234',
    windowOpen: false,
  });
  expect(
    (await ask({ conversationId: 'conv-1', text: 'May we call?' })).status
  ).toBe(409);
  expect((await ask({ conversationId: 'conv-1', text: '   ' })).status).toBe(
    400
  );
  expect(sendCallPermissionRequest).not.toHaveBeenCalled();
});
