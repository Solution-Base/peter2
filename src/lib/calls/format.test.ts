import { expect, it } from 'vitest';

import { formatCallDuration } from './format';
import { callPreviewKey } from './preview';

it('formats call lengths', () => {
  expect(formatCallDuration(0)).toBe('0:00');
  expect(formatCallDuration(65)).toBe('1:05');
  expect(formatCallDuration(3_725)).toBe('1:02:05');
});

it('maps stored call previews to translation keys', () => {
  expect(callPreviewKey('Missed voice call')).toBe('missed');
  expect(callPreviewKey('Outgoing voice call, not answered')).toBe(
    'unanswered'
  );
  expect(callPreviewKey('Missed voice call?')).toBeNull();
  expect(callPreviewKey(null)).toBeNull();
});
