/**
 * Pure validators for message templates, run BEFORE the Meta submit
 * call so a misconfigured template fails at save time (with a specific
 * field-level error) rather than at the Meta API boundary (where the
 * error is a generic 400 + opaque rejection_reason hours later).
 *
 * Every validator throws `Error(message)` — callers catch and surface
 * to the UI. Caps follow Meta's published limits for the Cloud API
 * template surface:
 *   https://developers.facebook.com/docs/whatsapp/business-management-api/message-templates
 *
 * Per-element button validation lives here rather than as a JSONB CHECK
 * because Postgres CHECK constraints can't contain subqueries, and
 * generic CHECK violations don't give users an actionable error
 * ("button #3 has no `text`" beats "constraint violated").
 */

import { isValidE164 } from './phone-utils';

import type {
  MessageTemplate,
  TemplateButton,
  TemplateSampleValues,
} from '@/types';

export const TEMPLATE_LIMITS = {
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
  buttonTextMaxLength: 40,
  maxButtonsTotal: 10,
  maxUrlButtons: 2,
  maxPhoneButtons: 1,
  maxCopyCodeButtons: 1,
  /** Meta: lowercase a-z, digits, underscore. Up to 512 chars. */
  nameRegex: /^[a-z0-9_]{1,512}$/,
  nameMaxLength: 512,
} as const;

/**
 * A rule a template breaks. `message` stays the English text the API
 * returns; `code` and `values` let the editor show it in the user's
 * language next to the field it belongs to.
 */
export class TemplateValidationError extends Error {
  constructor(
    message: string,
    readonly code: TemplateErrorCode,
    readonly values: Record<string, string | number> = {}
  ) {
    super(message);
    this.name = 'TemplateValidationError';
  }
}

export type TemplateErrorCode =
  | 'nameRequired'
  | 'nameInvalid'
  | 'languageRequired'
  | 'bodyRequired'
  | 'bodyTooLong'
  | 'bodyBadVariable'
  | 'bodyEdgeVariable'
  | 'bodyAdjacentVariables'
  | 'bodyWhitespace'
  | 'bodyNotContiguous'
  | 'bodyMixedFormats'
  | 'headerBodyMixedFormats'
  | 'footerTooLong'
  | 'footerVariable'
  | 'headerTextRequired'
  | 'headerTooLong'
  | 'headerTooManyVariables'
  | 'headerVariableNotOne'
  | 'headerMediaRequired'
  | 'headerMediaUrlInvalid'
  | 'tooManyButtons'
  | 'tooManyUrlButtons'
  | 'tooManyPhoneButtons'
  | 'tooManyCopyCodeButtons'
  | 'quickReplyOrder'
  | 'buttonTextRequired'
  | 'buttonTextTooLong'
  | 'urlRequired'
  | 'urlInvalid'
  | 'urlTooManyVariables'
  | 'urlVariableNotOne'
  | 'urlExampleRequired'
  | 'phoneRequired'
  | 'phoneInvalid'
  | 'codeExampleRequired'
  | 'bodySampleCount'
  | 'headerSampleCount'
  | 'bodySampleEmpty'
  | 'headerSampleEmpty';

const fail = (
  message: string,
  code: TemplateErrorCode,
  values?: Record<string, string | number>
) => new TemplateValidationError(message, code, values);

export interface TemplatePayload {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_type?: MessageTemplate['header_type'];
  header_content?: string;
  header_media_url?: string;
  header_handle?: string;
  body_text: string;
  footer_text?: string;
  buttons?: TemplateButton[];
  sample_values?: TemplateSampleValues;
}

export function validateTemplateName(name: string): void {
  if (!name) throw fail('Template name is required.', 'nameRequired');
  if (!TEMPLATE_LIMITS.nameRegex.test(name)) {
    throw fail(
      'Template name must use only lowercase letters, digits, and underscores (1-512 chars).',
      'nameInvalid'
    );
  }
}

