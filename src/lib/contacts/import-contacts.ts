import type { SupabaseClient } from '@supabase/supabase-js';
import { isUniqueViolation, normalizeKey, phoneLookupKeys } from '@/lib/contacts/dedupe';
import type { ParsedContactRow } from '@/lib/contacts/parse-contact-csv';
import {
  assignImportedContactTags,
  resolveImportTagIds,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags';
import { saveImportedCustomValues } from '@/lib/contacts/import-custom-values';
import { planContactImport } from '@/lib/contacts/import-merge';
import { emptyReport, type ImportReport, type ReportRow } from '@/lib/contacts/import-report';
import { prepareContactPhones } from '@/lib/contacts/prepare-phones';
import { chunkIds, fetchAllRows, INSERT_BATCH_SIZE, withRetry } from '@/lib/supabase/batching';
import { toMetaPhone } from '@/lib/whatsapp/phone-utils';

export interface ImportProgress {
  stage: 'checking' | 'tags' | 'adding' | 'updating' | 'linking' | 'fields';
  done: number;
  total?: number;
}

export interface ImportResult {
  report: ImportReport;
  tagsAssigned: number;
  /** True when an error stopped the run partway; `error` says why. */
  partial: boolean;
  error?: string;
}

const RENAME_CONCURRENCY = 10;

const messageOf = (err: unknown): string =>
  err instanceof Error
    ? err.message
    : typeof err === 'object' && err && 'message' in err
      ? String((err as { message: unknown }).message)
      : String(err);

/**
 * Import parsed contact rows into one account. New numbers become contacts,
 * numbers already saved get the row's new name, tags and custom values, and
 * every row lands in the report. The import window runs this on the server,
 * so it finishes even if the window is closed.
 *
 * `db` must be able to write the account's contacts; every query here is
 * limited to `accountId`, and custom values only go to the account's own
 * fields.
 */
export async function importContacts(
  db: SupabaseClient,
  params: {
    accountId: string;
    userId: string;
    countryCode: string;
    canCreateTags: boolean;
    rows: ParsedContactRow[];
    /** Rows the window already dropped while reading the file. */
    skipped: ReportRow[];
    renameFailed: (error: string) => string;
  },
  onProgress: (progress: ImportProgress) => Promise<void> | void = () => {}
): Promise<ImportResult> {
  const { accountId, userId, countryCode } = params;
  const totalContacts = params.rows.length;
  // Kept outside the try: rows saved before a failure are real and stay in
  // the report, so a partial import does not look like a total failure.
  const report = emptyReport();
  report.skipped.push(...params.skipped);
  let tagsAssigned = 0;
  let skippedNames: string[] = [];
  const toRow = (row: { phone: string; name?: string }): ReportRow => ({
    phone: row.phone,
    name: row.name,
  });

  try {
    await onProgress({ stage: 'checking', done: 0, total: totalContacts });
    const [tagResult, fieldResult] = await Promise.all([
      fetchAllRows<{ id: string; name: string }>((from, to) =>
        db.from('tags').select('id, name').eq('account_id', accountId).order('id').range(from, to)
      ),
      fetchAllRows<{ id: string; field_name: string }>((from, to) =>
        db.from('custom_fields').select('id, field_name').eq('account_id', accountId).order('id').range(from, to)
      ),
    ]);
    if (tagResult.error) throw tagResult.error;
    if (fieldResult.error) throw fieldResult.error;
    const tagNameById = new Map(tagResult.rows.map((tag) => [tag.id, tag.name]));
    const namesByFieldId = new Map(fieldResult.rows.map((field) => [field.id, field.field_name]));
    // Only the account's own fields: the ids come from the browser.
    const unique = params.rows.map((row) => ({
      ...row,
      customValues: Object.fromEntries(
        Object.entries(row.customValues ?? {}).filter(([id]) => namesByFieldId.has(id))
      ),
    }));

    // 1) Find which numbers the account already has, matched on the
    //    generated `phone_normalized` column. Looked up by the file's
    //    numbers, so the cost follows the file, not the account.
    const contactsByKey = new Map<string, { remaining: number }[]>();
    let checked = 0;
    for (const row of unique) {
      const keys = phoneLookupKeys(row.phone, countryCode).filter(Boolean);
      const contact = { remaining: keys.length };
      if (!keys.length) checked++;
      for (const key of keys) {
        const contacts = contactsByKey.get(key);
        if (contacts) contacts.push(contact);
        else contactsByKey.set(key, [contact]);
      }
    }
    const existingByPhone = new Map<string, { id: string; name: string | null }>();
    const lookupChunks = chunkIds([...contactsByKey.keys()], 1500);
    for (let i = 0; i < lookupChunks.length; i++) {
      const slice = lookupChunks[i];
      const { data: existingRows, error } = await withRetry(
        () =>
          db
            .from('contacts')
            .select('id, phone_normalized, name')
            .eq('account_id', accountId)
            .in('phone_normalized', slice),
        { attempts: 5 }
      );
      // Treating "couldn't check" as "not found" would insert rows that
      // already exist, so a failed lookup stops the import.
      if (error) {
        throw new Error(
          `Couldn't look up existing contacts (batch ${i + 1} of ${lookupChunks.length}): ${error.message}`
        );
      }
      for (const r of (existingRows ?? []) as {
        id: string;
        phone_normalized: string | null;
        name: string | null;
      }[]) {
        if (r.phone_normalized) {
          for (const key of phoneLookupKeys(r.phone_normalized, countryCode))
            existingByPhone.set(key, { id: r.id, name: r.name });
        }
      }
      for (const key of slice) {
        for (const contact of contactsByKey.get(key) ?? []) {
          contact.remaining--;
          if (contact.remaining === 0) checked++;
        }
      }
      await onProgress({ stage: 'checking', done: checked, total: totalContacts });
    }

    // A number already on file is newer information about that contact;
    // see planContactImport for the rules.
    const { toInsert, toMerge, duplicateRows } = planContactImport(unique, existingByPhone);
    const existingTagsById = new Map<string, string[]>();
    for (const ids of chunkIds(toMerge.map((row) => row.id))) {
      const result = await fetchAllRows<{ contact_id: string; tag_id: string }>((from, to) =>
        db
          .from('contact_tags')
          .select('contact_id, tag_id')
          .in('contact_id', ids)
          .order('id')
          .range(from, to)
      );
      if (result.error) throw result.error;
      for (const row of result.rows) {
        const name = tagNameById.get(row.tag_id);
        if (name)
          existingTagsById.set(row.contact_id, [...(existingTagsById.get(row.contact_id) ?? []), name]);
      }
    }
    report.skipped.push(
      ...duplicateRows.map((row) => ({ ...toRow(row), reason: 'nothing_new' as const }))
    );

    // 2) Tag names to ids. Admins may create missing tags.
    const allTagNames = [
      ...toInsert.flatMap((row) => row.tagNames),
      ...toMerge.flatMap((m) => m.row.tagNames),
    ];
    let tagIdByKey = new Map<string, string>();
    if (allTagNames.length > 0) {
      await onProgress({ stage: 'tags', done: 0 });
      ({ tagIdByKey, skippedNames } = await withRetry(() =>
        resolveImportTagIds(db, {
          accountId,
          userId,
          tagNames: allTagNames,
          canCreateTags: params.canCreateTags,
        })
      ));
    }

    const tagAssignments: ContactTagAssignment[] = [];
    const rowByContactId = new Map<string, ParsedContactRow>();
    const queueValues = (contactId: string, row: ParsedContactRow) => {
      if (row.tagNames.length) tagAssignments.push({ contactId, tagNames: row.tagNames });
      rowByContactId.set(contactId, row);
    };

    let doneWork = duplicateRows.length;
    await onProgress({ stage: 'adding', done: doneWork, total: totalContacts });

    // 3) Insert the new numbers in chunks. The unique index is the
    //    backstop: a 23505 counts as skipped, not failed, which also makes
    //    a retried chunk safe.
    for (let i = 0; i < toInsert.length; i += INSERT_BATCH_SIZE) {
      const chunk = toInsert
        .slice(i, i + INSERT_BATCH_SIZE)
        .sort((a, b) => a.phone.localeCompare(b.phone));
      await prepareContactPhones(db, accountId, chunk.map((row) => row.phone), countryCode);
      const rows = chunk.map((row) => ({
        user_id: userId,
        account_id: accountId,
        phone: row.phone,
        phone_conversion: row.phone_conversion ?? null,
        name: row.name || null,
        email: row.email || null,
        company: row.company || null,
      }));

      let data: { id: string; phone_normalized: string }[] | null = null;
      let error: unknown = null;
      try {
        ({ data, error } = await withRetry(() =>
          db.from('contacts').insert(rows).select('id, phone_normalized')
        ));
      } catch (err) {
        error = err;
      }

      if (error) {
        // One at a time, so one bad or duplicate row doesn't sink the chunk.
        for (let j = 0; j < rows.length; j++) {
          const source = chunk[j];
          let single: { id: string } | null = null;
          let singleErr: unknown = null;
          try {
            ({ data: single, error: singleErr } = await withRetry(() =>
              db.from('contacts').insert(rows[j]).select('id').single()
            ));
          } catch (err) {
            singleErr = err;
          }
          if (!singleErr && single) {
            report.imported.push(toRow(source));
            queueValues(single.id, source);
          } else if (isUniqueViolation(singleErr)) {
            report.skipped.push({ ...toRow(source), reason: 'already_exists' });
          } else {
            report.failed.push({ ...toRow(source), error: messageOf(singleErr) });
          }
        }
      } else {
        const sourceByPhone = new Map(chunk.map((row) => [toMetaPhone(row.phone, countryCode), row]));
        for (const inserted of data ?? []) {
          const source = sourceByPhone.get(inserted.phone_normalized);
          if (!source) throw new Error('Could not match an imported contact to its source row');
          report.imported.push(toRow(source));
          queueValues(inserted.id, source);
        }
      }

      doneWork += chunk.length;
      await onProgress({ stage: 'adding', done: doneWork, total: totalContacts });
    }
    await onProgress({ stage: 'updating', done: doneWork, total: totalContacts });

    // 3b) Numbers already saved: tags go with the new contacts' below; only
    //     a rename needs its own write, a few at a time.
    const renames = toMerge.filter((m) => m.rename !== null);
    const renameFailures = new Set<string>();
    for (let i = 0; i < renames.length; i += RENAME_CONCURRENCY) {
      const batch = renames.slice(i, i + RENAME_CONCURRENCY);
      const results = await Promise.all(
        batch.map((m) =>
          withRetry(() =>
            db.from('contacts').update({ name: m.rename }).eq('id', m.id).eq('account_id', accountId)
          ).catch((err) => ({ error: err }))
        )
      );
      for (let k = 0; k < results.length; k++) {
        const renameError = results[k].error;
        if (renameError) {
          report.failed.push({
            ...toRow(batch[k].row),
            error: params.renameFailed(messageOf(renameError)),
          });
          renameFailures.add(batch[k].id);
        }
      }
      doneWork += batch.length;
      await onProgress({ stage: 'updating', done: doneWork, total: totalContacts });
    }

    for (const m of toMerge) queueValues(m.id, m.row);
    doneWork += toMerge.length - renames.length;
    await onProgress({ stage: 'updating', done: doneWork, total: totalContacts });

    // 4) Tags, then custom values. A failure here doesn't undo the
    //    contacts; the rows it hit are listed in the report.
    await onProgress({ stage: 'linking', done: 0 });
    const assigned = await assignImportedContactTags(db, tagAssignments, tagIdByKey);
    tagsAssigned = assigned.assigned;
    for (const [contactId, error] of assigned.failed) {
      const row = rowByContactId.get(contactId);
      if (row) report.tagFailed.push({ ...toRow(row), tags: row.tagNames, error });
    }

    await onProgress({ stage: 'fields', done: 0 });
    const custom = await saveImportedCustomValues(
      db,
      Array.from(rowByContactId, ([contactId, row]) => ({
        contactId,
        values: row.customValues ?? {},
      }))
    );
    const customFieldNames = (contactId: string) =>
      (custom.saved.get(contactId) ?? [])
        .map((id) => namesByFieldId.get(id))
        .filter((name): name is string => Boolean(name));
    for (const [contactId, error] of custom.failed) {
      report.customFieldFailed.push({ ...toRow(rowByContactId.get(contactId)!), error });
    }
    const importedByPhone = new Map(report.imported.map((row) => [normalizeKey(row.phone), row]));
    for (const [contactId, row] of rowByContactId) {
      const imported = importedByPhone.get(normalizeKey(row.phone));
      if (imported) imported.customFields = customFieldNames(contactId);
    }

    // One entry per row touched. A row whose only change was a failed
    // rename is failed, not updated; a row that changed nothing is skipped.
    for (const m of toMerge) {
      const renameFailed = renameFailures.has(m.id);
      const renamed = m.rename !== null && !renameFailed;
      const tagged = assigned.contactIds.has(m.id);
      const fieldsSaved = custom.saved.has(m.id);
      if (!renamed && !tagged && !fieldsSaved) {
        const reported = renameFailed || assigned.failed.has(m.id) || custom.failed.has(m.id);
        if (!reported) report.skipped.push({ ...toRow(m.row), reason: 'nothing_new' });
        continue;
      }
      report.updated.push({
        ...toRow(m.row),
        existingTags: existingTagsById.get(m.id),
        customFields: customFieldNames(m.id),
        rename: renamed ? { from: m.previousName, to: m.rename as string } : undefined,
        tags: tagged ? m.row.tagNames : undefined,
      });
    }

    report.skippedTags = skippedNames;
    return { report, tagsAssigned, partial: false };
  } catch (err) {
    report.skippedTags = skippedNames;
    return { report, tagsAssigned, partial: true, error: messageOf(err) };
  }
}
