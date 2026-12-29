'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import {
  CategoryChip,
  TemplateEditor,
} from '@/components/settings/template-editor';
import { useAuth } from '@/hooks/use-auth';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Loader2,
  ArrowRight,
  ArrowLeft,
  Plus,
  Pencil,
  Lock,
  Clock,
  FilePen,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { broadcastDraftTemplate } from '@/lib/broadcasts/template-draft';
import { cn } from '@/lib/utils';

interface Step1Props {
  selectedTemplate: MessageTemplate | null;
  /** The template written for this broadcast, kept while another is picked. */
  draft: MessageTemplate | null;
  onSelect: (template: MessageTemplate) => void;
  onNext: () => void;
  onBack: () => void;
}

const cardClass =
  'flex min-w-0 scroll-mb-48 flex-col gap-3 rounded-xl border p-4 text-left transition-colors';
const selectedClass = 'border-primary bg-primary/5 ring-primary/30 ring-1';
const idleClass = 'border-border bg-card/50 hover:bg-card';

export function Step1ChooseTemplate({
  selectedTemplate,
  draft,
  onSelect,
  onNext,
  onBack,
}: Step1Props) {
  const t = useTranslations('Broadcasts.wizard');
  const review = useTranslations('Broadcasts.templateReview');
  const { user, canEditSettings } = useAuth();
  const [editor, setEditor] = useState<'create' | 'edit' | null>(null);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function fetchTemplates() {
      try {
        const supabase = createClient();
        // Only APPROVED templates can be sent via Meta — anything else
        // would 400 at broadcast time. Hide them rather than letting
        // the user pick a template that will fail.
        const { data, error: fetchError } = await supabase
          .from('message_templates')
          .select('*')
          .eq('status', 'APPROVED')
          .order('created_at', { ascending: false });

        if (fetchError) throw fetchError;
        setTemplates(data ?? []);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : t('chooseTemplate.errorLoad')
        );
      } finally {
        setLoading(false);
      }
    }

    fetchTemplates();
  }, []);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="text-primary h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error}</p>
      </div>
    );
  }

  const draftSelected = Boolean(draft && selectedTemplate?.id === draft.id);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <div>
        <h2 className="text-foreground text-lg font-semibold">
          {t('chooseTemplate.title')}
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">
          {canEditSettings
            ? review('chooseHint')
            : t('chooseTemplate.subtitle')}
        </p>
      </div>

      {editor && (
        <TemplateEditor
          draft
          template={editor === 'edit' && draft ? draft : undefined}
          description={review('draftHint')}
          saveLabel={review('useDraft')}
          onClose={() => setEditor(null)}
          onSave={async (payload) => {
            onSelect(
              broadcastDraftTemplate(payload, {
                // Editing keeps the draft's id, so the wizard knows it is
                // the same template and keeps what was set up for it.
                existing: editor === 'edit' ? draft : null,
                userId: user!.id,
              })
            );
          }}
        />
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {canEditSettings ? (
          <button
            type="button"
            onClick={() => setEditor('create')}
            className={cn(
              cardClass,
              'border-border hover:border-primary/60 hover:bg-primary/5 focus-visible:ring-ring items-center justify-center border-dashed text-center outline-none focus-visible:ring-2 sm:min-h-36'
            )}
          >
            <span className="bg-primary/10 text-primary flex size-9 items-center justify-center rounded-full">
              <Plus className="size-4" aria-hidden />
            </span>
            <span className="space-y-1">
              <span className="text-foreground block text-sm font-medium">
                {review('create')}
              </span>
              <span className="text-muted-foreground block text-xs">
                {review('createHint')}
              </span>
            </span>
          </button>
        ) : (
          <div
            aria-disabled="true"
            className={cn(
              cardClass,
              'border-border bg-muted/30 cursor-not-allowed items-center justify-center border-dashed text-center sm:min-h-36'
            )}
          >
            <span className="bg-muted text-muted-foreground flex size-9 items-center justify-center rounded-full">
              <Lock className="size-4" aria-hidden />
            </span>
            <span className="space-y-1">
              <span className="text-muted-foreground block text-sm font-medium">
                {review('create')}
              </span>
              <span className="text-muted-foreground block text-xs">
                {review('adminOnly')}
              </span>
            </span>
          </div>
        )}

        {draft && (
          <div
            className={cn(
              cardClass,
              'p-0',
              draftSelected ? selectedClass : idleClass
            )}
          >
            <button
              type="button"
              aria-pressed={draftSelected}
              onClick={() => onSelect(draft)}
              className="focus-visible:ring-ring flex min-w-0 flex-1 flex-col gap-3 rounded-t-xl p-4 pb-0 text-left outline-none focus-visible:ring-2"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="text-foreground min-w-0 flex-1 text-sm font-medium break-words">
                  {draft.name}
                </h3>
                <span className="flex shrink-0 flex-wrap gap-1.5">
                  <Badge className="text-muted-foreground border border-slate-600/30 bg-slate-600/20 text-xs">
                    <FilePen data-icon="inline-start" aria-hidden />
                    {review('draftChip')}
                  </Badge>
                  <CategoryChip category={draft.category} />
                </span>
              </div>
              <p className="text-muted-foreground line-clamp-3 text-xs">
                {draft.body_text}
              </p>
              <p className="text-muted-foreground flex items-start gap-1.5 text-[11px] leading-snug">
                <Clock className="mt-px size-3 shrink-0" aria-hidden />
                {review('draftCardHint')}
              </p>
            </button>
            <div className="flex items-center justify-end gap-2 px-4 pb-3">
              {canEditSettings && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setEditor('edit')}
                >
                  <Pencil aria-hidden />
                  {review('edit')}
                </Button>
              )}
            </div>
          </div>
        )}

        {templates.map((template) => {
          const isSelected = selectedTemplate?.id === template.id;
          return (
            <button
              key={template.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelect(template)}
              className={cn(
                cardClass,
                'focus-visible:ring-ring outline-none focus-visible:ring-2',
                isSelected ? selectedClass : idleClass
              )}
            >
              {/* Meta names are snake_case with no break points:
                  `break-words` + `min-w-0` let a long one wrap instead of
                  pushing the chip past the card edge. */}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="text-foreground min-w-0 flex-1 text-sm font-medium break-words">
                  {template.name}
                </h3>
                <CategoryChip category={template.category} />
              </div>
              <p className="text-muted-foreground line-clamp-3 text-xs">
                {template.body_text}
              </p>
              <div className="text-muted-foreground flex items-center gap-2 text-[10px]">
                <span>{template.language ?? 'en_US'}</span>
                {/* No status chip: every template here is APPROVED. */}
              </div>
            </button>
          );
        })}
      </div>

      {templates.length === 0 && (
        <p className="text-muted-foreground text-sm">{review('noApproved')}</p>
      )}
      {draft && (
        <p className="text-muted-foreground flex items-start gap-2 text-xs leading-relaxed">
          <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {review('reviewNote')}
        </p>
      )}

      <div className="border-border bg-background sticky bottom-0 z-10 mt-auto flex items-center justify-between gap-4 border-t py-4">
        <Button variant="outline" onClick={onBack} className="h-10 px-4">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!selectedTemplate}
          className="h-10 px-5"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
