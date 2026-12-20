import type { PhoneConversion } from '@/types';
// ============================================================
// Broadcast audience resolution for the wizard (browser client).
//
// Step 2 (estimate + contact list) and step 4 (final confirmation) read
// the same audience, so the lookups live here once.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { contactDisplayName } from '@/lib/contacts/display-name';
import { chunkIds, fetchAllRows } from '@/lib/supabase/batching';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { UNTAGGED } from '@/lib/contacts/tag-filter';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface CsvAudienceContact {
  phone: string;
  name?: string;
  phone_conversion?: PhoneConversion | null;
}

export interface AudienceConfig {
  type: 'all' | 'tags' | 'custom_field' | 'csv';
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: CsvAudienceContact[];
  /** Contacts carrying any of these tags are subtracted from the result. */
  excludeTagIds?: string[];
  /**
   * "All contacts" as they were when it was picked, so contacts added
   * afterwards (a new chat, an import) don't join the broadcast.
   */
  allContactIds?: string[];
  /** When `allContactIds` was taken (ISO). */
  listedAt?: string;
}

/** One row of the recipient list shown in the wizard. */
export interface AudienceContact {
  phone_conversion?: PhoneConversion | null;
  id: string;
  name: string | null;
  profile_name?: string | null;
  phone: string;
}

/**
 * `null` while the audience is only partially configured.
 * `all` is "every contact" with no exclusions, so it needs no id list.
 */
export type ResolvedAudience =
  | {
      kind: 'ids';
      ids: string[];
      excludedCount?: number;
      excluded?: ResolvedAudience;
    }
  | {
      kind: 'all';
      count: number;
      excludedCount?: number;
      excluded?: ResolvedAudience;
    }
  | {
      kind: 'csv';
      contacts: CsvAudienceContact[];
      excludedCount?: number;
      excluded?: ResolvedAudience;
    }
  | null;

export const AUDIENCE_PAGE_SIZE = 50;

type Supabase = Pick<SupabaseClient, 'from'>;

