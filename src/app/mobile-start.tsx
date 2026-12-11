'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * The mobile app's start page. The app serves this page for any
 * address it loads in full (opening the app, a reload), so it moves on
 * to the address that was asked for, or to the inbox. Signed-out users
 * are sent on to sign-in by the dashboard.
 */
export function MobileStart() {
  const router = useRouter();
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    router.replace(pathname === '/' ? '/inbox' : pathname + search + hash);
  }, [router]);
  return null;
}
