// ============================================================
// GET /api/v1/templates — the account's message templates
// (scope: broadcasts:send), so a caller can tell whether the
// template it means to send with exists and Meta has approved it.
//
// Query (optional): ?name=ticket_ready&language=id
//
// Response (200):
//   { "data": [{ "name", "language", "category", "status",
//                "rejection_reason", "body_text", "variables" }] }
// `variables` is how many {{N}} values the body takes.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const url = new URL(request.url);
    const name = url.searchParams.get('name');
    const language = url.searchParams.get('language');

    let query = ctx.supabase
      .from('message_templates')
      .select('name, language, category, status, rejection_reason, body_text')
      .eq('account_id', ctx.accountId)
      .order('name', { ascending: true })
      .limit(500);
    if (name) query = query.eq('name', name);
    if (language) query = query.eq('language', language);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/templates] read error:', error);
      return fail('internal', 'Failed to read templates', 500);
    }
    return ok(
      (data ?? []).map((t) => ({
        ...t,
        variables: extractVariableIndices(t.body_text ?? '').length,
      }))
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
