import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';
import { normalizePhoneButtons } from '@/lib/whatsapp/international-phone';

export function broadcastDraftPayload(draft: TemplatePayload) {
  const payload: TemplatePayload = {
    name: draft.name,
    language: draft.language,
    category: draft.category,
    body_text: draft.body_text,
    header_type: draft.header_type,
    header_content: draft.header_content,
    header_media_url: draft.header_media_url,
    footer_text: draft.footer_text,
    sample_values: draft.sample_values,
    buttons: draft.buttons ? normalizePhoneButtons(draft.buttons) : undefined,
  };
  if (!['Marketing', 'Utility'].includes(payload.category))
    throw new Error('Choose a marketing or utility category.');
  validateTemplatePayload(payload);
  return payload;
}

/**
 * The template the wizard holds for a draft written for one broadcast.
 * An edit keeps the draft's id so the wizard can tell it is the same
 * template; a new draft gets a new one.
 */
export function broadcastDraftTemplate(
  payload: TemplatePayload,
  {
    existing,
    userId,
    now = new Date(),
  }: { existing?: MessageTemplate | null; userId: string; now?: Date }
): MessageTemplate {
  return {
    ...payload,
    id: existing?.id ?? crypto.randomUUID(),
    user_id: userId,
    status: 'DRAFT',
    created_at: existing?.created_at ?? now.toISOString(),
  };
}

export async function saveBroadcastTemplateDraft(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  id: string,
  draft: TemplatePayload
) {
  const payload = broadcastDraftPayload(draft);
  const { data, error } = await db
    .from('message_templates')
    .insert({
      ...payload,
      id,
      account_id: accountId,
      user_id: userId,
      status: 'DRAFT',
    })
    .select('*')
    .single();
  if (!error) return data as MessageTemplate;
  if (error.code === '23505') {
    const { data: existing } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle();
    if (
      existing &&
      existing.user_id === userId &&
      existing.name === draft.name &&
      existing.language === draft.language &&
      existing.status === 'DRAFT'
    )
      return existing as MessageTemplate;
    throw new Error(
      'A template with this name and language already exists. Choose a different name.'
    );
  }
  throw new Error(error.message);
}