/**
 * Coerce free typing into a name Meta will accept, the way Meta's own
 * template-name field behaves: fold to lowercase, turn spaces and
 * hyphens into underscores, and drop anything still outside
 * `[a-z0-9_]`.
 *
 * Applied as the user types so the field can only ever hold a valid
 * name — previously you could type "Order Update" and only find out it
 * was rejected after submitting to Meta. `validateTemplateName` stays
 * the authority server-side; this is the input affordance in front of
 * it.
 *
 * Runs of separators collapse to a single underscore, but underscores
 * the user types deliberately are preserved, so "order__update" is
 * left alone.
 */
export function normalizeTemplateName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, TEMPLATE_LIMITS.nameMaxLength);
}

/**
 * Extract sorted, deduplicated {{N}} indices from a string. Returns
 * `[1, 2, 4]` for `"Hi {{1}} {{2}}, item {{4}}"`.
 */
export function extractVariableIndices(text: string): number[] {
  const matches = text.matchAll(/\{\{(\d+)\}\}/g);
  const set = new Set<number>();
  for (const m of matches) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

export function extractTemplateVariables(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map((match) => match[1])
    ),
  ].sort((a, b) =>
    /^\d+$/.test(a) && /^\d+$/.test(b)
      ? Number(a) - Number(b)
      : a.localeCompare(b)
  );
}

export function isNamedVariable(key: string): boolean {
  return !/^\d+$/.test(key);
}

/**
 * Meta requires contiguous, 1-indexed variables. `{{1}} {{3}}` is
 * invalid — it must be `{{1}} {{2}}`.
 */
function assertContiguous(indices: number[], where: string): void {
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== i + 1) {
      const found = indices.map((n) => `{{${n}}}`).join(', ');
      throw fail(
        `${where} variables must be contiguous starting at {{1}} — found ${found}.`,
        'bodyNotContiguous',
        { found, expected: `{{${i + 1}}}` }
      );
    }
  }
}

export function validateBody(bodyText: string): number[] {
  if (!bodyText.trim()) throw fail('Body text is required.', 'bodyRequired');
  if (bodyText.length > TEMPLATE_LIMITS.bodyMaxLength) {
    throw fail(
      `Body text exceeds ${TEMPLATE_LIMITS.bodyMaxLength} chars (got ${bodyText.length}).`,
      'bodyTooLong',
      { max: TEMPLATE_LIMITS.bodyMaxLength, count: bodyText.length }
    );
  }
  const body = bodyText.trim();
  const placeholder = /\{\{(?:[a-z_][a-z0-9_]*|[1-9]\d*)\}\}/g;
  if (/[{}]/.test(body.replace(placeholder, ''))) {
    throw fail(
      'Body variables must use {{1}}, {{2}} or lowercase names such as {{first_name}}. Check for missing braces and invalid variable names.',
      'bodyBadVariable'
    );
  }
  if (/^\{\{|\}\}$/.test(body)) {
    throw fail(
      'Body text cannot start or end with a variable. Add words before the first variable and after the last one.',
      'bodyEdgeVariable'
    );
  }
  if (/\}\}\s*\{\{/.test(body)) {
    throw fail(
      'Add text between body variables; variables cannot be next to each other.',
      'bodyAdjacentVariables'
    );
  }
  if (/\t| {5}/.test(body)) {
    throw fail(
      'Body text cannot contain tabs or more than four consecutive spaces.',
      'bodyWhitespace'
    );
  }
  const indices = extractVariableIndices(bodyText);
  assertContiguous(indices, 'Body');
  const keys = extractTemplateVariables(bodyText);
  if (keys.some(isNamedVariable)) {
    if (indices.length || keys.some((key) => !/^[a-z_][a-z0-9_]*$/.test(key))) {
      throw fail(
        'Use lowercase named variables or positional variables, without mixing formats.',
        'bodyMixedFormats'
      );
    }
    return keys.map((_, index) => index + 1);
  }
  return indices;
}

