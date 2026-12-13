'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import {
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneIncoming,
  PhoneOff,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { formatCallDuration } from '@/lib/calls/format';
import type { Call } from '@/types';

import { useCalls, type ActiveCall, type CallContact } from './call-provider';

function contactLabel(
  contact: CallContact | null | undefined,
  fallback: string
) {
  return contact?.name || contact?.phone || fallback;
}

/**
 * Cards for the calls ringing right now, bottom right on wide screens
 * and across the bottom on phones. Answer and Decline act on one call;
 * whoever answers first gets it and the card closes for everyone else.
 */
export function IncomingCalls() {
  const calls = useCalls();
  if (!calls || calls.ringing.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-stretch gap-2 p-3 sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-96 sm:p-0">
      {calls.ringing.map((call) => (
        <IncomingCallCard key={call.id} call={call} />
      ))}
    </div>
  );
}

function IncomingCallCard({ call }: { call: Call }) {
  const t = useTranslations('Calls');
  const calls = useCalls()!;
  const contact = call.contact_id ? calls.contacts[call.contact_id] : null;
  const name = contactLabel(contact, t('unknownCaller'));
  const error = calls.cardErrors[call.id];
  const busy = calls.busyCallId === call.id;
  const onAnotherCall = calls.active !== null && calls.active.phase !== 'ended';
  const titleId = `call-${call.id}-title`;
  const descId = `call-${call.id}-desc`;

  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      className="bg-popover text-popover-foreground pointer-events-auto rounded-xl border p-4 shadow-lg"
    >
      <div className="flex items-center gap-3">
        <span className="relative flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
          <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/20 motion-reduce:hidden" />
          <PhoneIncoming className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p id={titleId} className="truncate font-medium">
            {name}
          </p>
          <p id={descId} className="text-muted-foreground truncate text-sm">
            {contact && contact.name !== contact.phone
              ? `${t('incoming')} · ${contact.phone}`
              : t('incoming')}
          </p>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-destructive mt-3 text-sm">
          {error}
        </p>
      )}
      {onAnotherCall && !error && (
        <p className="text-muted-foreground mt-3 text-sm">
          {t('onAnotherCall')}
        </p>
      )}
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => calls.decline(call)}
        >
          <PhoneOff aria-hidden="true" />
          {t('decline')}
        </Button>
        <Button
          type="button"
          disabled={busy || onAnotherCall || !call.offer_sdp}
          onClick={() => calls.answer(call)}
          className="bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500"
        >
          {busy ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Phone aria-hidden="true" />
          )}
          {busy ? t('answering') : t('answer')}
        </Button>
      </div>
    </div>
  );
}

/** The call this tab is on, under the header on every page. */
export function ActiveCallBar() {
  const calls = useCalls();
  const active = calls?.active;
  if (!calls || !active) return null;
  return (
    <ActiveCallBarView
      active={active}
      now={calls.now}
      onHangUp={calls.hangUp}
      onToggleMute={calls.toggleMute}
    />
  );
}

function ActiveCallBarView({
  active,
  now,
  onHangUp,
  onToggleMute,
}: {
  active: ActiveCall;
  now: number;
  onHangUp: () => void;
  onToggleMute: () => void;
}) {
  const t = useTranslations('Calls');
  const name = contactLabel(active.contact, t('unknownCaller'));
  const ended = active.phase === 'ended';
  const elapsed =
    active.startedAt !== null
      ? Math.max(
          0,
          Math.floor(((active.endedAt ?? now) - active.startedAt) / 1000)
        )
      : null;

  let state: string;
  if (ended && elapsed !== null)
    state = t('endedAfter', { duration: formatCallDuration(elapsed) });
  else if (ended && active.outcome === 'rejected') state = t('bubble.rejected');
  else if (ended && active.outcome === 'unanswered')
    state = t('bubble.unanswered');
  else if (ended && active.outcome === 'failed') state = t('bubble.failed');
  else if (ended) state = t('ended');
  else if (active.phase === 'calling') state = t('calling');
  else if (active.phase === 'connecting') state = t('connecting');
  else state = formatCallDuration(elapsed ?? 0);

  return (
    <div
      role="status"
      className={`flex items-center gap-3 border-b px-4 py-2 text-sm ${
        ended
          ? 'bg-muted text-muted-foreground'
          : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-950 dark:text-emerald-100'
      }`}
    >
      <span
        aria-hidden="true"
        className={`size-2 shrink-0 rounded-full ${ended ? 'bg-muted-foreground' : 'animate-pulse bg-emerald-500 motion-reduce:animate-none'}`}
      />
      <p className="min-w-0 flex-1 truncate">
        {active.conversationId ? (
          <Link
            href={`/inbox?c=${active.conversationId}`}
            className="font-medium underline-offset-4 hover:underline"
          >
            {name}
          </Link>
        ) : (
          <span className="font-medium">{name}</span>
        )}
        <span className="ml-2 tabular-nums">{state}</span>
      </p>
      {!ended && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-pressed={active.muted}
            disabled={active.phase !== 'active'}
            onClick={onToggleMute}
          >
            {active.muted ? (
              <MicOff aria-hidden="true" />
            ) : (
              <Mic aria-hidden="true" />
            )}
            {active.muted ? t('unmute') : t('mute')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={onHangUp}
          >
            <PhoneOff aria-hidden="true" />
            {t('end')}
          </Button>
        </>
      )}
    </div>
  );
}
