import { it, expect } from 'vitest';
import { profileChanges } from './business-profile';
it('allows profile fields only, including clearing both websites', () => {
  const form = new FormData();
  form.set('accountId', 'private');
  form.set('access_token', 'private');
  form.set('websites', '');
  form.set('vertical', 'AUTO');
  expect(profileChanges(form)).toEqual({ websites: [], vertical: 'AUTO' });
});
it.each([
  ['websites', 'javascript:alert(1)'],
  ['vertical', 'FAKE'],
  ['email', 'invalid'],
  ['about', 'a'.repeat(140)],
])('rejects invalid %s', (field, value) => {
  const form = new FormData();
  form.set(field, value);
  expect(profileChanges(form)).toBeNull();
});
