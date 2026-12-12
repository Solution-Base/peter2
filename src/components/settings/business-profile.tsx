'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Save, RotateCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { fields, verticals } from '@/lib/whatsapp/business-profile';

type Profile = {
  name: string;
  avatarUrl?: string;
  business: Partial<Record<keyof typeof fields | 'vertical', string>> & {
    websites?: string[];
  };
};
export function BusinessProfile({
  accountId,
  canEdit,
}: {
  accountId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('Business');
  const u = useTranslations('Updates');
  const [profile, setProfile] = useState<Profile | null>();
  const [version, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/whatsapp/profile', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!controller.signal.aborted)
          setProfile(data?.business ? data : null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProfile(null);
      });
    return () => controller.abort();
  }, [version]);
  if (profile === undefined) return <progress aria-label={t('title')} />;
  if (!profile)
    return (
      <Button
        type="button"
        variant="outline"
        onClick={() => reload((n) => n + 1)}
      >
        <RotateCw />
        {t('title')} · {t('retry')}
      </Button>
    );
  const b = profile.business;
  return (
    <form
      key={version}
      className="rounded-xl border p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (saving || !canEdit) return;
        const form = new FormData(e.currentTarget);
        form.set('accountId', accountId);
        for (const key of [...Object.keys(fields), 'vertical'] as (
          keyof typeof fields | 'vertical'
        )[])
          if (form.get(key) === (b[key] ?? '')) form.delete(key);
        if (
          JSON.stringify(form.getAll('websites').filter(Boolean)) ===
          JSON.stringify(b.websites ?? [])
        )
          form.delete('websites');
        if ((form.get('photo') as File)?.size === 0) form.delete('photo');
        if ([...form.keys()].length === 1) return;
        setSaving(true);
        try {
          const r = await fetch('/api/whatsapp/profile', {
            method: 'POST',
            body: form,
          });
          if (!r.ok) throw Error();
          toast.success(t('saved'));
          setProfile(undefined);
          reload((n) => n + 1);
          window.dispatchEvent(new Event('whatsapp-profile'));
        } catch {
          toast.error(u('failed'));
        } finally {
          setSaving(false);
        }
      }}
    >
      <h3 className="mb-3 font-semibold">
        {t('title')} · {profile.name}
      </h3>
      <fieldset
        disabled={saving || !canEdit}
        className="grid min-w-0 gap-3 text-sm sm:grid-cols-2"
      >
        <label className="col-span-full">
          {t('photo')} · JPEG ≤ 5 MB
          {profile.avatarUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className="my-2 size-16 rounded-full object-cover"
              src={profile.avatarUrl}
              alt={profile.name}
            />
          )}
          <Input type="file" accept="image/jpeg" name="photo" />
        </label>
        {(Object.keys(fields) as (keyof typeof fields)[]).map((key) => (
          <label key={key}>
            {t(key)}
            <Input
              name={key}
              maxLength={fields[key]}
              type={key === 'email' ? 'email' : 'text'}
              defaultValue={b[key]}
            />
          </label>
        ))}
        <label className="col-span-full">
          {t('vertical')}
          <select
            className="bg-background block h-10 w-full rounded-lg border px-2"
            name="vertical"
            defaultValue={b.vertical ?? ''}
          >
            <option value="">—</option>
            {verticals.map((v) => (
              <option key={v} value={v}>
                {v.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </label>
        {[0, 1].map((i) => (
          <label key={i}>
            {t('websites')} {i + 1}
            <Input
              type="url"
              name="websites"
              maxLength={256}
              defaultValue={b.websites?.[i]}
            />
          </label>
        ))}
        {canEdit && (
          <Button type="submit">
            <Save />
            {t('save')}
          </Button>
        )}
      </fieldset>
    </form>
  );
}
