import { describe, expect, it } from 'vitest';
import { readHandoff } from './handoff';

const TEMPLATE = {
  name: 'ekklesia_christmas_news',
  language: 'id',
  category: 'Utility',
  body_text: 'Halo {{1}}, kabar tentang {{2}}.',
  sample_values: { body: ['Ana', 'Natal'] },
};

describe('readHandoff', () => {
  it('keeps the template, the people with their own values, and the mapping', () => {
    const handoff = readHandoff({
      name: ' Natal news ',
      source: 'Ekklesia: Natal',
      template: TEMPLATE,
      header_media_url: 'https://ekk.example/poster.png',
      recipients: [{ to: '+6281234567890', name: 'Ana', values: { Name: 'Ana', Ticket: 'abc' } }],
      variables: {
        '1': { type: 'column', value: 'Name' },
        '2': { type: 'static', value: 'Natal' },
      },
    });
    expect(handoff).toMatchObject({
      name: 'Natal news',
      source: 'Ekklesia: Natal',
      headerMediaUrl: 'https://ekk.example/poster.png',
      recipients: [{ phone: '+6281234567890', name: 'Ana', values: { Name: 'Ana', Ticket: 'abc' } }],
      variables: { '1': { type: 'column', value: 'Name' }, '2': { type: 'static', value: 'Natal' } },
    });
    expect(handoff.template).toMatchObject({ name: 'ekklesia_christmas_news', category: 'Utility' });
  });

  it('allows no people, for a list picked in the wizard', () => {
    expect(readHandoff({ template: TEMPLATE }).recipients).toEqual([]);
  });

  it.each([
    ['an authentication template', { template: { ...TEMPLATE, category: 'Authentication' } }],
    ['a person without a number', { template: TEMPLATE, recipients: [{ name: 'Ana' }] }],
    ['a value taken from a custom field', { template: TEMPLATE, variables: { '1': { type: 'custom_field', value: 'x' } } }],
    ['a header link that is not http(s)', { template: TEMPLATE, header_media_url: 'ftp://x/y.png' }],
    [
      'too many columns',
      {
        template: TEMPLATE,
        recipients: [{ to: '+6281', values: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`c${i}`, 'x'])) }],
      },
    ],
  ])('refuses %s', (_label, body) => {
    expect(() => readHandoff(body as Record<string, unknown>)).toThrow();
  });
});
