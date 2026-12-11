/**
 * The mobile app is the same code built as static files (see
 * scripts/build-mobile.mjs). Its build sets NEXT_PUBLIC_API_BASE_URL
 * to the deployed site, and the web build never sets it, so this is
 * how code tells the two apart. Next inlines NEXT_PUBLIC_ values at
 * build time, so the web build drops every app-only branch.
 */
export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '')
  .trim()
  .replace(/\/+$/, '');

export const IS_MOBILE_APP = API_BASE_URL !== '';

/**
 * Leave the current page with a full load, as sign-in and sign-out do
 * to start from a clean state. The app serves its start page for any
 * address, and the start page opens the inbox, or sign-in when signed
 * out, so the app always loads from there.
 */
export function fullPageNavigate(path: string) {
  window.location.href = IS_MOBILE_APP ? '/' : path;
}
