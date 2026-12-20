import { describe, expect, it } from 'vitest';
import {
  parseSharedContacts,
  sharedContactNumber,
  sharedContactsSummary,
} from './shared-contacts';

// Shape from Meta's webhook reference for a `contacts` message.
const META_CARD = {
  addresses: [{ city: 'Menlo Park', type: 'WORK' }],
  emails: [{ email: 'jane@example.com', type: 'WORK' }],
  name: {
    formatted_name: 'Jane Doe',
    first_name: 'Jane',
    last_name: 'Doe',
  },
  org: { company: 'Acme', department: 'Sales', title: 'Manager' },
  phones: [
    { phone: '+1 (940) 555-1234', wa_id: '19405551234', type: 'CELL' },
    { phone: '+1 (650) 555-0000', type: 'WORK' },
  ],
};

describe('parseSharedContacts', () => {
  it('keeps the name, numbers, emails and company of each card', () => {
    expect(parseSharedContacts([META_CARD])).toEqual([
      {
        name: 'Jane Doe',
        phones: [
          { phone: '+1 (940) 555-1234', wa_id: '19405551234', type: 'CELL' },
          { phone: '+1 (650) 555-0000', wa_id: undefined, type: 'WORK' },
        ],
        emails: [{ email: 'jane@example.com', type: 'WORK' }],
        company: 'Acme',
        title: 'Manager',
      },
    ]);
  });

  it('builds a name from its parts, or falls back to the number', () => {
    const [parts, number] = parseSharedContacts([
      { name: { first_name: 'Budi', last_name: 'Santoso' }, phones: [] },
      { name: {}, phones: [{ wa_id: '628123' }] },
    ]);
    expect(parts.name).toBe('Budi Santoso');
    expect(number.name).toBe('+628123');
    expect(number.phones).toEqual([
      { phone: '+628123', wa_id: '628123', type: undefined },
    ]);
  });

  it('skips cards with nothing to show and survives bad input', () => {
    expect(parseSharedContacts(undefined)).toEqual([]);
    expect(parseSharedContacts('x')).toEqual([]);
    expect(parseSharedContacts([null, 3, { name: {} }])).toEqual([]);
  });

  it('caps very long values', () => {
    const [card] = parseSharedContacts([
      { name: { formatted_name: 'x'.repeat(500) } },
    ]);
    expect(card.name).toHaveLength(200);
  });
});

describe('sharedContactsSummary', () => {
  it('lists the names', () => {
    expect(
      sharedContactsSummary(
        parseSharedContacts([META_CARD, { name: { formatted_name: 'Ana' } }])
      )
    ).toBe('👤 Jane Doe, Ana');
  });
});

describe('sharedContactNumber', () => {
  it('prefers the WhatsApp id', () => {
    expect(
      sharedContactNumber({ phone: '+1 (940) 555-1234', wa_id: '19405551234' })
    ).toBe('+19405551234');
    expect(sharedContactNumber({ phone: '0812 345' })).toBe('0812 345');
  });
});
