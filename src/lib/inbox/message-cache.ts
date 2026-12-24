// In-memory cache of each conversation's messages, so reopening a thread
// shows what we already have straight away while a fresh copy loads.
// Cleared on sign-out.

import type { Message, MessageReaction } from '@/types';
import { removeCachedMedia } from './media-cache';

const MAX_CONVERSATIONS = 40;

const cache = new Map<string, Message[]>();
// Reactions are kept beside the messages, so a reopened chat shows them
// together instead of the reactions turning up a moment later.
const reactionCache = new Map<string, MessageReaction[]>();

export function getCachedMessages(
  conversationId: string
): Message[] | undefined {
  const hit = cache.get(conversationId);
  if (hit) {
    // Re-insert so the most recently used sits at the back.
    cache.delete(conversationId);
    cache.set(conversationId, hit);
  }
  return hit;
}

export function setCachedMessages(conversationId: string, messages: Message[]) {
  cache.delete(conversationId);
  cache.set(conversationId, messages);
  if (cache.size > MAX_CONVERSATIONS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
      reactionCache.delete(oldest);
    }
  }
}

export function getCachedReactions(
  conversationId: string
): MessageReaction[] | undefined {
  return reactionCache.get(conversationId);
}

export function setCachedReactions(
  conversationId: string,
  reactions: MessageReaction[]
) {
  reactionCache.set(conversationId, reactions);
  // Never keep reactions for more chats than messages.
  if (reactionCache.size > MAX_CONVERSATIONS) {
    const oldest = reactionCache.keys().next().value;
    if (oldest !== undefined) reactionCache.delete(oldest);
  }
}

/** Keep a cached thread current when a message arrives for it. */
export function appendCachedMessage(conversationId: string, message: Message) {
  const existing = cache.get(conversationId);
  if (!existing || existing.some((m) => m.id === message.id)) return;
  cache.set(conversationId, [...existing, message]);
}

/** Keep a cached thread current when one of its messages changes. */
export function updateCachedMessage(conversationId: string, message: Message) {
  const existing = cache.get(conversationId);
  if (!existing) return;
  cache.set(
    conversationId,
    existing.map((m) => (m.id === message.id ? { ...m, ...message } : m))
  );
}

export function clearMessageCache() {
  cache.clear();
  reactionCache.clear();
}

export function removeCachedMessage(messageId: string) {
  for (const [id, messages] of cache) {
    const deleted = messages.find((message) => message.id === messageId);
    if (!deleted) continue;
    removeCachedMedia(deleted.media_url);
    cache.set(
      id,
      messages.filter((message) => message.id !== messageId)
    );
  }
}

export function removeCachedConversation(conversationId: string) {
  for (const message of cache.get(conversationId) ?? [])
    removeCachedMedia(message.media_url);
  cache.delete(conversationId);
  reactionCache.delete(conversationId);
}
