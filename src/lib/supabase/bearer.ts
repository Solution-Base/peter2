/**
 * The mobile app has no cookies on the API's domain, so it sends the
 * user's Supabase access token as `Authorization: Bearer <jwt>` (see
 * `@/lib/mobile/install-api-fetch`). Supabase checks the token itself
 * on every `auth.getUser()` and every query, through RLS.
 *
 * Public-API keys (`wacrm_live_…`) use the same header but are not
 * JWTs, so they never match here and keep going through
 * `requireApiKey`.
 */
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The access token in an `Authorization` header, or null. */
export function bearerAccessToken(
  header: string | null | undefined
): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return null;
  return JWT.test(match[1]) ? match[1] : null;
}
