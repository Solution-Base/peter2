'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import type { Broadcast, MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { TemplateEditor } from '@/components/settings/template-editor';
import { Step3Personalize } from './step3-personalize';
import { BroadcastCostEstimate } from './cost-estimate';
import { useCan } from '@/hooks/use-can';
import { createClient } from '@/lib/supabase/client';
import {
  bodyPlaceholderKeys,
  buttonVariables,
  HEADER_VARIABLE_KEY,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import {
  NO_HEADER_MEDIA,
  type HeaderMedia,
} from '@/lib/broadcasts/header-media';
import { isHeaderMediaKind } from '@/lib/media-specs';
import { formatScheduledAt } from '@/lib/broadcasts/schedule';

export function TemplateReviewBanner({
  broadcast,
  onChange,
}: {
  broadcast: Broadcast;
  onChange: () => Promise<void>;
}) {
  const t = useTranslations('Broadcasts.templateReview');
  const canSend = useCan('send-messages');
  const canEdit = useCan('edit-settings');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ template?: MessageTemplate } | null>(
    null
  );
  const [draft, setDraft] = useState<MessageTemplate | null>(null);
  const [variables, setVariables] = useState<Record<string, VariableMapping>>(
    {}
  );
  const [media, setMedia] = useState<HeaderMedia>(NO_HEADER_MEDIA);
  const [originalKind, setOriginalKind] =
    useState<MessageTemplate['header_type']>();
  const [originalUrl, setOriginalUrl] = useState<string>();
  const waiting = broadcast.status === 'awaiting_template';
  const review = broadcast.template_review;
  const needsAction = review === 'category_changed' || review === 'blocked';
  if (
    (!broadcast.template_category && !review) ||
    (!waiting && !needsAction && !broadcast.template_review_error)
  )
    return null;

  async function action(body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch(`/api/broadcasts/${broadcast.id}/template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setDraft(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('error'));
    } finally {
      setBusy(false);
      await onChange();
    }
  }

  async function openEdit() {
    setBusy(true);
    try {
      let template: MessageTemplate | undefined;
      if (broadcast.template_id) {
        const { data, error } = await createClient()
          .from('message_templates')
          .select('*')
          .eq('id', broadcast.template_id)
          .maybeSingle();
        if (error) throw new Error(error.message);
        if (data)
          template = {
            ...data,
            name: `${data.name.slice(0, 498)}_v_${crypto.randomUUID().slice(0, 8)}`,
            category: broadcast.template_category ?? data.category,
          };
      }
      setOriginalKind(template?.header_type);
      setOriginalUrl(template?.header_media_url);
      setEditor({ template });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('error'));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    try {
      const { data, error } = await createClient()
        .from('broadcasts')
        .update({ status: 'draft', scheduled_at: null })
        .eq('id', broadcast.id)
        .eq('status', 'awaiting_template')
        .select('id')
        .maybeSingle();
      if (error || !data) throw new Error(error?.message ?? t('changed'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('error'));
    } finally {
      setBusy(false);
      await onChange();
    }
  }

  return (
    <section
      aria-live="polite"
      className="bg-card space-y-3 rounded-xl border p-4"
    >
      <p className="font-medium">
        {review === 'blocked'
          ? t('blocked')
          : review === 'category_changed'
            ? t('changedCategory', {
                from: broadcast.template_category ?? '',
                to: broadcast.reviewed_category ?? '',
              })
            : t('waiting')}
      </p>
      {broadcast.template_review_error && (
        <p className="text-sm" role="alert">
          {broadcast.template_review_error}
        </p>
      )}
      {waiting && broadcast.scheduled_at && (
        <p className="text-muted-foreground text-sm">
          {t('scheduled', { time: formatScheduledAt(broadcast.scheduled_at) })}
        </p>
      )}
      {review === 'category_changed' && broadcast.reviewed_category && (
        <BroadcastCostEstimate
          broadcastId={broadcast.id}
          category={broadcast.reviewed_category}
          count={broadcast.total_recipients}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {review === 'category_changed' &&
          canSend &&
          broadcast.status !== 'sending' && (
            <Button
              disabled={busy}
              onClick={() =>
                action({
                  action: 'confirm',
                  templateId: broadcast.template_id,
                  category: broadcast.reviewed_category,
                })
              }
            >
              {t('confirm', { category: broadcast.reviewed_category ?? '' })}
            </Button>
          )}
        {needsAction && canEdit && broadcast.status !== 'sending' && (
          <Button variant="outline" disabled={busy} onClick={openEdit}>
            {t('edit')}
          </Button>
        )}
        {waiting && canSend && (
          <Button variant="outline" disabled={busy} onClick={cancel}>
            {t('cancel')}
          </Button>
        )}
      </div>
      {editor && (
        <TemplateEditor
          template={editor.template}
          draft
          description={t('editHint')}
          saveLabel={t('personalize')}
          onClose={() => setEditor(null)}
          onSave={async (payload) => {
            const next = {
              ...payload,
              id: crypto.randomUUID(),
              user_id: '',
              created_at: new Date().toISOString(),
            };
            const keys = [
              ...bodyPlaceholderKeys(next.body_text),
              ...buttonVariables(next).map((b) => b.key),
            ];
            if (
              next.header_type === 'text' &&
              bodyPlaceholderKeys(next.header_content).length
            )
              keys.push(HEADER_VARIABLE_KEY);
            const saved = broadcast.template_variables as
              Record<string, VariableMapping> | undefined;
            setVariables(
              Object.fromEntries(
                keys.flatMap((k) => (saved?.[k] ? [[k, saved[k]]] : []))
              )
            );
            setMedia(
              isHeaderMediaKind(next.header_type)
                ? next.header_type === originalKind &&
                  next.header_media_url === originalUrl
                  ? {
                      url: broadcast.header_media_url ?? '',
                      mediaId: broadcast.header_media_id ?? '',
                    }
                  : { url: next.header_media_url ?? '', mediaId: '' }
                : NO_HEADER_MEDIA
            );
            setDraft(next);
          }}
        />
      )}
      {draft && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDraft(null);
          }}
        >
          <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>{t('personalize')}</DialogTitle>
            </DialogHeader>
            <fieldset disabled={busy}>
              <Step3Personalize
                template={draft}
                previewBroadcastId={broadcast.id}
                variables={variables}
                onUpdate={setVariables}
                headerMedia={media}
                onHeaderMediaChange={setMedia}
                onBack={() => {
                  setEditor({ template: draft });
                  setDraft(null);
                }}
                nextLabel={t('resubmit')}
                onNext={() =>
                  action({
                    action: 'replace',
                    previousId: broadcast.template_id ?? null,
                    draftId: draft.id,
                    draft,
                    variables,
                    headerMedia: media,
                  })
                }
              />
            </fieldset>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
