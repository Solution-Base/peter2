'use client';
import { BroadcastMessagePreview } from '@/components/broadcasts/message-preview';
import { renderTemplateBody } from '@/lib/whatsapp/broadcast-message';
import { PhoneInput } from '@/components/ui/phone-input';
import { FormattedTextarea } from '@/components/ui/formatted-textarea';
import { PhoneCountryWarning } from '@/components/phone-country-warning';
import { useMemo, useRef, useState, type ReactNode } from 'react';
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
  Braces,
  ChevronDown,
  Reply,
  ExternalLink,
  Phone,
  Copy,
  Ban,
  Type,
  ImageIcon,
  Video,
  Pencil,
  Eye,
  Check,
  Send,
  Save,
  Clock,
  type LucideIcon,
} from 'lucide-react';
import { uploadAccountMedia } from '@/lib/storage/upload-media';
import { checkMediaFile, MEDIA_SPECS } from '@/lib/media-specs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
  TemplateValidationError,
  type TemplatePayload,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators';
import {
  addButton,
  canAddButton,
  insertToken,
  nextVariableToken,
  templateFormIssues,
  type TemplateFieldIssue,
} from '@/lib/whatsapp/template-form';
import { normalizePhoneButtons } from '@/lib/whatsapp/international-phone';
import { TEMPLATE_LANGUAGES } from '@/lib/whatsapp/template-languages';
import type { TemplatePrefill } from '@/lib/whatsapp/template-prefill';
import { cn } from '@/lib/utils';

type Category = MessageTemplate['category'];
type HeaderFormat = 'none' | 'text' | 'image' | 'video' | 'document';

const HEADER_FORMATS: { value: HeaderFormat; icon: LucideIcon }[] = [
  { value: 'none', icon: Ban },
  { value: 'text', icon: Type },
  { value: 'image', icon: ImageIcon },
  { value: 'video', icon: Video },
  { value: 'document', icon: FileText },
];

const BUTTON_TYPES: { type: TemplateButton['type']; icon: LucideIcon }[] = [
  { type: 'QUICK_REPLY', icon: Reply },
  { type: 'URL', icon: ExternalLink },
  { type: 'PHONE_NUMBER', icon: Phone },
  { type: 'COPY_CODE', icon: Copy },
];
const buttonIcon = (type: TemplateButton['type']) =>
  BUTTON_TYPES.find((item) => item.type === type)?.icon ?? Reply;

const BODY_ID = 'template-body';

export const categoryDisplay: Record<
  Category,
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

export function CategoryChip({ category }: { category: Category }) {
  const display = categoryDisplay[category];
  const CategoryIcon = display?.icon ?? FileText;
  return (
    <Badge className={`border text-xs ${display?.classes ?? ''}`}>
      <CategoryIcon data-icon="inline-start" aria-hidden />
      {category}
    </Badge>
  );
}

