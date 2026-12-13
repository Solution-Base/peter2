'use client';

import { useCallback, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, Phone, PhoneForwarded, RotateCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Textarea } from '@/components/ui/textarea';
import type { CallPermissionResponse } from '@/lib/whatsapp/calling';

import { useCalls } from './call-provider';

type State =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; permission: CallPermissionResponse }
  | { kind: 'requested' };

/**
 * The Call button in a chat's header. Opening it checks with WhatsApp
 * whether the customer lets this number call them: if they do, Call
 * rings them; if not, it offers to ask them in the chat first.
 */
export function CallButton({
  conversationId,
  name,
  phone,
}: {
  conversationId: string;
  name: string;
  phone: string;
}) {
  const t = useTranslations('Calls.button');
  const locale = useLocale();
  const calls = useCalls();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const onCall = calls?.active != null && calls.active.phase !== 'ended';

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const response = await fetch(
        `/api/whatsapp/calls/permission?conversationId=${encodeURIComponent(conversationId)}`
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setState({ kind: 'error', message: data?.error || t('loadFailed') });
        return;
      }
      setState({ kind: 'ready', permission: data as CallPermissionResponse });
    } catch {
      setState({ kind: 'error', message: t('loadFailed') });
    }
  }, [conversationId, t]);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setText(t('requestDefault'));
      void load();
    }
  };

  const call = async () => {
    if (!calls) return;
    setBusy(true);
    const error = await calls.startCall({
      conversationId,
      contact: { name, phone },
    });
    setBusy(false);
    if (error) toast.error(error);
    else setOpen(false);
  };

  const ask = async () => {
    setBusy(true);
    try {
      const response = await fetch('/api/whatsapp/calls/permission', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, text }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) toast.error(data?.error || t('requestFailed'));
      else setState({ kind: 'requested' });
    } catch {
      toast.error(t('requestFailed'));
    } finally {
      setBusy(false);
    }
  };

  if (!calls) return null;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        disabled={onCall}
        aria-label={t('open')}
        title={onCall ? t('onCall') : t('open')}
        className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:opacity-60"
      >
        <Phone className="h-4 w-4" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-3 p-3">
        <p className="text-sm font-medium">{t('title', { name })}</p>
        {state.kind === 'loading' && (
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('checking')}
          </p>
        )}
        {state.kind === 'error' && (
          <>
            <p role="alert" className="text-destructive text-sm">
              {state.message}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
            >
              <RotateCw aria-hidden="true" />
              {t('retry')}
            </Button>
          </>
        )}
        {state.kind === 'requested' && (
          <p className="text-muted-foreground text-sm">{t('requested')}</p>
        )}
        {state.kind === 'ready' && (
          <PermissionBody
            permission={state.permission}
            locale={locale}
            text={text}
            onTextChange={setText}
            busy={busy}
            onCall={() => void call()}
            onAsk={() => void ask()}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

function PermissionBody({
  permission,
  locale,
  text,
  onTextChange,
  busy,
  onCall,
  onAsk,
}: {
  permission: CallPermissionResponse;
  locale: string;
  text: string;
  onTextChange: (text: string) => void;
  busy: boolean;
  onCall: () => void;
  onAsk: () => void;
}) {
  const t = useTranslations('Calls.button');

  if (permission.permission !== 'none') {
    const until =
      permission.permission === 'temporary' && permission.expiresAt
        ? new Intl.DateTimeFormat(locale, {
            dateStyle: 'medium',
            timeStyle: 'short',
          }).format(new Date(permission.expiresAt * 1000))
        : null;
    return (
      <>
        <p className="text-muted-foreground text-sm">
          {until ? t('allowedUntil', { date: until }) : t('allowed')}
        </p>
        {!permission.canCall && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            {t('limitReached')}
          </p>
        )}
        <Button
          type="button"
          disabled={busy || !permission.canCall}
          onClick={onCall}
        >
          {busy ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Phone aria-hidden="true" />
          )}
          {t('call')}
        </Button>
        <p className="text-muted-foreground text-xs">{t('costNote')}</p>
      </>
    );
  }

  if (!permission.windowOpen) {
    return <p className="text-muted-foreground text-sm">{t('windowClosed')}</p>;
  }
  if (!permission.canRequest) {
    return <p className="text-muted-foreground text-sm">{t('requestLimit')}</p>;
  }
  return (
    <>
      <p className="text-muted-foreground text-sm">{t('notAllowed')}</p>
      <label className="sr-only" htmlFor="call-request-text">
        {t('requestLabel')}
      </label>
      <Textarea
        id="call-request-text"
        value={text}
        maxLength={1024}
        rows={3}
        onChange={(event) => onTextChange(event.target.value)}
      />
      <Button
        type="button"
        variant="outline"
        disabled={busy || !text.trim()}
        onClick={onAsk}
      >
        {busy ? (
          <Loader2 className="animate-spin" aria-hidden="true" />
        ) : (
          <PhoneForwarded aria-hidden="true" />
        )}
        {t('ask')}
      </Button>
    </>
  );
}
