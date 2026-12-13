/**
 * Firebase Cloud Messaging (HTTP v1), for ringing Android phones.
 *
 * Signs in as the Firebase project's service account with a short-lived
 * OAuth token, made from the account's private key with node:crypto, so
 * the server needs no Firebase SDK. Set FIREBASE_SERVICE_ACCOUNT to the
 * service account's JSON key (as is, or base64-encoded); without it,
 * pushes are skipped.
 */
import { createSign } from 'node:crypto';

import { createLogger } from '@/lib/log';

const log = createLogger('fcm');

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TIMEOUT_MS = 8_000;

let cached: { token: string; expiresAt: number } | null = null;

export function readServiceAccount(
  raw = process.env.FIREBASE_SERVICE_ACCOUNT
): ServiceAccount | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const json = value.startsWith('{')
      ? value
      : Buffer.from(value, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as Partial<ServiceAccount>;
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key)
      return null;
    return parsed as ServiceAccount;
  } catch {
    log.error('FIREBASE_SERVICE_ACCOUNT is not a service account key');
    return null;
  }
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** A signed JWT asking Google for a messaging token. Exported for tests. */
export function serviceAccountAssertion(
  account: ServiceAccount,
  nowSeconds: number
): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    })
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${base64url(signer.sign(account.private_key))}`;
}

async function accessToken(account: ServiceAccount): Promise<string> {
  const now = Date.now();
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: serviceAccountAssertion(account, Math.floor(now / 1000)),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
  } | null;
  if (!response.ok || !data?.access_token) {
    throw new Error(`Firebase sign-in failed (${response.status})`);
  }
  cached = {
    token: data.access_token,
    expiresAt: now + (data.expires_in ?? 3600) * 1000,
  };
  return cached.token;
}

export type PushResult = 'sent' | 'unregistered' | 'failed' | 'skipped';

/**
 * Sends a data-only, high-priority message, which wakes the app even
 * when it's closed so it can show its own call screen. Values must be
 * strings. `ttlSeconds` drops the message if the phone stays offline.
 */
export async function sendFcmData(
  token: string,
  data: Record<string, string>,
  ttlSeconds: number
): Promise<PushResult> {
  const account = readServiceAccount();
  if (!account) return 'skipped';
  try {
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await accessToken(account)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            data,
            android: {
              priority: 'HIGH',
              ttl: `${Math.max(0, Math.round(ttlSeconds))}s`,
            },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    if (response.ok) return 'sent';
    const body = (await response.json().catch(() => null)) as {
      error?: { status?: string; details?: Array<{ errorCode?: string }> };
    } | null;
    const code =
      body?.error?.details?.find((d) => d.errorCode)?.errorCode ??
      body?.error?.status;
    if (response.status === 404 || code === 'UNREGISTERED')
      return 'unregistered';
    log.warn('push failed', { status: response.status, code });
    return 'failed';
  } catch (error) {
    log.warn('push failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/** For tests. */
export function __resetFcmForTests() {
  cached = null;
}
