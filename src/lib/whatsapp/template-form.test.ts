import { describe, expect, it } from 'vitest';
import type { TemplateButton } from '@/types';
import {
  addButton,
  canAddButton,
  insertToken,
  nextVariableToken,
  templateFormIssues,
  type TemplateFormInput,
} from './template-form';

const valid: TemplateFormInput = {
  name: 'order_update',
  body_text: 'Hi {{1}}, your order {{2}} is ready.',
  body_samples: ['Rina', 'A-100'],
  footer_text: 'Reply STOP to opt out',
  buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
};

describe('templateFormIssues', () => {
  it('finds nothing wrong with a valid template', () => {
    expect(templateFormIssues(valid)).toEqual({});
  });

  it('reports every broken field at once, each under its own key', () => {
    const issues = templateFormIssues({
      name: '',
      body_text: 'Hi {{1}} and {{3}} today',
      body_samples: ['', 'x'],
      footer_text: 'Bye {{1}}',
      header_type: 'image',
      header_media_url: '',
      buttons: [
        { type: 'URL', text: 'Open', url: 'not a url' },
        { type: 'QUICK_REPLY', text: '' },
      ],
    });
    expect(
      Object.fromEntries(
        Object.entries(issues).map(([field, issue]) => [field, issue.code])
      )
    ).toEqual({
      name: 'nameRequired',
      body: 'bodyNotContiguous',
      'bodySample.0': 'bodySampleEmpty',
      header: 'headerMediaRequired',
      footer: 'footerVariable',
      buttons: 'quickReplyOrder',
      'button.0': 'urlInvalid',
      'button.1': 'buttonTextRequired',
    });
  });

  it('names the variable a missing sample belongs to', () => {
    const issues = templateFormIssues({
      ...valid,
      body_text: 'Hi {{first_name}}, see you soon',
      body_samples: [' '],
    });
    expect(issues['bodySample.0'].values).toEqual({
      number: 1,
      variable: '{{first_name}}',
    });
  });

  it('asks for the header sample only when the header has a variable', () => {
    expect(
      templateFormIssues({
        ...valid,
        header_type: 'text',
        header_content: 'Order {{1}}',
        header_sample: '',
      }).headerSample.code
    ).toBe('headerSampleEmpty');
    expect(
      templateFormIssues({
        ...valid,
        header_type: 'text',
        header_content: 'Your order',
      }).headerSample
    ).toBeUndefined();
  });

  it('flags a body and header that mix variable formats', () => {
    expect(
      templateFormIssues({
        ...valid,
        header_type: 'text',
        header_content: 'For {{name}}',
        header_sample: 'Rina',
      }).body.code
    ).toBe('headerBodyMixedFormats');
  });

  it('ignores header fields that belong to another header format', () => {
    expect(
      templateFormIssues({
        ...valid,
        header_type: 'image',
        header_content: 'left over {{9}}',
        header_media_url: 'https://example.com/a.png',
      })
    ).toEqual({});
  });

  it('keeps the English message for each issue', () => {
    expect(templateFormIssues({ ...valid, body_text: '' }).body.message).toBe(
      'Body text is required.'
    );
  });
});

describe('nextVariableToken', () => {
  it('numbers after the highest variable', () => {
    expect(nextVariableToken('Hello')).toBe('{{1}}');
    expect(nextVariableToken('Hi {{1}} {{2}}')).toBe('{{3}}');
  });

  it('uses a new name when the body uses named variables', () => {
    expect(nextVariableToken('Hi {{first_name}}')).toBe('{{variable_2}}');
    expect(nextVariableToken('Hi {{variable_2}} {{a}}')).toBe('{{variable_3}}');
  });
});

describe('insertToken', () => {
  it('inserts at the cursor with spaces around words', () => {
    expect(insertToken('Hi there', 2, 2, '{{1}}')).toEqual({
      text: 'Hi {{1}} there',
      cursor: 8,
    });
  });

  it('replaces the selection', () => {
    expect(insertToken('Hi NAME!', 3, 7, '{{1}}')).toEqual({
      text: 'Hi {{1}}!',
      cursor: 8,
    });
  });

  it('adds no space at the very start or end', () => {
    expect(insertToken('', 0, 0, '{{1}}')).toEqual({
      text: '{{1}}',
      cursor: 5,
    });
    expect(insertToken('Hi ', 3, 3, '{{1}}')?.text).toBe('Hi {{1}}');
  });

  it('refuses to pass the length limit', () => {
    expect(insertToken('a'.repeat(1020), 1020, 1020, '{{1}}')).toBeNull();
  });
});

describe('addButton', () => {
  const quick = (text: string): TemplateButton => ({
    type: 'QUICK_REPLY',
    text,
  });
  const url: TemplateButton = { type: 'URL', text: 'Open', url: '' };

  it('puts a quick reply after the other quick replies', () => {
    const result = addButton([quick('a'), url], 'QUICK_REPLY');
    expect(result?.index).toBe(1);
    expect(result?.buttons.map((b) => b.type)).toEqual([
      'QUICK_REPLY',
      'QUICK_REPLY',
      'URL',
    ]);
  });

  it('puts other buttons at the end', () => {
    expect(addButton([quick('a')], 'COPY_CODE')).toEqual({
      buttons: [quick('a'), { type: 'COPY_CODE', text: '', example: '' }],
      index: 1,
    });
  });

  it('stops at the limit for each type and in total', () => {
    const phone: TemplateButton = {
      type: 'PHONE_NUMBER',
      text: 'Call',
      phone_number: '+15551234567',
    };
    expect(canAddButton([phone], 'PHONE_NUMBER')).toBe(false);
    expect(addButton([url, url], 'URL')).toBeNull();
    const ten = Array.from({ length: 10 }, (_, i) => quick(String(i)));
    expect(canAddButton(ten, 'QUICK_REPLY')).toBe(false);
    expect(canAddButton(ten.slice(1), 'URL')).toBe(true);
  });
});
