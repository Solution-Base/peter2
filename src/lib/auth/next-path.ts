/**
 * Where to go after signing in. Only pages other apps link to are
 * allowed, so a crafted `next` cannot send someone to another site.
 */
export function safeNextPath(next: string | null | undefined): string | null {
  if (!next) return null;
  return /^\/(connect|templates)(\?[^#\\]*)?$/.test(next) ? next : null;
}
