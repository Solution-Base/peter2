import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadPhoneConfig } from '@/lib/calls/config';
import {
  confirmOutboundCall,
  failOutboundCall,
  recordOutboundCall,
} from '@/lib/calls/store';
import { loadCallTarget } from '@/lib/calls/target';
import { startCall } from '@/lib/whatsapp/calling-api';

/** An SDP offer is a few kilobytes; anything far bigger isn't one. */
const MAX_SDP_LENGTH = 20_000;

/**
 * Calls the customer in a chat. The browser or app sends its SDP
 * offer; Meta's answer and the call's progress come back as webhooks
 * and reach the caller through the call row.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('replier');
    const rate = checkRateLimit(`calls:start:${ctx.userId}`, RATE_LIMITS.send);
    if (!rate.success) return rateLimitResponse(rate);

    const body: { conversationId?: unknown; sdp?: unknown } | null =
      await request.json().catch(() => null);
    const conversationId = body?.conversationId;
    const sdp = body?.sdp;
    if (typeof conversationId !== 'string' || !conversationId) {
      return NextResponse.json(
        { error: 'conversationId is required' },
        { status: 400 }
      );
    }
    if (
      typeof sdp !== 'string' ||
      !sdp.startsWith('v=0') ||
      sdp.length > MAX_SDP_LENGTH
    ) {
      return NextResponse.json({ error: 'Invalid SDP offer' }, { status: 400 });
    }

    const db = supabaseAdmin();
    const target = await loadCallTarget(db, ctx.accountId, conversationId);
    if (!target)
      return NextResponse.json({ error: 'Chat not found' }, { status: 404 });
    const config = await loadPhoneConfig(ctx.supabase, ctx.accountId);
    if (!config)
      return NextResponse.json(
        { error: 'Connect WhatsApp first.' },
        { status: 409 }
      );

    const pending = await recordOutboundCall(db, {
      accountId: ctx.accountId,
      conversationId,
      contactId: target.contactId,
      userId: ctx.userId,
      offerSdp: sdp,
    });
    let waCallId: string;
    try {
      ({ callId: waCallId } = await startCall({
        ...config,
        to: target.phone,
        sdp,
      }));
    } catch (metaError) {
      const message =
        metaError instanceof Error
          ? metaError.message
          : 'WhatsApp did not start the call.';
      await failOutboundCall(db, pending, message);
      return NextResponse.json({ error: message }, { status: 502 });
    }
    const call = await confirmOutboundCall(db, pending, waCallId);
    return NextResponse.json(
      { call: { id: call.id, status: call.status } },
      { status: 201 }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
