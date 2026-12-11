// ============================================================
// POST /api/auth/login
//
// Signs in with a username and password. The website gets the session
// as cookies, as before; the mobile app, which can't use the site's
// cookies, takes the tokens from the response body and keeps them
// itself. Replaces the login server action, which a static build
// (the app) can't call.
// ============================================================

import { NextResponse } from 'next/server';

import { createClient } from '@/lib/supabase/server';

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const { username, password } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    !username.trim() ||
    !password
  ) {
    return NextResponse.json(
      { error: 'Username and password are required' },
      { status: 400 }
    );
  }

  const supabase = await createClient();
  const domain = process.env.USERNAME_EMAIL_DOMAIN || '';
  const email = username.trim().toLowerCase() + domain;
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error || !data.session) {
    return NextResponse.json(
      { error: error?.message ?? 'Sign-in failed' },
      { status: 401 }
    );
  }

  return NextResponse.json({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
  });
}
