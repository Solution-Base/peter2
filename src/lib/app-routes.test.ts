import { describe, expect, it } from 'vitest';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import nextConfig from '../../next.config';
import {
  automationEditPath,
  automationLogsPath,
  broadcastPath,
  flowPath,
  flowRunsPath,
} from './app-routes';

const ID = '3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c';

async function redirectFor(pathname: string) {
  const rules = (await nextConfig.redirects?.()) ?? [];
  for (const rule of rules) {
    const params = getPathMatch(rule.source, { strict: true })(pathname);
    if (params) {
      return rule.destination.replace(/:(\w+)/g, (_, key: string) =>
        String(params[key])
      );
    }
  }
  return undefined;
}

describe('detail page links', () => {
  it('puts the id in the query', () => {
    expect(broadcastPath(ID)).toBe(`/broadcasts/view?id=${ID}`);
    expect(flowPath(ID)).toBe(`/flows/view?id=${ID}`);
    expect(flowRunsPath(ID)).toBe(`/flows/runs?id=${ID}`);
    expect(automationEditPath(ID)).toBe(`/automations/edit?id=${ID}`);
    expect(automationLogsPath(ID)).toBe(`/automations/logs?id=${ID}`);
  });

  it('encodes the id', () => {
    expect(broadcastPath('a b&c')).toBe('/broadcasts/view?id=a%20b%26c');
  });
});

describe('redirects from the old links', () => {
  it.each([
    [`/broadcasts/${ID}`, broadcastPath(ID)],
    [`/flows/${ID}`, flowPath(ID)],
    [`/flows/${ID}/runs`, flowRunsPath(ID)],
    [`/automations/${ID}/edit`, automationEditPath(ID)],
    [`/automations/${ID}/logs`, automationLogsPath(ID)],
  ])('sends %s to %s', async (from, to) => {
    expect(await redirectFor(from)).toBe(to);
  });

  it('marks them permanent', async () => {
    const rules = (await nextConfig.redirects?.()) ?? [];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toMatchObject({ permanent: true });
  });

  it.each([
    '/broadcasts',
    '/broadcasts/new',
    '/broadcasts/view',
    '/flows/view',
    '/flows/runs',
    '/automations/new',
    '/automations/edit',
    '/automations/logs',
    '/broadcasts/not-a-uuid',
  ])('leaves %s alone', async (pathname) => {
    expect(await redirectFor(pathname)).toBeUndefined();
  });
});
