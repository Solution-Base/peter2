// ============================================================
// Broadcast template-variable resolution — shared by the client
// wizard and the server-side retry planner.
//
// This logic used to live inside `use-broadcast-sending.ts`, which is
// a `'use client'` module. Server code (the retry planner in
// broadcast-core) must not import from a client module, so the pure
// pieces live here and the hook re-exports them for its existing
// callers.
//
// Everything here is isomorphic: it takes a Supabase client rather
// than creating one, so the browser client and the service-role
// client both work.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { Contact, MessageTemplate } from '@/types';
import { phonesMatch } from '@/lib/whatsapp/phone-utils';
import { chunkIds } from '@/lib/supabase/batching';
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`; `column` maps to a column of an uploaded list, named in
 * `value`, read from the custom values under {@link columnValueKey}.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string }
  | { type: 'column'; value: string };

/** Where a list column's value sits among a contact's custom values. */
export const columnValueKey = (column: string) => `column:${column}`;

/** A contact's custom values with one list row's columns added. */
export function withColumnValues(
  customValues: Map<string, string> | undefined,
  columns: Record<string, string> | undefined
): Map<string, string> {
  const merged = new Map(customValues);
  for (const [column, value] of Object.entries(columns ?? {}))
    merged.set(columnValueKey(column), value);
  return merged;
}

/** contactId → (customFieldId → value). */
// A colon cannot occur in a Meta placeholder name.
export const HEADER_VARIABLE_KEY = 'header:text';

export type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables)
    .filter((key) => key !== HEADER_VARIABLE_KEY && !key.startsWith('button:'))
    .sort((a, b) => {
      const an = Number(a);
      const bn = Number(b);
      if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
      return a.localeCompare(b);
    });

  return keys.map((key) =>
    resolveVariable(variables[key], contact, customValues)
  );
}

export function resolveHeaderVariable(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>
): string | undefined {
  const mapping = variables[HEADER_VARIABLE_KEY];
  return mapping ? resolveVariable(mapping, contact, customValues) : undefined;
}

export function buttonVariables(template: Pick<MessageTemplate, 'buttons'>) {
  return (template.buttons ?? []).flatMap((button, index) =>
    button.type === 'URL' && extractTemplateVariables(button.url).length > 0
      ? [{ key: `button:${index}`, index, button }]
      : []
  );
}

export function resolveButtonVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>
): Record<number, string> {
  return Object.fromEntries(
    Object.entries(variables).flatMap(([key, mapping]) => {
      const match = /^button:(\d+)$/.exec(key);
      return match
        ? [[Number(match[1]), resolveVariable(mapping, contact, customValues)]]
        : [];
    })
  );
}

function resolveVariable(
  v: VariableMapping,
  contact: Contact,
  customValues?: Map<string, string>
): string {
  if (v.type === 'static') return v.value;

  if (v.type === 'field') {
    const fieldMap: Record<string, string | undefined> = {
      name: contact.name,
      phone: contact.phone,
      email: contact.email,
      company: contact.company,
    };
    return fieldMap[v.value] ?? '';
  }

  if (v.type === 'column') return customValues?.get(columnValueKey(v.value)) ?? '';

  // custom_field
  return customValues?.get(v.value) ?? '';
}

/**
 * Body placeholder keys ("1", "2", …) in template order, deduplicated.
 *
 * Used by the personalize step to build its variable form, and by the
 * retry planner to decide whether a broadcast with no recoverable
 * params can still be retried (a template with no placeholders needs
 * none).
 */
export function bodyPlaceholderKeys(
  bodyText: string | null | undefined
): string[] {
  if (!bodyText) return [];
  return extractTemplateVariables(bodyText);
}

/**
 * Every variable key a broadcast fills in for `template`: body
 * placeholders, URL button variables and a text header's variable.
 */
export function templateVariableKeys(
  template: Pick<
    MessageTemplate,
    'body_text' | 'buttons' | 'header_type' | 'header_content'
  >
): string[] {
  const keys = [
    ...bodyPlaceholderKeys(template.body_text),
    ...buttonVariables(template).map((button) => button.key),
  ];
  if (
    template.header_type === 'text' &&
    bodyPlaceholderKeys(template.header_content).length
  )
    keys.push(HEADER_VARIABLE_KEY);
  return keys;
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
export async function fetchCustomValueIndex(
  supabase: Pick<SupabaseClient, 'from'>,
  contactIds: string[]
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  if (contactIds.length === 0) return index;

  for (const slice of chunkIds(contactIds)) {
    const { data } = await supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice);

    for (const row of data ?? []) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

/**
 * http(s) URL check for media-header links, shared by the personalize
 * step and the retry planner so both reject the same inputs.
 */
export function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * True when the number a recipient was actually dialled on no longer
 * matches its contact's current number — i.e. someone edited the
 * contact after the send, so a retry will reach a different phone than
 * the attempt that failed.
 *
 * Uses `phonesMatch`, which treats trunk-prefix variants as equal, so
 * a send that succeeded on a `+620812…` variant of a `+62812…` contact
 * is NOT reported as changed. Only a real edit is.
 *
 * A NULL `phone_attempted` means the row predates migration 037 (or
 * nothing was ever dialled) — there is no claim to make, so false.
 */
export function numberChanged(recipient: {
  phone_attempted?: string | null;
  contact?: { phone?: string | null } | null;
}): boolean {
  const attempted = recipient.phone_attempted;
  const current = recipient.contact?.phone;
  if (!attempted || !current) return false;
  return !phonesMatch(attempted, current);
}
