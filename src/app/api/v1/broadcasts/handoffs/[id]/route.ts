// ============================================================
// GET /api/v1/broadcasts/handoffs/{id} (scope: broadcasts:send)
//
// What became of a prepared broadcast (POST /api/v1/broadcasts/handoffs):
// the broadcast someone saved from it in the wizard, newest first if more
// than one. This keeps answering after the hand-off itself expires.
//
// Response (200): { "data": { "handoff_id", "broadcast_id", "name",
//   "status", "scheduled_at", "started_at" } }
// `broadcast_id` and the rest are null while nobody has saved it yet.
// `started_at` is when it first began sending, null before.
// 404 once the hand-off expired unsaved, or for another account.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    if (!UUID.test(id)) return fail('not_found', 'Hand-off not found', 404);

    const { data: saved, error } = await ctx.supabase
      .from('broadcasts')
      .select('id, name, status, scheduled_at, first_started_at')
      .eq('account_id', ctx.accountId)
      .eq('handoff_id', id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error('[api/v1/broadcasts/handoffs] read error:', error);
      return fail('internal', 'Failed to read the hand-off', 500);
    }
    if (!saved) {
      const { data: waiting, error: handoffError } = await ctx.supabase
        .from('broadcast_handoffs')
        .select('id')
        .eq('account_id', ctx.accountId)
        .eq('id', id)
        .gt('expires_at', new Date().toISOString())
        .maybeSingle();
      if (handoffError) {
        console.error('[api/v1/broadcasts/handoffs] read error:', handoffError);
        return fail('internal', 'Failed to read the hand-off', 500);
      }
      if (!waiting) return fail('not_found', 'Hand-off not found', 404);
    }
    return ok({
      handoff_id: id,
      broadcast_id: saved?.id ?? null,
      name: saved?.name ?? null,
      status: saved?.status ?? null,
      scheduled_at: saved?.scheduled_at ?? null,
      started_at: saved?.first_started_at ?? null,
    });
  } catch (error) {
    return toApiErrorResponse(error);
  }
}
