// ============================================================
// POST /api/contacts — the contact form's "Add contact".
// Body: { phone, name?, email?, company? }
// Saved through insertContact, the same insert the API uses.
// A phone already saved gets 409.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { insertContact } from '@/lib/api/v1/contacts';
import { isUniqueViolation } from '@/lib/contacts/dedupe';
import { normalizePhoneInput } from '@/lib/whatsapp/international-phone';
import { isValidE164 } from '@/lib/whatsapp/phone-utils';

const text = (value: unknown) => (typeof value === 'string' ? value : null);

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const phone = text(body?.phone) ?? '';
    if (!isValidE164(normalizePhoneInput(phone).phone)) {
      return NextResponse.json({ error: 'Enter a valid phone number.' }, { status: 400 });
    }
    const { data, error } = await insertContact(supabase, accountId, userId, {
      phone,
      name: text(body?.name),
      email: text(body?.email),
      company: text(body?.company),
    });
    if (isUniqueViolation(error)) {
      return NextResponse.json({ error: 'This phone number is already saved.', code: '23505' }, { status: 409 });
    }
    if (error || !data) throw error ?? new Error('Failed to create contact');
    return NextResponse.json({ id: data.id });
  } catch (error) {
    console.error('Error in contact create POST:', error);
    return toErrorResponse(error);
  }
}
