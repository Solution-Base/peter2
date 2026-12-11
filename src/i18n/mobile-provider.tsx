'use client';

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../messages/en.json';
import id from '../../messages/id.json';
import ko from '../../messages/ko.json';
import { installApiFetch } from '@/lib/mobile/api-fetch';
import { createClient } from '@/lib/supabase/client';
import { mobileLocaleSnapshot, subscribeMobileLocale } from './mobile-locale';

const MESSAGES: Record<string, typeof en> = { en, id, ko };

// Before any page code runs, point /api calls at the website with the
// signed-in user's token.
if (typeof window !== 'undefined') {
  installApiFetch(async () => {
    const { data } = await createClient().auth.getSession();
    return data.session?.access_token ?? null;
  });
}

const serverSnapshot = () => null;

/**
 * The mobile app's stand-in for the layout's server-side next-intl
 * setup. The language is only known on the phone, so nothing renders
 * in the prebuilt HTML; the page appears once the app has started.
 */
export function MobileIntlProvider({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(
    subscribeMobileLocale,
    mobileLocaleSnapshot,
    serverSnapshot
  );

  useEffect(() => {
    if (locale) document.documentElement.lang = locale;
  }, [locale]);

  if (!locale) return null;
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={MESSAGES[locale] ?? en}
      timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}
    >
      {children}
    </NextIntlClientProvider>
  );
}