export function validateFooter(footerText: string | undefined): void {
  if (!footerText) return;
  if (footerText.length > TEMPLATE_LIMITS.footerMaxLength) {
    throw fail(
      `Footer text exceeds ${TEMPLATE_LIMITS.footerMaxLength} chars (got ${footerText.length}).`,
      'footerTooLong',
      { max: TEMPLATE_LIMITS.footerMaxLength, count: footerText.length }
    );
  }
  if (extractTemplateVariables(footerText).length > 0) {
    throw fail(
      'Footer text cannot contain {{N}} variables (Meta rule).',
      'footerVariable'
    );
  }
}

export interface HeaderValidationResult {
  /** number of {{N}} placeholders in a TEXT header — 0 or 1. */
  variableCount: number;
}

export function validateHeader(
  payload: Pick<
    TemplatePayload,
    'header_type' | 'header_content' | 'header_media_url' | 'header_handle'
  >
): HeaderValidationResult {
  const { header_type, header_content, header_media_url, header_handle } =
    payload;
  if (!header_type) return { variableCount: 0 };

  if (header_type === 'text') {
    if (!header_content || !header_content.trim()) {
      throw fail('Text header requires header_content.', 'headerTextRequired');
    }
    if (header_content.length > TEMPLATE_LIMITS.headerTextMaxLength) {
      throw fail(
        `Header text exceeds ${TEMPLATE_LIMITS.headerTextMaxLength} chars (got ${header_content.length}).`,
        'headerTooLong',
        {
          max: TEMPLATE_LIMITS.headerTextMaxLength,
          count: header_content.length,
        }
      );
    }
    const indices = extractTemplateVariables(header_content);
    if (indices.length > 1) {
      throw fail(
        `Text header supports at most one variable — found ${indices.length} (Meta rule).`,
        'headerTooManyVariables',
        { count: indices.length }
      );
    }
    if (
      indices.length === 1 &&
      !isNamedVariable(indices[0]) &&
      indices[0] !== '1'
    ) {
      throw fail(
        'Text header variable must be {{1}} (Meta rule).',
        'headerVariableNotOne'
      );
    }
    return { variableCount: indices.length };
  }

  // image / video / document need either a public URL or a Resumable
  // Upload handle. Either one — Meta accepts both example forms.
  if (!header_media_url && !header_handle) {
    throw fail(
      `${header_type} header requires either a public sample URL (header_media_url) or a Resumable Upload handle (header_handle).`,
      'headerMediaRequired',
      { format: header_type }
    );
  }
  if (header_media_url) {
    let url: URL | null = null;
    try {
      url = new URL(header_media_url);
    } catch {
      url = null;
    }
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      throw fail(
        'header_media_url must be a valid URL.',
        'headerMediaUrlInvalid'
      );
    }
  }
  return { variableCount: 0 };
}

function countButtonsByType(
  buttons: TemplateButton[]
): Record<TemplateButton['type'], number> {
  const counts: Record<TemplateButton['type'], number> = {
    QUICK_REPLY: 0,
    URL: 0,
    PHONE_NUMBER: 0,
    COPY_CODE: 0,
  };
  for (const b of buttons) counts[b.type]++;
  return counts;
}

/** How many buttons of each type a template may have. */
export const BUTTON_TYPE_LIMITS: Record<TemplateButton['type'], number> = {
  QUICK_REPLY: TEMPLATE_LIMITS.maxButtonsTotal,
  URL: TEMPLATE_LIMITS.maxUrlButtons,
  PHONE_NUMBER: TEMPLATE_LIMITS.maxPhoneButtons,
  COPY_CODE: TEMPLATE_LIMITS.maxCopyCodeButtons,
};

