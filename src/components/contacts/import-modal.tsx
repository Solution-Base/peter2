'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Tag as TagRecord, CustomField } from '@/types';
import { Input } from '@/components/ui/input';
import { TagMultiSelect } from '@/components/ui/tag-multi-select';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { dedupeByPhone } from '@/lib/contacts/dedupe';
import {
  parseContactCsv,
  parseContactRows,
  parseTagCell,
  type ParsedContactRow,
  type ParsedContactRows,
} from '@/lib/contacts/parse-contact-csv';
import type { ContactWorkbook } from '@/lib/contacts/read-contact-workbook';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import type { ImportReport, ReportRow } from '@/lib/contacts/import-report';
import type { ImportResult } from '@/lib/contacts/import-contacts';
import { ImportReportDetails } from '@/components/contacts/import-report-details';
import { fetchAllRows, withRetry } from '@/lib/supabase/batching';
import { cn } from '@/lib/utils';
import { toMetaPhone } from '@/lib/whatsapp/phone-utils';
import { fetchDefaultCountryCode } from '@/lib/whatsapp/phone-format';
import { PhoneCountryWarning } from '@/components/phone-country-warning';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import {
  Upload,
  FileText,
  Loader2,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Tag,
  ChevronDown,
  Plus,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

const DEFAULT_TAG_COLOR = '#3b82f6';
const PREVIEW_LIMIT = 5;

function fetchImportTags(
  db: ReturnType<typeof createClient>,
  accountId: string
) {
  return fetchAllRows<TagRecord>((from, to) =>
    db
      .from('tags')
      .select('*')
      .eq('account_id', accountId)
      .order('name')
      .order('id')
      .range(from, to)
  );
}

const columnCode = (chunks: ReactNode) => (
  <code className="bg-muted text-foreground rounded px-1 py-0.5 text-xs">
    {chunks}
  </code>
);

function truncateFilename(name: string, max = 48): string {
  if (name.length <= max) return name;
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const base = name.slice(0, name.length - ext.length);
  const keep = max - ext.length - 1;
  return `${base.slice(0, Math.max(keep, 12))}…${ext}`;
}

function PreviewCell({
  value,
  mono,
  maxWidth = 'max-w-[9rem]',
}: {
  value: string;
  mono?: boolean;
  maxWidth?: string;
}) {
  return (
    <span
      className={cn('block truncate', maxWidth, mono && 'font-mono text-xs')}
      title={value}
    >
      {value}
    </span>
  );
}

function ImportPreviewTags({
  tagNames,
  tagColorByKey,
}: {
  tagNames: string[];
  tagColorByKey: Map<string, string>;
}) {
  const t = useTranslations('Contacts.importModal');

  if (tagNames.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }

  return (
    <div className="flex min-w-[4.5rem] flex-wrap gap-1">
      {tagNames.map((name) => {
        const color =
          tagColorByKey.get(name.trim().toLowerCase()) ?? DEFAULT_TAG_COLOR;
        const isKnown = tagColorByKey.has(name.trim().toLowerCase());
        return (
          <span
            key={name}
            className="text-foreground inline-flex max-w-full items-center gap-1 rounded-full px-2 py-1 text-xs leading-none font-medium"
            style={{
              backgroundColor: `${color}18`,
              border: `1px solid ${color}${isKnown ? '55' : '30'}`,
            }}
            title={isKnown ? name : t('willBeCreated', { name })}
          >
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: color }}
            />
            <span className="truncate">{name}</span>
          </span>
        );
      })}
    </div>
  );
}

interface ImportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => void;
}

