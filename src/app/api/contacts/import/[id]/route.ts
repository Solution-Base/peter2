// GET /api/contacts/import/{id} — progress and, once done, the report of a
// contact import started with POST /api/contacts/import.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';

const STALE_AFTER_MS = 10 * 60 * 1000;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('agent');
    const { id } = await params;
    const { data, error } = await supabaseAdmin()
      .from('contact_imports')
      .select('status, progress, result, updated_at')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: 'Import not found' }, { status: 404 });
    // A running import saves progress every few seconds; one this quiet
    // was cut off, e.g. by a server restart.
    const stopped =
      data.status === 'running' &&
      Date.parse(data.updated_at) < Date.now() - STALE_AFTER_MS;
    return NextResponse.json({
      status: stopped ? 'stopped' : data.status,
      progress: data.progress,
      result: data.result,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