/** Rules for the button list as a whole: counts and order. */
export function validateButtonList(buttons: TemplateButton[]): void {
  if (buttons.length > TEMPLATE_LIMITS.maxButtonsTotal) {
    throw fail(
      `Templates can have at most ${TEMPLATE_LIMITS.maxButtonsTotal} buttons (got ${buttons.length}).`,
      'tooManyButtons',
      { max: TEMPLATE_LIMITS.maxButtonsTotal, count: buttons.length }
    );
  }

  const counts = countButtonsByType(buttons);
  if (counts.URL > TEMPLATE_LIMITS.maxUrlButtons) {
    throw fail(
      `At most ${TEMPLATE_LIMITS.maxUrlButtons} URL buttons allowed (got ${counts.URL}).`,
      'tooManyUrlButtons',
      { max: TEMPLATE_LIMITS.maxUrlButtons, count: counts.URL }
    );
  }
  if (counts.PHONE_NUMBER > TEMPLATE_LIMITS.maxPhoneButtons) {
    throw fail(
      `At most ${TEMPLATE_LIMITS.maxPhoneButtons} PHONE_NUMBER button allowed (got ${counts.PHONE_NUMBER}).`,
      'tooManyPhoneButtons',
      { max: TEMPLATE_LIMITS.maxPhoneButtons, count: counts.PHONE_NUMBER }
    );
  }
  if (counts.COPY_CODE > TEMPLATE_LIMITS.maxCopyCodeButtons) {
    throw fail(
      `At most ${TEMPLATE_LIMITS.maxCopyCodeButtons} COPY_CODE button allowed (got ${counts.COPY_CODE}).`,
      'tooManyCopyCodeButtons',
      { max: TEMPLATE_LIMITS.maxCopyCodeButtons, count: counts.COPY_CODE }
    );
  }

  // Meta rule: QUICK_REPLY buttons must be contiguous — they can't be
  // interleaved with CTA buttons. Easiest check: walk the array; once
  // we leave the QUICK_REPLY block, we must not see another.
  let sawNonQR = false;
  for (const b of buttons) {
    if (b.type === 'QUICK_REPLY') {
      if (sawNonQR) {
        throw fail(
          'QUICK_REPLY buttons cannot be interleaved with URL / PHONE_NUMBER / COPY_CODE buttons — group them at the start.',
          'quickReplyOrder'
        );
      }
    } else {
      sawNonQR = true;
    }
  }
}

/** Rules for one button; `index` is its 0-based place in the list. */
export function validateButton(b: TemplateButton, index: number): void {
  const number = index + 1;
  if (!b.text?.trim()) {
    throw fail(
      `Button #${number} (${b.type}) is missing text.`,
      'buttonTextRequired',
      { number }
    );
  }
  if (b.text.length > TEMPLATE_LIMITS.buttonTextMaxLength) {
    throw fail(
      `Button #${number} text exceeds ${TEMPLATE_LIMITS.buttonTextMaxLength} chars.`,
      'buttonTextTooLong',
      { number, max: TEMPLATE_LIMITS.buttonTextMaxLength }
    );
  }
  switch (b.type) {
    case 'URL': {
      if (!b.url?.trim()) {
        throw fail(`URL button #${number} is missing url.`, 'urlRequired', {
          number,
        });
      }
      try {
        new URL(b.url);
      } catch {
        throw fail(`URL button #${number} has an invalid url.`, 'urlInvalid', {
          number,
        });
      }
      const urlVars = extractVariableIndices(b.url);
      if (urlVars.length > 1) {
        throw fail(
          `URL button #${number} can have at most one variable (Meta rule).`,
          'urlTooManyVariables',
          { number }
        );
      }
      if (urlVars.length === 1) {
        if (urlVars[0] !== 1) {
          throw fail(
            `URL button #${number} variable must be {{1}} (Meta rule).`,
            'urlVariableNotOne',
            { number }
          );
        }
        if (!b.example?.trim()) {
          throw fail(
            `URL button #${number} uses {{1}} — Meta requires an example value.`,
            'urlExampleRequired',
            { number }
          );
        }
      }
      break;
    }
    case 'PHONE_NUMBER':
      if (!b.phone_number?.trim()) {
        throw fail(
          `PHONE_NUMBER button #${number} is missing phone_number.`,
          'phoneRequired',
          { number }
        );
      }
      if (!b.phone_number.startsWith('+') || !isValidE164(b.phone_number)) {
        throw fail(
          `PHONE_NUMBER button #${number} needs a valid international phone number.`,
          'phoneInvalid',
          { number }
        );
      }
      break;
    case 'COPY_CODE':
      if (!b.example?.trim()) {
        throw fail(
          `COPY_CODE button #${number} is missing example value.`,
          'codeExampleRequired',
          { number }
        );
      }
      break;
  }
}

