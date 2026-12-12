'use client';

import { useEffect, useMemo, useState } from 'react';
import { sessionWindow } from '@/lib/inbox/session-window';
import { useTranslations } from 'next-intl';

import type { Message } from '@/types';

/** WhatsApp's 24-hour reply window, as a label ("5h remaining"). */
export function useSessionInfo(messages: Message[]) {
  const t = useTranslations('Inbox.sessionTimer');

  const last = useMemo(
    () => messages.findLast((m) => m.sender_type === 'customer')?.created_at,
    [messages]
  );
  const [, tick] = useState(0);
  useEffect(() => {
    if (!last) return;
    const timer = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(timer);
  }, [last]);
  if (!last) return { expired: true, remaining: t('noCustomerMessages') };
  const { expired, hoursLeft, minutesLeft } = sessionWindow(last);
  return {
    expired,
    remaining: expired
      ? t('expired')
      : hoursLeft
        ? t('xhRemaining', { hours: hoursLeft })
        : t('xmRemaining', { minutes: minutesLeft }),
  };
}
