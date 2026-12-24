import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { requireRole } from '@/lib/auth/account';
import { GET } from './route';

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  vi.mocked(requireRole).mockResolvedValue({
    accountId: 'a',
    supabase: {
      from: () => {
        const q = {
          select: () => q,
          eq: () => q,
          maybeSingle: async () => ({
            data: { phone_number_id: 'pn', access_token: 'enc' },
            error: null,
          }),
        };
        return q;
      },
    },
  } as unknown as Awaited<ReturnType<typeof requireRole>>);
});
afterEach(() => vi.unstubAllGlobals());

function meta(phone: unknown) {
  fetchMock.mockImplementation(async (url: string) =>
    url.includes('whatsapp_business_profile')
      ? Response.json({ data: [{ profile_picture_url: 'https://pic' }] })
      : Response.json(phone)
  );
}

it.each([
  ['APPROVED', true],
  ['AVAILABLE_WITHOUT_REVIEW', true],
  ['PENDING_REVIEW', false],
  ['DECLINED', false],
])('says whether customers see the name when it is %s', async (status, shown) => {
  meta({ display_phone_number: '6281234567890', verified_name: 'Toko', name_status: status });

  const body = await (await GET()).json();

  expect(body).toMatchObject({
    name: 'Toko',
    displayName: 'Toko',
    avatarUrl: 'https://pic',
    nameStatus: status,
    nameShown: shown,
  });
  expect(body.phone).toMatch(/^\+62/);
});

it('leaves nameShown unknown when Meta gives no status', async () => {
  meta({ display_phone_number: '6281234567890', verified_name: 'Toko' });
  expect((await (await GET()).json()).nameShown).toBeNull();
});
