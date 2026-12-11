import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadConfig() {
  vi.resetModules();
  return (await import('../next.config')).default;
}

describe('next.config for the mobile app', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exports static files when the mobile build runs it', async () => {
    vi.stubEnv('PETER2_MOBILE_BUILD', '1');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://crm.example.com');
    const config = await loadConfig();
    expect(config.output).toBe('export');
    expect(config.trailingSlash).toBe(true);
    expect(config.headers).toBeUndefined();
    expect(config.redirects).toBeUndefined();
  });

  it('builds the website as before', async () => {
    vi.stubEnv('PETER2_MOBILE_BUILD', '');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', '');
    const config = await loadConfig();
    expect(config.output).toBe('standalone');
    expect(config.headers).toBeTypeOf('function');
  });

  it('refuses a website build with the app’s API address set', async () => {
    vi.stubEnv('PETER2_MOBILE_BUILD', '');
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://crm.example.com');
    await expect(loadConfig()).rejects.toThrow(/only for the mobile app/);
  });
});