async function contactIdsForTags(
  supabase: Supabase,
  tagIds: string[]
): Promise<string[]> {
  if (tagIds.includes(UNTAGGED)) {
    const [allIds, tagged, included] = await Promise.all([
      allContactIds(supabase),
      fetchAllRows<{ contact_id: string }>((from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .order('id')
          .range(from, to)
      ),
      contactIdsForTags(
        supabase,
        tagIds.filter((id) => id !== UNTAGGED)
      ),
    ]);
    if (tagged.error) throw new Error(tagged.error.message);
    const taggedIds = new Set(tagged.rows.map((row) => row.contact_id));
    return [
      ...new Set([...included, ...allIds.filter((id) => !taggedIds.has(id))]),
    ];
  }
  if (tagIds.length === 0) return [];
  const { rows, error } = await fetchAllRows<{ contact_id: string }>(
    (from, to) =>
      supabase
        .from('contact_tags')
        .select('contact_id')
        .in('tag_id', tagIds)
        .order('id')
        .range(from, to)
  );
  if (error) throw new Error(error.message);
  return [...new Set(rows.map((r) => r.contact_id))];
}

async function contactIdsForCustomField(
  supabase: Supabase,
  { fieldId, operator, value }: CustomFieldFilter
): Promise<string[]> {
  // A function so each page gets a fresh (mutable) query builder.
  const buildQuery = () => {
    let q = supabase
      .from('contact_custom_values')
      .select('contact_id')
      .eq('custom_field_id', fieldId);
    if (operator === 'is') q = q.eq('value', value);
    else if (operator === 'is_not') q = q.neq('value', value);
    else q = q.ilike('value', `%${value}%`);
    return q;
  };
  const { rows, error } = await fetchAllRows<{ contact_id: string }>(
    (from, to) => buildQuery().order('id').range(from, to)
  );
  if (error) throw new Error(error.message);
  return [...new Set(rows.map((r) => r.contact_id))];
}

async function allContactIds(supabase: Supabase): Promise<string[]> {
  const { rows, error } = await fetchAllRows<{ id: string }>((from, to) =>
    supabase.from('contacts').select('id').order('id').range(from, to)
  );
  if (error) throw new Error(error.message);
  return rows.map((r) => r.id);
}

/**
 * Every contact right now, in name order (the order the list shows them),
 * for freezing "All contacts" when it is picked.
 */
export async function listAllContacts(
  supabase: Supabase
): Promise<{ ids: string[]; listedAt: string }> {
  const listedAt = new Date().toISOString();
  const { rows, error } = await fetchAllRows<{ id: string }>((from, to) =>
    supabase
      .from('contacts')
      .select('id')
      .order('name', { nullsFirst: false })
      .order('id')
      .range(from, to)
  );
  if (error) throw new Error(error.message);
  return { ids: rows.map((r) => r.id), listedAt };
}

export async function resolveAudience(
  supabase: Supabase,
  audience: AudienceConfig,
  phoneKey: (phone: string) => string = normalizeKey
): Promise<ResolvedAudience> {
  const excludeTagIds = audience.excludeTagIds ?? [];
  let ids: string[];

  if (audience.type === 'all' && audience.allContactIds) {
    ids = audience.allContactIds;
  } else if (audience.type === 'all') {
    if (excludeTagIds.length === 0) {
      const { count, error } = await supabase
        .from('contacts')
        .select('*', { count: 'exact', head: true });
      if (error) throw new Error(error.message);
      return { kind: 'all', count: count ?? 0 };
    }
    ids = await allContactIds(supabase);
  } else if (audience.type === 'tags' && audience.tagIds?.length) {
    ids = await contactIdsForTags(supabase, audience.tagIds);
  } else if (
    audience.type === 'custom_field' &&
    audience.customField?.fieldId &&
    audience.customField.value
  ) {
    ids = await contactIdsForCustomField(supabase, audience.customField);
  } else if (audience.type === 'csv' && audience.csvContacts?.length) {
    const excludedPhones = new Set<string>();
    if (excludeTagIds.length) {
      for (const chunk of chunkIds(
        await contactIdsForTags(supabase, excludeTagIds)
      )) {
        const { data, error } = await supabase
          .from('contacts')
          .select('phone')
          .in('id', chunk);
        if (error) throw new Error(error.message);
        for (const row of data ?? []) excludedPhones.add(phoneKey(row.phone));
      }
    }
    let contacts = audience.csvContacts.filter(
      (row) => !excludedPhones.has(phoneKey(row.phone))
    );
    if (excludeTagIds.includes(UNTAGGED)) {
      const tagged = await fetchAllRows<{ contact_id: string }>((from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .order('id')
          .range(from, to)
      );
      if (tagged.error) throw new Error(tagged.error.message);
      const taggedPhones = new Set<string>();
      for (const chunk of chunkIds([
        ...new Set(tagged.rows.map((row) => row.contact_id)),
      ])) {
        const { data, error } = await supabase
          .from('contacts')
          .select('phone')
          .in('id', chunk);
        if (error) throw new Error(error.message);
        for (const row of data ?? []) taggedPhones.add(phoneKey(row.phone));
      }
      contacts = contacts.filter((row) =>
        taggedPhones.has(phoneKey(row.phone))
      );
    }
    return {
      kind: 'csv',
      contacts,
      excludedCount: audience.csvContacts.length - contacts.length,
      excluded: {
        kind: 'csv',
        contacts: audience.csvContacts.filter((row) => !contacts.includes(row)),
      },
    };
  } else {
    return null;
  }

  const beforeExclusion = ids.length;
  let excludedIds: string[] = [];
  if (excludeTagIds.length > 0) {
    const excluded = new Set(await contactIdsForTags(supabase, excludeTagIds));
    excludedIds = ids.filter((id) => excluded.has(id));
    ids = ids.filter((id) => !excluded.has(id));
  }
  return {
    kind: 'ids',
    ids,
    excludedCount: beforeExclusion - ids.length,
    ...(excludedIds.length
      ? { excluded: { kind: 'ids' as const, ids: excludedIds } }
      : {}),
  };
}

export function resolvedCount(resolved: ResolvedAudience): number | null {
  if (!resolved) return null;
  if (resolved.kind === 'ids') return resolved.ids.length;
  if (resolved.kind === 'all') return resolved.count;
  return resolved.contacts.length;
}

/** One page of the recipient list. */
export async function fetchAudiencePage(
  supabase: Supabase,
  resolved: NonNullable<ResolvedAudience>,
  offset: number,
  limit = AUDIENCE_PAGE_SIZE
): Promise<AudienceContact[]> {
  if (resolved.kind === 'csv') {
    return resolved.contacts.slice(offset, offset + limit).map((c, i) => ({
      id: `csv-${offset + i}`,
      name: c.name ?? null,
      phone: c.phone,
      phone_conversion: c.phone_conversion,
    }));
  }

  if (resolved.kind === 'all') {
    const { data, error } = await supabase
      .from('contacts')
      .select('id, name, profile_name, phone, phone_conversion')
      .order('name', { nullsFirst: false })
      .order('id')
      .range(offset, offset + limit - 1);
    if (error) throw new Error(error.message);
    return (data ?? []) as AudienceContact[];
  }

  const slice = resolved.ids.slice(offset, offset + limit);
  const rows: AudienceContact[] = [];
  for (const chunk of chunkIds(slice)) {
    const { data, error } = await supabase
      .from('contacts')
      .select('id, name, profile_name, phone, phone_conversion')
      .in('id', chunk);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as AudienceContact[]));
  }
  return rows.sort((a, b) =>
    contactDisplayName(a).localeCompare(contactDisplayName(b))
  );
}
