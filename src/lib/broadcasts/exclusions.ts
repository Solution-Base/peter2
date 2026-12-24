// ============================================================
// The contacts a broadcast's "Exclude tags" left out, saved with the
// broadcast when it is created (broadcast_exclusions, migration 087).
// Tags and numbers change later; this keeps the list as it was.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { contactDisplayName } from '@/lib/contacts/display-name';
import { chunkIds, chunkRows } from '@/lib/supabase/batching';
import type { ResolvedAudience } from '@/lib/broadcasts/audience';

type Supabase = Pick<SupabaseClient, 'from'>;

export interface ExclusionRow {
  broadcast_id: string;
  contact_id: string | null;
  phone: string;
  name: string | null;
  tag_ids: string[];
}

/** One row per excluded contact, with its number and exclude tags as they are now. */
export async function exclusionRows(
  supabase: Supabase,
  broadcastId: string,
  excluded: ResolvedAudience | undefined,
  excludeTagIds: string[]
): Promise<ExclusionRow[]> {
  if (!excluded) return [];
  if (excluded.kind === 'csv') {
    return excluded.contacts.map((row) => ({
      broadcast_id: broadcastId,
      contact_id: null,
      phone: row.phone,
      name: row.name?.trim() || null,
      tag_ids: [],
    }));
  }
  if (excluded.kind !== 'ids') return [];

  const rows: ExclusionRow[] = [];
  for (const chunk of chunkIds(excluded.ids)) {
    const [contacts, tags] = await Promise.all([
      supabase
        .from('contacts')
        .select('id, name, profile_name, phone')
        .in('id', chunk),
      excludeTagIds.length
        ? supabase
            .from('contact_tags')
            .select('contact_id, tag_id')
            .in('contact_id', chunk)
            .in('tag_id', excludeTagIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (contacts.error) throw new Error(contacts.error.message);
    if (tags.error) throw new Error(tags.error.message);
    const tagsByContact = new Map<string, string[]>();
    for (const { contact_id, tag_id } of (tags.data ?? []) as {
      contact_id: string;
      tag_id: string;
    }[]) {
      tagsByContact.set(contact_id, [
        ...(tagsByContact.get(contact_id) ?? []),
        tag_id,
      ]);
    }
    for (const contact of (contacts.data ?? []) as {
      id: string;
      name: string | null;
      profile_name: string | null;
      phone: string;
    }[]) {
      const name = contactDisplayName(contact);
      rows.push({
        broadcast_id: broadcastId,
        contact_id: contact.id,
        phone: contact.phone,
        name: name && name !== contact.phone ? name : null,
        tag_ids: tagsByContact.get(contact.id) ?? [],
      });
    }
  }
  return rows;
}

/**
 * Save the excluded contacts and their count on the broadcast. A failure
 * leaves the count unset ("not recorded") rather than blocking the send:
 * the list is a record, not part of sending.
 */
export async function saveExclusions(
  supabase: Supabase,
  broadcastId: string,
  rows: ExclusionRow[]
): Promise<boolean> {
  for (const batch of chunkRows(rows)) {
    const { error } = await supabase.from('broadcast_exclusions').insert(batch);
    if (error) {
      console.warn('[broadcasts] could not save excluded contacts:', error.message);
      return false;
    }
  }
  const { error } = await supabase
    .from('broadcasts')
    .update({ excluded_count: rows.length })
    .eq('id', broadcastId);
  if (error) {
    console.warn('[broadcasts] could not save the excluded count:', error.message);
    return false;
  }
  return true;
}
