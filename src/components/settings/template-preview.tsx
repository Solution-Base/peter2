'use client';
import { useTranslations } from 'next-intl';
import { BroadcastMessagePreview } from '@/components/broadcasts/message-preview';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { renderTemplateBody } from '@/lib/whatsapp/broadcast-message';
import type { MessageTemplate } from '@/types';
import { TemplateChips } from './template-editor';

/** One saved template as a WhatsApp message, filled with its own examples. */
export function TemplatePreview({
  template,
  onClose,
}: {
  template: MessageTemplate;
  onClose: () => void;
}) {
  const t = useTranslations('Settings.templates');
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="bg-popover border-border flex h-dvh max-h-dvh w-full max-w-full flex-col overflow-y-auto rounded-none sm:h-auto sm:max-h-[90dvh] sm:max-w-md sm:rounded-xl">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground pr-8 wrap-anywhere">
            {template.name}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t('dialogViewDesc')}
          </DialogDescription>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <TemplateChips template={template} />
          </div>
        </DialogHeader>
        <BroadcastMessagePreview
          template={template}
          bodyText={
            renderTemplateBody(
              template.body_text,
              template.sample_values?.body ?? []
            ) ?? ''
          }
          headerText={template.sample_values?.header?.[0]}
        />
      </DialogContent>
    </Dialog>
  );
}
