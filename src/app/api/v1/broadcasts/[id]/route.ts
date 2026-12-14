// ============================================================
// GET /api/v1/broadcasts/{id} — broadcast status + counts
// (scope: broadcasts:send).
//
// Poll this after POST /api/v1/broadcasts to watch the fan-out
// progress. `status` moves 'sending' → 'sent'; the delivered/read
// counts continue to climb as Meta delivery webhooks arrive.
// Account-scoped: a foreign id → 404.
//
// PATCH /api/v1/broadcasts/{id} — { "scheduled_at": "<ISO time>" | null }
// moves a draft or scheduled broadcast to a new time, or with null takes
// it off the schedule (back to 'draft'). 409 conflict once it has started.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { rescheduleBroadcast, BroadcastError } from '@/lib/whatsapp/broadcast-core';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;

    const { data, error } = await ctx.supabase
      .from('broadcasts')
      .select(
        'id, name, template_name, template_language, status, scheduled_at, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count, created_at, updated_at'
      )
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (error) {
      console.error('[api/v1/broadcasts] read error:', error);
      return fail('internal', 'Failed to read broadcast', 500);
    }
    if (!data) return fail('not_found', 'Broadcast not found', 404);

    return ok(data);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { scheduled_at?: unknown } | null;
    if (!body || !('scheduled_at' in body)) {
      return fail('bad_request', "Body must be { \"scheduled_at\": \"<ISO time>\" | null }", 400);
    }
    const result = await rescheduleBroadcast(ctx.supabase, ctx.accountId, id, body.scheduled_at);
    return ok({ broadcast_id: id, ...result });
  } catch (err) {
    if (err instanceof BroadcastError) return fail(err.code, err.message, err.status);
    return toApiErrorResponse(err);
  }
}
