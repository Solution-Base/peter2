import type { SupabaseClient } from '@supabase/supabase-js';

/** One row of the login history (migration 090). */
export interface LoginSession {
  id: string;
  user_id: string;
  user_agent: string | null;
  ip: string | null;
  signed_in_at: string;
  last_seen_at: string;
  signed_out_at: string | null;
  /** The session this browser is using now. */
  is_current: boolean;
  /** Still signed in: not signed out, and Supabase still holds it. */
  is_active: boolean;
}

/** How often an open tab tells the server the session is still in use. */
export const LOGIN_SESSION_TOUCH_MS = 5 * 60_000;

export interface DeviceSummary {
  browser: string | null;
  os: string | null;
  mobile: boolean;
}

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\b(?:OPR|Opera)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bCriOS\/|\bChrome\//, 'Chrome'],
  [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];

const SYSTEMS: [RegExp, string][] = [
  [/\biPhone\b|\biPad\b|\biPod\b/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
];

/**
 * Reads the browser and system out of a user agent string, enough to
 * tell one device from another in the login history ("Chrome on
 * Windows"). Unknown parts come back null.
 */
export function describeUserAgent(userAgent: string | null): DeviceSummary {
  const ua = userAgent ?? '';
  const browser = BROWSERS.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
  const os = SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
  return {
    browser,
    os,
    mobile: /\bMobile\b|\biPhone\b|\bAndroid\b(?!.*\bTablet\b)/.test(ua),
  };
}

/**
 * Marks this browser's session, or every session of the signed-in
 * person, signed out in the login history. Call it before signing out,
 * while the session can still reach the server. Best effort: a failure
 * must never stop the sign-out itself.
 */
export async function endLoginSession(
  supabase: SupabaseClient,
  everywhere = false
): Promise<void> {
  try {
    const { error } = await supabase.rpc('end_login_session', {
      p_everywhere: everywhere,
    });
    if (error) console.warn('[login-sessions] end failed:', error.message);
  } catch (err) {
    console.warn('[login-sessions] end failed:', err);
  }
}
