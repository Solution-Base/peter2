'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, ExternalLink } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  isHighBroadcastSpeed,
  messagesAfterStop,
  sendDuration,
  type BroadcastSpeedSettings,
} from '@/lib/whatsapp/broadcast-limits';
import { cn } from '@/lib/utils';

const SAMPLE_AUDIENCE = 1_000;
const SETTINGS_HREF = '/settings?tab=broadcasts';

const AMBER =
  'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200';
const AMBER_TEXT = 'text-amber-900 dark:text-amber-200';

function useDuration() {
  const t = useTranslations('BroadcastSpeed');
  return (count: number, mps: number) => {
    const { unit, value } = sendDuration(count, mps);
    return t(unit, { count: value });
  };
}

/**
 * Under the speed setting: what a high speed means, for a sample
 * broadcast to 1,000 contacts. Shown only above HIGH_BROADCAST_SEND_MPS.
 * Not a live alert, so it isn't read out on every keystroke; the field
 * points at it with aria-describedby instead.
 */
export function SpeedSettingWarning({
  id,
  speed,
  className,
}: {
  id: string;
  speed: number;
  className?: string;
}) {
  const t = useTranslations('BroadcastSpeed');
  const duration = useDuration();
  if (!isHighBroadcastSpeed(speed)) return null;
  return (
    <Alert id={id} role="note" className={cn(AMBER, className)}>
      <AlertTriangle aria-hidden="true" />
      <AlertTitle>{t('title')}</AlertTitle>
      <AlertDescription className={AMBER_TEXT}>
        {t('settingBody', {
          speed,
          duration: duration(SAMPLE_AUDIENCE, speed),
          afterStop: messagesAfterStop(speed),
        })}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The account's send speed as the next send will use it: the saved
 * setting, capped at WhatsApp's limit for the number. Read when `active`
 * turns on and again whenever the page comes back into view, so a
 * change made in Settings in another tab shows up here.
 */
export function useCurrentSendSpeed(active: boolean): number | null {
  const [speed, setSpeed] = useState<number | null>(null);

  useEffect(() => {
    if (!active) return;
    let controller: AbortController | null = null;
    const load = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      fetch('/api/broadcasts/speed', { signal: current.signal })
        .then((response) => (response.ok ? response.json() : null))
        .then((data: BroadcastSpeedSettings | null) => {
          if (current.signal.aborted || !data) return;
          setSpeed(Math.min(data.sendMps, data.maxMps));
        })
        .catch(() => {});
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    load();
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller?.abort();
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active]);

  return speed;
}

/**
 * In a send confirmation: how fast these messages go out, that they
 * can't be taken back, and a link to change the speed in a new tab.
 * Falls back to the plain "can't be undone" note at a normal speed or
 * when the speed couldn't be read.
 */
export function SendSpeedWarning({
  speed,
  count,
  fallback,
}: {
  speed: number | null;
  count: number;
  fallback: string;
}) {
  const t = useTranslations('BroadcastSpeed');
  const duration = useDuration();

  if (speed === null || !isHighBroadcastSpeed(speed) || count <= 0) {
    return (
      <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">
        {fallback}
      </p>
    );
  }

  return (
    <Alert role="note" className={AMBER}>
      <AlertTriangle aria-hidden="true" />
      <AlertTitle>{t('title')}</AlertTitle>
      <AlertDescription className={cn(AMBER_TEXT, 'space-y-1.5')}>
        <p>
          {t('sendBody', {
            speed,
            count,
            duration: duration(count, speed),
            afterStop: Math.min(count, messagesAfterStop(speed)),
          })}
        </p>
        <a
          href={SETTINGS_HREF}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-10 items-center gap-1.5 font-medium underline underline-offset-3 hover:no-underline md:min-h-0"
        >
          <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
          {t('changeSpeed')}
          <span className="sr-only">{t('newTab')}</span>
        </a>
      </AlertDescription>
    </Alert>
  );
}
