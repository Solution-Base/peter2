// GET /api/broadcasts/handoffs/{id} — a broadcast another app prepared
// (POST /api/v1/broadcasts/handoffs), for the wizard to open filled in,
// with the account's template of the same name and language if it has one.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { broadcastDraftTemplate } from '@/lib/broadcasts/template-draft';
import type { BroadcastHandoff } from '@/lib/broadcasts/handoff';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;
    const { data, error } = await supabaseAdmin()
      .from('broadcast_handoffs')
      .select('payload')
      .eq('id', id)
      .eq('account_id', accountId)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      return NextResponse.json({ error: 'This prepared broadcast has expired or was not found.' }, { status: 404 });
    }
    const handoff = data.payload as BroadcastHandoff;
    const { data: existing, error: templateError } = await supabase
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('name', handoff.template.name)
      .eq('language', handoff.template.language)
      .neq('status', 'DELETED')
      .maybeSingle();
    if (templateError) throw templateError;
    return NextResponse.json({
      ...handoff,
      template: existing ?? broadcastDraftTemplate(handoff.template, { userId }),
      draft: !existing,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
