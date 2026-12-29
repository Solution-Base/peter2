import type { CsvAudienceContact } from '@/lib/broadcasts/audience';
import { broadcastDraftPayload } from '@/lib/broadcasts/template-draft';
import { isValidHttpUrl, type VariableMapping } from '@/lib/broadcasts/variables';
import type { TemplatePayload } from '@/lib/whatsapp/template-validators';

/**
 * A broadcast another app prepared for the wizard: its template (an
 * existing one with this name and language is used instead), its people
 * with their own values, and how each template value is filled.
 */
export interface BroadcastHandoff {
  name: string;
  template: TemplatePayload;
  headerMediaUrl: string | null;
  /** Shown with the list, e.g. "Ekklesia: Christmas 2026". */
  source: string | null;
  recipients: CsvAudienceContact[];
  variables: Record<string, VariableMapping>;
}

export const HANDOFF_LIMITS = { recipients: 10_000, columns: 10, value: 2_000 };

const text = (value: unknown, max: number) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

/** Reads an API body into a hand-off; throws a message for a 400. */
export function readHandoff(body: Record<string, unknown>): BroadcastHandoff {
  const template = broadcastDraftPayload((body.template ?? {}) as TemplatePayload);

  const headerMediaUrl = text(body.header_media_url, 2_000) || null;
  if (headerMediaUrl && !isValidHttpUrl(headerMediaUrl))
    throw new Error("'header_media_url' must be an http(s) URL");

  const rows = body.recipients ?? [];
  if (!Array.isArray(rows) || rows.length > HANDOFF_LIMITS.recipients)
    throw new Error(`'recipients' must be an array of at most ${HANDOFF_LIMITS.recipients}`);
  const recipients = rows.map((row, index): CsvAudienceContact => {
    const phone = text(row?.to, 40);
    if (!phone) throw new Error(`recipients[${index}].to is required`);
    const values = Object.entries((row?.values ?? {}) as Record<string, unknown>);
    if (values.length > HANDOFF_LIMITS.columns)
      throw new Error(`recipients[${index}].values has more than ${HANDOFF_LIMITS.columns} columns`);
    return {
      phone,
      name: text(row?.name, 200) || undefined,
      ...(values.length
        ? { values: Object.fromEntries(values.map(([key, value]) => [text(key, 60), text(value, HANDOFF_LIMITS.value)])) }
        : {}),
    };
  });

  const variables: Record<string, VariableMapping> = {};
  for (const [key, mapping] of Object.entries((body.variables ?? {}) as Record<string, unknown>)) {
    const { type, value } = (mapping ?? {}) as { type?: unknown; value?: unknown };
    if (type !== 'static' && type !== 'field' && type !== 'column')
      throw new Error(`variables.${key}.type must be static, field or column`);
    variables[key] = { type, value: text(value, HANDOFF_LIMITS.value) };
  }

  return {
    name: text(body.name, 200),
    template,
    headerMediaUrl,
    source: text(body.source, 120) || null,
    recipients,
    variables,
  };
}
