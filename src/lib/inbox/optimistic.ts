import type { Message } from '@/types';

/**
 * Id for a message shown before the server has saved it. Unique even
 * when several are sent within the same millisecond.
 */
export function tempMessageId(): string {
  return `temp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isTempMessage(message: Pick<Message, 'id'>): boolean {
  return message.id.startsWith('temp-');
}

/**
 * Puts a message that the database just saved into the open chat.
 *
 * Our own sends show first as a temporary bubble. The saved row takes
 * the place of the bubble it belongs to, matched on what was sent, and
 * every other bubble stays where it is: a message still being sent, or
 * one that failed, must not disappear because some other message came
 * in, as it did when every temporary bubble was dropped on any insert.
 */
export function mergeInsertedMessage(
  messages: Message[],
  inserted: Message
): Message[] {
  if (messages.some((m) => m.id === inserted.id)) return messages;
  if (inserted.sender_type !== 'agent') return [...messages, inserted];

  const sameKind = (m: Message) =>
    isTempMessage(m) &&
    m.sender_type === 'agent' &&
    m.content_type === inserted.content_type;
  const sameText = (m: Message) =>
    (m.content_text ?? '') === (inserted.content_text ?? '');
  // A bubble still sending comes first, so a retyped message that failed
  // earlier keeps its own failed bubble.
  let index = messages.findIndex(
    (m) => sameKind(m) && sameText(m) && m.status === 'sending'
  );
  if (index < 0) index = messages.findIndex((m) => sameKind(m) && sameText(m));
  // The server can store the text a little differently (a trimmed
  // caption, a filled-in template), so fall back to the oldest bubble of
  // the same kind that is still sending.
  if (index < 0) {
    index = messages.findIndex((m) => sameKind(m) && m.status === 'sending');
  }
  if (index < 0) return [...messages, inserted];

  const next = messages.slice();
  next[index] = inserted;
  return next;
}
