'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { RotateCw, WifiOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { IS_MOBILE_APP } from '@/lib/mobile/config';
import {
  isShowingSavedData,
  resetSavedDataFlag,
  subscribeSavedData,
} from '@/lib/mobile/offline-cache';

function subscribeOnline(listener: () => void) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

const isOffline = () => !navigator.onLine;
const notOnServer = () => false;

/**
 * Says so at the top of every page when the mobile app has no
 * connection, or is showing the copy saved on the phone. Gone again
 * once the phone is back online.
 */
export function OfflineBar() {
  const offline = useSyncExternalStore(subscribeOnline, isOffline, notOnServer);
  const saved = useSyncExternalStore(
    subscribeSavedData,
    isShowingSavedData,
    notOnServer
  );

  // Back online: pages reload their data, so the saved copy is going.
  useEffect(() => {
    window.addEventListener('online', resetSavedDataFlag);
    return () => window.removeEventListener('online', resetSavedDataFlag);
  }, []);

  if (!IS_MOBILE_APP || (!offline && !saved)) return null;
  return <OfflineNotice onRetry={() => window.location.reload()} />;
}

export function OfflineNotice({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('Offline');
  return (
    <div
      role="status"
      className="flex items-center gap-3 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm text-amber-900 dark:text-amber-200"
    >
      <WifiOff className="size-4 shrink-0" aria-hidden="true" />
      <p className="flex-1">{t('notice')}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 shrink-0 md:min-h-8"
        onClick={onRetry}
      >
        <RotateCw className="size-4" aria-hidden="true" />
        {t('retry')}
      </Button>
    </div>
  );
}
