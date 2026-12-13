'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslations } from 'next-intl';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import {
  answerOffer,
  applyAnswer,
  createOffer,
  MicrophoneError,
  waitForConnected,
  type AudioSession,
} from '@/lib/calls/webrtc';
import { startRingtone, stopRingtone } from '@/lib/calls/ringtone';
import type { Call } from '@/types';
import { usePhoneCalls } from './use-phone-calls';

/** Meta gives up on an unanswered call after 30 to 60 seconds. */
const RING_WINDOW_MS = 75_000;
const CONNECT_TIMEOUT_MS = 15_000;
const ENDED_NOTICE_MS = 4_000;

const TERMINAL = new Set([
  'ended',
  'missed',
  'declined',
  'rejected',
  'unanswered',
  'failed',
]);

export interface CallContact {
  name: string;
  phone: string;
}

export interface ActiveCall {
  /** Null for a call we're placing until Meta has taken it. */
  callId: string | null;
  direction: 'inbound' | 'outbound';
  conversationId: string | null;
  contact: CallContact | null;
  /** calling: we're ringing the customer. */
  phase: 'calling' | 'connecting' | 'active' | 'ended';
  /** When audio started, for the timer. */
  startedAt: number | null;
  endedAt: number | null;
  muted: boolean;
  /** How the call ended, when the server said. */
  outcome?: Call['status'];
}

interface CallContextValue {
  ringing: Call[];
  /** The provider's clock, for timers. */
  now: number;
  contacts: Record<string, CallContact>;
  cardErrors: Record<string, string>;
  busyCallId: string | null;
  active: ActiveCall | null;
  answer: (call: Call) => void;
  decline: (call: Call) => void;
  /** Rings a customer. Resolves with an error message, or null once it's ringing. */
  startCall: (target: {
    conversationId: string;
    contact: CallContact;
  }) => Promise<string | null>;
  hangUp: () => void;
  toggleMute: () => void;
}

const CallContext = createContext<CallContextValue | null>(null);

export function useCalls(): CallContextValue | null {
  return useContext(CallContext);
}

