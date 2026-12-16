// ============================================================
// POST /api/contacts/import — start a contact CSV import on the server.
// The import window sends the rows it read from the file; the import
// keeps going if the window is closed. Poll GET /api/contacts/import/{id}
// for progress and the report.
//
// Body: { rows: ParsedContactRow[], skipped: ReportRow[] }
// Response (200): { id }
// ============================================================

import { NextResponse, after } from 'next/server';
import { getTranslations } from 'next-intl/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canEditSettings } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { importContacts } from '@/lib/contacts/import-contacts';
import type { ParsedContactRow } from '@/lib/contacts/parse-contact-csv';
import type { ReportRow } from '@/lib/contacts/import-report';
import { withRetry } from '@/lib/supabase/batching';
import { DEFAULT_COUNTRY_CODE } from '@/lib/whatsapp/phone-utils';

// MUST equal ROUTE_MAX_DURATION_SECONDS in lib/whatsapp/broadcast-limits
// (literal required). Enforced by broadcast-limits.test.ts.
export const maxDuration = 43_200;

const isText = (value: unknown): value is string => typeof value === 'string';

function readRow(value: unknown): ParsedContactRow | null {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row !== 'object' || !isText(row.phone)) return null;
  const custom = row.customValues as Record<string, unknown> | undefined;
  const conversion = row.phone_conversion as Record<string, unknown> | null | undefined;
  return {
    phone: row.phone,
    phone_conversion:
      conversion && isText(conversion.input) && isText(conversion.countryCode)
        ? { input: conversion.input, countryCode: conversion.countryCode }
        : undefined,
    name: isText(row.name) ? row.name : undefined,
    email: isText(row.email) ? row.email : undefined,
    company: isText(row.company) ? row.company : undefined,
    tagNames: Array.isArray(row.tagNames) ? row.tagNames.filter(isText) : [],
    customValues:
      custom && typeof custom === 'object'
        ? Object.fromEntries(Object.entries(custom).filter(([, v]) => isText(v))) as Record<string, string>
        : undefined,
  };
}

export async function POST(request: Request) {
  try {
    const { accountId, userId, role } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      rows?: unknown;
      skipped?: unknown;
    } | null;
    if (!body || !Array.isArray(body.rows) || body.rows.length === 0) {
      return NextResponse.json({ error: "'rows' must be a non-empty array" }, { status: 400 });
    }
    const rows = body.rows.map(readRow);
    if (rows.some((row) => !row)) {
      return NextResponse.json({ error: 'Every row needs a phone' }, { status: 400 });
    }
    const skipped = (Array.isArray(body.skipped) ? body.skipped : []) as ReportRow[];
    const t = await getTranslations('Contacts.importModal');

    const db = supabaseAdmin();
    // Finished imports are only read by the window that started them.
    await db
      .from('contact_imports')
      .delete()
      .eq('account_id', accountId)
      .lt('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    const { data: job, error } = await db
      .from('contact_imports')
      .insert({
        account_id: accountId,
        created_by: userId,
        progress: { stage: 'checking', done: 0, total: rows.length },
      })
      .select('id')
      .single();
    if (error) throw error;

    const save = (fields: Record<string, unknown>) =>
      db
        .from('contact_imports')
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq('id', job.id);

    after(async () => {
      const result = await importContacts(
        db,
        {
          accountId,
          userId,
          countryCode: DEFAULT_COUNTRY_CODE,
          canCreateTags: canEditSettings(role),
          rows: rows as ParsedContactRow[],
          skipped,
          renameFailed: (message) => t('detailRenameFailed', { error: message }),
        },
        async (progress) => {
          await save({ progress });
        }
      );
      // The window waits for this, so it is worth a few tries.
      await withRetry(() => save({ status: 'done', progress: null, result }));
    });

    return NextResponse.json({ id: job.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
