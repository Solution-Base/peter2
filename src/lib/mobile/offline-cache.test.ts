import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BODY_BYTES,
  createOfflineFetch,
  isShowingSavedData,
  readKey,
  resetSavedDataFlag,
  subscribeSavedData,
  tokenOwner,
  type OfflineStore,
} from './offline-cache';

const SUPABASE = 'https://abc.supabase.co';

function jwt(payload: object): string {
  const part = (o: object) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(payload)}.sig`;
}

const ALICE = `Bearer ${jwt({ sub: 'user-alice', role: 'authenticated' })}`;
const BOB = `Bearer ${jwt({ sub: 'user-bob', role: 'authenticated' })}`;
const ANON = `Bearer ${jwt({ role: 'anon' })}`;

function memoryStore() {
  const entries = new Map<string, Response>();
  const store: OfflineStore = {
    async get(key) {
      return entries.get(key)?.clone();
    },
    async put(key, response) {
      entries.set(key, response);
    },
    async clear() {
      entries.clear();
    },
  };
  return { store, entries };
}

function setup({ offline = false } = {}) {
  const { store, entries } = memoryStore();
  let fail = false;
  const baseFetch = vi.fn(async (input: RequestInfo | URL) => {
    if (fail) throw new TypeError('Failed to fetch');
    const req = input as Request;
    return new Response(JSON.stringify({ from: 'network', url: req.url }), {
      status: 200,
      headers: { 'content-range': '0-0/1', 'content-type': 'application/json' },
    });
  });
  let isOffline = offline;
  const fetchFn = createOfflineFetch({
    fetch: baseFetch as unknown as typeof fetch,
    store,
    supabaseUrl: SUPABASE,
    isOffline: () => isOffline,
  });
  // Saves happen in the background; let them finish.
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    fetchFn,
    baseFetch,
    entries,
    settle,
    goOffline() {
      fail = true;
      isOffline = true;
    },
    dropConnection() {
      fail = true;
    },
  };
}

const get = (
  path: string,
  auth = ALICE,
  headers: Record<string, string> = {}
) =>
  [
    `${SUPABASE}/rest/v1/${path}`,
    { headers: { Authorization: auth, ...headers } },
  ] as const;

beforeEach(() => resetSavedDataFlag());

describe('tokenOwner', () => {
  it('reads the user id from a signed-in token', () => {
    expect(tokenOwner(ALICE)).toBe('user-alice');
  });

  it.each([null, '', ANON, 'Bearer not-a-jwt', 'Basic abc'])(
    'has no owner for %s',
    (value) => {
      expect(tokenOwner(value)).toBeNull();
    }
  );
});

describe('readKey', () => {
  const req = (url: string, init: RequestInit = {}) =>
    new Request(url, {
      ...init,
      headers: { Authorization: ALICE, ...(init.headers ?? {}) },
    });

  it('saves GET reads from the REST API', async () => {
    const read = await readKey(
      req(`${SUPABASE}/rest/v1/contacts?select=*`),
      SUPABASE,
      ''
    );
    expect(read?.owner).toBe('user-alice');
    expect(read?.key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('saves the RPCs that only read', async () => {
    const read = await readKey(
      req(`${SUPABASE}/rest/v1/rpc/filter_contacts_by_tags`, {
        method: 'POST',
      }),
      SUPABASE,
      '{}'
    );
    expect(read).not.toBeNull();
  });

  it.each([
    ['a write', `${SUPABASE}/rest/v1/contacts`, 'POST'],
    ['an update', `${SUPABASE}/rest/v1/contacts?id=eq.1`, 'PATCH'],
    ['a delete', `${SUPABASE}/rest/v1/contacts?id=eq.1`, 'DELETE'],
    [
      'a writing RPC',
      `${SUPABASE}/rest/v1/rpc/delete_untagged_contacts`,
      'POST',
    ],
    ['sign-in', `${SUPABASE}/auth/v1/token?grant_type=password`, 'POST'],
    ['storage', `${SUPABASE}/storage/v1/object/x`, 'GET'],
    ['another site', 'https://other.example.com/rest/v1/contacts', 'GET'],
  ])('never saves %s', async (_label, url, method) => {
    expect(await readKey(req(url, { method }), SUPABASE, '')).toBeNull();
  });

  it('never saves a read made without a signed-in user', async () => {
    const request = new Request(`${SUPABASE}/rest/v1/contacts`, {
      headers: { Authorization: ANON },
    });
    expect(await readKey(request, SUPABASE, '')).toBeNull();
  });

  it('tells apart reads that differ by page, count or body', async () => {
    const url = `${SUPABASE}/rest/v1/contacts?select=*`;
    const keys = await Promise.all([
      readKey(req(url, { headers: { Range: '0-49' } }), SUPABASE, ''),
      readKey(req(url, { headers: { Range: '50-99' } }), SUPABASE, ''),
      readKey(req(url, { headers: { Prefer: 'count=exact' } }), SUPABASE, ''),
      readKey(
        req(`${SUPABASE}/rest/v1/rpc/inbox_conversation_page`, {
          method: 'POST',
        }),
        SUPABASE,
        '{"p_offset":0}'
      ),
      readKey(
        req(`${SUPABASE}/rest/v1/rpc/inbox_conversation_page`, {
          method: 'POST',
        }),
        SUPABASE,
        '{"p_offset":50}'
      ),
    ]);
    expect(new Set(keys.map((k) => k?.key)).size).toBe(5);
  });
});

describe('createOfflineFetch', () => {
  it('saves a successful read and serves it when the connection drops', async () => {
    const t = setup();
    const first = await t.fetchFn(...get('contacts?select=*'));
    expect(await first.json()).toMatchObject({ from: 'network' });
    await t.settle();
    expect(t.entries.size).toBe(1);

    t.dropConnection();
    const again = await t.fetchFn(...get('contacts?select=*'));
    expect(await again.json()).toMatchObject({ from: 'network' });
    // Headers the client reads, like the total count, come back too.
    expect(again.headers.get('content-range')).toBe('0-0/1');
    expect(again.headers.get('x-peter2-owner')).toBeNull();
    expect(isShowingSavedData()).toBe(true);
  });

  it('answers from the phone without waiting when known to be offline', async () => {
    const t = setup();
    await t.fetchFn(...get('contacts'));
    await t.settle();
    t.goOffline();
    t.baseFetch.mockClear();
    const res = await t.fetchFn(...get('contacts'));
    expect(res.status).toBe(200);
    expect(t.baseFetch).not.toHaveBeenCalled();
  });

  it('still fails when nothing was saved', async () => {
    const t = setup();
    t.dropConnection();
    await expect(t.fetchFn(...get('contacts'))).rejects.toThrow(TypeError);
    expect(isShowingSavedData()).toBe(false);
  });

  it('never serves one user the copy saved for another', async () => {
    const t = setup();
    await t.fetchFn(...get('contacts', ALICE));
    await t.settle();
    t.dropConnection();
    await expect(t.fetchFn(...get('contacts', BOB))).rejects.toThrow(TypeError);
  });

  it('never fakes a write when offline', async () => {
    const t = setup();
    t.dropConnection();
    await expect(
      t.fetchFn(`${SUPABASE}/rest/v1/messages`, {
        method: 'POST',
        headers: { Authorization: ALICE },
        body: '{"body":"hi"}',
      })
    ).rejects.toThrow(TypeError);
    expect(t.entries.size).toBe(0);
  });

  it('keeps an abort an abort', async () => {
    const t = setup();
    await t.fetchFn(...get('contacts'));
    await t.settle();
    t.baseFetch.mockImplementationOnce(async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(t.fetchFn(...get('contacts'))).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('does not save errors or very large answers', async () => {
    const t = setup();
    t.baseFetch.mockImplementationOnce(
      async () => new Response('nope', { status: 500 })
    );
    await t.fetchFn(...get('contacts'));
    t.baseFetch.mockImplementationOnce(
      async () => new Response('x'.repeat(MAX_BODY_BYTES + 1))
    );
    await t.fetchFn(...get('messages'));
    await t.settle();
    expect(t.entries.size).toBe(0);
  });

  it('sends the original request body on to the network', async () => {
    const t = setup();
    await t.fetchFn(`${SUPABASE}/rest/v1/rpc/inbox_conversation_page`, {
      method: 'POST',
      headers: { Authorization: ALICE },
      body: '{"p_offset":0}',
    });
    const sent = t.baseFetch.mock.calls[0][0] as unknown as Request;
    expect(await sent.text()).toBe('{"p_offset":0}');
  });

  it('tells the offline bar when saved data is shown, until reset', async () => {
    const t = setup();
    const listener = vi.fn();
    const stop = subscribeSavedData(listener);
    await t.fetchFn(...get('contacts'));
    await t.settle();
    t.dropConnection();
    await t.fetchFn(...get('contacts'));
    expect(listener).toHaveBeenCalledTimes(1);
    resetSavedDataFlag();
    expect(isShowingSavedData()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });
});
