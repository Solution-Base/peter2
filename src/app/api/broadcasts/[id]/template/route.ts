import { after, NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { submitCatalogDraft } from '@/lib/whatsapp/template-submission';
import {
  reviewColumns,
  verifyBroadcastTemplate,
} from '@/lib/broadcasts/template-review';
import { processReviewById } from '@/lib/broadcasts/process-template-review';
import { broadcastDraftPayload } from '@/lib/broadcasts/template-draft';
import { fetchAllRows } from '@/lib/supabase/batching';
import {
  bodyPlaceholderKeys,
  buttonVariables,
  HEADER_VARIABLE_KEY,
  fetchCustomValueIndex,
  resolveVariables,
  resolveHeaderVariable,
  resolveButtonVariables,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import { isHeaderMediaKind } from '@/lib/media-specs';
import {
  headerMediaError,
  type HeaderMedia,
} from '@/lib/broadcasts/header-media';
import type { Contact } from '@/types';
import type { TemplatePayload } from '@/lib/whatsapp/template-validators';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

// Immediate approvals run the same delivery loop as the start and webhook
// routes, inside the `after()` below, so the same limit applies.
//
// MUST equal ROUTE_MAX_DURATION_SECONDS in lib/whatsapp/broadcast-limits
// (literal required — see the note there). Enforced by
// broadcast-limits.test.ts.
export const maxDuration = 300;

type RequestBody =
  | { action: 'activate'; total?: number; scheduledAt?: string }
  | { action: 'confirm'; templateId: string; category: string }
  | {
      action: 'replace';
      previousId: string | null;
      draftId: string;
      draft: TemplatePayload;
      variables: Record<string, VariableMapping>;
      headerMedia: HeaderMedia;
    };
const fail = (error: string, status = 409) =>
  NextResponse.json({ error }, { status });

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestStartedAt = Date.now();
  try {
    const body = (await request.json().catch(() => null)) as RequestBody | null;
    if (!body || !['activate', 'confirm', 'replace'].includes(body.action))
      return fail('Unknown review action.', 400);
    const {
      supabase: db,
      accountId,
      userId,
      role,
    } = await requireRole(body.action === 'replace' ? 'admin' : 'agent');
    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const { data: row, error } = await db
      .from('broadcasts')
      .select(`${reviewColumns},total_recipients,template_variables`)
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!row || (!row.template_category && !row.template_review))
      return fail('Broadcast not found.', 404);
    let submitId: string | null = null;

    if (body.action === 'activate') {
      if (row.status !== 'draft' && row.status !== 'scheduled')
        return fail('This broadcast has already been started.');
      if (
        body.scheduledAt &&
        (!Number.isFinite(Date.parse(body.scheduledAt)) ||
          Date.parse(body.scheduledAt) <= Date.now())
      )
        return fail('Choose a future schedule time.', 400);
      const total = body.total ?? row.total_recipients;
      const { count, error: countError } = await db
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', id);
      if (countError) throw new Error(countError.message);
      if (!total || total !== count)
        return fail('The broadcast has not finished saving its recipients.');
      if (row.template_id) {
        const { data: template, error: templateError } = await db
          .from('message_templates')
          .select('status,meta_template_id')
          .eq('account_id', accountId)
          .eq('id', row.template_id)
          .maybeSingle();
        if (templateError) throw new Error(templateError.message);
        if (template?.status === 'DRAFT' && !template.meta_template_id) {
          if (!hasMinRole(role, 'admin'))
            return fail('An administrator must submit this template.', 403);
          submitId = row.template_id;
        }
      }
      const { data: claimed, error: claimError } = await db
        .from('broadcasts')
        .update({
          status: 'awaiting_template',
          scheduled_at: body.scheduledAt ?? null,
          total_recipients: total,
          template_checked_at: null,
        })
        .eq('id', id)
        .eq('account_id', accountId)
        .eq('status', row.status)
        .select('id')
        .maybeSingle();
      if (claimError) throw new Error(claimError.message);
      if (!claimed)
        return fail('Another action already changed this broadcast.');
    } else if (body.action === 'confirm') {
      if (
        row.template_id !== body.templateId ||
        row.template_review !== 'category_changed' ||
        row.reviewed_category !== body.category
      )
        return fail(
          'The template changed. Refresh the broadcast to review it again.'
        );
      const fresh = await verifyBroadcastTemplate(db, accountId, row);
      if (
        !fresh.saved ||
        fresh.review !== 'category_changed' ||
        fresh.category !== body.category ||
        fresh.reason
      )
        return fail(
          'The current category could not be confirmed. Review the latest template details.'
        );
      const { data, error: confirmError } = await db
        .from('broadcasts')
        .update({
          template_category: fresh.category,
          template_review: 'pending',
          template_review_error: null,
        })
        .eq('id', id)
        .eq('account_id', accountId)
        .eq('template_id', body.templateId)
        .eq('template_category', row.template_category)
        .eq('template_checked_at', fresh.checked)
        .select('id')
        .maybeSingle();
      if (confirmError) throw new Error(confirmError.message);
      if (!data)
        return fail('The template changed. Review the latest category.');
    } else {
      if (
        row.template_id !== body.previousId ||
        !['category_changed', 'blocked'].includes(row.template_review ?? '') ||
        row.status === 'sending'
      )
        return fail('The broadcast changed. Reopen the editor.');
      const { draft, variables, headerMedia } = body;
      if (
        !draft ||
        !variables ||
        !headerMedia ||
        typeof headerMedia.mediaId !== 'string' ||
        typeof headerMedia.url !== 'string'
      )
        return fail('Template and personalization are required.', 400);
      const keys = [
        ...bodyPlaceholderKeys(draft.body_text),
        ...buttonVariables(draft).map((b) => b.key),
      ];
      if (
        draft.header_type === 'text' &&
        bodyPlaceholderKeys(draft.header_content).length
      )
        keys.push(HEADER_VARIABLE_KEY);
      if (
        Object.keys(variables).length !== keys.length ||
        keys.some(
          (key) =>
            !variables[key]?.value?.trim() ||
            !['static', 'field', 'custom_field', 'column'].includes(variables[key].type)
        ) ||
        (isHeaderMediaKind(draft.header_type) && headerMediaError(headerMedia))
      )
        return fail(
          'Complete the personalization and header media for the edited template.',
          400
        );
      const original = (row.template_variables ?? {}) as Record<
        string,
        VariableMapping
      >;
      const remap =
        Object.keys(original).length !== keys.length ||
        keys.some(
          (k) =>
            original[k]?.type !== variables[k].type ||
            original[k]?.value !== variables[k].value
        );
      let recipients = null;
      // A list's columns are not kept after saving, so its values can't be read again.
      if (
        remap &&
        [...Object.values(original), ...Object.values(variables)].some(
          (mapping) => mapping?.type === 'column'
        )
      )
        return fail(
          'Values from an uploaded list cannot be changed on a saved broadcast. Create a new broadcast instead.',
          400
        );
      if (remap) {
        const { rows, error: readError } = await fetchAllRows<{
          id: string;
          contact: Contact | null;
        }>((from, to) =>
          db
            .from('broadcast_recipients')
            .select('id,contact:contacts(*)')
            .eq('broadcast_id', id)
            .in('status', ['pending', 'failed'])
            .order('id')
            .range(from, to)
            .returns<{ id: string; contact: Contact | null }[]>()
        );
        if (readError) throw new Error(readError.message);
        const values = await fetchCustomValueIndex(
          db,
          rows.flatMap((r) => (r.contact ? [r.contact.id] : []))
        );
        recipients = rows.map(({ id, contact }) => {
          const custom = contact ? values.get(contact.id) : undefined;
          return {
            id,
            params: contact ? resolveVariables(variables, contact, custom) : [],
            header: contact
              ? (resolveHeaderVariable(variables, contact, custom) ?? null)
              : null,
            buttons: contact
              ? resolveButtonVariables(variables, contact, custom)
              : {},
          };
        });
      }
      let replacement: TemplatePayload;
      try {
        replacement = broadcastDraftPayload(draft);
      } catch (error) {
        return fail(
          error instanceof Error
            ? error.message
            : 'Unable to save the edited template.',
          400
        );
      }
      const { error: replaceError } = await db.rpc(
        'replace_broadcast_template',
        {
          p_id: id,
          p_account: accountId,
          p_previous: row.template_id,
          p_review: row.template_review,
          p_template: body.draftId,
          p_draft: replacement,
          p_variables: variables,
          p_url: headerMedia.url || null,
          p_media_id: headerMedia.mediaId || null,
          p_recipients: recipients,
        }
      );
      if (replaceError)
        return fail(
          replaceError.code === '23505'
            ? 'This template name and language already exist. Choose a different name.'
            : replaceError.message
        );
      submitId = body.draftId;
    }
    if (submitId) await submitCatalogDraft(db, accountId, submitId);
    after(() => processReviewById(supabaseAdmin(), accountId, id, { requestStartedAt }));
    return NextResponse.json({ id }, { status: 202 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
