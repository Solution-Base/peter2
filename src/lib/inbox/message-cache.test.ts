import { beforeEach, describe, expect, it } from 'vitest';

import type { Message, MessageReaction } from '@/types';
import {
  appendCachedMessage,
  clearMessageCache,
  getCachedMessages,
  getCachedReactions,
  removeCachedConversation,
  setCachedMessages,
  setCachedReactions,
  updateCachedMessage,
} from './message-cache';

const msg = (id: string, text: string): Message =>
  ({ id, conversation_id: 'c1', content_text: text }) as Message;

beforeEach(() => clearMessageCache());

describe('message cache', () => {
  it('applies an edit to a cached message', () => {
    setCachedMessages('c1', [msg('m1', 'hello'), msg('m2', 'other')]);
    updateCachedMessage('c1', msg('m1', 'hello (edited)'));
    expect(getCachedMessages('c1')?.map((m) => m.content_text)).toEqual([
      'hello (edited)',
      'other',
    ]);
  });

  it('ignores updates and appends for threads that are not cached', () => {
    updateCachedMessage('c1', msg('m1', 'x'));
    appendCachedMessage('c1', msg('m1', 'x'));
    expect(getCachedMessages('c1')).toBeUndefined();
  });

  it('does not append the same message twice', () => {
    setCachedMessages('c1', [msg('m1', 'hi')]);
    appendCachedMessage('c1', msg('m1', 'hi'));
    expect(getCachedMessages('c1')).toHaveLength(1);
  });

  it('keeps reactions with their chat and drops them with it', () => {
    const reaction = {
      id: 'r1',
      message_id: 'm1',
      emoji: '👍',
    } as MessageReaction;
    setCachedMessages('c1', [msg('m1', 'hi')]);
    setCachedReactions('c1', [reaction]);
    expect(getCachedReactions('c1')).toEqual([reaction]);
    removeCachedConversation('c1');
    expect(getCachedReactions('c1')).toBeUndefined();
    setCachedReactions('c2', [reaction]);
    clearMessageCache();
    expect(getCachedReactions('c2')).toBeUndefined();
  });

  it('forgets the reactions of a chat that falls out of the cache', () => {
    setCachedReactions('c0', []);
    for (let i = 0; i <= 40; i++) setCachedMessages(`c${i}`, []);
    expect(getCachedMessages('c0')).toBeUndefined();
    expect(getCachedReactions('c0')).toBeUndefined();
  });
});
