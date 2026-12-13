// ============================================================
// Saved read copy for the mobile app.
//
// The app reads its data straight from Supabase. This wraps the fetch
// that the Supabase client uses: every successful read is also kept on
// the phone (Cache Storage), and when the phone has no connection the
// last saved copy of the same read is served instead, so the inbox,
// chats and contacts that were open before still show.
//
// Only reads are saved and served. A write that fails offline still
// fails, so nothing looks sent when it wasn't. Each saved copy belongs
// to the signed-in user (the "sub" of the access token) and is never
// served to anyone else; everything is cleared on sign-out.
// ============================================================

const CACHE_NAME = 'peter2-offline-v1';
export const MAX_ENTRIES = 200;
/** Larger responses are not worth keeping on the phone. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const OWNER_HEADER = 'x-peter2-owner';
const KEY_ORIGIN = 'https://offline.peter2.invalid/';

/** Functions called by POST that only read, so a saved copy is safe. */
export const READ_ONLY_RPCS = new Set([
  'inbox_conversation_page',
  'filter_contacts_by_tags',
  'count_untagged_contacts',
  'broadcast_recipient_page',
]);

/** Request headers that change what a read returns. */
const KEY_HEADERS = ['accept', 'accept-profile', 'prefer', 'range'];

export interface OfflineStore {
  get(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
  clear(): Promise<void>;
}

// ---------- "showing saved data" state, for the offline bar ----------

let servedSaved = false;
const listeners = new Set<() => void>();

function setServedSaved(value: boolean) {
  if (servedSaved === value) return;
  servedSaved = value;
  for (const listener of listeners) listener();
}

export function isShowingSavedData(): boolean {
  return servedSaved;
}

export function subscribeSavedData(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Back online: what's on screen will be replaced as pages load again. */
export function resetSavedDataFlag() {
  setServedSaved(false);
}

// ---------- which requests count as reads ----------

/** The signed-in user's id from a bearer token, or null for the anon key. */
export function tokenOwner(authorization: string | null): string | null {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(
      payload.replace(/-/g, '+').replace(/_/g, '/') +
        '='.repeat((4 - (payload.length % 4)) % 4)
    );
    const sub = (JSON.parse(json) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub ? sub : null;
  } catch {
    return null;
  }
}

/**
 * The cache key for a read from Supabase's REST API, or null when the
 * request is not one that may be saved: not under /rest/v1/, a write,
 * or made without a signed-in user.
 */
export async function readKey(
  request: Request,
  supabaseUrl: string,
  body: string
): Promise<{ key: string; owner: string } | null> {
  const base = supabaseUrl.replace(/\/+$/, '') + '/rest/v1/';
  if (!request.url.startsWith(base)) return null;
  const path = new URL(request.url).pathname;
  const method = request.method.toUpperCase();
  if (method === 'POST') {
    const rpc = path.match(/\/rest\/v1\/rpc\/([^/]+)$/)?.[1];
    if (!rpc || !READ_ONLY_RPCS.has(decodeURIComponent(rpc))) return null;
  } else if (method !== 'GET') {
    return null;
  }
  const owner = tokenOwner(request.headers.get('authorization'));
  if (!owner) return null;
  const parts = [
    owner,
    method,
    request.url,
    ...KEY_HEADERS.map((h) => `${h}:${request.headers.get(h) ?? ''}`),
    body,
  ];
  return { key: await sha256(parts.join('\n')), owner };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

function isNetworkFailure(error: unknown): boolean {
  // fetch rejects with a TypeError when there's no connection; an
  // aborted request is the caller's choice and must stay an abort.
  return error instanceof TypeError;
}

async function save(
  store: OfflineStore,
  key: string,
  owner: string,
  response: Response
) {
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return;
  const headers = new Headers(response.headers);
  headers.set(OWNER_HEADER, owner);
  await store.put(
    key,
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  );
}

async function savedCopy(
  store: OfflineStore,
  key: string,
  owner: string
): Promise<Response | undefined> {
  const hit = await store.get(key).catch(() => undefined);
  if (!hit || hit.headers.get(OWNER_HEADER) !== owner) return undefined;
  const headers = new Headers(hit.headers);
  headers.delete(OWNER_HEADER);
  return new Response(await hit.arrayBuffer(), {
    status: hit.status,
    statusText: hit.statusText,
    headers,
  });
}

/**
 * A fetch for the Supabase client that saves reads and serves the
 * saved copy when the network is down.
 */
export function createOfflineFetch({
  fetch: baseFetch,
  store,
  supabaseUrl,
  isOffline = () =>
    typeof navigator !== 'undefined' && navigator.onLine === false,
}: {
  fetch: typeof fetch;
  store: OfflineStore;
  supabaseUrl: string;
  isOffline?: () => boolean;
}): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const method = request.method.toUpperCase();
    // Only a POST read has a body that changes the answer; read it from
    // a copy so the original request still goes out untouched.
    const body = method === 'POST' ? await request.clone().text() : '';
    const read = await readKey(request, supabaseUrl, body).catch(() => null);
    if (!read) return baseFetch(request);

    // Known to be offline: answer from the phone without waiting on a
    // request that can't go anywhere.
    if (isOffline()) {
      const saved = await savedCopy(store, read.key, read.owner);
      if (saved) {
        setServedSaved(true);
        return saved;
      }
    }

    let response: Response;
    try {
      response = await baseFetch(request);
    } catch (error) {
      if (!isNetworkFailure(error)) throw error;
      const saved = await savedCopy(store, read.key, read.owner);
      if (!saved) throw error;
      setServedSaved(true);
      return saved;
    }

    if (response.ok) {
      void save(store, read.key, read.owner, response.clone()).catch(() => {});
    }
    return response;
  };
}

// ---------- the phone's store ----------

function cacheStorage(): CacheStorage | null {
  return typeof caches === 'undefined' ? null : caches;
}

/** The saved copies, kept in Cache Storage, newest last. */
export const cacheStorageStore: OfflineStore = {
  async get(key) {
    const cache = await cacheStorage()?.open(CACHE_NAME);
    return (await cache?.match(KEY_ORIGIN + key)) ?? undefined;
  },
  async put(key, response) {
    const cache = await cacheStorage()?.open(CACHE_NAME);
    if (!cache) return;
    // put() replaces a matching entry and adds it at the end, so the
    // front of keys() is always the copy saved longest ago.
    await cache.put(KEY_ORIGIN + key, response);
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
      await cache.delete(old);
    }
  },
  async clear() {
    await cacheStorage()?.delete(CACHE_NAME);
  },
};

/** Remove every saved copy, e.g. on sign-out. Safe on the website too. */
export function clearOfflineCache(): Promise<void> {
  setServedSaved(false);
  return cacheStorageStore.clear().catch(() => {});
}