async function postAction(callId: string, body: Record<string, unknown>) {
  const response = await fetch(`/api/whatsapp/calls/${callId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, data };
}

function isFreshRinging(call: Call, now: number) {
  return (
    call.direction === 'inbound' &&
    call.status === 'ringing' &&
    now - new Date(call.created_at).getTime() < RING_WINDOW_MS
  );
}

/**
 * Rings everyone who can reply when a customer calls, and holds the one
 * call this tab is on. Every member's tab hears every call; answering
 * is a claim on the server, so the first person to answer gets it and
 * the card closes everywhere else.
 */
export function CallProvider({ children }: { children: ReactNode }) {
  const { accountId } = useAuth();
  const canAnswer = useCan('reply-messages');
  const t = useTranslations('Calls');

  const [calls, setCalls] = useState<Record<string, Call>>({});
  const [contacts, setContacts] = useState<Record<string, CallContact>>({});
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [busyCallId, setBusyCallId] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveCall | null>(null);
  /** Ticks once a second while it matters, for the ring window and timer. */
  const [now, setNow] = useState(() => Date.now());
  const sessionRef = useRef<AudioSession | null>(null);
  const activeRef = useRef<ActiveCall | null>(null);
  const requestedContacts = useRef(new Set<string>());

  useEffect(() => {
    activeRef.current = active;
  });

  const closeSession = useCallback(() => {
    sessionRef.current?.close();
    sessionRef.current = null;
  }, []);

  const finishActive = useCallback(
    (outcome?: Call['status']) => {
      closeSession();
      setActive((current) =>
        current && current.phase !== 'ended'
          ? { ...current, phase: 'ended', endedAt: Date.now(), outcome }
          : current
      );
    },
    [closeSession]
  );

  const upsert = useCallback(
    (call: Call) => {
      setCalls((prev) => ({ ...prev, [call.id]: call }));
      const current = activeRef.current;
      if (current?.callId === call.id && TERMINAL.has(call.status))
        finishActive(call.status);
    },
    [finishActive]
  );

  // Realtime feed of this account's calls, plus a catch-up read of any
  // still ringing whenever the channel (re)connects.
  useEffect(() => {
    if (!accountId || !canAnswer) return;
    const supabase = createClient();
    let cancelled = false;

    const catchUp = async () => {
      const since = new Date(Date.now() - RING_WINDOW_MS).toISOString();
      const { data } = await supabase
        .from('calls')
        .select('*')
        .eq('account_id', accountId)
        .eq('status', 'ringing')
        .gte('created_at', since);
      if (cancelled || !data) return;
      for (const call of data as Call[]) upsert(call);
    };

    const channel = supabase
      .channel(`calls:${accountId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'calls',
          filter: `account_id=eq.${accountId}`,
        },
        (payload) => {
          if (payload.eventType === 'DELETE') return;
          upsert(payload.new as Call);
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') void catchUp();
      });

    const onVisible = () => {
      if (document.visibilityState === 'visible') void catchUp();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void supabase.removeChannel(channel);
    };
  }, [accountId, canAnswer, upsert]);

  // Cheap to recompute, and the once-a-second tick below has to
  // re-check the ring window, so this isn't memoised.
  const ringing = Object.values(calls)
    .filter((call) => isFreshRinging(call, now) && call.id !== active?.callId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  // Re-render once a second while something rings or a call is on, for
  // the ring window and the call timer.
  const ticking = ringing.length > 0 || active?.phase === 'active';
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);

  // Who's calling.
  const ringingContactIds = ringing
    .map((call) => call.contact_id ?? '')
    .join(',');
  useEffect(() => {
    const missing = ringingContactIds
      .split(',')
      .filter((id) => !!id && !requestedContacts.current.has(id));
    if (missing.length === 0) return;
    for (const id of missing) requestedContacts.current.add(id);
    void (async () => {
      const { data } = await createClient()
        .from('contacts')
        .select('id, name, profile_name, phone')
        .in('id', missing);
      if (!data) return;
      setContacts((prev) => {
        const next = { ...prev };
        for (const row of data as {
          id: string;
          name: string | null;
          profile_name: string | null;
          phone: string;
        }[]) {
          next[row.id] = {
            name: row.name || row.profile_name || row.phone,
            phone: row.phone,
          };
        }
        return next;
      });
    })();
  }, [ringingContactIds]);

  // Ring while a call waits and this tab isn't already on one.
  const shouldRing = ringing.length > 0 && !active;
  useEffect(() => {
    if (!shouldRing) return;
    startRingtone();
    let notification: Notification | null = null;
    if (
      document.visibilityState === 'hidden' &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      notification = new Notification(t('notificationTitle'), {
        body: t('notificationBody'),
        tag: 'whatsapp-call',
      });
      notification.onclick = () => window.focus();
    }
    return () => {
      stopRingtone();
      notification?.close();
    };
  }, [shouldRing, t]);

  // Hide the "call ended" bar after a moment.
  useEffect(() => {
    if (active?.phase !== 'ended') return;
    const timer = setTimeout(() => setActive(null), ENDED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [active?.phase]);

  // Leaving the page drops the audio, so ask first.
  const onCall = active !== null && active.phase !== 'ended';
  useEffect(() => {
    if (!onCall) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [onCall]);

  const setCardError = useCallback((callId: string, message: string | null) => {
    setCardErrors((prev) => {
      const next = { ...prev };
      if (message) next[callId] = message;
      else delete next[callId];
      return next;
    });
  }, []);

  const answer = useCallback(
    (call: Call) => {
      if (activeRef.current && activeRef.current.phase !== 'ended') return;
      if (!call.offer_sdp) return;
      setBusyCallId(call.id);
      setCardError(call.id, null);
      void (async () => {
        let session: AudioSession | null = null;
        try {
          const prepared = await answerOffer(call.offer_sdp!);
          session = prepared.session;
          const claim = await postAction(call.id, {
            action: 'answer',
            sdp: prepared.sdp,
          });
          if (!claim.ok) {
            session.close();
            setCardError(
              call.id,
              claim.status === 409
                ? t('answeredElsewhere')
                : claim.data?.error || t('answerFailed')
            );
            return;
          }
          sessionRef.current = session;
          setActive({
            callId: call.id,
            direction: 'inbound',
            conversationId: call.conversation_id,
            contact: call.contact_id
              ? (contacts[call.contact_id] ?? null)
              : null,
            phase: 'connecting',
            startedAt: null,
            endedAt: null,
            muted: false,
          });
          setBusyCallId(null);

          try {
            await waitForConnected(session.pc, CONNECT_TIMEOUT_MS);
          } catch {
            await postAction(call.id, { action: 'end' });
            throw new Error(t('audioFailed'));
          }
          const accept = await postAction(call.id, { action: 'accept' });
          if (!accept.ok)
            throw new Error(accept.data?.error || t('answerFailed'));
          setActive((current) =>
            current?.callId === call.id && current.phase === 'connecting'
              ? { ...current, phase: 'active', startedAt: Date.now() }
              : current
          );
          session.pc.addEventListener('connectionstatechange', () => {
            if (session?.pc.connectionState === 'failed') {
              void postAction(call.id, { action: 'end' });
              finishActive();
            }
          });
        } catch (error) {
          if (sessionRef.current === session) finishActive();
          else session?.close();
          const message =
            error instanceof MicrophoneError
              ? error.reason === 'denied'
                ? t('micDenied')
                : t('micUnavailable')
              : error instanceof Error
                ? error.message
                : t('answerFailed');
          setCardError(call.id, message);
        } finally {
          setBusyCallId((id) => (id === call.id ? null : id));
        }
      })();
    },
    [contacts, finishActive, setCardError, t]
  );

  const decline = useCallback(
    (call: Call) => {
      setBusyCallId(call.id);
      void (async () => {
        const result = await postAction(call.id, { action: 'decline' });
        if (!result.ok && result.status !== 409)
          setCardError(call.id, result.data?.error || t('declineFailed'));
        setBusyCallId((id) => (id === call.id ? null : id));
      })();
    },
    [setCardError, t]
  );

  const micMessage = useCallback(
    (error: unknown, fallback: string) =>
      error instanceof MicrophoneError
        ? error.reason === 'denied'
          ? t('micDenied')
          : t('micUnavailable')
        : error instanceof Error && error.message
          ? error.message
          : fallback,
    [t]
  );

  /** Set when someone hangs up before Meta has given the call an id. */
  const cancelledRef = useRef(false);

  const startCall = useCallback(
    async (target: { conversationId: string; contact: CallContact }) => {
      if (activeRef.current && activeRef.current.phase !== 'ended') {
        return t('onAnotherCallShort');
      }
      cancelledRef.current = false;
      let session: AudioSession;
      let sdp: string;
      try {
        ({ session, sdp } = await createOffer());
      } catch (error) {
        return micMessage(error, t('callFailed'));
      }
      sessionRef.current = session;
      setActive({
        callId: null,
        direction: 'outbound',
        conversationId: target.conversationId,
        contact: target.contact,
        phase: 'calling',
        startedAt: null,
        endedAt: null,
        muted: false,
      });

      const response = await fetch('/api/whatsapp/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: target.conversationId, sdp }),
      }).catch(() => null);
      const data = await response?.json().catch(() => null);
      if (!response?.ok || !data?.call?.id) {
        closeSession();
        setActive(null);
        return data?.error || t('callFailed');
      }
      const callId = data.call.id as string;
      if (cancelledRef.current) {
        void postAction(callId, { action: 'end' });
        return null;
      }
      setActive((current) =>
        current && current.callId === null ? { ...current, callId } : current
      );
      session.pc.addEventListener('connectionstatechange', () => {
        if (session.pc.connectionState === 'failed') {
          void postAction(callId, { action: 'end' });
          finishActive();
        }
      });
      return null;
    },
    [closeSession, finishActive, micMessage, t]
  );

  // A call we placed: connect the audio once Meta sends its answer, and
  // start the timer when the customer picks up.
  const placed =
    active?.direction === 'outbound' && active.callId
      ? calls[active.callId]
      : undefined;
  useEffect(() => {
    if (!placed) return;
    const session = sessionRef.current;
    if (placed.answer_sdp && session) {
      applyAnswer(session, placed.answer_sdp).catch(() => {
        void postAction(placed.id, { action: 'end' });
        finishActive();
      });
    }
    if (placed.status === 'active') {
      setActive((current) =>
        current?.callId === placed.id && current.phase === 'calling'
          ? {
              ...current,
              phase: 'active',
              startedAt: placed.answered_at
                ? Math.min(Date.now(), new Date(placed.answered_at).getTime())
                : Date.now(),
            }
          : current
      );
    }
  }, [placed, finishActive]);

  const hangUp = useCallback(() => {
    const current = activeRef.current;
    if (!current || current.phase === 'ended') return;
    finishActive();
    if (current.callId) void postAction(current.callId, { action: 'end' });
    else cancelledRef.current = true;
  }, [finishActive]);

  const toggleMute = useCallback(() => {
    setActive((current) => {
      if (!current) return current;
      sessionRef.current?.setMuted(!current.muted);
      return { ...current, muted: !current.muted };
    });
  }, []);

  usePhoneCalls({ accountId, canAnswer, calls, active, answer, hangUp });

  // Drop the audio if the whole shell unmounts (sign-out).
  useEffect(() => closeSession, [closeSession]);

  const value: CallContextValue = {
    ringing,
    now,
    contacts,
    cardErrors,
    busyCallId,
    active,
    answer,
    decline,
    startCall,
    hangUp,
    toggleMute,
  };

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}
