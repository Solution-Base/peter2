import { describe, expect, it } from 'vitest';

import {
  templatePrefillFromQuery,
  templatePreviewFromQuery,
} from './template-prefill';

describe('templatePrefillFromQuery', () => {
  it('reads a filled-in template', () => {
    const query = new URLSearchParams({
      new: '1',
      name: 'Ekklesia Ticket',
      category: 'Utility',
      language: 'id',
      body: 'Halo {{1}}, tiket Anda untuk {{2}} sudah siap: {{3}}',
      example_1: 'Ana',
      example_2: 'Natal 2026',
      example_3: 'https://ekklesia.test/g/abc',
      footer: 'Ekklesia',
    });
    expect(templatePrefillFromQuery(query)).toEqual({
      name: 'ekklesia_ticket',
      category: 'Utility',
      language: 'id',
      body_text: 'Halo {{1}}, tiket Anda untuk {{2}} sudah siap: {{3}}',
      body_samples: ['Ana', 'Natal 2026', 'https://ekklesia.test/g/abc'],
      footer_text: 'Ekklesia',
    });
  });

  it('ignores a link that does not ask for a new template', () => {
    expect(templatePrefillFromQuery(new URLSearchParams('name=x'))).toBeNull();
  });

  it('falls back on an unknown language and category, and caps lengths', () => {
    const prefill = templatePrefillFromQuery(
      new URLSearchParams({
        new: '1',
        language: 'xx',
        category: 'Authentication',
        body: 'a'.repeat(2000),
      })
    );
    expect(prefill).toMatchObject({ language: null, category: 'Marketing' });
    expect(prefill?.body_text).toHaveLength(1024);
  });
});

describe('templatePreviewFromQuery', () => {
  it('reads the template to show', () => {
    expect(
      templatePreviewFromQuery(
        new URLSearchParams('preview=ekklesia_ticket&language=id&window=1')
      )
    ).toEqual({ name: 'ekklesia_ticket', language: 'id', ownWindow: true });
  });

  it('ignores other links', () => {
    expect(templatePreviewFromQuery(new URLSearchParams('new=1'))).toBeNull();
  });
});
