// ============================================================
// POST /api/v1/broadcasts/handoffs (scope: broadcasts:send)
//
// Prepare a broadcast for a person to check and send in the wizard.
// Nothing is sent or saved as a broadcast: open
//   /broadcasts/new?handoff={id}
// within 7 days and the wizard starts filled in.
//
// Body: {
//   "name": "Christmas 2026 news",
//   "source": "Ekklesia: Christmas 2026",
//   "template": { "name", "language", "category": "Utility" | "Marketing",
//                 "body_text", "header_type"?, "header_media_url"?,
//                 "footer_text"?, "buttons"?, "sample_values"? },
//   "header_media_url"?: "https://…/poster.png",
//   "recipients"?: [{ "to": "+6281234567890", "name": "Ana",
//                     "values": { "Name": "Ana", "Ticket": "abc" } }],
//   "variables": { "1": { "type": "column", "value": "Name" },
//                  "2": { "type": "static", "value": "Christmas 2026" },
//                  "button:0": { "type": "column", "value": "Ticket" } }
// }
// A template with the same name and language already in the account is
// used as it is; otherwise this one opens as a new template to send for
// Meta's review with the broadcast.
//
// Response (201): { "data": { "id", "expires_at" } }
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { readHandoff } from '@/lib/broadcasts/handoff';

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }
    let payload;
    try {
      payload = readHandoff(body);
    } catch (error) {
      return fail('bad_request', error instanceof Error ? error.message : 'Invalid hand-off', 400);
    }

    await ctx.supabase
      .from('broadcast_handoffs')
      .delete()
      .eq('account_id', ctx.accountId)
      .lt('expires_at', new Date().toISOString());
    const { data, error } = await ctx.supabase
      .from('broadcast_handoffs')
      .insert({ account_id: ctx.accountId, payload })
      .select('id, expires_at')
      .single();
    if (error || !data) {
      console.error('[api/v1/broadcasts/handoffs] insert error:', error);
      return fail('internal', 'Failed to save the hand-off', 500);
    }
    return ok({ id: data.id, expires_at: data.expires_at }, 201);
  } catch (error) {
    return toApiErrorResponse(error);
  }
}
