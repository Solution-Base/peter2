import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';
import { decrypt } from './encryption';
import { submitMessageTemplate } from './meta-api';
import { buildMetaTemplatePayload } from './template-components';
import { ensureImageHeaderHandle } from './template-header-handle';
import { normalizePhoneButtons } from './international-phone';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from './template-validators';
import { normalizeStatus } from './template-status-normalize';

export function templateCategory(
  value: unknown
): MessageTemplate['category'] | null {
  const categories = ['Marketing', 'Utility', 'Authentication'] as const;
  return (
    categories.find(
      (category) => category.toUpperCase() === String(value).toUpperCase()
    ) ?? null
  );
}

export function templateDryRun() {
  return ['1', 'true'].includes(process.env.WHATSAPP_TEMPLATES_DRY_RUN ?? '');
}

export class TemplateSetupError extends Error {}

export function catalogFields(payload: TemplatePayload) {
  return {
    name: payload.name,
    category: payload.category,
    language: payload.language,
    body_text: payload.body_text,
    header_type: payload.header_type ?? null,
    header_content: payload.header_content ?? null,
    header_media_url: payload.header_media_url ?? null,
    header_handle: payload.header_handle ?? null,
    footer_text: payload.footer_text ?? null,
    buttons: payload.buttons ?? null,
    sample_values: payload.sample_values ?? null,
  };
}

export async function submitToMeta(
  db: SupabaseClient,
  accountId: string,
  payload: TemplatePayload
) {
  if (payload.category === 'Authentication')
    throw new Error('Create authentication templates in WhatsApp Manager.');
  if (payload.buttons) payload.buttons = normalizePhoneButtons(payload.buttons);
  validateTemplatePayload(payload);
  if (templateDryRun())
    return {
      id: `dry-run-${crypto.randomUUID()}`,
      status: 'PENDING',
      category: payload.category,
    };
  const { data: config, error } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (error || !config?.waba_id)
    throw new TemplateSetupError(
      'Connect your WhatsApp Business account in Settings first.'
    );
  const accessToken = decrypt(config.access_token);
  try {
    await ensureImageHeaderHandle(payload, accessToken, config.app_id);
  } catch (error) {
    throw new TemplateSetupError(
      error instanceof Error ? error.message : 'Header image upload failed.'
    );
  }
  return submitMessageTemplate({
    wabaId: config.waba_id,
    accessToken,
    payload: buildMetaTemplatePayload(payload),
  });
}

/** A catalog draft can be selected by two wizards. Only its first claimant submits to Meta. */
export async function submitCatalogDraft(
  db: SupabaseClient,
  accountId: string,
  id: string,
  changes?: TemplatePayload
) {
  const started = new Date().toISOString();
  const { data: draft, error } = await db
    .from('message_templates')
    .update({
      ...(changes && catalogFields(changes)),
      status: 'PENDING',
      last_submitted_at: started,
      submission_error: null,
      rejection_reason: null,
    })
    .eq('account_id', accountId)
    .eq('id', id)
    .eq('status', 'DRAFT')
    .is('meta_template_id', null)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!draft)
    return { error: 'This draft is already being submitted.', status: 409 };
  let result;
  try {
    result = await submitToMeta(db, accountId, draft);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Template submission failed.';
    const { error: saveError } = await db
      .from('message_templates')
      .update({ status: 'DRAFT', submission_error: message })
      .eq('account_id', accountId)
      .eq('id', id)
      .eq('last_submitted_at', started)
      .is('meta_template_id', null);
    if (saveError) throw new Error(saveError.message);
    return {
      error: message,
      status:
        err instanceof TemplateSetupError
          ? 400
          : /429/.test(message)
            ? 429
            : 502,
    };
  }
  const { data: row, error: saveError } = await db
    .from('message_templates')
    .update({
      meta_template_id: result.id,
      status: normalizeStatus(result.status),
      category: templateCategory(result.category) ?? draft.category,
      header_handle: draft.header_handle ?? null,
    })
    .eq('account_id', accountId)
    .eq('id', id)
    .eq('last_submitted_at', started)
    .is('meta_template_id', null)
    .select('*')
    .maybeSingle();
  if (saveError) throw new Error(saveError.message);
  if (!row)
    return {
      error: 'The template changed while saving the review result.',
      status: 409,
    };
  return { template: row };
}
