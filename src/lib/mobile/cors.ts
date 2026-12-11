/**
 * CORS for the mobile app.
 *
 * The app's pages are served from the phone itself, at one of these
 * origins, and call the deployed API on another domain. It signs in
 * with an `Authorization` header, never cookies, so the API allows
 * these origins without `Access-Control-Allow-Credentials`: a page on
 * one of them can't ride on anyone's cookie session.
 */
export const APP_ORIGINS = [
  // iOS
  'capacitor://localhost',
  // Android
  'https://localhost',
  'http://localhost',
] as const;

export function isAppOrigin(origin: string | null): origin is string {
  return origin !== null && (APP_ORIGINS as readonly string[]).includes(origin);
}

/** Paths the app calls. Webhooks and cron are server-to-server only. */
export function isAppApiPath(pathname: string): boolean {
  return (
    pathname.startsWith('/api/') &&
    !pathname.includes('/webhook') &&
    !pathname.includes('/cron')
  );
}

export function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Idempotency-Key',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}
