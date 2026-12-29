// ============================================================
// /api/v1/broadcasts/{id}/recipients (scope: broadcasts:send)
//
// POST — add people to a broadcast that already exists.
//   Body: { "recipients": [{ "to": "+6281234567890", "params": ["Ana"], "name": "Ana" }] }
//   A draft or scheduled broadcast keeps them for its send
//   (status "queued"). One that already went out sends to just them,
//   as a new run of the same broadcast (status "sending"); poll
//   GET /api/v1/broadcasts/{id}. Someone already in the broadcast is
//   added again, so they get the message again.
//   409 broadcast_busy — still sending its last run; retry shortly.
//
// PUT — make a draft or scheduled broadcast's recipients exactly this
//   list (an empty list clears it). 409 conflict once it has started.
//
// Response (202 for POST, 200 for PUT):
//   { "data": { "broadcast_id", "status", "accepted", "rejected" } }
// Account-scoped: a foreign id → 404.
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';
import {
  appendBroadcastRecipients,
  replaceBroadcastRecipients,
  deliverBroadcast,
  BroadcastError,
  type BroadcastRecipientInput,
} from '@/lib/whatsapp/broadcast-core';

// MUST equal ROUTE_MAX_DURATION_SECONDS in lib/whatsapp/broadcast-limits
// (literal required — see the note there).
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Ctx) {
  const requestStartedAt = Date.now();
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    const recipients = await readRecipients(request);
    if (!recipients) {
      return fail('bad_request', "'recipients' must be a non-empty array of { to, params? }", 400);
    }
    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const result = await appendBroadcastRecipients(
      ctx.supabase,
      ctx.accountId,
      auditUserId,
      id,
      recipients
    );
    const plan = result.plan;
    if (plan) after(() => deliverBroadcast(ctx.supabase, plan, { requestStartedAt }));
    return ok(
      { broadcast_id: id, status: result.status, accepted: result.accepted, rejected: result.rejected },
      202
    );
  } catch (err) {
    return toResponse(err);
  }
}

export async function PUT(request: Request, { params }: Ctx) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    const recipients = await readRecipients(request, true);
    if (!recipients) {
      return fail('bad_request', "'recipients' must be an array of { to, params? }", 400);
    }
    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);
    const result = await replaceBroadcastRecipients(
      ctx.supabase,
      ctx.accountId,
      auditUserId,
      id,
      recipients
    );
    return ok({ broadcast_id: id, status: 'replaced', ...result });
  } catch (err) {
    return toResponse(err);
  }
}

async function readRecipients(
  request: Request,
  allowEmpty = false
): Promise<BroadcastRecipientInput[] | null> {
  const body = (await request.json().catch(() => null)) as { recipients?: unknown } | null;
  const list = body?.recipients;
  if (!Array.isArray(list) || (!allowEmpty && list.length === 0)) return null;
  return list.map((r) => ({
    to: typeof r?.to === 'string' ? r.to : '',
    params: Array.isArray(r?.params) ? r.params : undefined,
    name: typeof r?.name === 'string' ? r.name : undefined,
  }));
}

function toResponse(err: unknown) {
  if (err instanceof BroadcastError) return fail(err.code, err.message, err.status);
  if (err instanceof ContactError) {
    return fail(err.status === 400 ? 'bad_request' : 'internal', err.message, err.status);
  }
  return toApiErrorResponse(err);
}
