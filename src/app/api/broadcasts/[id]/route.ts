// ============================================================
// PATCH /api/broadcasts/{id} — move a draft or scheduled broadcast to a
// new time, or with { "scheduled_at": null } take it off the schedule.
// Same change as PATCH /api/v1/broadcasts/{id} (rescheduleBroadcast).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { rescheduleBroadcast, BroadcastError } from '@/lib/whatsapp/broadcast-core';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { scheduled_at?: unknown } | null;
    if (!body || !('scheduled_at' in body)) {
      return NextResponse.json({ error: "'scheduled_at' is required" }, { status: 400 });
    }
    return NextResponse.json(
      await rescheduleBroadcast(supabase, accountId, id, body.scheduled_at)
    );
  } catch (error) {
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    return toErrorResponse(error);
  }
}
