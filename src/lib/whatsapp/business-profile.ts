export const verticals =
  'OTHER AUTO BEAUTY APPAREL EDU ENTERTAIN EVENT_PLAN FINANCE GROCERY GOVT HOTEL HEALTH NONPROFIT PROF_SERVICES RETAIL TRAVEL RESTAURANT ALCOHOL ONLINE_GAMBLING PHYSICAL_GAMBLING OTC_DRUGS'.split(
    ' '
  );
export const fields = {
  about: 139,
  address: 256,
  description: 512,
  email: 128,
} as const;
export function profileChanges(form: FormData) {
  const changes: Record<string, string | string[]> = {};
  for (const [key, max] of Object.entries(fields)) {
    const value = form.get(key);
    if (value === null) continue;
    if (
      typeof value !== 'string' ||
      value.length > max ||
      (key === 'email' && value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))
    )
      return null;
    changes[key] = value.trim();
  }
  const vertical = form.get('vertical');
  if (vertical !== null) {
    if (typeof vertical !== 'string' || !verticals.includes(vertical))
      return null;
    changes.vertical = vertical;
  }
  if (form.has('websites')) {
    const sites = form.getAll('websites').filter(Boolean);
    if (
      sites.length > 2 ||
      sites.some(
        (site) =>
          typeof site !== 'string' ||
          site.length > 256 ||
          !URL.canParse(site) ||
          !/^https?:\/\//i.test(site)
      )
    )
      return null;
    changes.websites = sites as string[];
  }
  return changes;
}
