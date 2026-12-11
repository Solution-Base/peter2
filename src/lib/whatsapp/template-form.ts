import type { TemplateButton } from '@/types';
import {
  BUTTON_TYPE_LIMITS,
  TEMPLATE_LIMITS,
  TemplateValidationError,
  extractTemplateVariables,
  isNamedVariable,
  validateBody,
  validateButton,
  validateButtonList,
  validateFooter,
  validateHeader,
  validateTemplateName,
  validateVariableFormats,
  type TemplateErrorCode,
  type TemplatePayload,
} from './template-validators';

export interface TemplateFieldIssue {
  code: TemplateErrorCode | 'unknown';
  values: Record<string, string | number>;
  /** The validator's English text, shown when no translation exists. */
  message: string;
}

/**
 * Field ids: `name`, `body`, `bodySample.<i>`, `header`, `headerSample`,
 * `footer`, `buttons` (the list as a whole) and `button.<i>`.
 */
export type TemplateFormIssues = Record<string, TemplateFieldIssue>;

export interface TemplateFormInput {
  name: string;
  body_text: string;
  body_samples: string[];
  header_type?: TemplatePayload['header_type'];
  header_content?: string;
  header_media_url?: string;
  header_sample?: string;
  footer_text?: string;
  buttons: TemplateButton[];
}

function issueOf(check: () => unknown): TemplateFieldIssue | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    if (error instanceof TemplateValidationError)
      return { code: error.code, values: error.values, message: error.message };
    return {
      code: 'unknown',
      values: {},
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Every rule the template breaks, keyed by the field it belongs to, so the
 * editor can show each problem next to its field instead of one at a time.
 * Uses the same validators the API runs.
 */
export function templateFormIssues(
  form: TemplateFormInput
): TemplateFormIssues {
  const issues: TemplateFormIssues = {};
  const add = (field: string, issue: TemplateFieldIssue | undefined) => {
    if (issue) issues[field] = issue;
  };

  add(
    'name',
    issueOf(() => validateTemplateName(form.name.trim()))
  );

  const body = form.body_text.trim();
  add(
    'body',
    issueOf(() => validateBody(body)) ??
      issueOf(() =>
        validateVariableFormats({
          body_text: body,
          header_content:
            form.header_type === 'text' ? form.header_content : undefined,
        })
      )
  );
  extractTemplateVariables(body).forEach((variable, i) => {
    if (!form.body_samples[i]?.trim())
      add(`bodySample.${i}`, {
        code: 'bodySampleEmpty',
        values: { number: i + 1, variable: `{{${variable}}}` },
        message: `Body sample value #${i + 1} is empty.`,
      });
  });

  if (form.header_type) {
    const headerContent =
      form.header_type === 'text' ? form.header_content?.trim() : undefined;
    const header = issueOf(() =>
      validateHeader({
        header_type: form.header_type,
        header_content: headerContent,
        header_media_url:
          form.header_type === 'text'
            ? undefined
            : form.header_media_url?.trim() || undefined,
      })
    );
    add('header', header);
    if (
      !header &&
      headerContent &&
      extractTemplateVariables(headerContent).length === 1 &&
      !form.header_sample?.trim()
    )
      add('headerSample', {
        code: 'headerSampleEmpty',
        values: { number: 1 },
        message: 'Header sample value #1 is empty.',
      });
  }

  add(
    'footer',
    issueOf(() => validateFooter(form.footer_text?.trim() || undefined))
  );

  add(
    'buttons',
    issueOf(() => validateButtonList(form.buttons))
  );
  form.buttons.forEach((button, i) =>
    add(
      `button.${i}`,
      issueOf(() => validateButton(button, i))
    )
  );

  return issues;
}

/**
 * The variable "Add variable" puts in the body: the next number, or a
 * new name when the body already uses named variables, so the two
 * formats never mix.
 */
export function nextVariableToken(body: string): string {
  const keys = extractTemplateVariables(body);
  if (keys.some(isNamedVariable)) {
    let n = keys.length + 1;
    while (keys.includes(`variable_${n}`)) n++;
    return `{{variable_${n}}}`;
  }
  const highest = keys.reduce((max, key) => Math.max(max, Number(key)), 0);
  return `{{${highest + 1}}}`;
}

/**
 * Puts `token` in place of the selection, with a space on either side
 * where it would otherwise touch a word. Returns null when the result
 * would pass `maxLength`.
 */
export function insertToken(
  text: string,
  start: number,
  end: number,
  token: string,
  maxLength: number = TEMPLATE_LIMITS.bodyMaxLength
): { text: string; cursor: number } | null {
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  const before = text.slice(0, from);
  const after = text.slice(to);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^[\s.,!?;:)]/.test(after) ? ' ' : '';
  const next = `${before}${lead}${token}${trail}${after}`;
  if (next.length > maxLength) return null;
  return { text: next, cursor: before.length + lead.length + token.length };
}

/** Whether one more button of `type` fits Meta's limits. */
export function canAddButton(
  buttons: TemplateButton[],
  type: TemplateButton['type']
): boolean {
  return (
    buttons.length < TEMPLATE_LIMITS.maxButtonsTotal &&
    buttons.filter((button) => button.type === type).length <
      BUTTON_TYPE_LIMITS[type]
  );
}

/**
 * Adds an empty button of `type`. Quick replies go after the last quick
 * reply and the others at the end, which keeps Meta's rule that quick
 * replies come first. Returns the new list and where the button went, or
 * null when the type is at its limit.
 */
export function addButton(
  buttons: TemplateButton[],
  type: TemplateButton['type']
): { buttons: TemplateButton[]; index: number } | null {
  if (!canAddButton(buttons, type)) return null;
  const button = emptyButton(type);
  if (type !== 'QUICK_REPLY')
    return { buttons: [...buttons, button], index: buttons.length };
  let index = 0;
  buttons.forEach((existing, i) => {
    if (existing.type === 'QUICK_REPLY') index = i + 1;
  });
  return {
    buttons: [...buttons.slice(0, index), button, ...buttons.slice(index)],
    index,
  };
}

export function emptyButton(type: TemplateButton['type']): TemplateButton {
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
