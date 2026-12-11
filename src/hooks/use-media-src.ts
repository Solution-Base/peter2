'use client';

import { useEffect, useState } from 'react';
import {
  getMediaObjectUrl,
  peekMediaObjectUrl,
  releaseMediaObjectUrl,
} from '@/lib/inbox/media-cache';
import { IS_MOBILE_APP } from '@/lib/mobile/config';

const PROXY_PREFIX = '/api/whatsapp/media/';

/**
 * - `always`: proxy media is always loaded through the media cache
 *   (images, which the web app has always done this way).
 * - `app-only`: only in the mobile app, where the page can't send the
 *   sign-in cookie with a plain `src`. On the web, video and audio keep
 *   their direct `src` so the browser can stream them.
 */
export type MediaSrcMode = 'always' | 'app-only';

export function needsMediaLoader(
  url: string | null | undefined,
  mode: MediaSrcMode,
  isApp = IS_MOBILE_APP
): url is string {
  if (!url?.startsWith(PROXY_PREFIX)) return false;
  return mode === 'always' || isApp;
}

/**
 * The `src` to show for a media link. Links to the WhatsApp media proxy
 * need the signed-in session, so they're fetched and shown as object
 * URLs; anything else is used as it is.
 *
 * `src` is null while loading; `failed` is true when the load failed.
 */
export function useMediaSrc(
  url: string | null | undefined,
  mode: MediaSrcMode
): { src: string | null; failed: boolean } {
  const viaLoader = needsMediaLoader(url, mode);
  const [loaded, setLoaded] = useState<{
    url: string;
    src: string | null;
  } | null>(null);

  useEffect(() => {
    if (!viaLoader || !url) return;
    let cancelled = false;
    getMediaObjectUrl(url)
      .then((src) => !cancelled && setLoaded({ url, src }))
      .catch(() => !cancelled && setLoaded({ url, src: null }));
    return () => {
      cancelled = true;
      releaseMediaObjectUrl(url);
    };
  }, [url, viaLoader]);

  if (!url) return { src: null, failed: false };
  if (!viaLoader) return { src: url, failed: false };
  const current = loaded?.url === url ? loaded : null;
  return {
    src: peekMediaObjectUrl(url) ?? current?.src ?? null,
    failed: current !== null && current.src === null,
  };
}
