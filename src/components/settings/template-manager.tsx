'use client';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus,
  Trash2,
  Loader2,
  RefreshCw,
  AlertCircle,
  Pencil,
  RotateCcw,
  Eye,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { Button } from '@/components/ui/button';
import { useTranslations } from 'next-intl';
import { Card, CardContent } from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import type { MessageTemplate } from '@/types';
import { type TemplatePayload } from '@/lib/whatsapp/template-validators';
import { TemplateEditor, TemplateChips } from './template-editor';
import { TemplatePreview } from './template-preview';
import {
  templatePrefillFromQuery,
  templatePreviewFromQuery,
  type TemplatePrefill,
} from '@/lib/whatsapp/template-prefill';

export function TemplateManager() {
  const t = useTranslations('Settings.templates');
  const supabase = createClient();
  const { user, accountId, profileLoading, loading: authLoading } = useAuth();
  // Templates are settings-class data: the APIs require admin+.
  const canEdit = useCan('edit-settings');

  const [loading, setLoading] = useState(true);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [editor, setEditor] = useState<{
    template?: MessageTemplate;
    prefill?: TemplatePrefill;
    viewOnly?: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<{
    template: MessageTemplate;
    ownWindow: boolean;
  } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Template selected for the confirm-delete dialog. The destructive
  // action goes through this two-step so a slip on the trash icon
  // doesn't take the template off Meta as well as locally.
  const [templateToDelete, setTemplateToDelete] =
    useState<MessageTemplate | null>(null);
  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (!user || !accountId) {
      setLoading(false);
      return;
    }
    fetchTemplates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, profileLoading, user?.id, accountId]);

  // Another app (e.g. Ekklesia) can link here with a new template
  // filled in. Opened once, after the first load, and the query is
  // dropped so a reload does not open it again.
  const prefillHandled = useRef(false);
  function openLinkedTemplate(saved: MessageTemplate[]) {
    if (prefillHandled.current) return;
    const query = new URLSearchParams(window.location.search);
    // Anyone in the account may look at a template, so this needs no admin.
    const wanted = templatePreviewFromQuery(query);
    if (wanted) {
      prefillHandled.current = true;
      const found = saved.find(
        (template) =>
          template.name === wanted.name && template.language === wanted.language
      );
      if (found) setPreview({ template: found, ownWindow: wanted.ownWindow });
      else toast.error(t('previewMissing', { name: wanted.name }));
      return;
    }
    if (!canEdit) return;
    prefillHandled.current = true;
    const prefill = templatePrefillFromQuery(query);
    if (!prefill) return;
    window.history.replaceState(null, '', window.location.pathname);
    setEditor({ prefill });
  }

  async function fetchTemplates() {
    if (!accountId) return;
    try {
      setLoading(true);
      const { data, error } = await supabase
        .from('message_templates')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      setTemplates(data || []);
      openLinkedTemplate(data || []);
    } catch (err) {
      console.error('Failed to fetch templates:', err);
      toast.error(t('toastLoadFailed'));
    } finally {
      setLoading(false);
    }
  }

  async function saveTemplate(payload: TemplatePayload) {
    const template = editor?.template;
    const edit = Boolean(template?.meta_template_id);
    const res = await fetch(
      edit
        ? `/api/whatsapp/templates/${template!.id}`
        : '/api/whatsapp/templates/submit',
      {
        method: edit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          ...(!edit && template ? { draft_id: template.id } : {}),
        }),
      }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? t('toastSubmitFailed'));
    toast.success(
      data.dry_run
        ? t(edit ? 'toastSaveEditDry' : 'toastSaveNewDry')
        : t(edit ? 'toastSubmitEditSuccess' : 'toastSubmitNewSuccess')
    );
    await fetchTemplates();
  }

  async function handleSyncFromMeta() {
    if (!user) return;
    setSyncing(true);
    try {
      const res = await fetch('/api/whatsapp/templates/sync', {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || `Sync failed (HTTP ${res.status})`);
      }
      toast.success(
        (!data.inserted &&
        !data.updated &&
        !data.deleted &&
        !data.errors?.length
          ? t('toastSyncUnchanged')
          : t('toastSyncCount', {
              total: (data.inserted ?? 0) + (data.updated ?? 0),
            })) +
          (data.inserted || data.updated
            ? t('toastSyncDetails', {
                inserted: data.inserted,
                updated: data.updated,
              })
            : '')
      );
      if (data.deleted > 0) {
        toast.warning(t('toastSyncDeleted', { count: data.deleted }));
      }
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        const preview = data.errors
          .slice(0, 3)
          .map(
            (e: { name: string; language: string; message: string }) =>
              `${e.name} (${e.language})`
          );
        const suffix =
          data.errors.length > 3 ? `, +${data.errors.length - 3} more` : '';
        toast.error(
          t('toastSyncFailed', { preview: preview.join(', ') + suffix })
        );
      }
      if (data.truncated) {
        // Use error (not warning) so the message survives long
        // enough to read — sonner's `warning` auto-dismisses on
        // the same short timer as `success`.
        toast.error(t('toastSyncTruncated'), { duration: 10000 });
      }
      await fetchTemplates();
    } catch (err) {
      console.error('Template sync error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSyncError'));
    } finally {
      setSyncing(false);
    }
  }

  async function confirmDelete() {
    const target = templateToDelete;
    if (!target || deletingId) return;
    setDeletingId(target.id);
    try {
      // Route handler scopes the Meta delete via hsm_id (so sibling
      // language variants survive) and falls through to remove the
      // local row. Local-only rows skip the Meta call.
      const res = await fetch(`/api/whatsapp/templates/${target.id}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Delete failed (HTTP ${res.status})`);
      }
      toast.success(t('toastDeleteSuccess'));
      setTemplates((prev) => prev.filter((t) => t.id !== target.id));
      setTemplateToDelete(null);
    } catch (err) {
      console.error('Delete error:', err);
      toast.error(err instanceof Error ? err.message : t('toastDeleteError'));
    } finally {
      setDeletingId(null);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  return (
    <section className="animate-in fade-in-50 space-y-4 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          <div className="flex items-center gap-2">
            <GatedButton
              variant="outline"
              canAct={canEdit}
              gateReason="manage templates"
              onClick={handleSyncFromMeta}
              disabled={syncing}
              title={t('syncTitle')}
            >
              <RefreshCw
                className={`size-4 ${syncing ? 'animate-spin' : ''}`}
              />
              {syncing ? t('syncing') : t('syncFromMeta')}
            </GatedButton>
            <GatedButton
              canAct={canEdit}
              gateReason="manage templates"
              onClick={() => setEditor({})}
            >
              <Plus className="size-4" />
              {t('newTemplate')}
            </GatedButton>
          </div>
        }
      />

      {templates.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <p className="text-muted-foreground text-sm">{t('noTemplates')}</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {t('createFirst')}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 xl:grid-cols-2">
          {templates.map((template) => {
            const statusKey = template.status || 'DRAFT';
            return (
              <Card key={template.id}>
                <CardContent className="@container space-y-2 pt-4">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-foreground min-w-0 flex-1 py-1 font-medium wrap-anywhere">
                      {template.name}
                    </h3>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditor({ template, viewOnly: true })}
                        title={t('showTitle')}
                        aria-label={t('showLabel')}
                        className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                      >
                        <Eye className="size-3.5" />
                        <span className="hidden @min-[28rem]:inline">
                          {t('show')}
                        </span>
                      </Button>
                      {canEdit &&
                        (statusKey === 'APPROVED' ||
                          statusKey === 'DRAFT' ||
                          (!template.meta_template_id &&
                            Boolean(template.submission_error))) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditor({ template })}
                            title={t('editTitle')}
                            aria-label={t('editLabel')}
                            className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                          >
                            <Pencil className="size-3.5" />
                            <span className="hidden @min-[28rem]:inline">
                              {t('edit')}
                            </span>
                          </Button>
                        )}
                      {canEdit &&
                        (statusKey === 'REJECTED' ||
                          statusKey === 'PAUSED') && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditor({ template })}
                            title={t('resubmitTitle')}
                            aria-label={t('resubmitLabel')}
                            className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                          >
                            <RotateCcw className="size-3.5" />
                            <span className="hidden @min-[28rem]:inline">
                              {t('resubmit')}
                            </span>
                          </Button>
                        )}
                      {canEdit && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setTemplateToDelete(template)}
                          disabled={deletingId === template.id}
                          aria-label={
                            template.meta_template_id && statusKey !== 'DELETED'
                              ? t('deleteMetaLocallyAria')
                              : t('deleteLocallyAria')
                          }
                          title={
                            template.meta_template_id && statusKey !== 'DELETED'
                              ? t('deleteMetaLocallyTitle')
                              : t('deleteLocallyTitle')
                          }
                          className="text-muted-foreground h-8 w-8 hover:bg-red-950/30 hover:text-red-400"
                        >
                          {deletingId === template.id ? (
                            <Loader2 className="size-4 animate-spin" />
                          ) : (
                            <Trash2 className="size-4" />
                          )}
                        </Button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <TemplateChips template={template} />
                    {template.language && (
                      <span className="text-muted-foreground text-xs uppercase">
                        {template.language}
                      </span>
                    )}
                    {template.quality_score && (
                      <span
                        className={`text-[10px] font-medium uppercase ${
                          template.quality_score === 'GREEN'
                            ? 'text-emerald-400'
                            : template.quality_score === 'YELLOW'
                              ? 'text-yellow-400'
                              : 'text-red-400'
                        }`}
                        title="Meta quality score"
                      >
                        {template.quality_score}
                      </span>
                    )}
                  </div>
                  <p className="text-muted-foreground line-clamp-2 text-sm">
                    {template.body_text}
                  </p>
                  {template.footer_text && (
                    <p className="text-muted-foreground text-xs italic">
                      {template.footer_text}
                    </p>
                  )}
                  {(template.rejection_reason || template.submission_error) && (
                    <div className="flex items-start gap-1.5 rounded border border-red-900/40 bg-red-950/20 px-2 py-1.5 text-xs text-red-400">
                      <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                      <span>
                        {template.rejection_reason || template.submission_error}
                      </span>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {preview && (
        <TemplatePreview
          template={preview.template}
          onClose={() => {
            setPreview(null);
            window.history.replaceState(null, '', window.location.pathname);
            if (preview.ownWindow) window.close();
          }}
        />
      )}

      {editor && (
        <TemplateEditor
          template={editor.template}
          prefill={editor.prefill}
          viewOnly={editor.viewOnly}
          onSave={saveTemplate}
          onClose={() => setEditor(null)}
        />
      )}

      {/* Confirm-delete dialog. Surfacing the meta_template_id case
          separately so users understand a real Meta delete is happening,
          not just a local cleanup. */}
      <Dialog
        open={templateToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setTemplateToDelete(null);
        }}
      >
        <DialogContent className="bg-popover border-border sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('deleteDialogTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {templateToDelete?.meta_template_id &&
              templateToDelete.status !== 'DELETED'
                ? t('deleteMetaDesc', { name: templateToDelete.name })
                : t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setTemplateToDelete(null)}
              disabled={deletingId !== null}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={confirmDelete}
              disabled={deletingId !== null}
              className="bg-red-600 text-white hover:bg-red-700"
            >
              {deletingId !== null ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('deleting')}
                </>
              ) : (
                t('delete')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
