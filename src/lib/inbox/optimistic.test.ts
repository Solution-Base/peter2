import { describe, expect, it } from 'vitest';
import type { Message } from '@/types';
import {
  isTempMessage,
  mergeInsertedMessage,
  tempMessageId,
} from './optimistic';

function msg(partial: Partial<Message>): Message {
  return {
    id: 'm',
    conversation_id: 'c1',
    sender_type: 'agent',
    content_type: 'text',
    content_text: 'hi',
    status: 'sent',
    created_at: '2026-12-20T00:00:00Z',
    ...partial,
  } as Message;
}

describe('tempMessageId', () => {
  it('gives a different id for each call, even in the same millisecond', () => {
    const ids = new Set(Array.from({ length: 200 }, () => tempMessageId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(isTempMessage({ id })).toBe(true);
  });
});

describe('mergeInsertedMessage', () => {
  it('replaces the matching bubble and keeps the others in place', () => {
    const first = msg({ id: 'temp-1', content_text: 'one', status: 'sending' });
    const second = msg({
      id: 'temp-2',
      content_text: 'two',
      status: 'sending',
    });
    const saved = msg({ id: 'db-2', content_text: 'two' });
    expect(mergeInsertedMessage([first, second], saved)).toEqual([
      first,
      saved,
    ]);
  });

  it('keeps our bubbles when a customer message comes in', () => {
    const sending = msg({ id: 'temp-1', status: 'sending' });
    const failed = msg({ id: 'temp-2', content_text: 'x', status: 'failed' });
    const incoming = msg({ id: 'db-9', sender_type: 'customer' });
    expect(mergeInsertedMessage([sending, failed], incoming)).toEqual([
      sending,
      failed,
      incoming,
    ]);
  });

  it('prefers the bubble still sending over a failed one with the same text', () => {
    const failed = msg({ id: 'temp-1', status: 'failed' });
    const sending = msg({ id: 'temp-2', status: 'sending' });
    const saved = msg({ id: 'db-1' });
    expect(mergeInsertedMessage([failed, sending], saved)).toEqual([
      failed,
      saved,
    ]);
  });

  it('takes the oldest sending bubble of the same kind when the text differs', () => {
    const doc = msg({
      id: 'temp-1',
      content_type: 'document',
      content_text: 'Document',
      status: 'sending',
    });
    const text = msg({
      id: 'temp-2',
      content_text: 'later',
      status: 'sending',
    });
    const saved = msg({
      id: 'db-1',
      content_type: 'document',
      content_text: 'report.pdf',
    });
    expect(mergeInsertedMessage([doc, text], saved)).toEqual([saved, text]);
  });

  it('ignores a row it already has', () => {
    const saved = msg({ id: 'db-1', status: 'failed' });
    const list = [saved];
    expect(mergeInsertedMessage(list, { ...saved })).toBe(list);
  });

  it('appends a message sent from somewhere else', () => {
    const existing = msg({ id: 'db-1' });
    const other = msg({ id: 'db-2', content_type: 'template' });
    expect(mergeInsertedMessage([existing], other)).toEqual([existing, other]);
  });
});
