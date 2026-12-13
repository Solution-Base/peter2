import { beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  applyTerminate,
  findCall,
  recordInboundCall,
  transitionCall,
  type CallRow,
} from './store';
import { handleCallsWebhook, type CallsWebhookDeps } from './webhook';

vi.mock('./store', () => ({
  applyTerminate: vi.fn(),
  findCall: vi.fn(),
  recordInboundCall: vi.fn(),
  transitionCall: vi.fn(),
}));

let deps: CallsWebhookDeps;

const placed = {
  id: 'call-9',
  direction: 'outbound',
  status: 'ringing',
} as CallRow;

beforeEach(() => {
  vi.mocked(recordInboundCall).mockResolvedValue(null);
  vi.mocked(applyTerminate).mockResolvedValue(null);
  vi.mocked(findCall).mockResolvedValue(placed);
  vi.mocked(transitionCall).mockResolvedValue(null);
  deps = {
    db: {} as SupabaseClient,
    resolveAccount: vi.fn(async (id: string) =>
      id === 'phone-1' ? { accountId: 'acc-1', ownerUserId: 'owner-1' } : null
    ),
    resolveChat: vi.fn(async () => ({
      contactId: 'contact-1',
      conversationId: 'conv-1',
    })),
    sleep: async () => undefined,
  };
});

const connect = {
  metadata: { phone_number_id: 'phone-1' },
  contacts: [{ profile: { name: 'Budi' }, wa_id: '6281234' }],
  calls: [
    {
      id: 'wacid.1',
      from: '6281234',
      to: '6200000',
      event: 'connect',
      timestamp: '1796000000',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'v=0 offer' },
    },
  ],
};

it("rings for a customer call, in the caller's chat", async () => {
  await handleCallsWebhook(connect, deps);
  expect(deps.resolveChat).toHaveBeenCalledWith({
    accountId: 'acc-1',
    ownerUserId: 'owner-1',
    phone: '6281234',
    name: 'Budi',
  });
  expect(recordInboundCall).toHaveBeenCalledWith(deps.db, {
    accountId: 'acc-1',
    conversationId: 'conv-1',
    contactId: 'contact-1',
    waCallId: 'wacid.1',
    offerSdp: 'v=0 offer',
    at: new Date(1_796_000_000_000).toISOString(),
  });
});

it('skips callers with no phone number and calls with no offer', async () => {
  await handleCallsWebhook(
    { ...connect, calls: [{ ...connect.calls[0], from: undefined }] },
    deps
  );
  await handleCallsWebhook(
    { ...connect, calls: [{ ...connect.calls[0], session: undefined }] },
    deps
  );
  expect(recordInboundCall).not.toHaveBeenCalled();
});

it('ignores numbers that belong to no account', async () => {
  await handleCallsWebhook(
    { ...connect, metadata: { phone_number_id: 'other' } },
    deps
  );
  expect(deps.resolveChat).not.toHaveBeenCalled();
});

it('passes a hang-up on with its timing and error', async () => {
  await handleCallsWebhook(
    {
      metadata: { phone_number_id: 'phone-1' },
      calls: [
        {
          id: 'wacid.1',
          event: 'terminate',
          status: 'FAILED',
          duration: 12,
          start_time: '1796000000',
          end_time: '1796000012',
          errors: [{ code: 131000, message: 'Something went wrong' }],
        },
      ],
    },
    deps
  );
  expect(applyTerminate).toHaveBeenCalledWith(deps.db, 'acc-1', {
    waCallId: 'wacid.1',
    status: 'FAILED',
    durationSeconds: 12,
    startTime: 1_796_000_000,
    endTime: 1_796_000_012,
    error: '(#131000) Something went wrong',
  });
});

it('keeps going after one event fails', async () => {
  vi.mocked(recordInboundCall).mockRejectedValueOnce(new Error('db down'));
  await handleCallsWebhook(
    {
      ...connect,
      calls: [connect.calls[0], { ...connect.calls[0], id: 'wacid.2' }],
    },
    deps
  );
  expect(recordInboundCall).toHaveBeenCalledTimes(2);
});

it("stores Meta's answer for a call we placed", async () => {
  await handleCallsWebhook(
    {
      metadata: { phone_number_id: 'phone-1' },
      calls: [
        {
          id: 'wacid.9',
          to: '6281234',
          event: 'connect',
          direction: 'BUSINESS_INITIATED',
          session: { sdp_type: 'answer', sdp: 'v=0 answer' },
        },
      ],
    },
    deps
  );
  expect(findCall).toHaveBeenCalledWith(deps.db, 'acc-1', 'wacid.9');
  expect(transitionCall).toHaveBeenCalledWith(
    deps.db,
    'call-9',
    ['ringing', 'connecting'],
    {
      answer_sdp: 'v=0 answer',
    }
  );
  expect(recordInboundCall).not.toHaveBeenCalled();
});

it('waits for a call we just placed before giving up', async () => {
  vi.mocked(findCall).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  await handleCallsWebhook(
    {
      metadata: { phone_number_id: 'phone-1' },
      statuses: [
        {
          id: 'wacid.9',
          type: 'call',
          status: 'ACCEPTED',
          timestamp: '1796000000',
        },
      ],
    },
    deps
  );
  expect(findCall).toHaveBeenCalledTimes(3);
  expect(transitionCall).toHaveBeenCalledWith(
    deps.db,
    'call-9',
    ['ringing', 'connecting'],
    {
      status: 'active',
      answered_at: new Date(1_796_000_000_000).toISOString(),
    }
  );
});

it('records a customer declining our call', async () => {
  await handleCallsWebhook(
    {
      metadata: { phone_number_id: 'phone-1' },
      statuses: [
        {
          id: 'wacid.9',
          type: 'call',
          status: 'RINGING',
          timestamp: '1796000000',
        },
        {
          id: 'wacid.9',
          type: 'call',
          status: 'REJECTED',
          timestamp: '1796000005',
        },
      ],
    },
    deps
  );
  expect(transitionCall).toHaveBeenCalledTimes(1);
  expect(transitionCall).toHaveBeenCalledWith(
    deps.db,
    'call-9',
    ['ringing', 'connecting'],
    {
      status: 'rejected',
      ended_at: new Date(1_796_000_005_000).toISOString(),
    }
  );
});
