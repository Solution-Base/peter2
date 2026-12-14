// ============================================================
// POST /api/v1/connect/token — swap a /connect code for an API key.
// No API key needed: the single-use code and its PKCE verifier are
// the proof. Called by the other app's server, never a browser.
//
// Body: { "code", "code_verifier", "redirect_uri" }
// Response (200):
//   { "data": { "api_key", "scopes", "account": { "id", "name" } } }
// 400 invalid_grant — wrong, used or expired code, or wrong verifier.
// ============================================================

import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { ConnectError, redeemConnectCode } from '@/lib/api-keys/connect';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

function clientIp(request: Request): string {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

export async function POST(request: Request) {
  try {
    const limit = checkRateLimit(`connectToken:${clientIp(request)}`, RATE_LIMITS.invitationRedeem);
    if (!limit.success) return fail('rate_limited', 'Too many attempts. Try again shortly.', 429);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const result = await redeemConnectCode(supabaseAdmin(), {
      code: body?.code,
      codeVerifier: body?.code_verifier,
      redirectUri: body?.redirect_uri,
    });
    return ok({ api_key: result.apiKey, scopes: result.scopes, account: result.account });
  } catch (err) {
    if (err instanceof ConnectError) return fail(err.code, err.message, err.status);
    return toApiErrorResponse(err);
  }
}
