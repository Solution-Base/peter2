// ============================================================
// One-click connection for another app (e.g. Ekklesia).
//
// The other app sends an admin to /connect with where to come back to
// and a PKCE challenge. On Allow, peter2 hands back a short-lived,
// single-use code in the redirect. The other app's server swaps that
// code (plus the PKCE verifier only it knows) for an API key at
// POST /api/v1/connect/token. The key itself never travels in a URL.
//
// Only return addresses whose origin is listed in
// CONNECT_REDIRECT_ORIGINS (comma-separated) are accepted.
// ============================================================

import { createHash, randomBytes } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { generateApiKey, timingSafeHexEqual } from '@/lib/api-keys/keys';
import type { ApiScope } from '@/lib/api-keys/scopes';

/** What a connected app may do: send broadcasts and read templates. */
export const CONNECT_SCOPES: ApiScope[] = ['broadcasts:send'];

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENT_NAME = 60;
const MAX_STATE = 200;

export interface ConnectRequest {
  clientName: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}

export class ConnectError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'ConnectError';
  }
}

function allowedOrigins(): string[] {
  return (process.env.CONNECT_REDIRECT_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/** The origin of a return address, or null when it is not one we allow. */
export function allowedRedirect(redirectUri: string): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') return null;
  return allowedOrigins().includes(url.origin) ? url.origin : null;
}

/** Check what the other app sent to /connect. Throws ConnectError. */
export function parseConnectRequest(input: Record<string, unknown>): ConnectRequest {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string).trim() : '');
  const clientName = text('client_name');
  const redirectUri = text('redirect_uri');
  const state = text('state');
  const codeChallenge = text('code_challenge');

  if (!clientName || clientName.length > MAX_CLIENT_NAME) {
    throw new ConnectError('bad_request', `'client_name' is required, ${MAX_CLIENT_NAME} characters at most`);
  }
  if (!allowedRedirect(redirectUri)) {
    throw new ConnectError('bad_redirect', 'This app is not allowed to connect to peter2.');
  }
  if (!state || state.length > MAX_STATE) {
    throw new ConnectError('bad_request', `'state' is required, ${MAX_STATE} characters at most`);
  }
  if (text('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    throw new ConnectError('bad_request', "'code_challenge' must be an S256 PKCE challenge");
  }
  return { clientName, redirectUri, state, codeChallenge };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Where to send the browser back to, with the code or the refusal. */
export function returnUrl(req: ConnectRequest, result: { code: string } | { error: string }): string {
  const url = new URL(req.redirectUri);
  if ('code' in result) url.searchParams.set('code', result.code);
  else url.searchParams.set('error', result.error);
  url.searchParams.set('state', req.state);
  return url.toString();
}

/** Save a single-use code for this admin's account; returns the plaintext. */
export async function createConnectCode(
  db: SupabaseClient,
  ctx: { accountId: string; userId: string },
  req: ConnectRequest
): Promise<string> {
  const code = randomBytes(32).toString('base64url');
  const { error } = await db.from('api_connect_codes').insert({
    code_hash: sha256Hex(code),
    account_id: ctx.accountId,
    created_by: ctx.userId,
    client_name: req.clientName,
    redirect_uri: req.redirectUri,
    code_challenge: req.codeChallenge,
    scopes: CONNECT_SCOPES,
    expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
  });
  if (error) {
    console.error('[connect] save code error:', error);
    throw new ConnectError('internal', 'Could not connect. Please try again.', 500);
  }
  return code;
}

/**
 * Swap a code for a new API key. The code is spent before anything is
 * checked, so a wrong verifier cannot be retried against the same code.
 */
export async function redeemConnectCode(
  db: SupabaseClient,
  input: { code: unknown; codeVerifier: unknown; redirectUri: unknown }
): Promise<{ apiKey: string; account: { id: string; name: string | null }; scopes: ApiScope[] }> {
  const { code, codeVerifier, redirectUri } = input;
  if (typeof code !== 'string' || typeof codeVerifier !== 'string' || typeof redirectUri !== 'string') {
    throw new ConnectError('bad_request', "'code', 'code_verifier' and 'redirect_uri' are required");
  }
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
    throw new ConnectError('invalid_grant', 'The code verifier is not valid.');
  }

  const { data: spent, error } = await db
    .from('api_connect_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('code_hash', sha256Hex(code))
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('account_id, created_by, client_name, redirect_uri, code_challenge, scopes');
  if (error) {
    console.error('[connect] spend code error:', error);
    throw new ConnectError('internal', 'Could not connect. Please try again.', 500);
  }
  const row = spent?.[0];
  if (!row) throw new ConnectError('invalid_grant', 'This code is not valid, used or expired.');

  const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
  if (!timingSafeHexEqual(sha256Hex(challenge), sha256Hex(row.code_challenge)) || row.redirect_uri !== redirectUri) {
    throw new ConnectError('invalid_grant', 'This code is not valid, used or expired.');
  }

  const { plaintext, hash, prefix } = generateApiKey();
  const { error: keyError } = await db.from('api_keys').insert({
    account_id: row.account_id,
    created_by: row.created_by,
    name: row.client_name,
    key_prefix: prefix,
    key_hash: hash,
    scopes: row.scopes,
    expires_at: null,
  });
  if (keyError) {
    console.error('[connect] create key error:', keyError);
    throw new ConnectError('internal', 'Could not connect. Please try again.', 500);
  }

  const { data: account } = await db
    .from('accounts')
    .select('id, name')
    .eq('id', row.account_id)
    .maybeSingle();
  return {
    apiKey: plaintext,
    account: { id: row.account_id, name: (account?.name as string | undefined) ?? null },
    scopes: row.scopes as ApiScope[],
  };
}
