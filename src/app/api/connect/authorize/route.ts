// POST /api/connect/authorize — the /connect page's Allow button.
// Body: the query the other app sent to /connect. Admin+ only, since a
// connection hands out an API key. Answers { redirect_to } with a
// single-use code; see lib/api-keys/connect.ts.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ConnectError,
  createConnectCode,
  parseConnectRequest,
  returnUrl,
} from '@/lib/api-keys/connect';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = checkRateLimit(`admin:connect:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const req = parseConnectRequest(body ?? {});
    const code = await createConnectCode(ctx.supabase, ctx, req);
    return NextResponse.json({ redirect_to: returnUrl(req, { code }) });
  } catch (err) {
    if (err instanceof ConnectError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return toErrorResponse(err);
  }
}
