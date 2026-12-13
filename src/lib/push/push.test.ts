import { generateKeyPairSync, verify } from 'node:crypto';
import { expect, it } from 'vitest';

import { readServiceAccount, serviceAccountAssertion } from './fcm';

function decode(part: string) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

it('reads a Firebase service account as JSON or base64', () => {
  const json = JSON.stringify({
    project_id: 'p',
    client_email: 'e@p.iam',
    private_key: 'k',
  });
  expect(readServiceAccount(json)?.project_id).toBe('p');
  expect(
    readServiceAccount(Buffer.from(json).toString('base64'))?.client_email
  ).toBe('e@p.iam');
  expect(readServiceAccount('')).toBeNull();
  expect(readServiceAccount('{"project_id":"p"}')).toBeNull();
});

it('signs the Firebase sign-in assertion with the service account key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const account = {
    project_id: 'p',
    client_email: 'e@p.iam',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
  const jwt = serviceAccountAssertion(account, 1_000);
  const [header, claims, signature] = jwt.split('.');
  expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
  expect(decode(claims)).toMatchObject({
    iss: 'e@p.iam',
    iat: 1_000,
    exp: 4_600,
  });
  expect(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      publicKey,
      Buffer.from(signature, 'base64url')
    )
  ).toBe(true);
});
