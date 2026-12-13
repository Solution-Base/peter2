import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { loadPhoneConfig } from '@/lib/calls/config';
import { loadCallTarget } from '@/lib/calls/target';
import type { CallPermissionResponse } from '@/lib/whatsapp/calling';
import {
  getCallPermission,
  sendCallPermissionRequest,
} from '@/lib/whatsapp/calling-api';

/** Meta's limit on an interactive message's body. */
const MAX_BODY_LENGTH = 1_024;

async function context(conversationId: string | null) {
  const ctx = await requireRole('replier');
  if (!conversationId)
    return {
      ctx,
      error: NextResponse.json(
        { error: 'conversationId is required' },
        { status: 400 }
      ),
    };
  const db = supabaseAdmin();
  const target = await loadCallTarget(db, ctx.accountId, conversationId);
  if (!target)
    return {
      ctx,
      error: NextResponse.json({ error: 'Chat not found' }, { status: 404 }),
    };
  const config = await loadPhoneConfig(ctx.supabase, ctx.accountId);
  if (!config)
    return {
      ctx,
      error: NextResponse.json(
        { error: 'Connect WhatsApp first.' },
        { status: 409 }
      ),
    };
  return { ctx, db, target, config, error: null };
}

/** Whether the customer in a chat can be called now, or asked first. */
export async function GET(request: Request) {
  try {
    const conversationId = new URL(request.url).searchParams.get(
      'conversationId'
    );
    const loaded = await context(conversationId);
    if (loaded.error) return loaded.error;
    const rate = checkRateLimit(
      `calls:permission:${loaded.ctx.userId}`,
      RATE_LIMITS.adminAction
    );
    if (!rate.success) return rateLimitResponse(rate);
    let permission;
    try {
      permission = await getCallPermission({
        ...loaded.config,
        userWaId: loaded.target.phone,
      });
    } catch (metaError) {
      return NextResponse.json(
        {
          error:
            metaError instanceof Error
              ? metaError.message
              : 'Could not check call permission.',
        },
        { status: 502 }
      );
    }
    const response: CallPermissionResponse = {
      permission: permission.status,
      expiresAt: permission.expiresAt,
      canCall: permission.canCall,
      canRequest: permission.canRequest,
      windowOpen: loaded.target.windowOpen,
    };
    return NextResponse.json(response, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * Asks the customer in WhatsApp to allow calls, with the agent's own
 * words, and shows the request in the chat. Their answer comes back as
 * a message in the chat.
 */
export async function POST(request: Request) {
  try {
    const body: { conversationId?: unknown; text?: unknown } | null =
      await request.json().catch(() => null);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const loaded = await context(
      typeof body?.conversationId === 'string' ? body.conversationId : null
    );
    if (loaded.error) return loaded.error;
    const { ctx, db, target, config } = loaded;
    const rate = checkRateLimit(`send:${ctx.userId}`, RATE_LIMITS.send);
    if (!rate.success) return rateLimitResponse(rate);
    if (!text || text.length > MAX_BODY_LENGTH) {
      return NextResponse.json(
        { error: 'Write a message of up to 1024 characters.' },
        { status: 400 }
      );
    }
    if (!target.windowOpen) {
      return NextResponse.json(
        {
          error:
            'The customer has to message you first: the 24-hour window is closed.',
        },
        { status: 409 }
      );
    }

    let messageId: string;
    try {
      ({ messageId } = await sendCallPermissionRequest({
        ...config,
        to: target.phone,
        bodyText: text,
      }));
    } catch (metaError) {
      return NextResponse.json(
        {
          error:
            metaError instanceof Error
              ? metaError.message
              : 'WhatsApp did not send the request.',
        },
        { status: 502 }
      );
    }

    const now = new Date().toISOString();
    const { error } = await db.from('messages').insert({
      conversation_id: target.conversationId,
      sender_type: 'agent',
      sender_id: ctx.userId,
      content_type: 'interactive',
      content_text: text,
      message_id: messageId,
      status: 'sent',
    });
    if (error) throw new Error(`Request sent but not saved: ${error.message}`);
    await db
      .from('conversations')
      .update({
        last_message_text: text,
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', target.conversationId);
    return NextResponse.json({ sent: true }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
