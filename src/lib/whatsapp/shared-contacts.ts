/**
 * Contact cards a customer shares in WhatsApp ("Share contact"). Meta
 * delivers them as `type: 'contacts'` with one entry per card. We keep a
 * trimmed copy of each card on the message (`messages.shared_contacts`)
 * so the chat can show it the way WhatsApp does.
 */

export interface SharedContactPhone {
  /** The number as the sender's phone had it, e.g. "+1 (940) 555-1234". */
  phone: string;
  /** WhatsApp id (digits only) when the number is on WhatsApp. */
  wa_id?: string;
  /** HOME, WORK, CELL… as WhatsApp labels it. */
  type?: string;
}

export interface SharedContactEmail {
  email: string;
  type?: string;
}

export interface SharedContact {
  name: string;
  phones: SharedContactPhone[];
  emails: SharedContactEmail[];
  company?: string;
  title?: string;
}

const MAX_CARDS = 20;
const MAX_ENTRIES = 10;
const MAX_TEXT = 200;

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_TEXT) : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value.slice(0, MAX_ENTRIES) : [];
}

/**
 * Turns the `contacts` array of a WhatsApp webhook message into the
 * cards we store. Anything malformed is skipped instead of failing the
 * whole message.
 */
export function parseSharedContacts(raw: unknown): SharedContact[] {
  if (!Array.isArray(raw)) return [];
  const cards: SharedContact[] = [];
  for (const entry of raw.slice(0, MAX_CARDS)) {
    const card = record(entry);
    const name = record(card.name);
    const org = record(card.org);
    const phones = list(card.phones).flatMap((item): SharedContactPhone[] => {
      const p = record(item);
      const waId = text(p.wa_id)?.replace(/\D/g, '') || undefined;
      const phone = text(p.phone) ?? (waId ? `+${waId}` : undefined);
      if (!phone) return [];
      return [{ phone, wa_id: waId, type: text(p.type) }];
    });
    const emails = list(card.emails).flatMap((item): SharedContactEmail[] => {
      const e = record(item);
      const email = text(e.email);
      return email ? [{ email, type: text(e.type) }] : [];
    });
    const fullName =
      text(name.formatted_name) ??
      ([text(name.first_name), text(name.last_name)]
        .filter(Boolean)
        .join(' ') ||
        undefined) ??
      phones[0]?.phone;
    if (!fullName && !emails.length) continue;
    cards.push({
      name: fullName ?? emails[0].email,
      phones,
      emails,
      company: text(org.company),
      title: text(org.title),
    });
  }
  return cards;
}

/**
 * One line for the chat list and search: the names on the cards, with a
 * contact icon so it reads as a shared contact rather than a typed name.
 */
export function sharedContactsSummary(cards: SharedContact[]): string {
  if (!cards.length) return '👤';
  return `👤 ${cards.map((card) => card.name).join(', ')}`;
}

/**
 * The number to save or open for a card's phone entry: the WhatsApp id
 * when there is one (it is already in international form), otherwise
 * the number as written.
 */
export function sharedContactNumber(phone: SharedContactPhone): string {
  return phone.wa_id ? `+${phone.wa_id}` : phone.phone;
}
