import { beforeEach, expect, it, vi } from 'vitest';

import { sendFcmData } from '@/lib/push/fcm';

import { createFakeDb } from './fake-db';
import { ringPhones, stopRinging } from './ring';
import type { CallRow } from './store';

vi.mock('@/lib/push/fcm', () => ({ sendFcmData: vi.fn() }));

const call = {
  id: 'call-1',
  account_id: 'acc-1',
  conversation_id: 'conv-1',
  status: 'ringing',
  handled_by: null,
  created_at: '2026-12-13T03:00:00.000Z',
} as CallRow;

function seeded() {
  return createFakeDb({
    profiles: [
      { user_id: 'owner', account_id: 'acc-1', account_role: 'owner' },
      { user_id: 'replier', account_id: 'acc-1', account_role: 'replier' },
      { user_id: 'viewer', account_id: 'acc-1', account_role: 'viewer' },
      { user_id: 'stranger', account_id: 'acc-2', account_role: 'owner' },
    ],
    push_devices: [
      {
        id: 'd1',
        user_id: 'owner',
        account_id: 'acc-1',
        kind: 'fcm',
        token: 'fcm-owner',
        ring_calls: true,
      },
      {
        id: 'd2',
        user_id: 'replier',
        account_id: 'acc-1',
        kind: 'fcm',
        token: 'fcm-replier',
        ring_calls: true,
      },
      {
        id: 'd3',
        user_id: 'replier',
        account_id: 'acc-1',
        kind: 'fcm',
        token: 'fcm-quiet',
        ring_calls: false,
      },
      {
        id: 'd4',
        user_id: 'viewer',
        account_id: 'acc-1',
        kind: 'fcm',
        token: 'fcm-viewer',
        ring_calls: true,
      },
      {
        id: 'd5',
        user_id: 'stranger',
        account_id: 'acc-2',
        kind: 'fcm',
        token: 'fcm-stranger',
        ring_calls: true,
      },
    ],
  });
}

beforeEach(() => {
  vi.mocked(sendFcmData).mockResolvedValue('sent');
});

it("rings the phones of everyone who answers calls, if they've switched it on", async () => {
  const db = seeded();
  await ringPhones(db.client, call, { name: 'Budi', phone: '6281234' });
  const payload = {
    type: 'call.incoming',
    call_id: 'call-1',
    account_id: 'acc-1',
    conversation_id: 'conv-1',
    caller_name: 'Budi',
    caller_phone: '6281234',
    expires_at: String(Date.parse('2026-12-13T03:01:00.000Z')),
  };
  expect(sendFcmData).toHaveBeenCalledTimes(2);
  expect(sendFcmData).toHaveBeenCalledWith('fcm-owner', payload, 60);
  expect(sendFcmData).toHaveBeenCalledWith('fcm-replier', payload, 60);
});

it('forgets phones whose token is no longer valid', async () => {
  vi.mocked(sendFcmData).mockResolvedValueOnce('unregistered');
  const db = seeded();
  await ringPhones(db.client, call, { name: 'Budi', phone: '6281234' });
  expect(db.tables.push_devices.map((d) => d.id)).toEqual([
    'd2',
    'd3',
    'd4',
    'd5',
  ]);
});

it('tells the phones who answered', async () => {
  const db = seeded();
  await stopRinging(db.client, {
    ...call,
    status: 'connecting',
    handled_by: 'owner',
  });
  expect(sendFcmData).toHaveBeenCalledWith(
    'fcm-owner',
    {
      type: 'call.ended',
      call_id: 'call-1',
      status: 'connecting',
      handled_by: 'owner',
    },
    60
  );
});
