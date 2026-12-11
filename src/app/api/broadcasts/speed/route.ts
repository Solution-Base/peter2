import { NextResponse } from 'next/server';
import {
  getCurrentAccount, requireRole, toErrorResponse, type AccountContext,
} from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { DEFAULT_BROADCAST_SEND_MPS, getBroadcastSpeedLimit, MAX_BROADCAST_SEND_MPS } from '@/lib/whatsapp/broadcast-limits';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPhoneNumberThroughput } from '@/lib/whatsapp/meta-api';

async function loadSpeedLimit({ supabase, accountId }: AccountContext) {
  const { data: config, error } = await supabase.from('whatsapp_config')
    .select('phone_number_id, access_token, connection_type')
    .eq('account_id', accountId).maybeSingle();
  if (error) throw error;
  if (!config?.connection_type) return getBroadcastSpeedLimit(null);
  if (config.connection_type === 'coexistence') return getBroadcastSpeedLimit(null, true);

  let accessToken: string;
  try {
    accessToken = decrypt(config.access_token);
  } catch {
    return getBroadcastSpeedLimit(null);
  }
  const throughput = await getPhoneNumberThroughput({
    phoneNumberId: config.phone_number_id,
    accessToken,
  });
  return getBroadcastSpeedLimit(throughput?.level);
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const rate = checkRateLimit(`broadcast-speed:read:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!rate.success) return rateLimitResponse(rate);

    const [limit, { data, error }] = await Promise.all([
      loadSpeedLimit(ctx),
      ctx.supabase.from('accounts').select('broadcast_send_mps').eq('id', ctx.accountId).single(),
    ]);
    if (error) throw error;
    return NextResponse.json({ ...limit, sendMps: data.broadcast_send_mps ?? DEFAULT_BROADCAST_SEND_MPS }, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const rate = checkRateLimit(`broadcast-speed:write:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!rate.success) return rateLimitResponse(rate);

    const body: { sendMps?: unknown } | null = await request.json().catch(() => null);
    const sendMps = body?.sendMps;
    if (typeof sendMps !== 'number' || !Number.isInteger(sendMps) ||
      sendMps < 1 || sendMps > MAX_BROADCAST_SEND_MPS) {
      return NextResponse.json({ error: 'Invalid broadcast speed' }, { status: 400 });
    }

    const limit = await loadSpeedLimit(ctx);
    if (sendMps > limit.maxMps) {
      return NextResponse.json(limit, { status: 422 });
    }

    const { data, error } = await ctx.supabase.from('accounts')
      .update({ broadcast_send_mps: sendMps }).eq('id', ctx.accountId)
      .select('broadcast_send_mps').single();
    if (error) throw error;
    return NextResponse.json({ ...limit, sendMps: data.broadcast_send_mps });
  } catch (error) {
    return toErrorResponse(error);
  }
}
