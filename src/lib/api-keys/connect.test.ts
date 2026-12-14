import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  allowedRedirect,
  createConnectCode,
  parseConnectRequest,
  redeemConnectCode,
  returnUrl,
} from './connect';

const VERIFIER = 'a'.repeat(50);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const REDIRECT = 'https://ekklesia.test/whatsapp/connected';
const QUERY = {
  client_name: 'Ekklesia: Natal 2026',
  redirect_uri: REDIRECT,
  state: 'state-1',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
};

beforeEach(() => {
  vi.stubEnv('CONNECT_REDIRECT_ORIGINS', 'https://ekklesia.test, http://localhost:3000/');
});
afterEach(() => vi.unstubAllEnvs());

describe('allowedRedirect', () => {
  it.each([REDIRECT, 'http://localhost:3000/cb'])('allows %s', (uri) => {
    expect(allowedRedirect(uri)).not.toBeNull();
  });

  it.each([
    'https://evil.test/cb',
    'http://ekklesia.test/cb',
    'https://ekklesia.test.evil.test/cb',
    'https://user:pw@ekklesia.test/cb',
    'https://ekklesia.test/cb#x',
    'not a url',
  ])('refuses %s', (uri) => {
    expect(allowedRedirect(uri)).toBeNull();
  });

  it('refuses everything when no origin is configured', () => {
    vi.stubEnv('CONNECT_REDIRECT_ORIGINS', '');
    expect(allowedRedirect(REDIRECT)).toBeNull();
  });
});

describe('parseConnectRequest', () => {
  it('accepts a complete request', () => {
    expect(parseConnectRequest(QUERY)).toEqual({
      clientName: 'Ekklesia: Natal 2026',
      redirectUri: REDIRECT,
      state: 'state-1',
      codeChallenge: CHALLENGE,
    });
  });

  it.each([
    ['no name', { client_name: '' }],
    ['no state', { state: '' }],
    ['a plain challenge', { code_challenge_method: 'plain' }],
    ['a short challenge', { code_challenge: 'abc' }],
  ])('rejects %s', (_label, change) => {
    expect(() => parseConnectRequest({ ...QUERY, ...change })).toThrow();
  });

  it('marks an unknown return address apart, so the page can say so', () => {
    expect(() => parseConnectRequest({ ...QUERY, redirect_uri: 'https://evil.test/cb' })).toThrow(
      expect.objectContaining({ code: 'bad_redirect' })
    );
  });
});

describe('returnUrl', () => {
  it('adds the code or the refusal, and the state', () => {
    const req = parseConnectRequest(QUERY);
    expect(returnUrl(req, { code: 'c1' })).toBe(`${REDIRECT}?code=c1&state=state-1`);
    expect(returnUrl(req, { error: 'access_denied' })).toBe(`${REDIRECT}?error=access_denied&state=state-1`);
  });
});

function fakeDb(codeRow: Record<string, unknown> | null) {
  const inserts: { table: string; values: Record<string, unknown> }[] = [];
  const spendFilters: unknown[][] = [];
  const db = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const filters: unknown[][] = [];
      Object.assign(chain, {
        insert: async (values: Record<string, unknown>) => {
          inserts.push({ table, values });
          return { error: null };
        },
        update: () => chain,
        eq: (...f: unknown[]) => (filters.push(['eq', ...f]), chain),
        is: (...f: unknown[]) => (filters.push(['is', ...f]), chain),
        gt: (...f: unknown[]) => (filters.push(['gt', ...f]), chain),
        select: () => {
          if (table === 'api_connect_codes') {
            spendFilters.push(...filters);
            return Promise.resolve({ data: codeRow ? [codeRow] : [], error: null });
          }
          return chain;
        },
        maybeSingle: async () => ({ data: { id: 'acc-1', name: 'Gereja X' }, error: null }),
      });
      return chain;
    },
  } as unknown as SupabaseClient;
  return { db, inserts, spendFilters };
}

const CODE_ROW = {
  account_id: 'acc-1',
  created_by: 'user-1',
  client_name: 'Ekklesia: Natal 2026',
  redirect_uri: REDIRECT,
  code_challenge: CHALLENGE,
  scopes: ['broadcasts:send'],
};

describe('createConnectCode', () => {
  it('stores only a hash of the code, for ten minutes', async () => {
    const { db, inserts } = fakeDb(null);
    const code = await createConnectCode(db, { accountId: 'acc-1', userId: 'user-1' }, parseConnectRequest(QUERY));
    const row = inserts[0].values;
    expect(row.code_hash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.scopes).toEqual(['broadcasts:send']);
    const ttl = Date.parse(row.expires_at as string) - Date.now();
    expect(ttl).toBeGreaterThan(9 * 60_000);
    expect(ttl).toBeLessThanOrEqual(10 * 60_000);
  });
});

describe('redeemConnectCode', () => {
  it('spends the code once and creates a send-only key', async () => {
    const { db, inserts, spendFilters } = fakeDb(CODE_ROW);
    const result = await redeemConnectCode(db, { code: 'c1', codeVerifier: VERIFIER, redirectUri: REDIRECT });

    expect(result.apiKey).toMatch(/^wacrm_live_/);
    expect(result.account).toEqual({ id: 'acc-1', name: 'Gereja X' });
    expect(spendFilters).toContainEqual(['is', 'used_at', null]);
    expect(spendFilters.some((f) => f[0] === 'gt' && f[1] === 'expires_at')).toBe(true);
    const key = inserts.find((i) => i.table === 'api_keys')!.values;
    expect(key).toMatchObject({ account_id: 'acc-1', created_by: 'user-1', scopes: ['broadcasts:send'] });
    expect(key.key_hash).not.toBe(result.apiKey);
  });

  it('refuses a used, expired or unknown code', async () => {
    const { db, inserts } = fakeDb(null);
    await expect(
      redeemConnectCode(db, { code: 'c1', codeVerifier: VERIFIER, redirectUri: REDIRECT })
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(inserts).toEqual([]);
  });

  it('refuses the wrong verifier', async () => {
    const { db, inserts } = fakeDb(CODE_ROW);
    await expect(
      redeemConnectCode(db, { code: 'c1', codeVerifier: 'b'.repeat(50), redirectUri: REDIRECT })
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(inserts).toEqual([]);
  });

  it('refuses a different return address', async () => {
    const { db } = fakeDb(CODE_ROW);
    await expect(
      redeemConnectCode(db, { code: 'c1', codeVerifier: VERIFIER, redirectUri: 'https://ekklesia.test/other' })
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('rejects missing fields before touching the database', async () => {
    const { db, spendFilters } = fakeDb(CODE_ROW);
    await expect(redeemConnectCode(db, { code: 'c1', codeVerifier: undefined, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(spendFilters).toEqual([]);
  });
});
