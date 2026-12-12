import { createBrowserClient } from '@supabase/ssr';
import {
  createClient as createSupabaseClient,
  type SupabaseClient,
} from '@supabase/supabase-js';
import { IS_MOBILE_APP } from '@/lib/mobile/config';
import {
  cacheStorageStore,
  createOfflineFetch,
} from '@/lib/mobile/offline-cache';

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined;

export function createClient() {
  if (browserClient) return browserClient;

  browserClient = IS_MOBILE_APP
    ? // The app's pages aren't on the API's domain, so a cookie session
      // would never reach it. The session lives in localStorage instead
      // and the API gets the access token in a header.
      // Reads are also saved on the phone and served from there when it
      // has no connection (see lib/mobile/offline-cache).
      createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        {
          global: {
            fetch: createOfflineFetch({
              fetch: (input, init) => fetch(input, init),
              store: cacheStorageStore,
              supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL!,
            }),
          },
        }
      )
    : createBrowserClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      );

  return browserClient;
}
