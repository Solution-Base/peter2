import { describe, it, expect } from 'vitest';
import {
  compareConversations,
  matchesContactFilters,
  normalizeConversation,
} from './conversations';
import type { Conversation } from '@/types';
import { UNTAGGED } from '@/lib/contacts/tag-filter';

function makeConversation(
  contact: Partial<Conversation['contact']> | null
): Conversation {
  return {
    id: 'c1',
    user_id: 'u1',
    contact_id: 'ct1',
    status: 'open',
    unread_count: 0,
    created_at: '',
    updated_at: '',
    contact: contact
      ? {
          id: 'ct1',
          user_id: 'u1',
          account_id: 'a1',
          phone: '123',
          created_at: '',
          updated_at: '',
          ...contact,
        }
      : undefined,
  };
}

const tag = (id: string, name = id) => ({
  id,
  user_id: 'u1',
  name,
  color: '#fff',
  created_at: '',
});

describe('matchesContactFilters', () => {
  it('includes contacts with no tags when Untagged is selected', () => {
    expect(
      matchesContactFilters(makeConversation({ tags: [] }), {
        tagIds: [UNTAGGED],
        company: null,
      })
    ).toBe(true);
    expect(
      matchesContactFilters(makeConversation({ tags: [tag('t1')] }), {
        tagIds: [UNTAGGED],
        company: null,
      })
    ).toBe(false);
  });
  it('matches everything when no filters are set', () => {
    const conv = makeConversation({ company: 'Acme', tags: [tag('t1')] });
    expect(matchesContactFilters(conv, { tagIds: [], company: null })).toBe(
      true
    );
    expect(makeConversation(null)).toBeDefined();
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: [],
        company: null,
      })
    ).toBe(true);
  });

  it('uses OR logic across tags', () => {
    const conv = makeConversation({ tags: [tag('t1'), tag('t2')] });
    expect(
      matchesContactFilters(conv, { tagIds: ['t2', 't9'], company: null })
    ).toBe(true);
    expect(matchesContactFilters(conv, { tagIds: ['t9'], company: null })).toBe(
      false
    );
  });

  it('excludes conversations whose contact has no tags when a tag filter is active', () => {
    const conv = makeConversation({ tags: [] });
    expect(matchesContactFilters(conv, { tagIds: ['t1'], company: null })).toBe(
      false
    );
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: ['t1'],
        company: null,
      })
    ).toBe(false);
  });

  it('matches company exactly, trimming whitespace', () => {
    const conv = makeConversation({ company: '  Acme  ' });
    expect(matchesContactFilters(conv, { tagIds: [], company: 'Acme' })).toBe(
      true
    );
    expect(matchesContactFilters(conv, { tagIds: [], company: 'Other' })).toBe(
      false
    );
  });

  it('requires both tag and company to match when both are set (AND across facets)', () => {
    const conv = makeConversation({ company: 'Acme', tags: [tag('t1')] });
    expect(
      matchesContactFilters(conv, { tagIds: ['t1'], company: 'Acme' })
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ['t1'], company: 'Other' })
    ).toBe(false);
    expect(
      matchesContactFilters(conv, { tagIds: ['tX'], company: 'Acme' })
    ).toBe(false);
  });
});

describe('normalizeConversation', () => {
  it('flattens embedded contact_tags into contact.tags', () => {
    const raw = {
      id: 'c1',
      user_id: 'u1',
      contact_id: 'ct1',
      status: 'open' as const,
      unread_count: 0,
      created_at: '',
      updated_at: '',
      contact: {
        id: 'ct1',
        user_id: 'u1',
        account_id: 'a1',
        phone: '123',
        created_at: '',
        updated_at: '',
        contact_tags: [{ tags: tag('t1', 'VIP') }, { tags: null }],
      },
    };
    const normalized = normalizeConversation(raw);
    expect(normalized.contact?.tags).toEqual([tag('t1', 'VIP')]);
    // The raw join key is dropped from the flattened contact.
    expect(
      (normalized.contact as unknown as Record<string, unknown>).contact_tags
    ).toBeUndefined();
  });

  it('passes through a conversation with no contact', () => {
    const raw = {
      id: 'c1',
      user_id: 'u1',
      contact_id: 'ct1',
      status: 'open' as const,
      unread_count: 0,
      created_at: '',
      updated_at: '',
      contact: null,
    };
    // A contactless row passes through untouched (consumers use `?.`).
    expect(normalizeConversation(raw).contact).toBeNull();
  });
});

describe('compareConversations', () => {
  it('orders by newest message like WhatsApp, without pulling unread chats up', () => {
    const rows = [
      { id: 'read-new', last_message_at: '2026-12-20T10:00:00Z', unread_count: 0 },
      { id: 'unread-old', last_message_at: '2026-12-20T08:00:00Z', unread_count: 4 },
      { id: 'empty', last_message_at: undefined, unread_count: 0 },
      { id: 'unread-newest', last_message_at: '2026-12-20T11:00:00Z', unread_count: 1 },
    ];
    expect([...rows].sort(compareConversations).map((r) => r.id)).toEqual([
      'unread-newest',
      'read-new',
      'unread-old',
      'empty',
    ]);
  });
});
