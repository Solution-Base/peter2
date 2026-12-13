import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadPhoneConfig } from '@/lib/calls/config';
import { isTerminal, transitionCall, type CallRow } from '@/lib/calls/store';
import { sendCallAction } from '@/lib/whatsapp/calling-api';
import { createLogger } from '@/lib/log';

const log = createLogger('calls');

/** An SDP answer is a few kilobytes; anything far bigger isn't one. */
const MAX_SDP_LENGTH = 20_000;

type Action = 'answer' | 'accept' | 'decline' | 'end';
const ACTIONS: readonly Action[] = ['answer', 'accept', 'decline', 'end'];

function publicCall(call: CallRow) {
  return {
    id: call.id,
    status: call.status,
    direction: call.direction,
    handled_by: call.handled_by,
    answered_at: call.answered_at,
    ended_at: call.ended_at,
  };
}

function conflict(call: CallRow | null) {
  return NextResponse.json(
    { error: 'call_changed', call: call ? publicCall(call) : null },
    { status: 409 }
  );
}

function metaFailure(error: unknown) {
  return NextResponse.json(
    {
      error:
        error instanceof Error
          ? error.message
          : 'WhatsApp did not accept the call action.',
    },
    { status: 502 }
  );
}

/**
 * Answer, connect, decline or hang up a call.
 *
 * Answering is two steps because Meta wants it that way: `answer`
 * claims the call for this person and sends Meta our SDP answer
 * (pre-accept) so the audio path can be set up; `accept` follows once
 * the caller's device has connected, so neither side hears silence or
 * loses the first words.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('replier');
    const rate = checkRateLimit(`calls:action:${ctx.userId}`, RATE_LIMITS.send);
    if (!rate.success) return rateLimitResponse(rate);

    const { id } = await context.params;
    const body: { action?: unknown; sdp?: unknown } | null = await request
      .json()
      .catch(() => null);
    const action = body?.action as Action;
    if (!ACTIONS.includes(action)) {
      return NextResponse.json(
        { error: 'Unknown call action' },
        { status: 400 }
      );
    }

    const db = supabaseAdmin();
    const { data, error } = await db
      .from('calls')
      .select('*')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) throw error;
    const call = data as CallRow | null;
    if (!call)
      return NextResponse.json({ error: 'Call not found' }, { status: 404 });

    const config = await loadPhoneConfig(ctx.supabase, ctx.accountId);
    if (!config)
      return NextResponse.json(
        { error: 'Connect WhatsApp first.' },
        { status: 409 }
      );
    const meta = { ...config, callId: call.wa_call_id };

    switch (action) {
      case 'answer': {
        const sdp = body?.sdp;
        if (call.direction !== 'inbound') return conflict(call);
        if (
          typeof sdp !== 'string' ||
          !sdp.startsWith('v=0') ||
          sdp.length > MAX_SDP_LENGTH
        ) {
          return NextResponse.json(
            { error: 'Invalid SDP answer' },
            { status: 400 }
          );
        }
        const claimed = await transitionCall(db, call.id, ['ringing'], {
          status: 'connecting',
          handled_by: ctx.userId,
          answer_sdp: sdp,
        });
        if (!claimed) return conflict(call);
        try {
          await sendCallAction({ ...meta, action: 'pre_accept', sdp });
        } catch (metaError) {
          await transitionCall(db, call.id, ['connecting'], {
            status: 'failed',
            ended_at: new Date().toISOString(),
            error:
              metaError instanceof Error
                ? metaError.message
                : String(metaError),
          });
          return metaFailure(metaError);
        }
        return NextResponse.json({ call: publicCall(claimed) });
      }

      case 'accept': {
        if (
          call.status !== 'connecting' ||
          call.handled_by !== ctx.userId ||
          !call.answer_sdp
        ) {
          return conflict(call);
        }
        try {
          await sendCallAction({
            ...meta,
            action: 'accept',
            sdp: call.answer_sdp,
          });
        } catch (metaError) {
          await transitionCall(db, call.id, ['connecting'], {
            status: 'failed',
            ended_at: new Date().toISOString(),
            error:
              metaError instanceof Error
                ? metaError.message
                : String(metaError),
          });
          await sendCallAction({ ...meta, action: 'terminate' }).catch(
            () => undefined
          );
          return metaFailure(metaError);
        }
        const active = await transitionCall(db, call.id, ['connecting'], {
          status: 'active',
          answered_at: new Date().toISOString(),
        });
        // Meta's terminate webhook can land first when the caller hangs
        // up at once; the call is then already settled.
        return active
          ? NextResponse.json({ call: publicCall(active) })
          : conflict(call);
      }

      case 'decline': {
        if (call.direction !== 'inbound') return conflict(call);
        const declined = await transitionCall(db, call.id, ['ringing'], {
          status: 'declined',
          handled_by: ctx.userId,
          ended_at: new Date().toISOString(),
        });
        if (!declined) return conflict(call);
        try {
          await sendCallAction({ ...meta, action: 'reject' });
        } catch (metaError) {
          // The caller keeps hearing it ring until Meta times out.
          log.warn('reject failed', {
            call: call.id,
            error: String(metaError),
          });
        }
        return NextResponse.json({ call: publicCall(declined) });
      }

      case 'end': {
        if (isTerminal(call.status))
          return NextResponse.json({ call: publicCall(call) });
        const mine = call.handled_by === ctx.userId;
        if (!mine && !hasMinRole(ctx.role, 'agent')) {
          return NextResponse.json(
            { error: 'Only the person on the call can end it.' },
            { status: 403 }
          );
        }
        if (call.status === 'ringing' && call.direction === 'inbound')
          return conflict(call);
        try {
          await sendCallAction({ ...meta, action: 'terminate' });
        } catch (metaError) {
          // Meta refuses to end a call it already ended; the terminate
          // webhook settles it either way.
          log.warn('terminate failed', {
            call: call.id,
            error: String(metaError),
          });
        }
        const status =
          call.status === 'active'
            ? 'ended'
            : call.direction === 'outbound'
              ? 'unanswered'
              : 'failed';
        const ended = await transitionCall(db, call.id, [call.status], {
          status,
          ended_at: new Date().toISOString(),
        });
        return NextResponse.json({ call: publicCall(ended ?? call) });
      }
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
