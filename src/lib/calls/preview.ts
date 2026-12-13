/**
 * The chat list shows a conversation's last_message_text as stored, and
 * for calls the server stores English (see callPreviewText). These are
 * the strings it can store, mapped to their Calls.preview.* key, so the
 * list can show them in the reader's language.
 */
/** What a customer's answer to a call request shows as, in English. */
export const CALL_PERMISSION_REPLY_TEXT = {
  accepted: 'Allowed WhatsApp calls',
  declined: "Didn't allow WhatsApp calls",
} as const;

const CALL_PREVIEW_KEYS: Record<string, string> = {
  [CALL_PERMISSION_REPLY_TEXT.accepted]: 'permissionAllowed',
  [CALL_PERMISSION_REPLY_TEXT.declined]: 'permissionDeclined',
  'Missed voice call': 'missed',
  'Declined voice call': 'declined',
  'Outgoing voice call, not answered': 'unanswered',
  'Incoming voice call': 'incoming',
  'Outgoing voice call': 'outgoing',
};

export function callPreviewKey(text: string | null | undefined): string | null {
  if (!text) return null;
  return CALL_PREVIEW_KEYS[text] ?? null;
}
