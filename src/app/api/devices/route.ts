import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/automations/admin-client';

/**
 * The mobile app's push registration: where to ring this phone for
 * WhatsApp calls, and whether to. One row per phone, keyed by its push
 * token; a phone that signs in as someone else moves to them.
 */

// Android only: ringing an iPhone needs Apple's VoIP push, which needs
// a paid Apple Developer account.
const KINDS = { android: 'fcm' } as const;
type Platform = keyof typeof KINDS;

function isPlatform(value: unknown): value is Platform {
  return value === 'android';
}

function validToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 20 &&
    value.length <= 4096 &&
    /^[\w:.-]+$/.test(value)
  );
}

async function signedIn(bucket: string) {
  const ctx = await getCurrentAccount();
  const rate = checkRateLimit(
    `devices:${bucket}:${ctx.userId}`,
    RATE_LIMITS.adminAction
  );
  return { ctx, limited: rate.success ? null : rateLimitResponse(rate) };
}

/** Whether this phone is registered and rings for calls. */
export async function GET(request: Request) {
  try {
    const { ctx, limited } = await signedIn('read');
    if (limited) return limited;
    const token = new URL(request.url).searchParams.get('token');
    if (!validToken(token))
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    const { data, error } = await supabaseAdmin()
      .from('push_devices')
      .select('ring_calls')
      .eq('token', token)
      .eq('user_id', ctx.userId)
      .maybeSingle();
    if (error) throw error;
    return NextResponse.json(
      { registered: !!data, ringCalls: data?.ring_calls ?? false },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** Registers this phone (or refreshes its token) for the signed-in person. */
export async function POST(request: Request) {
  try {
    const { ctx, limited } = await signedIn('write');
    if (limited) return limited;
    const body: {
      token?: unknown;
      platform?: unknown;
      ringCalls?: unknown;
      previousToken?: unknown;
    } | null = await request.json().catch(() => null);
    if (!validToken(body?.token) || !isPlatform(body?.platform)) {
      return NextResponse.json(
        { error: 'token and platform are required' },
        { status: 400 }
      );
    }
    if (body?.ringCalls !== undefined && typeof body.ringCalls !== 'boolean') {
      return NextResponse.json(
        { error: 'ringCalls must be true or false' },
        { status: 400 }
      );
    }
    const db = supabaseAdmin();
    // A refreshed token replaces the old one, keeping the phone's switch.
    let ringCalls = body?.ringCalls as boolean | undefined;
    if (validToken(body?.previousToken) && body.previousToken !== body.token) {
      const { data: previous } = await db
        .from('push_devices')
        .delete()
        .eq('token', body.previousToken)
        .eq('user_id', ctx.userId)
        .select('ring_calls')
        .maybeSingle();
      if (ringCalls === undefined && previous)
        ringCalls = previous.ring_calls as boolean;
    }
    const row: Record<string, unknown> = {
      token: body!.token,
      platform: body!.platform,
      kind: KINDS[body!.platform as Platform],
      user_id: ctx.userId,
      account_id: ctx.accountId,
      updated_at: new Date().toISOString(),
    };
    if (ringCalls !== undefined) row.ring_calls = ringCalls;
    const { data, error } = await db
      .from('push_devices')
      .upsert(row, { onConflict: 'token' })
      .select('ring_calls')
      .single();
    if (error) throw error;
    return NextResponse.json({ registered: true, ringCalls: data.ring_calls });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/** Forgets this phone, on sign-out, so it stops ringing for this person. */
export async function DELETE(request: Request) {
  try {
    const { ctx, limited } = await signedIn('write');
    if (limited) return limited;
    const token = new URL(request.url).searchParams.get('token');
    if (!validToken(token))
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    const { error } = await supabaseAdmin()
      .from('push_devices')
      .delete()
      .eq('token', token)
      .eq('user_id', ctx.userId);
    if (error) throw error;
    return NextResponse.json({ registered: false });
  } catch (error) {
    return toErrorResponse(error);
  }
}
