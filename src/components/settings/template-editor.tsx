'use client';
import { BroadcastMessagePreview } from '@/components/broadcasts/message-preview';
import { renderTemplateBody } from '@/lib/whatsapp/broadcast-message';
import { PhoneInput } from '@/components/ui/phone-input';
import { FormattedTextarea } from '@/components/ui/formatted-textarea';
import { PhoneCountryWarning } from '@/components/phone-country-warning';
import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus,
  Loader2,
  AlertCircle,
  X,
  Upload,
  BadgeCheck,
  FileText,
  Megaphone,
  ShieldCheck,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { uploadAccountMedia } from '@/lib/storage/upload-media';
import { checkMediaFile, MEDIA_SPECS } from '@/lib/media-specs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { useLocale, useTranslations } from 'next-intl';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type {
  MessageTemplate,
  TemplateButton,
  TemplateSampleValues,
} from '@/types';
import { templateStatusConfig } from '@/lib/template-status';
import {
  extractVariableIndices,
  extractTemplateVariables,
  normalizeTemplateName,
  validateTemplatePayload,
  type TemplatePayload,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators';
import { normalizePhoneButtons } from '@/lib/whatsapp/international-phone';
import { TEMPLATE_LANGUAGES } from '@/lib/whatsapp/template-languages';

const CATEGORIES = ['Marketing', 'Utility', 'Authentication'] as const;
type HeaderFormat = 'none' | 'text' | 'image' | 'video' | 'document';
const HEADER_FORMATS: HeaderFormat[] = [
  'none',
  'text',
  'image',
  'video',
  'document',
];

const categoryDisplay: Record<
  MessageTemplate['category'],
  { icon: LucideIcon; classes: string }
> = {
  Marketing: {
    icon: Megaphone,
    classes: 'bg-purple-600/20 text-purple-400 border-purple-600/30',
  },
  Utility: {
    icon: Wrench,
    classes: 'bg-blue-600/20 text-blue-400 border-blue-600/30',
  },
  Authentication: {
    icon: ShieldCheck,
    classes: 'bg-amber-600/20 text-amber-400 border-amber-600/30',
  },
};

export function TemplateChips({ template }: { template: MessageTemplate }) {
  const statusKey = template.status || 'DRAFT';
  const status = templateStatusConfig[statusKey];
  const category = categoryDisplay[template.category];
  const CategoryIcon = category?.icon ?? FileText;

  return (
    <>
      <Badge className={`border text-xs ${category?.classes ?? ''}`}>
        <CategoryIcon data-icon="inline-start" aria-hidden />
        {template.category}
      </Badge>
      <Badge className={`border text-xs ${status.classes}`}>
        {statusKey === 'APPROVED' && (
          <BadgeCheck data-icon="inline-start" aria-hidden />
        )}
        {status.label}
      </Badge>
    </>
  );
}

interface TemplateFormData {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_format: HeaderFormat;
  header_content: string;
  header_media_url: string;
  header_sample: string;
  body_text: string;
  body_samples: string[];
  footer_text: string;
  buttons: TemplateButton[];
}

const emptyForm: TemplateFormData = {
  name: '',
  category: 'Marketing',
  language: 'en_US',
  header_format: 'none',
  header_content: '',
  header_media_url: '',
  header_sample: '',
  body_text: '',
  body_samples: [],
  footer_text: '',
  buttons: [],
};

function samplesForBody(body: string, samples: string[] = []) {
  return extractTemplateVariables(body).map((_, index) => samples[index] ?? '');
}

function emptyButton(type: TemplateButton['type']): TemplateButton {
  switch (type) {
    case 'QUICK_REPLY':
      return { type: 'QUICK_REPLY', text: '' };
    case 'URL':
      return { type: 'URL', text: '', url: '' };
    case 'PHONE_NUMBER':
      return { type: 'PHONE_NUMBER', text: '', phone_number: '' };
    case 'COPY_CODE':
      return { type: 'COPY_CODE', text: '', example: '' };
  }
}

export function TemplateEditor({
  template,
  viewOnly = false,
  draft = false,
  onSave,
  onClose,
  saveLabel,
  description,
}: {
  template?: MessageTemplate;
  viewOnly?: boolean;
  draft?: boolean;
  onSave: (payload: TemplatePayload) => Promise<void>;
  onClose: () => void;
  saveLabel?: string;
  description?: string;
}) {
  const t = useTranslations('Settings.templates');
  const locale = useLocale();
  const editingTemplate = template;
  const editingId = template?.id;
  const editingRemote = Boolean(template?.meta_template_id) && !draft;
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState<TemplateFormData>(() =>
    template
      ? {
          name: template.name,
          category: template.category,
          language: template.language || 'en_US',
          header_format: template.header_type ?? 'none',
          header_content: template.header_content ?? '',
          header_media_url: template.header_media_url ?? '',
          header_sample: template.sample_values?.header?.[0] ?? '',
          body_text: template.body_text,
          body_samples: samplesForBody(
            template.body_text,
            template.sample_values?.body
          ),
          footer_text: template.footer_text ?? '',
          buttons: template.buttons ?? [],
        }
      : {
          ...emptyForm,
          language: TEMPLATE_LANGUAGES.some((item) => item.code === locale)
            ? locale
            : 'en_US',
        }
  );
  const [uploadingHeader, setUploadingHeader] = useState(false);
  const headerFileRef = useRef<HTMLInputElement>(null);

  const bodyVariables = useMemo(
    () => extractTemplateVariables(form.body_text),
    [form.body_text]
  );
  const headerVarCount = useMemo(
    () =>
      form.header_format === 'text'
        ? extractTemplateVariables(form.header_content).length
        : 0,
    [form.header_format, form.header_content]
  );

  function buildSubmitPayload() {
    const sample_values: TemplateSampleValues = {};
    if (form.body_samples.some((v) => v.trim())) {
      sample_values.body = form.body_samples.map((v) => v.trim());
    }
    if (form.header_format === 'text' && form.header_sample.trim()) {
      sample_values.header = [form.header_sample.trim()];
    }

    return {
      name: form.name.trim(),
      category: form.category,
      language: form.language.trim() || 'en_US',
      header_type:
        form.header_format === 'none' ? undefined : form.header_format,
      header_content:
        form.header_format === 'text' ? form.header_content.trim() : undefined,
      header_media_url:
        form.header_format !== 'none' && form.header_format !== 'text'
          ? form.header_media_url.trim() || undefined
          : undefined,
      body_text: form.body_text.trim(),
      footer_text: form.footer_text.trim() || undefined,
      buttons: form.buttons.length > 0 ? form.buttons : undefined,
      sample_values:
        Object.keys(sample_values).length > 0 ? sample_values : undefined,
    };
  }

  function handleDialogOpenChange(open: boolean) {
    if (!open && !submitting) onClose();
  }

  async function handleSubmit() {
    if (submitting || form.category === 'Authentication') return;
    setSubmitting(true);
    try {
      const payload = buildSubmitPayload();
      if (payload.buttons)
        payload.buttons = normalizePhoneButtons(payload.buttons);
      validateTemplatePayload(payload);
      await onSave(payload);
      onClose();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t('toastSubmitFailed')
      );
    } finally {
      setSubmitting(false);
    }
  }

  // The patch type unions every field across button variants. The
  // conditional rendering below ensures only fields valid for the
  // current button's `type` reach this function, so the runtime
  // assertion + per-type spread preserves discriminated-union
  // invariants without forcing every call site to thread the type
  // through generics (which TS can't infer from a partial literal).
  type ButtonPatch = {
    text?: string;
    url?: string;
    phone_number?: string;
    example?: string;
  };
  function updateButton(index: number, patch: ButtonPatch) {
    setForm((prev) => {
      const current = prev.buttons[index];
      if (!current) return prev;
      const next = [...prev.buttons];
      // Per-variant spread keeps the discriminant pinned. Switch
      // exhaustiveness is enforced by TypeScript.
      switch (current.type) {
        case 'QUICK_REPLY':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
          };
          break;
        case 'URL':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.url !== undefined && { url: patch.url }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
        case 'PHONE_NUMBER':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.phone_number !== undefined && {
              phone_number: patch.phone_number,
            }),
          };
          break;
        case 'COPY_CODE':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
      }
      return { ...prev, buttons: next };
    });
  }

  function changeButtonType(index: number, type: TemplateButton['type']) {
    setForm((prev) => {
      const next = [...prev.buttons];
      next[index] = emptyButton(type);
      return { ...prev, buttons: next };
    });
  }

  function removeButton(index: number) {
    setForm((prev) => ({
      ...prev,
      buttons: prev.buttons.filter((_, i) => i !== index),
    }));
  }

  function addButton() {
    if (form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal) return;
    setForm((prev) => ({
      ...prev,
      buttons: [...prev.buttons, emptyButton('QUICK_REPLY')],
    }));
  }

  const headerNeedsMedia =
    form.header_format !== 'none' && form.header_format !== 'text';

  async function handleHeaderMediaFile(
    file: File,
    kind: 'image' | 'video' | 'document'
  ) {
    const issue = checkMediaFile(kind, file);
    if (issue?.problem === 'type') {
      toast.error(t('toastInvalidMediaFile', { kind, types: issue.types }));
      return;
    }
    if (issue?.problem === 'size') {
      toast.error(
        t('toastMediaTooLarge', { kind, size: issue.size, limit: issue.limit })
      );
      return;
    }
    setUploadingHeader(true);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file);
      setForm((f) => ({ ...f, header_media_url: publicUrl }));
      toast.success(t('toastUploadSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastUploadFailed'));
    } finally {
      setUploadingHeader(false);
    }
  }

  return (
    <Dialog open onOpenChange={handleDialogOpenChange}>
      <DialogContent className="bg-popover border-border max-h-[90dvh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {viewOnly
              ? t('dialogViewTitle')
              : editingId
                ? t('dialogEditTitle')
                : t('dialogNewTitle')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {description ??
              (viewOnly
                ? t('dialogViewDesc')
                : editingId
                  ? t('dialogEditDesc')
                  : t('dialogNewDesc'))}
          </DialogDescription>
        </DialogHeader>

        {viewOnly && editingTemplate && (
          <div className="flex flex-wrap items-center gap-2">
            <TemplateChips template={editingTemplate} />
          </div>
        )}

        {form.category === 'Authentication' && (
          <div className="flex items-start gap-2 rounded border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <p>
              {t.rich('authWarning', {
                bold: (chunks) => <strong>{chunks}</strong>,
              })}
            </p>
          </div>
        )}

        <div className="grid items-start gap-6 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <fieldset
            disabled={viewOnly || submitting}
            className="min-w-0 space-y-4 py-2"
          >
            <div className="space-y-2">
              <Label className="text-muted-foreground">
                {t('templateName')}
              </Label>
              <Input
                placeholder={t('namePlaceholder')}
                value={form.name}
                // Normalised on every keystroke, the way Meta's own
                // field behaves — spaces become underscores, capitals
                // fold down, unsupported characters never land. Stops
                // the form from accepting a name Meta will reject.
                onChange={(e) =>
                  setForm({
                    ...form,
                    name: normalizeTemplateName(e.target.value),
                  })
                }
                disabled={editingRemote}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
              />
              <p className="text-muted-foreground text-[11px]">
                {editingRemote ? t('nameFixed') : t('nameHint')}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('category')}</Label>
                <Select
                  value={form.category}
                  onValueChange={(val) =>
                    setForm({
                      ...form,
                      category: val as MessageTemplate['category'],
                    })
                  }
                >
                  <SelectTrigger className="bg-muted border-border text-foreground w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-popover border-border">
                    {CATEGORIES.map((cat) => (
                      <SelectItem
                        key={cat}
                        value={cat}
                        className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                      >
                        {cat}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('language')}</Label>
                <select
                  aria-label={t('language')}
                  value={form.language}
                  onChange={(e) =>
                    setForm({ ...form, language: e.target.value })
                  }
                  disabled={editingRemote}
                  className="bg-muted border-border text-foreground h-9 w-full rounded-md border px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {!TEMPLATE_LANGUAGES.some(
                    (lang) => lang.code === form.language
                  ) && <option value={form.language}>{form.language}</option>}
                  {TEMPLATE_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label} ({lang.code})
                    </option>
                  ))}
                </select>
                <p className="text-muted-foreground text-[11px]">
                  {editingRemote ? (
                    t('langFixed')
                  ) : (
                    <span>
                      {t.rich('langHint', {
                        code: (chunks) => <code>{chunks}</code>,
                      })}
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('header')}</Label>
              <Select
                value={form.header_format}
                onValueChange={(val) =>
                  // Preserve header_content, header_media_url, and
                  // header_sample across format switches. The submit
                  // payload builder only reads the field that matches
                  // the active format, so an orphan value on a hidden
                  // field is harmless — and keeping it lets the user
                  // switch formats to compare without losing typing.
                  setForm({
                    ...form,
                    header_format: (val || 'none') as HeaderFormat,
                  })
                }
              >
                <SelectTrigger className="bg-muted border-border text-foreground w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-popover border-border">
                  {HEADER_FORMATS.map((type) => (
                    <SelectItem
                      key={type}
                      value={type}
                      className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                    >
                      {type === 'none'
                        ? t('headerNone')
                        : type === 'text'
                          ? t('headerText')
                          : type === 'image'
                            ? t('headerImage')
                            : type === 'video'
                              ? t('headerVideo')
                              : t('headerDocument')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {form.header_format === 'text' && (
                <div className="mt-2 space-y-2">
                  <Input
                    id="template-header-text"
                    aria-label="Header text"
                    placeholder={t('headerTextPlaceholder')}
                    value={form.header_content}
                    onChange={(e) =>
                      setForm({ ...form, header_content: e.target.value })
                    }
                    maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                  {headerVarCount > 0 && (
                    <Input
                      id="template-header-sample"
                      aria-label={t('headerSampleAria')}
                      placeholder={t('headerSamplePlaceholder')}
                      value={form.header_sample}
                      onChange={(e) =>
                        setForm({ ...form, header_sample: e.target.value })
                      }
                      className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                    />
                  )}
                </div>
              )}

              {headerNeedsMedia && (
                <div className="mt-2 space-y-2">
                  {(form.header_format === 'image' ||
                    form.header_format === 'video' ||
                    form.header_format === 'document') && (
                    <div className="flex items-center gap-2">
                      <input
                        ref={headerFileRef}
                        type="file"
                        accept={MEDIA_SPECS[form.header_format].mimeTypes.join(
                          ','
                        )}
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f)
                            void handleHeaderMediaFile(
                              f,
                              form.header_format as
                                'image' | 'video' | 'document'
                            );
                          e.target.value = '';
                        }}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={uploadingHeader}
                        onClick={() => headerFileRef.current?.click()}
                      >
                        {uploadingHeader ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Upload className="h-3.5 w-3.5" />
                        )}
                        {form.header_format === 'image'
                          ? t('uploadImage')
                          : t('uploadFile')}
                      </Button>
                      <span className="text-muted-foreground text-[11px]">
                        {form.header_format === 'image'
                          ? t('uploadHint')
                          : form.header_format === 'video'
                            ? t('videoHint')
                            : t('documentHint')}
                      </span>
                    </div>
                  )}
                  <Input
                    placeholder={t('mediaUrlPlaceholder', {
                      format: form.header_format,
                    })}
                    value={form.header_media_url}
                    onChange={(e) =>
                      setForm({ ...form, header_media_url: e.target.value })
                    }
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                  />
                  {form.header_format === 'image' && form.header_media_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={form.header_media_url}
                      alt="Header sample"
                      className="border-border max-h-28 rounded-md border object-contain"
                    />
                  )}
                  <p className="text-muted-foreground text-[11px] leading-relaxed">
                    {form.header_format === 'image'
                      ? t('imageHint')
                      : t('mediaHint')}
                    {form.header_format === 'video' && t('videoHint')}
                    {form.header_format === 'document' && t('documentHint')}
                  </p>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('bodyText')}</Label>
              <FormattedTextarea
                disabled={viewOnly || submitting}
                placeholder={t('bodyPlaceholder')}
                value={form.body_text}
                onValueChange={(body_text) =>
                  setForm((prev) => ({
                    ...prev,
                    body_text,
                    body_samples: samplesForBody(body_text, prev.body_samples),
                  }))
                }
                rows={4}
                maxLength={TEMPLATE_LIMITS.bodyMaxLength}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground resize-none"
              />
              <p className="text-muted-foreground text-xs leading-relaxed">
                {t('namedVariableHint')}
              </p>

              {bodyVariables.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <Label className="text-muted-foreground text-[11px]">
                    {t('sampleValues')}
                  </Label>
                  {form.body_samples.map((val, i) => {
                    const inputId = `template-body-sample-${i}`;
                    return (
                      <Input
                        key={i}
                        id={inputId}
                        aria-label={t('sampleAria', {
                          var: `{{${bodyVariables[i]}}}`,
                        })}
                        placeholder={t('samplePlaceholder', {
                          var: `{{${bodyVariables[i]}}}`,
                        })}
                        value={val}
                        onChange={(e) => {
                          const next = [...form.body_samples];
                          next[i] = e.target.value;
                          setForm({ ...form, body_samples: next });
                        }}
                        className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                      />
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('footer')}</Label>
              <Input
                placeholder={t('footerPlaceholder')}
                value={form.footer_text}
                onChange={(e) =>
                  setForm({ ...form, footer_text: e.target.value })
                }
                maxLength={TEMPLATE_LIMITS.footerMaxLength}
                className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-muted-foreground">{t('buttons')}</Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={addButton}
                  disabled={
                    form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal
                  }
                  className="border-border text-muted-foreground hover:bg-muted h-7 bg-transparent text-xs"
                >
                  <Plus className="size-3" />
                  {t('addButton')}
                </Button>
              </div>
              {form.buttons.length === 0 ? (
                <p className="text-muted-foreground text-[11px]">
                  {t('buttonsLimit', {
                    max: TEMPLATE_LIMITS.maxButtonsTotal,
                  })}
                </p>
              ) : (
                <div className="space-y-2">
                  {form.buttons.map((btn, i) => (
                    <div
                      key={i}
                      className="border-border bg-muted/50 space-y-2 rounded border p-2"
                    >
                      <div className="flex items-center gap-2">
                        <Select
                          value={btn.type}
                          onValueChange={(val) => {
                            // Same null guard as the Header Select
                            // (per PR 148): @base-ui Select fires
                            // onValueChange(null) on deselect.
                            if (!val) return;
                            changeButtonType(i, val as TemplateButton['type']);
                          }}
                        >
                          <SelectTrigger className="bg-muted border-border text-foreground h-8 w-40 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="bg-popover border-border">
                            <SelectItem
                              value="QUICK_REPLY"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnQuickReply')}
                            </SelectItem>
                            <SelectItem
                              value="URL"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnUrl')}
                            </SelectItem>
                            <SelectItem
                              value="PHONE_NUMBER"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnPhone')}
                            </SelectItem>
                            <SelectItem
                              value="COPY_CODE"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnCopyCode')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                        <Input
                          placeholder={t('btnLabelPlaceholder')}
                          value={btn.text}
                          maxLength={TEMPLATE_LIMITS.buttonTextMaxLength}
                          onChange={(e) =>
                            updateButton(i, { text: e.target.value })
                          }
                          className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 flex-1 text-xs"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => removeButton(i)}
                          className="text-muted-foreground size-7 hover:bg-red-950/30 hover:text-red-400"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </div>
                      {btn.type === 'URL' && (
                        <div className="space-y-1 pl-1">
                          <Input
                            placeholder={t('urlPlaceholder')}
                            value={btn.url}
                            onChange={(e) =>
                              updateButton(i, { url: e.target.value })
                            }
                            className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                          />
                          {extractVariableIndices(btn.url).length > 0 && (
                            <Input
                              placeholder={t('urlSamplePlaceholder')}
                              value={btn.example ?? ''}
                              onChange={(e) =>
                                updateButton(i, { example: e.target.value })
                              }
                              className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                            />
                          )}
                        </div>
                      )}
                      {btn.type === 'PHONE_NUMBER' && (
                        <div className="space-y-2">
                          <PhoneInput
                            type="tel"
                            placeholder={t('phonePlaceholder')}
                            value={btn.phone_number}
                            onValueChange={(phone_number) =>
                              updateButton(i, { phone_number })
                            }
                            className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                          />
                          <PhoneCountryWarning phone={btn.phone_number} />
                        </div>
                      )}
                      {btn.type === 'COPY_CODE' && (
                        <Input
                          placeholder={t('codePlaceholder')}
                          value={btn.example}
                          onChange={(e) =>
                            updateButton(i, { example: e.target.value })
                          }
                          className="bg-muted border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </fieldset>
          <aside aria-label={t('bodyPreview')} className="md:sticky md:top-0">
            <BroadcastMessagePreview
              template={buildSubmitPayload()}
              bodyText={
                renderTemplateBody(form.body_text, form.body_samples) ?? ''
              }
              headerText={form.header_sample || undefined}
            />
          </aside>
        </div>

        {submitting && (
          <p role="status" className="text-muted-foreground text-sm">
            {draft ? t('saving') : t('submitProgressSending')}
          </p>
        )}
        <DialogFooter className="bg-popover border-border">
          <Button
            variant="outline"
            onClick={() => handleDialogOpenChange(false)}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {viewOnly ? t('close') : t('cancel')}
          </Button>
          {!viewOnly && (
            <Button
              onClick={handleSubmit}
              disabled={
                submitting ||
                uploadingHeader ||
                form.category === 'Authentication'
              }
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {editingId ? t('saving') : t('submitting')}
                </>
              ) : saveLabel ? (
                saveLabel
              ) : editingId ? (
                t('saveResubmit')
              ) : (
                t('submitApproval')
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
