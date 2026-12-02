import type { SupabaseClient } from '@supabase/supabase-js';
import {
  BroadcastError,
  planBroadcastStart,
  deliverBroadcast,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import {
  reviewColumns,
  verifyBroadcastTemplate,
  type ReviewedBroadcast,
} from './template-review';
import { maxLateMs } from './max-late';

type Row = ReviewedBroadcast & { account_id: string };

export async function processTemplateReview(db: SupabaseClient, row: Row) {
  const schedule = row.scheduled_at ? Date.parse(row.scheduled_at) : null;
  const now = Date.now();
  const automatic =
    row.status === 'awaiting_template' || row.status === 'scheduled';
  if (
    automatic &&
    (schedule === null || (schedule <= now && schedule >= now - maxLateMs()))
  ) {
    try {
      const plan = await planBroadcastStart(
        db,
        row.account_id,
        row.id,
        [row.status as 'scheduled' | 'awaiting_template'],
        new Date(now).toISOString()
      );
      if (plan.planned.length) await deliverBroadcast(db, plan);
      else await finalizeBroadcastStatus(db, row.id, 0);
    } catch (error) {
      if (!(
        error instanceof BroadcastError &&
        ['template_review', 'conflict'].includes(error.code)
      ))
        throw error;
    }
    return;
  }
  const review = await verifyBroadcastTemplate(db, row.account_id, row);
  if (
    !review.saved ||
    review.review !== 'ready' ||
    row.status !== 'awaiting_template' ||
    !row.scheduled_at
  )
    return;
  const { error } = await db
    .from('broadcasts')
    .update({ status: schedule! > now ? 'scheduled' : 'draft' })
    .eq('id', row.id)
    .eq('account_id', row.account_id)
    .eq('status', row.status)
    .eq('scheduled_at', row.scheduled_at)
    .eq('template_checked_at', review.checked);
  if (error) throw new Error(error.message);
}

export async function processWaitingTemplates(
  db: SupabaseClient,
  templateId?: string
) {
  let lastId: string | undefined;
  do {
    let query = db.from('broadcasts').select(`account_id,${reviewColumns}`);
    if (templateId) {
      query = query
        .eq('template_id', templateId)
        .in('status', ['awaiting_template', 'scheduled', 'sending'])
        .order('id');
      if (lastId) query = query.gt('id', lastId);
    } else {
      query = query
        .eq('status', 'awaiting_template')
        .order('template_checked_at', { ascending: true, nullsFirst: true })
        .order('id');
    }
    const { data, error } = await query.limit(20);
    if (error) throw new Error(error.message);
    const results = await Promise.allSettled(
      (data ?? []).map((row) => processTemplateReview(db, row))
    );
    for (const result of results)
      if (result.status === 'rejected')
        console.error('[broadcast template review]', result.reason);
    if (!templateId || !data || data.length < 20) return;
    lastId = data[data.length - 1].id;
  } while (lastId);
}

export async function processReviewById(
  db: SupabaseClient,
  accountId: string,
  id: string
) {
  const { data, error } = await db
    .from('broadcasts')
    .select(`account_id,${reviewColumns}`)
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data) await processTemplateReview(db, data);
}
