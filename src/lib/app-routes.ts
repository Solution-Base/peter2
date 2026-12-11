/**
 * Links to the pages that show one broadcast, flow or automation.
 *
 * The id travels as `?id=` instead of a path segment so every page
 * exists at build time. The mobile app is a static export, which can
 * only ship pages it knows about when it is built. The web build uses
 * the same pages; next.config.ts redirects the old `/broadcasts/<id>`
 * style links here.
 */
const withId = (path: string, id: string) =>
  `${path}?id=${encodeURIComponent(id)}`;

export const broadcastPath = (id: string) => withId('/broadcasts/view', id);
export const flowPath = (id: string) => withId('/flows/view', id);
export const flowRunsPath = (id: string) => withId('/flows/runs', id);
export const automationEditPath = (id: string) =>
  withId('/automations/edit', id);
export const automationLogsPath = (id: string) =>
  withId('/automations/logs', id);

/** A UUID, the shape of every broadcast, flow and automation id. */
const UUID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * Redirects from the old path-segment links, for bookmarks and links
 * shared before the move. Only UUIDs match, so `/broadcasts/new` and
 * the new `view` pages are left alone.
 */
export const LEGACY_ID_REDIRECTS = [
  {
    source: `/broadcasts/:id(${UUID})`,
    destination: '/broadcasts/view?id=:id',
  },
  { source: `/flows/:id(${UUID})/runs`, destination: '/flows/runs?id=:id' },
  { source: `/flows/:id(${UUID})`, destination: '/flows/view?id=:id' },
  {
    source: `/automations/:id(${UUID})/edit`,
    destination: '/automations/edit?id=:id',
  },
  {
    source: `/automations/:id(${UUID})/logs`,
    destination: '/automations/logs?id=:id',
  },
].map((rule) => ({ ...rule, permanent: true }));
