import { isLocale, LOCALE_COOKIE } from './locales';

/**
 * The language in the mobile app. The website reads the user's choice
 * from a cookie on the server; the app has no server, so the choice is
 * kept in local storage and read on the phone.
 */

type Listener = () => void;
const listeners = new Set<Listener>();

function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function readStorage(): string | undefined {
  try {
    return localStorage.getItem(LOCALE_COOKIE) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The saved choice, then the deployment default, then English. */
export function resolveLocale(
  saved: string | undefined,
  fallback: string | undefined
): string {
  if (isLocale(saved)) return saved;
  if (isLocale(fallback)) return fallback;
  return 'en';
}

export function getMobileLocale(): string {
  return resolveLocale(
    readStorage() ?? readCookie(LOCALE_COOKIE),
    process.env.NEXT_PUBLIC_APP_LOCALE
  );
}

export function setMobileLocale(code: string) {
  if (!isLocale(code)) return;
  try {
    localStorage.setItem(LOCALE_COOKIE, code);
  } catch {
    // Private mode or storage full: the choice lasts until the app closes.
  }
  current = code;
  listeners.forEach((listener) => listener());
}

let current: string | null = null;

export function mobileLocaleSnapshot(): string {
  current ??= getMobileLocale();
  return current;
}

export function subscribeMobileLocale(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
