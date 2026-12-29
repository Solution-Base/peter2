import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import { broadcastDraftTemplate } from './template-draft';

const payload = {
  name: 'order_update',
  category: 'Utility' as const,
  language: 'en_US',
  body_text: 'Hi {{1}}, your order is ready.',
  sample_values: { body: ['Rina'] },
};

describe('broadcastDraftTemplate', () => {
  it('gives a new draft its own id', () => {
    const now = new Date('2026-12-11T10:00:00Z');
    const draft = broadcastDraftTemplate(payload, { userId: 'u1', now });
    expect(draft).toMatchObject({
      ...payload,
      user_id: 'u1',
      status: 'DRAFT',
      created_at: '2026-12-11T10:00:00.000Z',
    });
    expect(draft.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(broadcastDraftTemplate(payload, { userId: 'u1' }).id).not.toBe(
      draft.id
    );
  });

  it('keeps the id and creation time when a draft is edited', () => {
    const existing: MessageTemplate = {
      ...payload,
      id: 'draft-1',
      user_id: 'u1',
      status: 'DRAFT',
      created_at: '2026-12-01T00:00:00.000Z',
    };
    const edited = broadcastDraftTemplate(
      { ...payload, body_text: 'Hello {{1}}, see you.' },
      { existing, userId: 'u1' }
    );
    expect(edited).toMatchObject({
      id: 'draft-1',
      created_at: '2026-12-01T00:00:00.000Z',
      body_text: 'Hello {{1}}, see you.',
    });
  });
});
