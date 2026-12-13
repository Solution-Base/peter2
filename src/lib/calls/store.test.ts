import { describe, expect, it } from 'vitest';

import { createFakeDb } from './fake-db';
import {
  applyTerminate,
  callPreviewText,
  recordInboundCall,
  transitionCall,
} from './store';

function seeded() {
  return createFakeDb({
    conversations: [
      { id: 'conv-1', unread_count: 2, last_message_text: 'hello' },
    ],
    profiles: [{ user_id: 'user-1', full_name: 'Dewi' }],
  });
}

async function ring(db: ReturnType<typeof seeded>) {
  const call = await recordInboundCall(db.client, {
    accountId: 'acc-1',
    conversationId: 'conv-1',
    contactId: 'contact-1',
    waCallId: 'wacid.1',
    offerSdp: 'v=0 offer',
    at: '2026-12-13T03:00:00.000Z',
  });
  if (!call) throw new Error('not recorded');
  return call;
}

describe('callPreviewText', () => {
  it('describes each outcome', () => {
    expect(callPreviewText('inbound', 'missed')).toBe('Missed voice call');
    expect(callPreviewText('inbound', 'declined')).toBe('Declined voice call');
    expect(callPreviewText('outbound', 'rejected')).toBe(
      'Outgoing voice call, not answered'
    );
    expect(callPreviewText('inbound', 'ended')).toBe('Incoming voice call');
    expect(callPreviewText('outbound', 'ended')).toBe('Outgoing voice call');
  });
});

describe('recordInboundCall', () => {
  it('rings, adds the call to the chat and links the message', async () => {
    const db = seeded();
    const call = await ring(db);
    expect(call.status).toBe('ringing');
    const [message] = db.tables.messages;
    expect(message).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
      content_type: 'call',
      content_text: 'Incoming voice call',
      message_id: 'wacid.1',
      call_summary: {
        direction: 'inbound',
        status: 'ringing',
        handled_by_name: null,
      },
    });
    expect(call.message_id).toBe(message.id);
    expect(db.tables.conversations[0]).toMatchObject({
      last_message_text: 'Incoming voice call',
      last_message_at: '2026-12-13T03:00:00.000Z',
      // Ringing isn't unread; only a missed call is.
      unread_count: 2,
    });
  });

  it('ignores a retried webhook for the same call', async () => {
    const db = seeded();
    await ring(db);
    const again = await recordInboundCall(db.client, {
      accountId: 'acc-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      waCallId: 'wacid.1',
      offerSdp: 'v=0 offer',
      at: '2026-12-13T03:00:01.000Z',
    });
    expect(again).toBeNull();
    expect(db.tables.calls).toHaveLength(1);
    expect(db.tables.messages).toHaveLength(1);
  });
});

describe('transitionCall', () => {
  it('lets only one person claim a ringing call', async () => {
    const db = seeded();
    const call = await ring(db);
    const first = await transitionCall(db.client, call.id, ['ringing'], {
      status: 'connecting',
      handled_by: 'user-1',
    });
    const second = await transitionCall(db.client, call.id, ['ringing'], {
      status: 'connecting',
      handled_by: 'user-2',
    });
    expect(first?.handled_by).toBe('user-1');
    expect(second).toBeNull();
    expect(db.tables.calls[0].handled_by).toBe('user-1');
  });
});

describe('applyTerminate', () => {
  const terminate = {
    waCallId: 'wacid.1',
    status: 'COMPLETED',
    durationSeconds: null,
    startTime: null,
    endTime: 1_796_000_000,
    error: null,
  };

  it('marks a call nobody took as missed and unread', async () => {
    const db = seeded();
    await ring(db);
    const call = await applyTerminate(db.client, 'acc-1', terminate);
    expect(call?.status).toBe('missed');
    expect(db.tables.conversations[0]).toMatchObject({
      unread_count: 3,
      last_message_text: 'Missed voice call',
    });
    expect(db.tables.messages[0]).toMatchObject({
      content_text: 'Missed voice call',
      call_summary: { status: 'missed' },
    });
  });

  it('ends an answered call with its length and who took it', async () => {
    const db = seeded();
    const call = await ring(db);
    await transitionCall(db.client, call.id, ['ringing'], {
      status: 'active',
      handled_by: 'user-1',
      answered_at: '2026-12-13T03:00:05.000Z',
    });
    const ended = await applyTerminate(db.client, 'acc-1', {
      ...terminate,
      durationSeconds: 95,
    });
    expect(ended).toMatchObject({ status: 'ended', duration_seconds: 95 });
    expect(db.tables.messages[0].call_summary).toMatchObject({
      status: 'ended',
      duration_seconds: 95,
      handled_by_name: 'Dewi',
    });
    expect(db.tables.conversations[0].unread_count).toBe(2);
  });

  it('keeps a declined call declined', async () => {
    const db = seeded();
    const call = await ring(db);
    await transitionCall(db.client, call.id, ['ringing'], {
      status: 'declined',
      handled_by: 'user-1',
    });
    const after = await applyTerminate(db.client, 'acc-1', terminate);
    expect(after?.status).toBe('declined');
    expect(db.tables.conversations[0].unread_count).toBe(2);
  });

  it('ignores calls it does not know', async () => {
    const db = seeded();
    expect(await applyTerminate(db.client, 'acc-1', terminate)).toBeNull();
  });
});
