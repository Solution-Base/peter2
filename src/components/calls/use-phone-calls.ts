'use client';

import { useEffect, useRef } from 'react';

import { createClient } from '@/lib/supabase/client';
import {
  callPush,
  phoneCanRing,
  registerThisPhone,
  type CallAction,
} from '@/lib/mobile/call-push';
import type { Call } from '@/types';
import type { ActiveCall } from './call-provider';

interface PhoneCallsOptions {
  accountId: string | null | undefined;
  canAnswer: boolean;
  calls: Record<string, Call>;
  active: ActiveCall | null;
  answer: (call: Call) => void;
  hangUp: () => void;
}

/**
 * Connects the call provider to the phone in the mobile app: tells the
 * server where to ring this phone, answers a call picked up from the
 * lock screen, and keeps an "on a call" notification up so the phone
 * keeps the microphone while the app is in the background. Does
 * nothing on the website.
 */
export function usePhoneCalls({
  accountId,
  canAnswer,
  calls,
  active,
  answer,
  hangUp,
}: PhoneCallsOptions) {
  const enabled = phoneCanRing() && !!accountId && canAnswer;
  const latest = useRef({ calls, answer, hangUp });
  useEffect(() => {
    latest.current = { calls, answer, hangUp };
  });

  // Where to ring this phone. Registering keeps the switch as it was.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const listener = (async () => {
      const push = await callPush();
      const { token } = await push.getToken().catch(() => ({ token: null }));
      if (!cancelled && token) await registerThisPhone(token);
      return push.addListener('tokenChanged', ({ token: fresh }) => {
        void registerThisPhone(fresh);
      });
    })();
    return () => {
      cancelled = true;
      void listener.then((handle) => handle.remove()).catch(() => undefined);
    };
  }, [enabled, accountId]);

  // Answer or hang up from the phone's notifications.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const handle = async (
      action: CallAction | undefined,
      callId: string | undefined
    ) => {
      if (action === 'hangup') {
        latest.current.hangUp();
        return;
      }
      if (action !== 'answer' || !callId) return;
      void callPush()
        .then((push) => push.cancelIncoming({ callId }))
        .catch(() => undefined);
      let call: Call | undefined = latest.current.calls[callId];
      if (!call) {
        const { data } = await createClient()
          .from('calls')
          .select('*')
          .eq('id', callId)
          .maybeSingle();
        call = (data as Call | null) ?? undefined;
      }
      if (!cancelled && call?.status === 'ringing') latest.current.answer(call);
    };

    const listener = (async () => {
      const push = await callPush();
      const pending = await push
        .takePendingAction()
        .catch(
          () => ({}) as Awaited<ReturnType<typeof push.takePendingAction>>
        );
      void handle(pending.action, pending.callId);
      return push.addListener('callAction', ({ action, callId }) => {
        void handle(action, callId);
      });
    })();
    return () => {
      cancelled = true;
      void listener.then((h) => h.remove()).catch(() => undefined);
    };
  }, [enabled]);

  // Keep the microphone while the app is in the background.
  const onCallWith =
    enabled && active && active.phase !== 'ended'
      ? (active.contact?.name ?? active.contact?.phone ?? '')
      : null;
  useEffect(() => {
    if (onCallWith === null) return;
    void callPush()
      .then((push) => push.startOngoing({ name: onCallWith }))
      .catch(() => undefined);
    return () => {
      void callPush()
        .then((push) => push.endOngoing())
        .catch(() => undefined);
    };
  }, [onCallWith]);
}
