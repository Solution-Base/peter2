import { describe, expect, it } from 'vitest';
import { defaultHeaderMedia, editedTemplateCarryOver, whatChangingTemplateClears } from './template-change';

const withImage = { header_type: 'image' as const, header_media_url: 'https://cdn/default.jpg' };
const textOnly = { header_type: null, header_media_url: null };
const none = { mediaId: '', url: '' };

describe('defaultHeaderMedia', () => {
  it("starts with the template's saved image link", () => {
    expect(defaultHeaderMedia(withImage)).toEqual({ mediaId: '', url: 'https://cdn/default.jpg' });
  });

  it('starts empty when there is no saved link or no media header', () => {
    expect(defaultHeaderMedia({ header_type: 'image', header_media_url: null })).toEqual(none);
    expect(defaultHeaderMedia({ header_type: 'text', header_media_url: 'https://cdn/x.jpg' })).toEqual(none);
  });
});

describe('whatChangingTemplateClears', () => {
  it('is null when nothing was entered', () => {
    expect(whatChangingTemplateClears(textOnly, {}, none)).toBeNull();
    expect(whatChangingTemplateClears(textOnly, { '1': { value: '  ' } }, none)).toBeNull();
  });

  it("ignores the template's own default image", () => {
    const media = defaultHeaderMedia(withImage);
    expect(whatChangingTemplateClears(withImage, {}, media)).toBeNull();
  });

  it('reports variable values', () => {
    expect(whatChangingTemplateClears(textOnly, { '1': { value: 'name' } }, none)).toBe('variables');
  });

  it('reports an uploaded file or a custom link', () => {
    expect(whatChangingTemplateClears(withImage, {}, { mediaId: 'm1', url: '' })).toBe('image');
    expect(whatChangingTemplateClears(withImage, {}, { mediaId: '', url: 'https://other/x.jpg' })).toBe('image');
    expect(whatChangingTemplateClears(textOnly, {}, { mediaId: '', url: 'https://other/x.jpg' })).toBe('image');
  });

  it('reports both', () => {
    expect(
      whatChangingTemplateClears(withImage, { '1': { value: 'x' } }, { mediaId: 'm1', url: '' })
    ).toBe('both');
  });
});

describe('editedTemplateCarryOver', () => {
  const draft = {
    name: 'order_update',
    category: 'Utility' as const,
    language: 'en_US',
    header_type: 'image' as const,
    header_media_url: 'https://cdn/a.jpg',
    body_text: 'Hi {{1}}, order {{2}} is ready.',
    buttons: [
      { type: 'URL' as const, text: 'Track', url: 'https://x.io/{{1}}' },
    ],
    sample_values: { body: ['Rina', 'A1'] },
  };
  const variables = {
    '1': { value: 'name' },
    '2': { value: 'A1' },
    'button:0': { value: 'abc' },
  };
  const media = { mediaId: 'media-1', url: 'https://cdn/chosen.jpg' };

  it('keeps everything when nothing changed', () => {
    expect(
      editedTemplateCarryOver(draft, { ...draft }, variables, media)
    ).toEqual({
      changed: false,
      variables,
      media,
    });
  });

  it('keeps the values of variables the new version still has', () => {
    const next = {
      ...draft,
      body_text: 'Hello {{1}}, see you soon.',
      buttons: [],
    };
    const result = editedTemplateCarryOver(draft, next, variables, media);
    expect(result.changed).toBe(true);
    expect(result.variables).toEqual({ '1': { value: 'name' } });
    expect(result.media).toBe(media);
  });

  it('resets the header media when the header changes', () => {
    const next = { ...draft, header_media_url: 'https://cdn/b.jpg' };
    expect(
      editedTemplateCarryOver(draft, next, variables, media).media
    ).toEqual({
      mediaId: '',
      url: 'https://cdn/b.jpg',
    });
    const noHeader = {
      ...draft,
      header_type: undefined,
      header_media_url: undefined,
    };
    expect(
      editedTemplateCarryOver(draft, noHeader, variables, media).media
    ).toEqual(none);
  });

  it('counts a changed sample as a change', () => {
    const next = { ...draft, sample_values: { body: ['Budi', 'A1'] } };
    expect(editedTemplateCarryOver(draft, next, variables, media).changed).toBe(
      true
    );
  });
});