export function TemplateChips({ template }: { template: MessageTemplate }) {
  const statusKey = template.status || 'DRAFT';
  const status = templateStatusConfig[statusKey];

  return (
    <>
      <CategoryChip category={template.category} />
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
  category: Category;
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

const fieldClass =
  'bg-muted border-border text-foreground placeholder:text-muted-foreground';

function Counter({ count, max }: { count: number; max: number }) {
  return (
    <span
      aria-hidden
      className={cn(
        'shrink-0 text-[11px] tabular-nums',
        count > max ? 'text-destructive' : 'text-muted-foreground'
      )}
    >
      {count}/{max}
    </span>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      <div className="border-border flex min-h-8 items-center justify-between gap-2 border-b pb-2">
        <h3 className="text-foreground text-sm font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function TemplateEditor({
  template,
  prefill,
  viewOnly = false,
  draft = false,
  onSave,
  onClose,
  saveLabel,
  description,
}: {
  template?: MessageTemplate;
  /** A new template filled in by a link from another app. */
  prefill?: TemplatePrefill;
  viewOnly?: boolean;
  /** Used for one broadcast and sent to Meta later: no Authentication. */
  draft?: boolean;
  onSave: (payload: TemplatePayload) => Promise<void>;
  onClose: () => void;
  saveLabel?: string;
  description?: string;
}) {
  const t = useTranslations('Settings.templates');
  const te = useTranslations('Settings.templates.errors');
  const review = useTranslations('Broadcasts.templateReview');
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
          ...prefill,
          language:
            prefill?.language ??
            (TEMPLATE_LANGUAGES.some((item) => item.code === locale)
              ? locale
              : 'en_US'),
        }
  );
  const [uploadingHeader, setUploadingHeader] = useState(false);
  const headerFileRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFieldSetElement>(null);
  // Until the body has had focus its cursor sits at the start, which is
  // not where a new variable should go.
  const bodyCursorSet = useRef(false);
  const [mobileTab, setMobileTab] = useState<'edit' | 'preview'>('edit');
  // Errors show for a field once it has been left, and for all of them
  // after a save attempt, so nothing turns red while it is being typed.
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [attempted, setAttempted] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const touch = (field: string) =>
    setTouched((prev) => (prev.has(field) ? prev : new Set(prev).add(field)));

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

  const issues = useMemo(
    () =>
      templateFormIssues({
        name: form.name,
        body_text: form.body_text,
        body_samples: form.body_samples,
        header_type:
          form.header_format === 'none' ? undefined : form.header_format,
        header_content: form.header_content,
        header_media_url: form.header_media_url,
        header_sample: form.header_sample,
        footer_text: form.footer_text,
        // Checked as they will be sent: phone numbers are normalised first.
        buttons: normalizePhoneButtons(form.buttons),
      }),
    [form]
  );
  const authentication = form.category === 'Authentication';
  const issueCount = Object.keys(issues).length + (authentication ? 1 : 0);

  function issueText(issue: TemplateFieldIssue) {
    return issue.code !== 'unknown' && te.has(issue.code)
      ? te(issue.code, issue.values)
      : issue.message;
  }
  function shown(field: string) {
    if (viewOnly || !(attempted || touched.has(field))) return undefined;
    const issue = issues[field];
    return issue ? issueText(issue) : undefined;
  }

  // Authentication templates need Meta's own builder, so a broadcast
  // draft never offers it; Settings keeps it to explain why.
  const categories: Category[] =
    draft && !authentication
      ? ['Marketing', 'Utility']
      : ['Marketing', 'Utility', 'Authentication'];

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

  function focusFirstProblem() {
    setMobileTab('edit');
    requestAnimationFrame(() => {
      const target = formRef.current?.querySelector<HTMLElement>(
        '[aria-invalid="true"], [data-invalid="true"]'
      );
      if (!target) return;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      // An error message or a button row isn't focusable itself; focus
      // the field it belongs to instead.
      const field = target.matches('input, textarea, button')
        ? target
        : target
            .closest('li, div')
            ?.querySelector<HTMLElement>(
              'input:not([disabled]):not([type="hidden"]), textarea:not([disabled])'
            );
      field?.focus({ preventScroll: true });
    });
  }

  async function handleSubmit() {
    if (submitting) return;
    setAttempted(true);
    setFormError(null);
    if (issueCount > 0) {
      focusFirstProblem();
      return;
    }
    const payload = buildSubmitPayload();
    if (payload.buttons)
      payload.buttons = normalizePhoneButtons(payload.buttons);
    try {
      validateTemplatePayload(payload);
    } catch (error) {
      // The field checks above cover every rule; this is the last guard
      // before the API, shown in place rather than as a toast.
      setFormError(
        error instanceof TemplateValidationError && te.has(error.code)
          ? te(error.code, error.values)
          : error instanceof Error
            ? error.message
            : t('toastSubmitFailed')
      );
      return;
    }
    setSubmitting(true);
    try {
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

  function addVariable() {
    const element = document.getElementById(
      BODY_ID
    ) as HTMLTextAreaElement | null;
    const start =
      bodyCursorSet.current && element
        ? element.selectionStart
        : form.body_text.length;
    const end = bodyCursorSet.current && element ? element.selectionEnd : start;
    const next = insertToken(
      form.body_text,
      start,
      end,
      nextVariableToken(form.body_text)
    );
    if (!next) {
      toast.error(
        te('bodyTooLong', {
          max: TEMPLATE_LIMITS.bodyMaxLength,
          count: form.body_text.length,
        })
      );
      return;
    }
    setForm((prev) => ({
      ...prev,
      body_text: next.text,
      body_samples: samplesForBody(next.text, prev.body_samples),
    }));
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(next.cursor, next.cursor);
    });
  }

  // The patch type unions every field across button variants. The
  // conditional rendering below ensures only fields valid for the
  // current button's `type` reach this function, so the per-type spread
  // keeps the discriminated union intact.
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

  // Errors are keyed by position, so a removal or insertion would move
  // a "touched" mark onto another button; start the buttons afresh.
  function forgetButtonTouches() {
    setTouched(
      (prev) => new Set([...prev].filter((key) => !key.startsWith('button.')))
    );
  }

  function removeButton(index: number) {
    forgetButtonTouches();
    setForm((prev) => ({
      ...prev,
      buttons: prev.buttons.filter((_, i) => i !== index),
    }));
  }

  function handleAddButton(type: TemplateButton['type']) {
    const next = addButton(form.buttons, type);
    if (!next) return;
    forgetButtonTouches();
    setForm((prev) => ({ ...prev, buttons: next.buttons }));
    requestAnimationFrame(() =>
      document.getElementById(`template-button-${next.index}`)?.focus()
    );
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

  const headerLabels: Record<HeaderFormat, string> = {
    none: t('headerNone'),
    text: t('headerText'),
    image: t('headerImage'),
    video: t('headerVideo'),
    document: t('headerDocument'),
  };
  const buttonLabels: Record<TemplateButton['type'], string> = {
    QUICK_REPLY: t('btnQuickReply'),
    URL: t('btnUrl'),
    PHONE_NUMBER: t('btnPhone'),
    COPY_CODE: t('btnCopyCode'),
  };
  const languageItems = [
    ...(TEMPLATE_LANGUAGES.some((lang) => lang.code === form.language)
      ? []
      : [{ value: form.language, label: form.language }]),
    ...TEMPLATE_LANGUAGES.map((lang) => ({
      value: lang.code,
      label: `${lang.label} (${lang.code})`,
    })),
  ];

  const nameError = shown('name');
  const bodyError = shown('body');
  const headerError = shown('header');
  const headerSampleError = shown('headerSample');
  const footerError = shown('footer');
  const buttonsError = shown('buttons');

  const SaveIcon = draft ? Check : editingId ? Save : Send;

  return (
    <Dialog open onOpenChange={handleDialogOpenChange}>
      <DialogContent className="bg-popover border-border flex h-dvh max-h-dvh w-full max-w-full flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-auto sm:max-h-[90dvh] sm:max-w-[min(64rem,calc(100%-2rem))] sm:rounded-xl">
        <DialogHeader className="border-border shrink-0 gap-1 border-b px-4 py-3 pr-14 sm:px-6 sm:py-4 sm:pr-14">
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
          {viewOnly && editingTemplate && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <TemplateChips template={editingTemplate} />
            </div>
          )}
        </DialogHeader>

        <Tabs
          value={mobileTab}
          onValueChange={(value) => setMobileTab(value as 'edit' | 'preview')}
          className="border-border shrink-0 border-b px-4 py-2 md:hidden"
        >
          <TabsList className="w-full">
            <TabsTrigger value="edit">
              <Pencil aria-hidden />
              {t('tabEdit')}
            </TabsTrigger>
            <TabsTrigger value="preview">
              <Eye aria-hidden />
              {t('tabPreview')}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid items-start gap-6 p-4 sm:p-6 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <fieldset
              ref={formRef}
              disabled={viewOnly || submitting}
              className={cn(
                'min-w-0 space-y-8',
                mobileTab === 'preview' && 'hidden md:block'
              )}
            >
              <Section title={t('sectionBasics')}>
                <div className="space-y-2">
                  <Label
                    htmlFor="template-name"
                    className="text-muted-foreground"
                  >
                    {t('templateName')}
                  </Label>
                  <Input
                    id="template-name"
                    placeholder={t('namePlaceholder')}
                    value={form.name}
                    // Normalised on every keystroke, the way Meta's own
                    // field behaves, so it can't hold a name Meta rejects.
                    onChange={(e) =>
                      setForm({
                        ...form,
                        name: normalizeTemplateName(e.target.value),
                      })
                    }
                    onBlur={() => touch('name')}
                    disabled={editingRemote}
                    aria-invalid={Boolean(nameError)}
                    aria-describedby="template-name-hint"
                    className={cn(
                      fieldClass,
                      'disabled:cursor-not-allowed disabled:opacity-60'
                    )}
                  />
                  <FieldHint id="template-name-hint" error={nameError}>
                    {editingRemote ? t('nameFixed') : t('nameHint')}
                  </FieldHint>
                </div>

                <div className="space-y-2">
                  <Label
                    id="template-category-label"
                    className="text-muted-foreground"
                  >
                    {t('category')}
                  </Label>
                  <RadioGroup
                    aria-labelledby="template-category-label"
                    value={form.category}
                    onValueChange={(value) =>
                      setForm({ ...form, category: value as Category })
                    }
                    className={cn(
                      'grid gap-2',
                      categories.length === 3
                        ? 'sm:grid-cols-3'
                        : 'sm:grid-cols-2'
                    )}
                  >
                    {categories.map((category) => {
                      const Icon = categoryDisplay[category].icon;
                      return (
                        <label
                          key={category}
                          className="border-border has-data-checked:border-primary has-data-checked:bg-primary/5 has-focus-visible:ring-ring/50 flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors has-focus-visible:ring-3 has-disabled:cursor-not-allowed has-disabled:opacity-60"
                        >
                          <RadioGroupItem value={category} className="mt-0.5" />
                          <span className="min-w-0 space-y-0.5">
                            <span className="text-foreground flex items-center gap-1.5 text-sm font-medium">
                              <Icon className="size-3.5" aria-hidden />
                              {t(`category${category}`)}
                            </span>
                            <span className="text-muted-foreground block text-xs leading-snug">
                              {t(`category${category}Desc`)}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </RadioGroup>
                  {authentication && !viewOnly && (
                    <p
                      role="alert"
                      data-invalid="true"
                      className="flex items-start gap-2 rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-300"
                    >
                      <AlertCircle
                        className="mt-0.5 size-4 shrink-0"
                        aria-hidden
                      />
                      <span>
                        {t.rich('authWarning', {
                          bold: (chunks) => <strong>{chunks}</strong>,
                        })}
                      </span>
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label
                    id="template-language-label"
                    className="text-muted-foreground"
                  >
                    {t('language')}
                  </Label>
                  <Select
                    value={form.language}
                    items={languageItems}
                    onValueChange={(value) => {
                      if (value) setForm({ ...form, language: value });
                    }}
                    disabled={editingRemote || viewOnly || submitting}
                  >
                    <SelectTrigger
                      aria-labelledby="template-language-label"
                      className={cn(fieldClass, 'w-full')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent
                      // Open as a list under the field. Lining the chosen
                      // language up with the field puts a long list on top
                      // of it instead.
                      alignItemWithTrigger={false}
                      className="bg-popover border-border max-h-72"
                    >
                      {languageItems.map((item) => (
                        <SelectItem
                          key={item.value}
                          value={item.value}
                          className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                        >
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldHint>
                    {editingRemote
                      ? t('langFixed')
                      : t.rich('langHint', {
                          code: (chunks) => <code>{chunks}</code>,
                        })}
                  </FieldHint>
                </div>
              </Section>

              <Section title={t('sectionContent')}>
                <div className="space-y-2">
                  <Label
                    id="template-header-label"
                    className="text-muted-foreground"
                  >
                    {t('header')}
                  </Label>
                  <Tabs
                    value={form.header_format}
                    // Other formats' values stay in the form while switching,
                    // so comparing formats loses no typing; only the active
                    // format's field is submitted.
                    onValueChange={(value) => {
                      touch('header');
                      setForm({
                        ...form,
                        header_format: (value || 'none') as HeaderFormat,
                      });
                    }}
                  >
                    <TabsList
                      aria-labelledby="template-header-label"
                      className="grid h-auto! w-full grid-cols-5"
                    >
                      {HEADER_FORMATS.map(({ value, icon: Icon }) => (
                        <TabsTrigger
                          key={value}
                          value={value}
                          disabled={viewOnly || submitting}
                          className="h-auto flex-col gap-0.5 px-1 py-1.5 text-[11px] sm:flex-row sm:gap-1.5 sm:text-xs"
                        >
                          <Icon aria-hidden />
                          {headerLabels[value]}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>

                  {form.header_format === 'text' && (
                    <div className="space-y-2 pt-1">
                      <div className="flex items-center gap-2">
                        <Input
                          id="template-header-text"
                          aria-label={t('headerTextAria')}
                          placeholder={t('headerTextPlaceholder')}
                          value={form.header_content}
                          onChange={(e) =>
                            setForm({ ...form, header_content: e.target.value })
                          }
                          onBlur={() => touch('header')}
                          maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                          aria-invalid={Boolean(headerError)}
                          className={fieldClass}
                        />
                        <Counter
                          count={form.header_content.length}
                          max={TEMPLATE_LIMITS.headerTextMaxLength}
                        />
                      </div>
                      {headerError && <FieldHint error={headerError} />}
                      {headerVarCount > 0 && (
                        <>
                          <Input
                            id="template-header-sample"
                            aria-label={t('headerSampleAria')}
                            placeholder={t('headerSamplePlaceholder')}
                            value={form.header_sample}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                header_sample: e.target.value,
                              })
                            }
                            onBlur={() => touch('headerSample')}
                            aria-invalid={Boolean(headerSampleError)}
                            className={fieldClass}
                          />
                          {headerSampleError && (
                            <FieldHint error={headerSampleError} />
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {headerNeedsMedia && (
                    <div className="space-y-2 pt-1">
                      {!viewOnly && (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            ref={headerFileRef}
                            type="file"
                            accept={MEDIA_SPECS[
                              form.header_format as
                                'image' | 'video' | 'document'
                            ].mimeTypes.join(',')}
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
                              <Loader2 className="animate-spin" aria-hidden />
                            ) : (
                              <Upload aria-hidden />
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
                        aria-label={t('mediaUrlAria')}
                        placeholder={t('mediaUrlPlaceholder', {
                          format:
                            headerLabels[form.header_format].toLowerCase(),
                        })}
                        value={form.header_media_url}
                        onChange={(e) =>
                          setForm({ ...form, header_media_url: e.target.value })
                        }
                        onBlur={() => touch('header')}
                        aria-invalid={Boolean(headerError)}
                        className={fieldClass}
                      />
                      {form.header_format === 'image' &&
                        form.header_media_url && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={form.header_media_url}
                            alt={t('headerImageAlt')}
                            className="border-border max-h-28 rounded-md border object-contain"
                          />
                        )}
                      <FieldHint error={headerError}>
                        {form.header_format === 'image'
                          ? t('imageHint')
                          : t('mediaHint')}
                      </FieldHint>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label htmlFor={BODY_ID} className="text-muted-foreground">
                      {t('bodyText')}
                    </Label>
                    {!viewOnly && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={addVariable}
                        // Keep the textarea's selection: insert where the
                        // cursor was, not at the end.
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        <Braces aria-hidden />
                        {t('addVariable')}
                      </Button>
                    )}
                  </div>
                  <div
                    onFocus={() => (bodyCursorSet.current = true)}
                    onBlur={() => touch('body')}
                  >
                    <FormattedTextarea
                      id={BODY_ID}
                      disabled={viewOnly || submitting}
                      placeholder={t('bodyPlaceholder')}
                      value={form.body_text}
                      onValueChange={(body_text) =>
                        setForm((prev) => ({
                          ...prev,
                          body_text,
                          body_samples: samplesForBody(
                            body_text,
                            prev.body_samples
                          ),
                        }))
                      }
                      rows={5}
                      maxLength={TEMPLATE_LIMITS.bodyMaxLength}
                      aria-invalid={Boolean(bodyError)}
                      aria-describedby="template-body-hint"
                      className={cn(fieldClass, 'resize-y')}
                    />
                  </div>
                  <div className="flex items-start justify-between gap-3">
                    <FieldHint id="template-body-hint" error={bodyError}>
                      {t('namedVariableHint')}
                    </FieldHint>
                    <Counter
                      count={form.body_text.length}
                      max={TEMPLATE_LIMITS.bodyMaxLength}
                    />
                  </div>

                  {bodyVariables.length > 0 && (
                    <div className="bg-muted/40 border-border space-y-2 rounded-lg border p-3">
                      <p className="text-foreground text-xs font-medium">
                        {t('sampleValues')}
                      </p>
                      {form.body_samples.map((val, i) => {
                        const variable = `{{${bodyVariables[i]}}}`;
                        const sampleError = shown(`bodySample.${i}`);
                        return (
                          <div key={i} className="space-y-1">
                            <div className="flex items-center gap-2">
                              <code className="text-muted-foreground w-24 shrink-0 truncate text-xs">
                                {variable}
                              </code>
                              <Input
                                id={`template-body-sample-${i}`}
                                aria-label={t('sampleAria', { var: variable })}
                                placeholder={t('samplePlaceholder', {
                                  var: variable,
                                })}
                                value={val}
                                onChange={(e) => {
                                  const next = [...form.body_samples];
                                  next[i] = e.target.value;
                                  setForm({ ...form, body_samples: next });
                                }}
                                onBlur={() => touch(`bodySample.${i}`)}
                                aria-invalid={Boolean(sampleError)}
                                className={fieldClass}
                              />
                            </div>
                            {sampleError && (
                              <FieldHint
                                error={sampleError}
                                className="pl-26"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <Label
                    htmlFor="template-footer"
                    className="text-muted-foreground"
                  >
                    {t('footer')}
                  </Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="template-footer"
                      placeholder={t('footerPlaceholder')}
                      value={form.footer_text}
                      onChange={(e) =>
                        setForm({ ...form, footer_text: e.target.value })
                      }
                      onBlur={() => touch('footer')}
                      maxLength={TEMPLATE_LIMITS.footerMaxLength}
                      aria-invalid={Boolean(footerError)}
                      className={fieldClass}
                    />
                    <Counter
                      count={form.footer_text.length}
                      max={TEMPLATE_LIMITS.footerMaxLength}
                    />
                  </div>
                  {footerError && <FieldHint error={footerError} />}
                </div>
              </Section>

              <Section
                title={t('buttons')}
                action={
                  !viewOnly && (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        disabled={
                          submitting ||
                          form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal
                        }
                        render={
                          <Button type="button" variant="outline" size="sm" />
                        }
                      >
                        <Plus aria-hidden />
                        {t('addButton')}
                        <ChevronDown aria-hidden />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-52">
                        {BUTTON_TYPES.map(({ type, icon: Icon }) => (
                          <DropdownMenuItem
                            key={type}
                            disabled={!canAddButton(form.buttons, type)}
                            onClick={() => handleAddButton(type)}
                          >
                            <Icon aria-hidden />
                            {buttonLabels[type]}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )
                }
              >
                {buttonsError && <FieldHint error={buttonsError} />}
                {form.buttons.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    {t('buttonsLimit', {
                      max: TEMPLATE_LIMITS.maxButtonsTotal,
                    })}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {form.buttons.map((btn, i) => {
                      const Icon = buttonIcon(btn.type);
                      const buttonError = shown(`button.${i}`);
                      const touchButton = () => touch(`button.${i}`);
                      return (
                        <li
                          key={i}
                          data-invalid={buttonError ? 'true' : undefined}
                          className={cn(
                            'bg-muted/40 space-y-2 rounded-lg border p-3',
                            buttonError
                              ? 'border-destructive/60'
                              : 'border-border'
                          )}
                        >
                          <div className="flex items-center gap-2">
                            <span className="text-muted-foreground flex w-28 shrink-0 items-center gap-1.5 text-xs font-medium">
                              <Icon className="size-3.5" aria-hidden />
                              {buttonLabels[btn.type]}
                            </span>
                            <Input
                              id={`template-button-${i}`}
                              aria-label={t('btnLabelAria', { number: i + 1 })}
                              placeholder={t('btnLabelPlaceholder')}
                              value={btn.text}
                              maxLength={TEMPLATE_LIMITS.buttonTextMaxLength}
                              onChange={(e) =>
                                updateButton(i, { text: e.target.value })
                              }
                              onBlur={touchButton}
                              aria-invalid={Boolean(buttonError)}
                              className={cn(fieldClass, 'h-8 flex-1 text-xs')}
                            />
                            <Counter
                              count={btn.text.length}
                              max={TEMPLATE_LIMITS.buttonTextMaxLength}
                            />
                            {!viewOnly && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                onClick={() => removeButton(i)}
                                aria-label={t('removeButton', {
                                  number: i + 1,
                                })}
                                title={t('removeButton', { number: i + 1 })}
                                className="text-muted-foreground size-7 shrink-0 hover:bg-red-950/30 hover:text-red-400"
                              >
                                <X className="size-3.5" aria-hidden />
                              </Button>
                            )}
                          </div>
                          {btn.type === 'URL' && (
                            <div className="space-y-2">
                              <Input
                                aria-label={t('urlAria')}
                                placeholder={t('urlPlaceholder')}
                                value={btn.url}
                                onChange={(e) =>
                                  updateButton(i, { url: e.target.value })
                                }
                                onBlur={touchButton}
                                className={cn(fieldClass, 'h-8 text-xs')}
                              />
                              {extractVariableIndices(btn.url).length > 0 && (
                                <Input
                                  aria-label={t('urlSampleAria')}
                                  placeholder={t('urlSamplePlaceholder')}
                                  value={btn.example ?? ''}
                                  onChange={(e) =>
                                    updateButton(i, { example: e.target.value })
                                  }
                                  onBlur={touchButton}
                                  className={cn(fieldClass, 'h-8 text-xs')}
                                />
                              )}
                            </div>
                          )}
                          {btn.type === 'PHONE_NUMBER' && (
                            <div className="space-y-2">
                              <PhoneInput
                                type="tel"
                                aria-label={t('phoneAria')}
                                placeholder={t('phonePlaceholder')}
                                value={btn.phone_number}
                                onValueChange={(phone_number) =>
                                  updateButton(i, { phone_number })
                                }
                                onBlur={touchButton}
                                className={cn(fieldClass, 'h-8 text-xs')}
                              />
                              <PhoneCountryWarning phone={btn.phone_number} />
                            </div>
                          )}
                          {btn.type === 'COPY_CODE' && (
                            <Input
                              aria-label={t('codeAria')}
                              placeholder={t('codePlaceholder')}
                              value={btn.example}
                              onChange={(e) =>
                                updateButton(i, { example: e.target.value })
                              }
                              onBlur={touchButton}
                              className={cn(fieldClass, 'h-8 text-xs')}
                            />
                          )}
                          {buttonError && <FieldHint error={buttonError} />}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Section>
            </fieldset>

            <aside
              aria-label={t('bodyPreview')}
              className={cn(
                'min-w-0 space-y-3 md:sticky md:top-0',
                mobileTab === 'edit' && 'hidden md:block'
              )}
            >
              <p className="text-muted-foreground hidden text-xs font-medium md:block">
                {t('tabPreview')}
              </p>
              <BroadcastMessagePreview
                template={buildSubmitPayload()}
                bodyText={
                  renderTemplateBody(form.body_text, form.body_samples) ?? ''
                }
                headerText={form.header_sample || undefined}
              />
              {draft && !viewOnly && (
                <p className="text-muted-foreground flex items-start gap-2 text-xs leading-relaxed">
                  <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  {review('reviewNote')}
                </p>
              )}
            </aside>
          </div>
        </div>

        <DialogFooter className="border-border bg-popover mx-0 mb-0 shrink-0 flex-col items-stretch rounded-none px-4 py-3 sm:flex-row sm:items-center sm:rounded-b-xl sm:px-6">
          <div className="text-xs sm:mr-auto" aria-live="polite">
            {submitting ? (
              <span role="status" className="text-muted-foreground">
                {draft ? t('saving') : t('submitProgressSending')}
              </span>
            ) : formError ? (
              <span className="text-destructive flex items-start gap-1.5">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                {formError}
              </span>
            ) : (
              attempted &&
              issueCount > 0 && (
                <span className="text-destructive flex items-center gap-1.5">
                  <AlertCircle className="size-3.5 shrink-0" aria-hidden />
                  {t('errorsSummary', { count: issueCount })}
                </span>
              )
            )}
          </div>
          <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
            <Button
              type="button"
              variant="outline"
              onClick={() => handleDialogOpenChange(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <X aria-hidden />
              {viewOnly ? t('close') : t('cancel')}
            </Button>
            {!viewOnly && (
              <Button
                type="button"
                onClick={handleSubmit}
                disabled={submitting || uploadingHeader}
                className="bg-primary hover:bg-primary/90 text-primary-foreground"
              >
                {submitting ? (
                  <>
                    <Loader2 className="animate-spin" aria-hidden />
                    {draft || editingId ? t('saving') : t('submitting')}
                  </>
                ) : (
                  <>
                    <SaveIcon aria-hidden />
                    {saveLabel ??
                      (editingId ? t('saveResubmit') : t('submitApproval'))}
                  </>
                )}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FieldHint({
  id,
  error,
  className,
  children,
}: {
  id?: string;
  error?: string;
  className?: string;
  children?: ReactNode;
}) {
  if (error)
    return (
      <p
        id={id}
        role="alert"
        data-invalid="true"
        className={cn(
          'text-destructive flex items-start gap-1.5 text-xs leading-relaxed',
          className
        )}
      >
        <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>{error}</span>
      </p>
    );
  if (!children) return null;
  return (
    <p
      id={id}
      className={cn(
        'text-muted-foreground text-[11px] leading-relaxed',
        className
      )}
    >
      {children}
    </p>
  );
}
