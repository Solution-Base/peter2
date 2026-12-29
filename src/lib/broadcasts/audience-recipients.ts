import type { SupabaseClient } from '@supabase/supabase-js';
import type { Contact } from '@/types';
import { chunkIds, fetchAllRows } from '@/lib/supabase/batching';
import { findOrCreateContactsBulk } from '@/lib/api/v1/contacts';
import { DEFAULT_COUNTRY_CODE, toMetaPhone } from '@/lib/whatsapp/phone-utils';
import { resolveAudience, type AudienceConfig } from '@/lib/broadcasts/audience';
import {
  fetchCustomValueIndex,
  resolveButtonVariables,
  resolveHeaderVariable,
  resolveVariables,
  withColumnValues,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import type { BroadcastContactRecipient } from '@/lib/whatsapp/broadcast-core';

/**
 * The wizard's audience as broadcast recipients, each with its template
 * values filled from the contact. Pasted or uploaded numbers become
 * contacts the same way the API creates them.
 */
export async function resolveAudienceRecipients(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  audience: AudienceConfig,
  variables: Record<string, VariableMapping>
): Promise<BroadcastContactRecipient[]> {
  const resolved = await resolveAudience(
    db,
    audience,
    audience.type === 'csv' ? (phone) => toMetaPhone(phone, DEFAULT_COUNTRY_CODE) : undefined
  );
  if (!resolved) return [];

  let ids: string[];
  // An uploaded list's own columns, by the contact each row became.
  const columns = new Map<string, Record<string, string>>();
  if (resolved.kind === 'csv') {
    const details = new Map(
      resolved.contacts.map((row) => [
        row.phone,
        { name: row.name ?? null, phone_conversion: row.phone_conversion ?? null },
      ])
    );
    const idByPhone = await findOrCreateContactsBulk(
      db,
      accountId,
      userId,
      resolved.contacts.map((row) => row.phone),
      details
    );
    ids = [...new Set(resolved.contacts.flatMap((row) => idByPhone.get(row.phone) ?? []))];
    for (const row of resolved.contacts) {
      const id = idByPhone.get(row.phone);
      if (id && row.values && !columns.has(id)) columns.set(id, row.values);
    }
  } else if (resolved.kind === 'ids') {
    ids = resolved.ids;
  } else {
    const { rows, error } = await fetchAllRows<{ id: string }>((from, to) =>
      db.from('contacts').select('id').eq('account_id', accountId).order('id').range(from, to)
    );
    if (error) throw new Error(error.message);
    ids = rows.map((row) => row.id);
  }

  const contacts = new Map<string, Contact>();
  for (const slice of chunkIds(ids)) {
    const { data, error } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .in('id', slice);
    if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
    for (const contact of (data ?? []) as Contact[]) contacts.set(contact.id, contact);
  }

  const customValues = await fetchCustomValueIndex(db, ids);
  return ids.flatMap((id) => {
    const contact = contacts.get(id);
    if (!contact) return [];
    const values = withColumnValues(customValues.get(id), columns.get(id));
    return [{
      contactId: id,
      params: resolveVariables(variables, contact, values),
      buttonParams: resolveButtonVariables(variables, contact, values),
      headerText: resolveHeaderVariable(variables, contact, values) ?? null,
    }];
  });
}