export function validateButtons(buttons: TemplateButton[] | undefined): void {
  if (!buttons || buttons.length === 0) return;
  validateButtonList(buttons);
  buttons.forEach(validateButton);
}

/**
 * Sample values must be supplied 1:1 with the variables in the body
 * (and header, if it has one). Meta uses these for human review.
 */
export function validateSampleValues(
  payload: TemplatePayload,
  bodyVarCount: number,
  headerVarCount: number
): void {
  const samples = payload.sample_values ?? {};
  const body = samples.body ?? [];
  const header = samples.header ?? [];

  if (body.length !== bodyVarCount) {
    throw fail(
      `Body has ${bodyVarCount} variable(s) — supply exactly ${bodyVarCount} sample value(s) (got ${body.length}).`,
      'bodySampleCount',
      { expected: bodyVarCount, count: body.length }
    );
  }
  if (header.length !== headerVarCount) {
    throw fail(
      `Header has ${headerVarCount} variable(s) — supply exactly ${headerVarCount} sample value(s) (got ${header.length}).`,
      'headerSampleCount',
      { expected: headerVarCount, count: header.length }
    );
  }
  for (let i = 0; i < body.length; i++) {
    if (!body[i] || !body[i].trim()) {
      throw fail(`Body sample value #${i + 1} is empty.`, 'bodySampleEmpty', {
        number: i + 1,
      });
    }
  }
  for (let i = 0; i < header.length; i++) {
    if (!header[i] || !header[i].trim()) {
      throw fail(
        `Header sample value #${i + 1} is empty.`,
        'headerSampleEmpty',
        { number: i + 1 }
      );
    }
  }
}

/** Header and body variables must share one format. */
export function validateVariableFormats(
  payload: Pick<TemplatePayload, 'body_text' | 'header_content'>
): void {
  const allKeys = extractTemplateVariables(
    payload.body_text + (payload.header_content ?? '')
  );
  if (
    allKeys.some(isNamedVariable) &&
    allKeys.some((key) => !isNamedVariable(key))
  ) {
    throw fail(
      'Header and body must use the same variable format.',
      'headerBodyMixedFormats'
    );
  }
}

/**
 * Run every validator. Throws on the first failure with a specific,
 * field-level message. Returns the variable counts so callers can
 * reuse them when building the Meta components payload.
 */
export function validateTemplatePayload(payload: TemplatePayload): {
  bodyVarCount: number;
  headerVarCount: number;
} {
  validateTemplateName(payload.name);
  if (!payload.language?.trim()) {
    throw fail('Language is required.', 'languageRequired');
  }
  const bodyVars = validateBody(payload.body_text);
  validateVariableFormats(payload);
  validateFooter(payload.footer_text);
  const headerResult = validateHeader(payload);
  validateButtons(payload.buttons);
  validateSampleValues(payload, bodyVars.length, headerResult.variableCount);
  return {
    bodyVarCount: bodyVars.length,
    headerVarCount: headerResult.variableCount,
  };
}
