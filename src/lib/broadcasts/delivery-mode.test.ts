import { beforeEach, describe, expect, it, vi } from 'vitest';

const warn = vi.fn();
vi.mock('@/lib/log', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

// The warning is remembered per module, so each test gets a fresh copy.
async function load() {
  vi.resetModules();
  return (await import('./delivery-mode')).getBroadcastDeliveryMode;
}

beforeEach(() => warn.mockReset());

describe('getBroadcastDeliveryMode', () => {
  it('auto sends in batches on Vercel and continuously elsewhere', async () => {
    const mode = await load();
    expect(mode({ VERCEL: '1' })).toBe('batched');
    expect(mode({})).toBe('continuous');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'auto', VERCEL: '1' })).toBe('batched');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'auto' })).toBe('continuous');
    expect(warn).not.toHaveBeenCalled();
  });

  it('an explicit mode wins over the platform, ignoring case and spaces', async () => {
    const mode = await load();
    expect(mode({ BROADCAST_DELIVERY_MODE: 'batched' })).toBe('batched');
    expect(mode({ BROADCAST_DELIVERY_MODE: ' Batched ' })).toBe('batched');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'continuous', VERCEL: '1' })).toBe('continuous');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'CONTINUOUS\n', VERCEL: '1' })).toBe('continuous');
    expect(warn).not.toHaveBeenCalled();
  });

  it('an empty value is auto, without a warning', async () => {
    const mode = await load();
    expect(mode({ BROADCAST_DELIVERY_MODE: '', VERCEL: '1' })).toBe('batched');
    expect(mode({ BROADCAST_DELIVERY_MODE: '   ' })).toBe('continuous');
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unknown value falls back to auto and warns once, not on every send', async () => {
    const mode = await load();
    expect(mode({ BROADCAST_DELIVERY_MODE: 'batch', VERCEL: '1' })).toBe('batched');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'batch' })).toBe('continuous');
    expect(mode({ BROADCAST_DELIVERY_MODE: 'batch' })).toBe('continuous');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('BROADCAST_DELIVERY_MODE'), { value: 'batch' });
  });

  it('reads process.env by default', async () => {
    const mode = await load();
    vi.stubEnv('BROADCAST_DELIVERY_MODE', 'batched');
    try {
      expect(mode()).toBe('batched');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
