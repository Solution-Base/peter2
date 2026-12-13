import type { SupabaseClient } from '@supabase/supabase-js';

import { sessionWindow } from '@/lib/inbox/session-window';

export interface CallTarget {
  conversationId: string;
  contactId: string;
  phone: string;
  /** The 24-hour window, which a free-form call request needs. */
  windowOpen: boolean;
}

/** The customer behind a chat in this account, for calling them. */
export async function loadCallTarget(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<CallTarget | null> {
  const { data: conversation, error } = await db
    .from('conversations')
    .select('id, contact_id, contacts(phone)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the chat: ${error.message}`);
  const contact = conversation?.contacts as
    { phone?: string } | { phone?: string }[] | null;
  const phone = Array.isArray(contact) ? contact[0]?.phone : contact?.phone;
  if (!conversation || !conversation.contact_id || !phone) return null;

  const { data: lastInbound } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return {
    conversationId,
    contactId: conversation.contact_id as string,
    phone,
    windowOpen: !sessionWindow(lastInbound?.created_at as string | undefined)
      .expired,
  };
}
