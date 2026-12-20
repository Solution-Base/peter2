// ============================================================
// PATCH /api/broadcasts/{id}/speed — change one broadcast's send speed.
//
// Body: { "sendMps": 10 }
//
// Anyone who can send broadcasts may change it, up to the WhatsApp limit
// for the number. A send that is running picks the new speed up within a
// few seconds (deliverBroadcast reads it with its stop check); a retry or
// a scheduled start uses it from the start.
//
// Response (200): { "sendMps": 10, "maxMps": 80, "source": "meta" }
// Response (422): the limit, when the speed is above it.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { MAX_BROADCAST_SEND_MPS } from '@/lib/whatsapp/broadcast-limits';
import { isValidSendMps, loadSpeedLimit } from '@/lib/broadcasts/speed-limit';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('agent');
    const rate = checkRateLimit(`broadcast-speed:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!rate.success) return rateLimitResponse(rate);

    const { id } = await params;
    const body: { sendMps?: unknown } | null = await request.json().catch(() => null);
    const sendMps = body?.sendMps;
    if (!isValidSendMps(sendMps, MAX_BROADCAST_SEND_MPS)) {
      return NextResponse.json({ error: 'Invalid broadcast speed' }, { status: 400 });
    }

    const limit = await loadSpeedLimit(ctx);
    if (sendMps > limit.maxMps) {
      return NextResponse.json(limit, { status: 422 });
    }

    // RLS limits the update to this account's broadcasts.
    const { data, error } = await ctx.supabase.from('broadcasts')
      .update({ send_mps: sendMps })
      .eq('id', id).eq('account_id', ctx.accountId)
      .select('send_mps').maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 });
    return NextResponse.json({ ...limit, sendMps: data.send_mps });
  } catch (error) {
    return toErrorResponse(error);
  }
}
