'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { createClient } from '@/lib/supabase/client';
import type { Broadcast, BroadcastRecipient, MessageTemplate } from '@/types';
import { renderTemplateBody } from '@/lib/whatsapp/broadcast-message';
import {
  resolveVariables,
  fetchCustomValueIndex,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { BroadcastMessagePreview } from './message-preview';
import { PhoneCountryWarning } from '@/components/phone-country-warning';
import {
  effectiveSendSpeed,
  SendSpeedWarning,
  useBroadcastSpeedSettings,
} from './speed-warning';
import { BroadcastSpeedControl } from './send-speed';

export interface BroadcastPreview {
  template: MessageTemplate;
  body: string;
  headerText?: string;
  /** How many recipients the confirmation is about. */
  count: number;
  phone: string | null;
  /** The first of them, shown by name when there is only one. */
  recipient: BroadcastRecipient | null;
}

/**
 * The message these recipients get, rebuilt from the first of them the
 * same way the send does: pending ones for a start, failed ones for a
 * retry, or just `recipientId`.
 */
export function useBroadcastPreview(
  open: boolean,
  broadcast: Broadcast,
  recipientId: string | undefined,
  retry: boolean
): { preview: BroadcastPreview | null; failed: boolean } {
  const [preview, setPreview] = useState<BroadcastPreview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      setPreview(null);
      setFailed(false);
      const db = createClient();
      let query = db
        .from('broadcast_recipients')
        .select('*, contact:contacts(*)', { count: 'exact' })
        .eq('broadcast_id', broadcast.id);
      if (recipientId) query = query.eq('id', recipientId);
      query = query.eq('status', retry ? 'failed' : 'pending');
      const [templateResult, recipientResult] = await Promise.all([
        db
          .from('message_templates')
          .select('*')
          .eq('name', broadcast.template_name)
          .eq('language', broadcast.template_language || 'en_US')
          .maybeSingle(),
        query.order('id').limit(1),
      ]);
      if (templateResult.error || recipientResult.error || !templateResult.data)
        throw new Error('preview unavailable');
      const template = templateResult.data as MessageTemplate;
      const recipient = recipientResult.data?.[0] as unknown as
        BroadcastRecipient | undefined;
      let values = Array.isArray(recipient?.template_params)
        ? (recipient.template_params as string[])
        : [];
      if (
        !values.length &&
        recipient?.contact &&
        broadcast.template_variables
      ) {
        const custom = await fetchCustomValueIndex(db, [recipient.contact.id]);
        values = resolveVariables(
          broadcast.template_variables as Record<string, VariableMapping>,
          recipient.contact,
          custom.get(recipient.contact.id)
        );
      }
      if (!cancelled)
        setPreview({
          template,
          body: renderTemplateBody(template.body_text, values) ?? '',
          headerText: recipient?.template_header_text ?? undefined,
          count: recipientResult.count ?? 0,
          phone:
            recipient?.contact?.phone ?? recipient?.phone_attempted ?? null,
          recipient: recipient ?? null,
        });
    })().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    broadcast.id,
    broadcast.template_name,
    broadcast.template_language,
    broadcast.template_variables,
    recipientId,
    retry,
  ]);
  return { preview, failed };
}

export function SendConfirmationDialog({
  open,
  onOpenChange,
  broadcast,
  recipientId,
  busy = false,
  title,
  confirmLabel,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  broadcast: Broadcast;
  recipientId?: string;
  busy?: boolean;
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
}) {
  const t = useTranslations('Broadcasts.wizard');
  const tActivity = useTranslations('Activity');
  const tSpeed = useTranslations('BroadcastSpeed');
  const { preview, failed } = useBroadcastPreview(
    open,
    broadcast,
    recipientId,
    false
  );
  const speedSettings = useBroadcastSpeedSettings(open);
  // A speed saved here shows at once; the page's copy catches up by realtime.
  const [savedMps, setSavedMps] = useState<number | null>(null);
  const ownMps = savedMps ?? broadcast.send_mps ?? null;
  const sendSpeed = effectiveSendSpeed(ownMps, speedSettings);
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
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t('scheduleSend.confirmDesc')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <dl className="mb-5 space-y-3 text-sm">
            <div>
              <dt className="text-muted-foreground text-xs">
                {t('scheduleSend.broadcastName')}
              </dt>
              <dd className="mt-1 wrap-anywhere">{broadcast.name}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">
                {t('scheduleSend.template')}
              </dt>
              <dd className="mt-1 wrap-anywhere">
                {broadcast.template_name} · {broadcast.template_language}
              </dd>
            </div>
          </dl>
          {preview ? (
            <div className="space-y-5">
              <p className="text-sm">
                {t('scheduleSend.recipientCount', { count: preview.count })}
                {preview.phone ? ` · ${preview.phone}` : ''}
              </p>
              <div className="text-sm">
                <p className="text-muted-foreground mb-1 text-xs">
                  {tSpeed('fieldLabel')}
                </p>
                <BroadcastSpeedControl
                  broadcastId={broadcast.id}
                  ownMps={ownMps}
                  settings={speedSettings}
                  canEdit
                  editable={!busy}
                  pendingCount={preview.count}
                  onSaved={setSavedMps}
                />
              </div>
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
              <PhoneCountryWarning broadcastId={broadcast.id} recipientId={recipientId} />
              <SendSpeedWarning
                speed={sendSpeed}
                count={preview.count}
                fallback={t('scheduleSend.cannotUndo')}
              />
            </div>
          ) : failed ? (
            <p
              role="alert"
              className="rounded-lg bg-red-50 p-4 text-sm leading-relaxed text-red-800 dark:bg-red-400/10 dark:text-red-200"
            >
              {t('scheduleSend.previewUnavailable')}
            </p>
          ) : (
            <div
              role="status"
              aria-label={tActivity('loading')}
              className="text-muted-foreground flex min-h-52 items-center justify-center gap-2 text-sm"
            >
              <Loader2 className="size-4 animate-spin" />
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
            {t('cancel')}
          </Button>
          <Button
            className="h-auto min-h-10 px-5 py-2 whitespace-normal"
            disabled={busy || !preview || preview.count === 0}
            onClick={onConfirm}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
