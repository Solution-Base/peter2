import { isHeaderMediaKind } from '@/lib/media-specs';
import { NO_HEADER_MEDIA, type HeaderMedia } from '@/lib/broadcasts/header-media';
import { templateVariableKeys } from '@/lib/broadcasts/variables';
import type { MessageTemplate } from '@/types';

type HeaderSource = { header_type?: string | null; header_media_url?: string | null };

/**
 * What a template starts with in the wizard: its saved image link when it
 * has a media header (so the link tab opens pre-filled), otherwise nothing.
 */
export function defaultHeaderMedia(template: HeaderSource): HeaderMedia {
  return isHeaderMediaKind(template.header_type) && template.header_media_url
    ? { mediaId: '', url: template.header_media_url }
    : NO_HEADER_MEDIA;
}

/**
 * What switching away from `current` would throw away: variable values the
 * user typed and/or a media choice they made. The template's own default
 * image doesn't count, since picking the template put it there.
 */
export function whatChangingTemplateClears(
  current: HeaderSource | null,
  variables: Record<string, { value: string }>,
  media: HeaderMedia
): 'both' | 'variables' | 'image' | null {
  const hasVariables = Object.values(variables).some((v) => v.value.trim() !== '');
  const defaultUrl = current ? defaultHeaderMedia(current).url : '';
  const hasMedia = media.mediaId !== '' || (media.url !== '' && media.url !== defaultUrl);
  if (hasVariables && hasMedia) return 'both';
  if (hasVariables) return 'variables';
  return hasMedia ? 'image' : null;
}

type TemplateContent = Pick<
  MessageTemplate,
  | 'name'
  | 'category'
  | 'language'
  | 'header_type'
  | 'header_content'
  | 'header_media_url'
  | 'body_text'
  | 'footer_text'
  | 'buttons'
  | 'sample_values'
>;

function contentOf(template: TemplateContent) {
  return JSON.stringify([
    template.name,
    template.category,
    template.language,
    template.header_type ?? null,
    template.header_content ?? null,
    template.header_media_url ?? null,
    template.body_text,
    template.footer_text ?? null,
    template.buttons ?? [],
    template.sample_values ?? null,
  ]);
}

/**
 * What the wizard keeps when the draft it holds comes back edited (same
 * id): the values for variables the new version still has, and the header
 * media while the header kind and its sample stay the same. `changed` says
 * whether the content changed, so personalization is checked again.
 */
export function editedTemplateCarryOver<V>(
  previous: TemplateContent,
  next: TemplateContent,
  variables: Record<string, V>,
  media: HeaderMedia
): { changed: boolean; variables: Record<string, V>; media: HeaderMedia } {
  if (contentOf(previous) === contentOf(next))
    return { changed: false, variables, media };
  const keys = new Set(templateVariableKeys(next));
  const sameHeader =
    previous.header_type === next.header_type &&
    previous.header_media_url === next.header_media_url;
  return {
    changed: true,
    variables: Object.fromEntries(
      Object.entries(variables).filter(([key]) => keys.has(key))
    ),
    media: sameHeader ? media : defaultHeaderMedia(next),
  };
}
