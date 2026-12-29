import type { SupabaseClient } from '@supabase/supabase-js';
import type { Broadcast, MessageTemplate, TemplateReview } from '@/types';
import { decrypt } from '@/lib/whatsapp/encryption';
import { META_API_BASE } from '@/lib/whatsapp/meta-api';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import {
  templateCategory,
  templateDryRun,
} from '@/lib/whatsapp/template-submission';

export type ReviewedBroadcast = Pick<
  Broadcast,
  | 'id'
  | 'status'
  | 'scheduled_at'
  | 'template_id'
  | 'template_category'
  | 'template_review'
  | 'reviewed_category'
  | 'template_review_error'
  | 'template_checked_at'
>;
export const reviewColumns =
  'id,status,scheduled_at,template_id,template_category,template_review,reviewed_category,template_review_error,template_checked_at' as const;
type Category = MessageTemplate['category'];
type Decision = {
  review: TemplateReview;
  category: Category | null;
  reason: string | null;
};

export function decideTemplateReview(
  status: string,
  category: Category | null,
  expected: Category,
  reason?: string | null
): Decision {
  if (
    [
      'REJECTED',
      'DISABLED',
      'PAUSED',
      'DELETED',
      'PENDING_DELETION',
      'DRAFT',
    ].includes(status)
  ) {
    return {
      review: 'blocked',
      category,
      reason: reason || `Template status: ${status}.`,
    };
  }
  if (category && category !== expected)
    return { review: 'category_changed', category, reason: null };
  return {
    review: status === 'APPROVED' && category ? 'ready' : 'pending',
    category,
    reason: null,
  };
}

async function readDecision(
  db: SupabaseClient,
  accountId: string,
  row: ReviewedBroadcast
): Promise<Decision> {
  if (!row.template_id || !row.template_category)
    return {
      review: 'blocked',
      category: null,
      reason:
        row.template_review_error ||
        'This template is unavailable. Edit a replacement before sending.',
    };
  const { data: template, error } = await db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', row.template_id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!template)
    return {
      review: 'blocked',
      category: null,
      reason: 'This template is unavailable.',
    };
  const expected = row.template_category!;
  if (
    template.status === 'DELETED' ||
    (!template.meta_template_id && template.status === 'DRAFT')
  ) {
    return decideTemplateReview(
      template.status,
      template.category,
      expected,
      template.submission_error
    );
  }
  if (
    templateDryRun() &&
    String(template.meta_template_id).startsWith('dry-run-')
  ) {
    return decideTemplateReview(
      template.status,
      template.category,
      expected,
      template.rejection_reason
    );
  }
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('access_token,waba_id')
    .eq('account_id', accountId)
    .single();
  if (configError || !config)
    throw new Error(
      'Unable to verify the template with the connected WhatsApp account.'
    );
  const id = template.meta_template_id;
  const url = id
    ? new URL(`${META_API_BASE}/${encodeURIComponent(id)}`)
    : new URL(
        `${META_API_BASE}/${encodeURIComponent(config.waba_id)}/message_templates`
      );
  url.searchParams.set(
    'fields',
    'id,name,language,status,category,rejected_reason'
  );
  if (!id) url.searchParams.set('name', template.name);
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${decrypt(config.access_token)}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  });
  const result = await res.json();
  if (!res.ok) {
    if (res.status === 404 || result.error?.error_subcode === 33)
      return {
        review: 'blocked',
        category: null,
        reason: 'This template is no longer accessible on Meta.',
      };
    throw new Error(
      result.error?.message || 'Meta could not verify the template.'
    );
  }
  const live = id
    ? result
    : result.data?.find(
        (item: { name: string; language: string }) =>
          item.name === template.name && item.language === template.language
      );
  if (!live) {
    if (
      !id &&
      (!template.last_submitted_at ||
        Date.now() - Date.parse(template.last_submitted_at) > 120_000)
    )
      return {
        review: 'blocked',
        category: null,
        reason:
          'Meta has no record of this submission. Edit and submit it again.',
      };
    return { review: 'pending', category: null, reason: null };
  }
  if (
    live.name !== template.name ||
    live.language !== template.language ||
    (id && String(live.id) !== id)
  )
    throw new Error(
      'The template returned by Meta does not match this broadcast.'
    );
  const status = normalizeStatus(live.status);
  return decideTemplateReview(
    status,
    templateCategory(live.category),
    expected,
    live.rejected_reason && live.rejected_reason !== 'NONE'
      ? live.rejected_reason
      : template.rejection_reason
  );
}

/** Compare the live category with this broadcast's consent, even when the approval webhook arrived first. */
export async function verifyBroadcastTemplate(
  db: SupabaseClient,
  accountId: string,
  row: ReviewedBroadcast
) {
  let decision: Decision;
  try {
    decision = await readDecision(db, accountId, row);
  } catch (error) {
    decision = {
      review:
        row.template_review === 'category_changed'
          ? 'category_changed'
          : 'pending',
      category: row.reviewed_category ?? null,
      reason:
        error instanceof Error
          ? error.message
          : 'Unable to verify the template.',
    };
  }
  const checked = new Date(
    Math.max(Date.now(), (Date.parse(row.template_checked_at ?? '') || 0) + 1)
  ).toISOString();
  let query = db
    .from('broadcasts')
    .update({
      ...(row.status === 'scheduled' && decision.review !== 'ready'
        ? { status: 'awaiting_template' }
        : {}),
      template_review: decision.review,
      reviewed_category: decision.category,
      template_review_error: decision.reason,
      template_checked_at: checked,
    })
    .eq('id', row.id)
    .eq('account_id', accountId)
    .eq('status', row.status);
  query = row.template_category
    ? query.eq('template_category', row.template_category)
    : query.is('template_category', null);
  query = row.template_id
    ? query.eq('template_id', row.template_id)
    : query.is('template_id', null);
  query = row.template_checked_at
    ? query.eq('template_checked_at', row.template_checked_at)
    : query.is('template_checked_at', null);
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw new Error(error.message);
  return { ...decision, checked, saved: Boolean(data) };
}
