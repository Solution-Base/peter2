import { API_BASE_URL, IS_MOBILE_APP } from './config';

type Fetch = typeof fetch;

/**
 * The app's own API path for a fetch target, or null when it goes
 * somewhere else (Supabase, Meta, a blob: URL). Relative `/api/…`
 * paths and absolute ones on the page's own origin both count.
 */
export function apiPathOf(url: string, pageOrigin: string): string | null {
  if (url.startsWith('/api/')) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // `URL.origin` is "null" for custom schemes like capacitor://, so
  // compare the scheme and host instead.
  const origin = `${parsed.protocol}//${parsed.host}`;
  if (origin !== pageOrigin || !parsed.pathname.startsWith('/api/')) {
    return null;
  }
  return parsed.pathname + parsed.search;
}

/**
 * A fetch that sends the app's `/api/…` calls to the deployed site,
 * with the signed-in user's access token. Everything else goes to
 * `baseFetch` untouched.
 */
export function createApiFetch({
  baseFetch,
  baseUrl,
  pageOrigin,
  getAccessToken,
}: {
  baseFetch: Fetch;
  baseUrl: string;
  pageOrigin: string;
  getAccessToken: () => Promise<string | null>;
}): Fetch {
  return async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const path = apiPathOf(url, pageOrigin);
    if (!path) return baseFetch(input, init);

    const request =
      input instanceof Request
        ? await moveRequest(new Request(input, init), baseUrl + path)
        : new Request(baseUrl + path, init);
    const token = await getAccessToken();
    if (token && !request.headers.has('authorization')) {
      request.headers.set('Authorization', `Bearer ${token}`);
    }
    return baseFetch(request);
  };
}

/** A copy of `source` aimed at `url`, with its body read into memory. */
async function moveRequest(source: Request, url: string): Promise<Request> {
  const hasBody = source.method !== 'GET' && source.method !== 'HEAD';
  return new Request(url, {
    method: source.method,
    headers: source.headers,
    body: hasBody ? await source.arrayBuffer() : undefined,
    signal: source.signal,
    cache: source.cache,
    redirect: source.redirect,
  });
}

let installed = false;

/**
 * Point `window.fetch` at the deployed API, in the app only. Runs once,
 * before any component fetches; see `@/i18n/mobile-provider`.
 */
export function installApiFetch(getAccessToken: () => Promise<string | null>) {
  if (!IS_MOBILE_APP || installed || typeof window === 'undefined') return;
  installed = true;
  window.fetch = createApiFetch({
    baseFetch: window.fetch.bind(window),
    baseUrl: API_BASE_URL,
    pageOrigin: window.location.origin,
    getAccessToken,
  });
}
