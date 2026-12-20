'use client';

import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import {
  AlertTriangle,
  ChevronDown,
  Loader2,
  RotateCw,
  UserX,
  X,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { PhoneCountryWarning } from '@/components/phone-country-warning';
import { createClient } from '@/lib/supabase/client';
import { contactDisplayName } from '@/lib/contacts/display-name';
import { numberChanged } from '@/lib/broadcasts/variables';
import type { Broadcast } from '@/types';
import { BroadcastMessagePreview } from './message-preview';
import { BroadcastSpeedControl } from './send-speed';
import { useBroadcastPreview } from './send-confirmation-dialog';
import {
  effectiveSendSpeed,
  SendSpeedWarning,
  useBroadcastSpeedSettings,
} from './speed-warning';

/** What a retry is about to resend (broadcast_retry_summary, migration 086). */
export interface RetrySummary {
  total: number;
  reasons: { reason: string; count: number }[];
  other: number;
  tries: { once: number; twice: number; more: number };
  changed: number;
  no_contact: number;
}

/**
 * Confirmation before resending failed recipients: who, why they failed
 * and how often they were tried, the speed, and the message (folded away,
 * since it is the one they were already sent).
 */
export function RetryConfirmationDialog({
  open,
  onOpenChange,
  broadcast,
  recipientId,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  broadcast: Broadcast;
  /** Retry just this recipient; all failed ones when left out. */
  recipientId?: string;
  busy?: boolean;
  onConfirm: () => void;
}) {
  const t = useTranslations('Broadcasts.retry');
  const tWizard = useTranslations('Broadcasts.wizard');
  const tActivity = useTranslations('Activity');
  const tSpeed = useTranslations('BroadcastSpeed');
  const format = useFormatter();
  const { preview, failed } = useBroadcastPreview(
    open,
    broadcast,
    recipientId,
    true
  );
  const [summary, setSummary] = useState<{
    key: string;
    value: RetrySummary | null;
  } | null>(null);
  const summaryKey = `${broadcast.id}:${recipientId ?? ''}`;
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    createClient()
      .rpc('broadcast_retry_summary', {
        p_broadcast_id: broadcast.id,
        ...(recipientId ? { p_recipient_id: recipientId } : {}),
      })
      .then(({ data, error }) => {
        if (!cancelled)
          setSummary({
            key: summaryKey,
            value: error ? null : (data as RetrySummary),
          });
      });
    return () => {
      cancelled = true;
    };
  }, [open, broadcast.id, recipientId, summaryKey]);
  const facts = summary?.key === summaryKey ? summary.value : null;

  const speedSettings = useBroadcastSpeedSettings(open);
  // A speed saved here shows at once; the page's copy catches up by realtime.
  const [savedMps, setSavedMps] = useState<number | null>(null);
  const ownMps = savedMps ?? broadcast.send_mps ?? null;
  const sendSpeed = effectiveSendSpeed(ownMps, speedSettings);

  const count = preview?.count ?? 0;
  const single = Boolean(recipientId);
  const recipient = preview?.recipient ?? null;
  const name = recipient?.contact
    ? contactDisplayName(recipient.contact)
    : null;
  const title = single
    ? name
      ? t('titleOne', { name })
      : t('titleOneUnknown')
    : t('title', { count: facts?.total ?? count });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent
        className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl [&>[data-slot=dialog-close]]:size-10"
        showCloseButton={!busy}
      >
        <DialogHeader className="border-border shrink-0 border-b px-5 py-5 pr-14">
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {preview ? (
            <div className="space-y-5 text-sm">
              {single && recipient && (
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
                  <dt className="text-muted-foreground">{t('number')}</dt>
                  <dd className="wrap-anywhere">
                    {recipient.contact?.phone ?? recipient.phone_attempted}
                    {numberChanged(recipient) && (
                      <span className="mt-0.5 flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="size-3 shrink-0" aria-hidden />
                        {t('changedOne', {
                          phone: recipient.phone_attempted ?? '',
                        })}
                      </span>
                    )}
                  </dd>
                  <dt className="text-muted-foreground">{t('lastError')}</dt>
                  <dd className="wrap-anywhere text-red-700 dark:text-red-300">
                    {recipient.error_message?.trim() || t('unknownError')}
                  </dd>
                  <dt className="text-muted-foreground">{t('triedSoFar')}</dt>
                  <dd className="tabular-nums">
                    {t('times', { count: recipient.attempt_count ?? 1 })}
                  </dd>
                </dl>
              )}

              {!single && facts && facts.total > 0 && (
                <section aria-labelledby="retry-reasons" className="space-y-2">
                  <h3
                    id="retry-reasons"
                    className="text-muted-foreground text-xs font-medium"
                  >
                    {t('whyFailed')}
                  </h3>
                  <ul className="border-border divide-border divide-y rounded-lg border">
                    {[
                      ...facts.reasons,
                      ...(facts.other > 0
                        ? [{ reason: t('otherReasons'), count: facts.other }]
                        : []),
                    ].map(({ reason, count: n }) => (
                      <li
                        key={reason}
                        className="flex items-start justify-between gap-3 px-3 py-2"
                      >
                        <span className="min-w-0 wrap-anywhere">{reason}</span>
                        <span className="text-foreground shrink-0 font-medium tabular-nums">
                          {format.number(n)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-muted-foreground text-xs">
                    {t('tries', {
                      once: facts.tries.once,
                      twice: facts.tries.twice,
                      more: facts.tries.more,
                    })}
                  </p>
                  {facts.changed > 0 && (
                    <p className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">
                      <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden />
                      {t('changed', { count: facts.changed })}
                    </p>
                  )}
                  {facts.no_contact > 0 && (
                    <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
                      <UserX className="mt-px size-3.5 shrink-0" aria-hidden />
                      {t('noContact', { count: facts.no_contact })}
                    </p>
                  )}
                </section>
              )}

              <div>
                <p className="text-muted-foreground mb-1 text-xs">
                  {tSpeed('fieldLabel')}
                </p>
                <BroadcastSpeedControl
                  broadcastId={broadcast.id}
                  ownMps={ownMps}
                  settings={speedSettings}
                  canEdit
                  editable={!busy}
                  pendingCount={count}
                  onSaved={setSavedMps}
                />
              </div>

              <details className="group border-border rounded-lg border">
                <summary className="hover:bg-muted/50 focus-visible:ring-ring flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 truncate">
                    {t('message', {
                      template: broadcast.template_name,
                    })}
                  </span>
                  <ChevronDown
                    className="size-4 shrink-0 transition-transform group-open:rotate-180"
                    aria-hidden
                  />
                </summary>
                <div className="p-3 pt-0">
                  <BroadcastMessagePreview
                    template={preview.template}
                    bodyText={preview.body}
                    headerText={preview.headerText}
                    mediaUrl={
                      broadcast.header_media_url ||
                      (broadcast.header_media_id
                        ? `/api/whatsapp/media/${broadcast.header_media_id}`
                        : undefined)
                    }
                  />
                </div>
              </details>

              <PhoneCountryWarning
                broadcastId={broadcast.id}
                recipientId={recipientId}
                retry
              />
              <SendSpeedWarning
                speed={sendSpeed}
                count={count}
                fallback={tWizard('scheduleSend.cannotUndo')}
              />
            </div>
          ) : failed ? (
            <p
              role="alert"
              className="rounded-lg bg-red-50 p-4 text-sm leading-relaxed text-red-800 dark:bg-red-400/10 dark:text-red-200"
            >
              {tWizard('scheduleSend.previewUnavailable')}
            </p>
          ) : (
            <div
              role="status"
              aria-label={tActivity('loading')}
              className="text-muted-foreground flex min-h-52 items-center justify-center gap-2 text-sm"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {tActivity('loading')}
            </div>
          )}
        </div>
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-col px-5 py-4 sm:flex-row">
          <Button
            variant="outline"
            className="h-auto min-h-10 px-4 py-2 whitespace-normal"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            <X className="size-4" aria-hidden />
            {tWizard('cancel')}
          </Button>
          <Button
            className="h-auto min-h-10 px-5 py-2 whitespace-normal"
            disabled={busy || !preview || count === 0}
            onClick={onConfirm}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <RotateCw className="size-4" aria-hidden />
            )}
            {single ? t('confirmOne') : t('confirm', { count })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
