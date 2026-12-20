import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';

import en from '../../../messages/en.json';
import { BroadcastSpeedControl, parseSpeed, SendSpeedField } from './send-speed';

function render(node: ReactNode) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const settings = { sendMps: 2, maxMps: 80, source: 'meta' as const };

describe('parseSpeed', () => {
  it('accepts whole numbers from 1 to the limit only', () => {
    expect(parseSpeed('10', 80)).toBe(10);
    expect(parseSpeed('', 80)).toBeNull();
    expect(parseSpeed('0', 80)).toBeNull();
    expect(parseSpeed('2.5', 80)).toBeNull();
    expect(parseSpeed('81', 80)).toBeNull();
  });
});

describe('SendSpeedField', () => {
  it('says how long this broadcast takes and what WhatsApp allows', () => {
    const text = render(
      <SendSpeedField value="2" onChange={() => {}} settings={settings} count={1204} />
    );
    expect(text).toContain('Send speed');
    expect(text).toContain('About 11 minutes for 1,204 people.');
    expect(text).toContain('WhatsApp allows up to 80 per second for this number.');
    expect(text).not.toContain('High speed');
  });

  it('warns at a high speed and refuses one above the limit', () => {
    expect(
      render(<SendSpeedField value="30" onChange={() => {}} settings={settings} count={10} />)
    ).toContain('High speed');
    expect(
      render(<SendSpeedField value="90" onChange={() => {}} settings={settings} count={10} />)
    ).toContain('Choose 80 per second or less.');
  });
});

describe('BroadcastSpeedControl', () => {
  const props = {
    broadcastId: 'b-1',
    settings,
    pendingCount: 10,
    onSaved: () => {},
  };

  it("shows the broadcast's own speed, else the workspace speed, capped at the limit", () => {
    expect(render(<BroadcastSpeedControl {...props} ownMps={12} canEdit editable />)).toContain(
      '12 per second'
    );
    expect(render(<BroadcastSpeedControl {...props} ownMps={null} canEdit editable />)).toContain(
      '2 per second'
    );
    expect(render(<BroadcastSpeedControl {...props} ownMps={200} canEdit editable />)).toContain(
      '80 per second'
    );
  });

  it('offers Change only to people who can send, while there is something left to send', () => {
    expect(render(<BroadcastSpeedControl {...props} ownMps={2} canEdit editable />)).toContain('Change');
    expect(render(<BroadcastSpeedControl {...props} ownMps={2} canEdit={false} editable />)).not.toContain(
      'Change'
    );
    expect(render(<BroadcastSpeedControl {...props} ownMps={2} canEdit editable={false} />)).not.toContain(
      'Change'
    );
  });
});