export function ImportModal({
  open,
  onOpenChange,
  onImported,
}: ImportModalProps) {
  const t = useTranslations('Contacts.importModal');
  const tTags = useTranslations('Settings.tagsAndFields');
  const supabase = createClient();
  const { accountId, canEditSettings, user } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileRequest = useRef(0);
  const tagsRequest = useRef(0);
  const [parsingFile, setParsingFile] = useState(false);
  const [countryCode, setCountryCode] = useState<string | null>(null);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [importCustomFieldIds, setImportCustomFieldIds] = useState<string[]>(
    []
  );

  const [file, setFile] = useState<File | null>(null);
  const [workbook, setWorkbook] = useState<ContactWorkbook | null>(null);
  const [sheetName, setSheetName] = useState('');
  const [dragging, setDragging] = useState(false);
  const [parsedRows, setParsedRows] = useState<ParsedContactRow[]>([]);
  const [availableTags, setAvailableTags] = useState<TagRecord[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [extraTags, setExtraTags] = useState('');
  const [savingTags, setSavingTags] = useState(false);
  useEffect(() => {
    if (!open || !accountId) return;
    let cancelled = false;
    const request = ++tagsRequest.current;
    fetchImportTags(supabase, accountId).then(({ rows, error }) => {
      if (cancelled || request !== tagsRequest.current) return;
      if (error) {
        toast.error(t('toastError'));
        return;
      }
      setAvailableTags(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [open, accountId, supabase, t]);
  const importRows = useMemo(() => {
    const added = [
      ...availableTags
        .filter((tag) => selectedTagIds.includes(tag.id))
        .map((tag) => tag.name),
      ...parseTagCell(extraTags),
    ];
    return parsedRows.map((row) => ({
      ...row,
      tagNames: parseTagCell([...row.tagNames, ...added].join(';')),
    }));
  }, [parsedRows, selectedTagIds, availableTags, extraTags]);
  // Keep rows skipped during preview in the final import report.
  const [inFileDropped, setInFileDropped] = useState<ReportRow[]>([]);
  const [hasTagsColumn, setHasTagsColumn] = useState(false);
  const [hasCompanyColumn, setHasCompanyColumn] = useState(false);
  const tagColorByKey = useMemo(
    () =>
      new Map(
        availableTags.map((tag) => [tag.name.trim().toLowerCase(), tag.color])
      ),
    [availableTags]
  );
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<{
    /** Row-by-row outcome. `updated` = existing contacts the file added
     *  tags to and/or renamed. */
    report: ImportReport;
    tagsAssigned: number;
    /** True when this summary reflects a run that was cut short by an
     *  error partway through, not a normal completion. */
    partial: boolean;
  } | null>(null);
  /** Rows attempted so far vs. total, so a large import (which can be
   *  hundreds of sequential requests) doesn't look stalled or wrong
   *  while it's still working. `total` is absent for steps that are a
   *  single request. */
  const [progress, setProgress] = useState<{
    stage: 'checking' | 'tags' | 'adding' | 'updating' | 'linking' | 'fields';
    done: number;
    total?: number;
  } | null>(null);

  function clearPreview() {
    setImportCustomFieldIds([]);
    setParsedRows([]);
    setInFileDropped([]);
    setHasTagsColumn(false);
    setHasCompanyColumn(false);
  }

  function reset() {
    setCountryCode(null);
    fileRequest.current++;
    setParsingFile(false);
    clearPreview();
    setFile(null);
    setWorkbook(null);
    setSheetName('');
    setSelectedTagIds([]);
    setExtraTags('');
    setResult(null);
    setProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function handleOpenChange(next: boolean) {
    if (!next && (importing || savingTags)) return;
    if (!next) reset();
    onOpenChange(next);
  }

  async function handleAddTags() {
    const names = parseTagCell(extraTags);
    if (
      !names.length ||
      !user ||
      !accountId ||
      !canEditSettings ||
      savingTags ||
      importing
    )
      return;
    const request = tagsRequest.current;
    setSavingTags(true);
    try {
      const { tagIdByKey } = await withRetry(() =>
        resolveImportTagIds(supabase, {
          accountId,
          userId: user.id,
          tagNames: names,
          canCreateTags: true,
        })
      );
      const { rows, error } = await fetchImportTags(supabase, accountId);
      if (request !== tagsRequest.current) return;
      if (error) throw error;
      const addedIds = names.flatMap((name) => {
        const id = tagIdByKey.get(name.toLowerCase());
        return id ? [id] : [];
      });
      tagsRequest.current++;
      setAvailableTags(rows);
      setSelectedTagIds((current) => [...new Set([...current, ...addedIds])]);
      setExtraTags('');
    } catch {
      toast.error(tTags('failedToCreateTag'));
    } finally {
      setSavingTags(false);
    }
  }

  async function loadFile(selected: File) {
    if (importing || !accountId) return;
    const excel = /\.xlsx$/i.test(selected.name);
    if (
      !excel &&
      !/\.csv$/i.test(selected.name) &&
      selected.type !== 'text/csv'
    ) {
      toast.error(t('toastUnsupportedFile'));
      return;
    }
    const request = ++fileRequest.current;
    setFile(selected);
    setWorkbook(null);
    setSheetName('');
    setResult(null);
    clearPreview();
    setParsingFile(true);
    try {
      const [source, fields, code] = await Promise.all([
        excel
          ? import('@/lib/contacts/read-contact-workbook').then(
              async ({ readContactWorkbook }) =>
                readContactWorkbook(await selected.arrayBuffer())
            )
          : selected.text(),
        fetchAllRows<CustomField>((from, to) =>
          supabase
            .from('custom_fields')
            .select('*')
            .eq('account_id', accountId)
            .order('id')
            .range(from, to)
        ),
        fetchDefaultCountryCode(),
      ]);
      if (request !== fileRequest.current) return;
      if (fields.error) throw fields.error;
      setCountryCode(code);
      setCustomFields(fields.rows);
      if (typeof source === 'string') {
        showPreview(parseContactCsv(source, fields.rows, code), code);
      } else {
        setWorkbook(source);
        showWorksheet(source, source.sheetNames[0] ?? '', fields.rows, code);
      }
    } catch {
      if (request === fileRequest.current) toast.error(t('toastError'));
    } finally {
      if (request === fileRequest.current) setParsingFile(false);
    }
  }

  function showPreview(
    parsed: ParsedContactRows,
    code: string,
    skipped: ReportRow[] = []
  ) {
    // Reverse before deduping so the last row for a phone number wins.
    const { unique, dropped } = dedupeByPhone(
      parsed.rows.slice().reverse(),
      undefined,
      (phone) => toMetaPhone(phone, code)
    );
    setParsedRows(unique.reverse());
    setInFileDropped([
      ...skipped,
      ...dropped.reverse().map(({ row, reason }): ReportRow => ({
        phone: row.phone,
        name: row.name,
        reason: reason === 'no_phone' ? 'no_phone' : 'file_duplicate',
      })),
    ]);
    setImportCustomFieldIds(parsed.customFieldIds ?? []);
    setHasTagsColumn(parsed.hasTagsColumn);
    setHasCompanyColumn(parsed.hasCompanyColumn);
    if (unique.length === 0 && skipped.length === 0)
      toast.error(t('toastNoValidRows'));
  }

  function showWorksheet(
    source: ContactWorkbook,
    name: string,
    fields: CustomField[],
    code: string
  ) {
    setSheetName(name);
    const { records, invalidNumericPhones } = source.rowsFromSheet(name);
    showPreview(
      parseContactRows(records, fields, code),
      code,
      invalidNumericPhones.map(({ row, phone, name }) => ({
        phone,
        name,
        sourceRow: row,
        reason: 'excel_numeric_phone',
      }))
    );
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    const dropped = e.dataTransfer.files[0];
    if (dropped && !importing) void loadFile(dropped);
  }

  async function handleImport() {
    if (
      parsedRows.length === 0 ||
      parsingFile ||
      importing ||
      savingTags ||
      !countryCode
    )
      return;
    setImporting(true);
    setProgress({ stage: 'checking', done: 0, total: importRows.length });

    try {
      // The server does the import, so it finishes even if this window is
      // closed; this only follows its progress.
      const start = await fetch('/api/contacts/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: importRows, skipped: inFileDropped }),
      });
      const started = await start.json().catch(() => ({}));
      if (!start.ok) throw new Error(started.error || t('toastError'));

      let done: ImportResult | null = null;
      while (!done) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const res = await fetch(`/api/contacts/import/${started.id}`);
        // A missed poll is not a failed import: the server keeps going.
        if (!res.ok) continue;
        const job = await res.json();
        if (job.status === 'stopped') throw new Error(t('toastError'));
        if (job.status === 'done') done = job.result;
        else if (job.progress) setProgress(job.progress);
      }

      const { report, tagsAssigned } = done;
      if (report.tagFailed.length > 0) {
        toast.warning(t('toastTagsWarning', { count: report.tagFailed.length }));
      }
      if (report.customFieldFailed.length > 0) {
        toast.warning(
          t('customFieldsWarning', { count: report.customFieldFailed.length })
        );
      }
      const imported = report.imported.length;
      const updated = report.updated.length;
      // Either path changed contacts the list is showing.
      if (imported > 0 || updated > 0) onImported();

      if (done.partial) {
        toast.error(done.error || t('toastError'));
        // Rows saved before the failure are real, so show them; re-running
        // the same file picks up the rest.
        if (
          imported +
            updated +
            report.skipped.length +
            report.failed.length +
            report.tagFailed.length +
            report.customFieldFailed.length >
          0
        ) {
          setResult({ report, tagsAssigned, partial: true });
        }
        return;
      }

      setResult({ report, tagsAssigned, partial: false });
      if (imported > 0) toast.success(t('toastImported', { count: imported }));
      if (updated > 0) toast.success(t('toastUpdated', { count: updated }));
      if (tagsAssigned > 0) {
        toast.success(t('toastTagsAssigned', { count: tagsAssigned }));
      }
      const skippedNames = report.skippedTags;
      if (skippedNames.length > 0) {
        const sample = skippedNames.slice(0, 3).join(', ');
        const more =
          skippedNames.length > 3 ? ` (+${skippedNames.length - 3} more)` : '';
        toast.info(t('toastTagsSkipped', { sample, more }));
      }
      if (report.skipped.length > 0) {
        toast.info(t('toastSkipped', { count: report.skipped.length }));
      }
      if (report.failed.length > 0) {
        toast.error(t('toastFailed', { count: report.failed.length }));
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t('toastError'));
    } finally {
      setProgress(null);
      setImporting(false);
    }
  }

  const preview = importRows.slice(0, PREVIEW_LIMIT);
  const previewCustomFields = customFields.filter((field) =>
    importCustomFieldIds.includes(field.id)
  );
  const duplicates = inFileDropped.filter(
    (row) => row.reason === 'file_duplicate'
  ).length;
  const invalidNumericPhones = inFileDropped.filter(
    (row) => row.reason === 'excel_numeric_phone'
  );
  // Tags: OR — show when the file declares a column or preview rows carry
  // values, so an all-empty tags column still renders for validation.
  const previewHasTags =
    hasTagsColumn || preview.some((row) => row.tagNames.length > 0);
  // Company: AND — hide unless the file declares it and preview has data,
  // avoiding an all-dash column that wastes horizontal space.
  const previewHasCompany =
    hasCompanyColumn && preview.some((row) => row.company?.trim());

  const tagStats = useMemo(() => {
    const names = new Set<string>();
    let rowsWithTags = 0;
    for (const row of parsedRows) {
      if (row.tagNames.length === 0) continue;
      rowsWithTags++;
      for (const name of row.tagNames) names.add(name.trim().toLowerCase());
    }
    return { unique: names.size, rowsWithTags };
  }, [parsedRows]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!importing && !savingTags}
        className="bg-popover text-popover-foreground flex max-h-[min(90dvh,48rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl [&>[data-slot=dialog-close]]:size-10"
      >
        <DialogHeader className="border-border shrink-0 gap-2 border-b px-5 py-5 pr-14">
          <DialogTitle className="text-lg font-semibold">
            {t('title')}
          </DialogTitle>
          <DialogDescription className="text-sm leading-relaxed">
            {result
              ? t('resultsHint')
              : importing
                ? t('importingNote')
                : t('intro')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          {!result && !importing && (
            <>
              <button
                type="button"
                disabled={parsingFile}
                aria-label={file ? t('changeFile') : t('chooseFile')}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                    setDragging(false);
                }}
                onDrop={handleDrop}
                className={cn(
                  'border-border bg-background focus-visible:ring-ring w-full rounded-lg border text-left transition-colors outline-none focus-visible:ring-2 disabled:cursor-wait',
                  file
                    ? 'flex items-center gap-3 p-3'
                    : 'hover:bg-muted/40 flex flex-col items-center justify-center gap-3 border-dashed px-5 py-7 text-center',
                  dragging && 'border-primary bg-primary-soft'
                )}
              >
                {file ? (
                  <>
                    <FileText className="text-muted-foreground size-6 shrink-0" />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span
                        className="text-foreground block truncate text-sm font-medium"
                        title={file.name}
                      >
                        {truncateFilename(file.name)}
                      </span>
                      <span className="text-muted-foreground block text-xs">
                        {parsingFile
                          ? t('readingFile')
                          : t('rowsReady', { count: parsedRows.length })}
                      </span>
                    </span>
                    <span className="text-primary shrink-0 text-xs font-medium">
                      {t('changeFile')}
                    </span>
                  </>
                ) : (
                  <>
                    <Upload className="text-muted-foreground size-6" />
                    <span className="text-foreground text-sm font-medium">
                      {t('uploadDropzone')}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {t('uploadHint')}
                    </span>
                  </>
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={(e) => {
                  const selected = e.target.files?.[0];
                  e.target.value = '';
                  if (selected) void loadFile(selected);
                }}
                className="hidden"
              />
              {workbook && workbook.sheetNames.length > 1 && (
                <label className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {t('worksheet')}
                  <select
                    value={sheetName}
                    className="border-input bg-background focus-visible:ring-ring max-w-full rounded-lg border px-2 py-1.5 focus-visible:ring-2"
                    onChange={(event) => {
                      if (!countryCode) return;
                      showWorksheet(
                        workbook,
                        event.target.value,
                        customFields,
                        countryCode
                      );
                    }}
                  >
                    {workbook.sheetNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {invalidNumericPhones.length > 0 && (
                <p
                  role="status"
                  className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200"
                >
                  <AlertTriangle className="size-4 shrink-0" />
                  {t('excelPhoneWarning', {
                    count: invalidNumericPhones.length,
                  })}{' '}
                  {t('excelPhoneRows', {
                    rows: invalidNumericPhones
                      .slice(0, 5)
                      .map((row) => row.sourceRow)
                      .join(', '),
                    more: Math.max(invalidNumericPhones.length - 5, 0),
                  })}
                </p>
              )}
              <details className="group text-sm">
                <summary className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 rounded-md outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                  {t('fileGuide')}
                  <ChevronDown className="size-4 shrink-0 transition-transform group-open:rotate-180" />
                </summary>
                <div className="text-muted-foreground space-y-3 pt-2 text-xs leading-relaxed">
                  <p>
                    {t.rich('desc', {
                      phoneCode: columnCode,
                      nameCode: columnCode,
                      emailCode: columnCode,
                      companyCode: columnCode,
                      tagsCode: columnCode,
                    })}
                  </p>
                  <p>{t('mergeHint')}</p>
                  <p>{t('customFieldsHint')}</p>
                  <p>{t('excelFormatHint')}</p>
                </div>
              </details>
              {file && (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {t('updateNote')}
                </p>
              )}
            </>
          )}
          {preview.length > 0 && !result && !importing && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-foreground text-sm font-semibold">
                  {t('preview', { count: preview.length })}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {duplicates > 0 && (
                    <span className="bg-muted/90 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-amber-800 dark:text-amber-200">
                      <AlertTriangle className="size-3" />
                      {t('previewDuplicates', { count: duplicates })}
                    </span>
                  )}
                  {tagStats.rowsWithTags > 0 && (
                    <span className="bg-muted/90 text-muted-foreground inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs">
                      <Tag className="text-primary/80 size-3" />
                      {t('previewTags', {
                        tags: tagStats.unique,
                        contacts: tagStats.rowsWithTags,
                      })}
                    </span>
                  )}
                </div>
              </div>

              <div className="border-border overflow-hidden rounded-lg border">
                <div
                  className="focus-visible:outline-ring overflow-x-auto focus-visible:outline-2"
                  tabIndex={0}
                  role="region"
                  aria-label={t('preview', { count: preview.length })}
                >
                  <div className="px-3 py-2">
                    <PhoneCountryWarning
                      resolved={{ kind: 'csv', contacts: importRows }}
                    />
                  </div>
                  <table className="w-full min-w-[32rem] text-sm">
                    <thead>
                      <tr className="border-border bg-background/60 border-b">
                        <th className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap">
                          {t('columns.phone')}
                        </th>
                        <th className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap">
                          {t('columns.name')}
                        </th>
                        <th className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap">
                          {t('columns.email')}
                        </th>
                        {previewHasCompany && (
                          <th className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap">
                            {t('columns.company')}
                          </th>
                        )}
                        {previewHasTags && (
                          <th className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap">
                            {t('columns.tags')}
                          </th>
                        )}
                        {previewCustomFields.map((field) => (
                          <th
                            key={field.id}
                            className="text-muted-foreground px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap"
                          >
                            {field.field_name}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-border/70 divide-y">
                      {preview.map((row, i) => (
                        <tr
                          key={i}
                          className="bg-popover/40 hover:bg-muted/30 transition-colors"
                        >
                          <td className="text-muted-foreground px-3 py-2 whitespace-nowrap">
                            <PreviewCell
                              value={row.phone}
                              mono
                              maxWidth="max-w-[7.5rem]"
                            />
                          </td>
                          <td className="text-popover-foreground px-3 py-2.5">
                            <PreviewCell
                              value={row.name || '—'}
                              maxWidth="max-w-[8.5rem]"
                            />
                          </td>
                          <td className="text-muted-foreground px-3 py-2.5">
                            <PreviewCell
                              value={row.email || '—'}
                              maxWidth="max-w-[10rem]"
                            />
                          </td>
                          {previewHasCompany && (
                            <td className="text-muted-foreground px-3 py-2.5">
                              <PreviewCell
                                value={row.company || '—'}
                                maxWidth="max-w-[7rem]"
                              />
                            </td>
                          )}
                          {previewHasTags && (
                            <td className="px-3 py-2 align-top">
                              <ImportPreviewTags
                                tagNames={row.tagNames}
                                tagColorByKey={tagColorByKey}
                              />
                            </td>
                          )}
                          {previewCustomFields.map((field) => (
                            <td
                              key={field.id}
                              className="text-muted-foreground px-3 py-2.5"
                            >
                              <PreviewCell
                                value={row.customValues?.[field.id] || '—'}
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {parsedRows.length > PREVIEW_LIMIT && (
                <p className="text-muted-foreground text-center text-xs">
                  {t('moreRows', { count: parsedRows.length - PREVIEW_LIMIT })}
                </p>
              )}
            </div>
          )}

          {!result && !importing && (
            <div className="border-border space-y-3 border-t pt-5">
              <p className="text-foreground text-sm font-semibold">
                {t('additionalTags')}
              </p>
              <TagMultiSelect
                className="bg-background min-h-10"
                tags={availableTags}
                value={selectedTagIds}
                disabled={importing}
                onToggle={(id) =>
                  setSelectedTagIds((prev) =>
                    prev.includes(id)
                      ? prev.filter((tagId) => tagId !== id)
                      : [...prev, id]
                  )
                }
                onClear={() => setSelectedTagIds([])}
              />
              {canEditSettings && (
                <div className="flex items-center gap-2">
                  <Input
                    className="bg-background h-10"
                    value={extraTags}
                    disabled={savingTags}
                    onChange={(event) => setExtraTags(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        void handleAddTags();
                      }
                    }}
                    aria-label={t('newTags')}
                    placeholder={t('newTags')}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="h-10"
                    disabled={
                      savingTags ||
                      !user ||
                      !accountId ||
                      !parseTagCell(extraTags).length
                    }
                    onClick={handleAddTags}
                  >
                    {savingTags ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Plus className="size-4" />
                    )}
                    {tTags('addTag')}
                  </Button>
                </div>
              )}
            </div>
          )}
          {!result && importing && progress && (
            <div
              role="status"
              aria-live="polite"
              className="flex min-h-52 flex-col items-center justify-center gap-3 py-8 text-center"
            >
              <Loader2 className="text-primary size-5 animate-spin" />
              <p className="text-popover-foreground text-sm font-medium">
                {t(`stage.${progress.stage}`)}
              </p>
              {progress.total !== undefined && progress.total > 0 && (
                <div className="w-full max-w-sm space-y-1.5">
                  <div className="bg-muted h-1.5 w-full rounded-full">
                    <div
                      className="bg-primary h-1.5 rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`,
                      }}
                    />
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {t(
                      progress.stage === 'checking'
                        ? 'checkedContacts'
                        : 'progressCounts',
                      {
                        done: progress.done,
                        total: progress.total,
                        remaining: Math.max(0, progress.total - progress.done),
                      }
                    )}
                  </p>
                </div>
              )}
            </div>
          )}

          {result && (
            <div className="space-y-4">
              <p
                role="status"
                className="text-foreground text-base font-semibold"
              >
                {result.partial ? t('importPartial') : t('importComplete')}
              </p>
              {result.partial && (
                <p className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-200">
                  {t('importPartialHint')}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-3">
                {result.report.imported.length > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-emerald-800 dark:text-emerald-300">
                    <CheckCircle className="size-4 shrink-0" />
                    {t('resultImported', {
                      count: result.report.imported.length,
                    })}
                  </div>
                )}
                {result.report.updated.length > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-emerald-800 dark:text-emerald-300">
                    <CheckCircle className="size-4 shrink-0" />
                    {t('resultUpdated', {
                      count: result.report.updated.length,
                    })}
                  </div>
                )}
                {result.tagsAssigned > 0 && (
                  <div className="text-muted-foreground flex items-center gap-1.5 text-sm">
                    <CheckCircle className="size-4 shrink-0" />
                    {t('resultTags', { count: result.tagsAssigned })}
                  </div>
                )}
                {result.report.skipped.length > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-amber-800 dark:text-amber-200">
                    <AlertTriangle className="size-4 shrink-0" />
                    {t('resultSkipped', {
                      count: result.report.skipped.length,
                    })}
                  </div>
                )}
                {result.report.tagFailed.length > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-red-700 dark:text-red-300">
                    <XCircle className="size-4 shrink-0" />
                    {t('resultTagFailed', {
                      count: result.report.tagFailed.length,
                    })}
                  </div>
                )}
                {result.report.customFieldFailed.length > 0 && (
                  <p className="text-sm text-red-700 dark:text-red-300">
                    {t('customFieldsWarning', {
                      count: result.report.customFieldFailed.length,
                    })}
                  </p>
                )}
                {result.report.failed.length > 0 && (
                  <div className="flex items-center gap-1.5 text-sm text-red-700 dark:text-red-300">
                    <XCircle className="size-4 shrink-0" />
                    {t('resultFailed', { count: result.report.failed.length })}
                  </div>
                )}
              </div>
              <ImportReportDetails report={result.report} />
            </div>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 shrink-0 flex-col gap-2 px-5 py-4 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            disabled={importing || savingTags}
            onClick={() => handleOpenChange(false)}
            className="h-auto min-h-10 px-4 py-2 whitespace-normal"
          >
            {result ? t('close') : t('cancel')}
          </Button>
          {!result && (
            <Button
              type="button"
              disabled={
                parsedRows.length === 0 ||
                parsingFile ||
                importing ||
                savingTags
              }
              onClick={handleImport}
              className="h-auto min-h-10 px-5 py-2 whitespace-normal"
            >
              {importing && <Loader2 className="size-4 animate-spin" />}
              {parsedRows.length > 0
                ? t('importBtn', { count: parsedRows.length })
                : t('importBtn', { count: 0 })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
