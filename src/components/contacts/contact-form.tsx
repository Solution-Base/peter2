'use client';

import { useState, useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { addContactTag, deleteContactTag } from '@/lib/contacts/tag-api';
import { toast } from 'sonner';
import type { Contact, Tag, ContactTag } from '@/types';
import {
  findExistingContact,
  isExactMatch,
  isUniqueViolation,
  type ExistingContact,
} from '@/lib/contacts/dedupe';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { PhoneInput } from '@/components/ui/phone-input';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { TagMultiSelect } from '@/components/ui/tag-multi-select';
import { useCan } from '@/hooks/use-can';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import { parseTagCell } from '@/lib/contacts/parse-contact-csv';
import { Plus, Loader2, AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { fetchDefaultCountryCode } from '@/lib/whatsapp/phone-format';
import { prepareContactPhones } from '@/lib/contacts/prepare-phones';
import { toMetaPhone, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { normalizePhoneInput } from '@/lib/whatsapp/international-phone';
import { PhoneCountryWarning } from '@/components/phone-country-warning';

interface ContactFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contact?: Contact | null;
  contactTags?: ContactTag[];
  onSaved: () => void;
  /** Open an existing contact's detail view — used by the duplicate
   *  notice to jump to the contact that already owns this number. */
  onViewExisting?: (contactId: string) => void;
}

export function ContactForm({
  open,
  onOpenChange,
  contact,
  contactTags = [],
  onSaved,
  onViewExisting,
}: ContactFormProps) {
  const t = useTranslations('Contacts.form');
  const supabase = createClient();
  const { accountId, user } = useAuth();
  const canCreateTags = useCan('edit-settings');
  const importText = useTranslations('Contacts.importModal');
  const u = useTranslations('Updates');
  const [pendingTags, setPendingTags] = useState('');
  const [adding, setAdding] = useState(false);
  const isEdit = !!contact;

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [saving, setSaving] = useState(false);

  // Duplicate-phone detection for NEW contacts. `exact` (same digits)
  // hard-blocks the save; a fuzzy trunk-variant match only warns. The
  // DB unique index (migration 022) is the real backstop — this is the
  // friendly heads-up before we get there.
  const [dupMatch, setDupMatch] = useState<{
    contact: ExistingContact;
    exact: boolean;
  } | null>(null);
  const duplicateRequest = useRef(0);
  const countryCode = useRef<string | undefined>(undefined);
  const duplicateLookup = useRef<{
    key: string;
    promise: Promise<ExistingContact | null>;
  } | null>(null);

  async function lookupDuplicate(value: string) {
    if (!accountId) return null;
    const key = `${accountId}:${contact?.id ?? ''}:${value}`;
    if (duplicateLookup.current?.key === key)
      return duplicateLookup.current.promise;
    const promise = (async () => {
      if (!countryCode.current) {
        countryCode.current = await fetchDefaultCountryCode();
      }
      return findExistingContact(
        supabase,
        accountId,
        value,
        countryCode.current,
        contact?.id
      );
    })();
    duplicateLookup.current = { key, promise };
    try {
      return await promise;
    } finally {
      if (duplicateLookup.current?.promise === promise)
        duplicateLookup.current = null;
    }
  }
  const submitting = useRef(false);

  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);

  async function fetchTags() {
    setLoadingTags(true);
    const { data } = await supabase.from('tags').select('*').order('name');
    if (data) setTags(data);
    setLoadingTags(false);
  }

  useEffect(() => {
    if (open) {
      duplicateRequest.current++;
      setPendingTags('');
      setName(contact?.name ?? '');
      setPhone(contact?.phone ?? '');
      setEmail(contact?.email ?? '');
      setCompany(contact?.company ?? '');
      setSelectedTagIds(contactTags.map((ct) => ct.tag_id));
      setDupMatch(null);
      fetchTags();
    }
  }, [open, contact]);

  // Look up an existing contact with this number (new contacts only).
  // Runs on blur so we don't query on every keystroke.
  async function checkDuplicate() {
    if (!accountId) return;
    const value = phone.trim();
    if (!value) {
      setDupMatch(null);
      return;
    }
    const request = ++duplicateRequest.current;
    let existing: ExistingContact | null;
    try {
      existing = await lookupDuplicate(value);
    } catch {
      if (request === duplicateRequest.current)
        toast.error(t('phoneCheckFailed'));
      return;
    }
    if (request === duplicateRequest.current) {
      if (
        contact &&
        toMetaPhone(contact.phone, countryCode.current) ===
          toMetaPhone(value, countryCode.current)
      ) {
        setDupMatch(null);
        return;
      }
      setDupMatch(
        existing
          ? {
              contact: existing,
              exact: isExactMatch(existing, value, countryCode.current),
            }
          : null
      );
    }
  }

  async function addTags() {
    if (!accountId || !user || !canCreateTags || adding) return;
    setAdding(true);
    try {
      const { tagIdByKey } = await resolveImportTagIds(supabase, {
        accountId,
        userId: user.id,
        tagNames: parseTagCell(pendingTags),
        canCreateTags: true,
      });
      await fetchTags();
      setSelectedTagIds((ids) =>
        Array.from(
          new Set([
            ...ids,
            ...parseTagCell(pendingTags).flatMap(
              (name) => tagIdByKey.get(name.trim().toLowerCase()) ?? []
            ),
          ])
        )
      );
      setPendingTags('');
    } catch {
      toast.error(u('failed'));
    } finally {
      setAdding(false);
    }
  }
  function toggleTag(tagId: string) {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current) return;

    if (!phone.trim()) {
      toast.error(t('phoneRequired'));
      return;
    }

    // Hard-block an exact duplicate on create (the DB unique index is
    // the real backstop; this avoids a round-trip + a raw error toast).
    if (!isEdit && dupMatch?.exact) {
      toast.error(t('toastConflict'));
      return;
    }

    submitting.current = true;
    setSaving(true);

    try {
      countryCode.current ??= await fetchDefaultCountryCode();
      const normalized = normalizePhoneInput(phone, countryCode.current);
      if (!isValidE164(normalized.phone)) throw new Error(t('phoneInvalid'));
      const phoneChanged =
        !contact ||
        toMetaPhone(contact.phone, countryCode.current) !==
          toMetaPhone(phone, countryCode.current);
      if (phoneChanged && accountId) {
        const existing = await lookupDuplicate(phone.trim());
        if (
          existing &&
          isExactMatch(existing, phone.trim(), countryCode.current)
        ) {
          setDupMatch({ contact: existing, exact: true });
          toast.error(t('toastConflict'));
          return;
        }
      }
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) throw new Error('Not authenticated');
      if (!accountId)
        throw new Error('Your profile is not linked to an account.');

      let contactId = contact?.id;

      if (isEdit && contactId) {
        const { error } = await supabase.rpc('update_contact_details', {
          p_contact_id: contactId,
          p_default_country_code: countryCode.current,
          p_phone: normalized.phone,
          p_phone_conversion:
            phone === contact?.phone
              ? (contact?.phone_conversion ?? null)
              : normalized.phone_conversion,
          p_name: name.trim() || null,
          p_email: email.trim() || null,
          p_company: company.trim() || null,
        });
        if (error) throw error;
      } else {
        await prepareContactPhones(
          supabase,
          accountId,
          [phone],
          countryCode.current
        );
        const { data, error } = await supabase
          .from('contacts')
          .insert({
            user_id: user.id,
            account_id: accountId,
            name: name.trim() || null,
            ...normalized,
            email: email.trim() || null,
            company: company.trim() || null,
          })
          .select('id')
          .single();
        if (error) throw error;
        contactId = data.id;
      }

      // Sync tags
      if (contactId) {
        const existingTagIds = new Set(contactTags.map((tag) => tag.tag_id));
        const desiredTagIds = new Set(selectedTagIds);
        const toRemove = [...existingTagIds].filter(
          (id) => !desiredTagIds.has(id)
        );
        const toAdd = [...desiredTagIds].filter(
          (id) => !existingTagIds.has(id)
        );

        for (const tagId of toRemove) {
          await deleteContactTag(contactId, tagId);
        }
        for (const tagId of toAdd) {
          await addContactTag(contactId, tagId);
        }
      }

      toast.success(isEdit ? t('toastSuccessEdit') : t('toastSuccessAdd'));
      onOpenChange(false);
      onSaved();
    } catch (err: unknown) {
      // The unique index (migration 022) rejects a duplicate phone that
      // slipped past the on-blur check (race, or a format that
      // normalizes equal). Surface it as the friendly duplicate notice
      // and, for new contacts, point the user at the existing record.
      if (isUniqueViolation(err)) {
        toast.error(t('toastConflict'));
        if (!isEdit && accountId) {
          const existing = await lookupDuplicate(phone.trim()).catch(
            () => null
          );
          if (existing) setDupMatch({ contact: existing, exact: true });
        }
        return;
      }
      const message = err instanceof Error ? err.message : t('toastError');
      toast.error(message);
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {isEdit ? t('editTitle') : t('addTitle')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {isEdit ? t('editDesc') : t('addDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="cf-name" className="text-muted-foreground">
              {t('nameLabel')}
            </Label>
            <Input
              id="cf-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('namePlaceholder')}
              className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-phone" className="text-muted-foreground">
              {t('phoneLabel')} <span className="text-red-400">*</span>
            </Label>
            <PhoneInput
              id="cf-phone"
              value={phone}
              onValueChange={(value) => {
                duplicateRequest.current++;
                setPhone(value);
                if (dupMatch) setDupMatch(null);
              }}
              onBlur={checkDuplicate}
              type="tel"
              autoComplete="tel"
              placeholder={t('phonePlaceholder')}
              className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
            />
            <PhoneCountryWarning
              phone={phone}
              conversion={
                phone === contact?.phone ? contact?.phone_conversion : undefined
              }
            />
            {dupMatch ? (
              <div
                className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
                  dupMatch.exact
                    ? 'border-red-500/40 bg-red-500/10 text-red-300'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                }`}
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <div className="space-y-1">
                  <p>{dupMatch.exact ? t('dupExact') : t('dupSimilar')}</p>
                  {onViewExisting && (
                    <button
                      type="button"
                      onClick={() => onViewExisting(dupMatch.contact.id)}
                      className="font-medium underline underline-offset-2 hover:no-underline"
                    >
                      {t('viewExisting', {
                        name: dupMatch.contact.name || dupMatch.contact.phone,
                      })}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-muted-foreground text-xs">{t('phoneHint')}</p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-email" className="text-muted-foreground">
              {t('emailLabel')}
            </Label>
            <Input
              id="cf-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('emailPlaceholder')}
              className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-company" className="text-muted-foreground">
              {t('companyLabel')}
            </Label>
            <Input
              id="cf-company"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder={t('companyPlaceholder')}
              className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <div className="space-y-2">
            <Label className="text-muted-foreground">{t('tagsLabel')}</Label>
            {!isEdit && canCreateTags && (
              <div className="flex gap-2">
                <Input
                  value={pendingTags}
                  onChange={(e) => setPendingTags(e.target.value)}
                  placeholder={importText('newTags')}
                  aria-label={importText('newTags')}
                />
                <Button
                  type="button"
                  variant="outline"
                  aria-label={importText('newTags')}
                  title={importText('newTags')}
                  disabled={!pendingTags.trim() || adding || saving}
                  onClick={addTags}
                >
                  {adding ? <Loader2 className="animate-spin" /> : <Plus />}
                </Button>
              </div>
            )}
            {loadingTags ? (
              <div className="text-muted-foreground flex items-center gap-2 text-sm">
                <Loader2 className="size-3 animate-spin" />
                {t('loadingTags')}
              </div>
            ) : tags.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                {t('noTagsAvailable')}
              </p>
            ) : (
              <TagMultiSelect
                tags={tags}
                value={selectedTagIds}
                onToggle={toggleTag}
              />
            )}
          </div>

          <DialogFooter className="bg-popover border-border">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || adding || (!isEdit && !!dupMatch?.exact)}
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              {isEdit ? t('update') : t('create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
