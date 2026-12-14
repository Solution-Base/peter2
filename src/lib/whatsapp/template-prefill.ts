import { normalizeTemplateName, TEMPLATE_LIMITS } from './template-validators';
import { isSupportedTemplateLanguage } from './template-languages';

export interface TemplatePrefill {
  name: string;
  category: 'Marketing' | 'Utility';
  language: string | null;
  body_text: string;
  body_samples: string[];
  footer_text: string;
}

/**
 * Read a filled-in new template from a link another app opened
 * (/templates?new=1&name=&category=&language=&body=&example_1=&footer=).
 * Null when the link does not ask for one. Nothing here is sent anywhere:
 * the admin still checks the form and presses submit.
 */
export function templatePrefillFromQuery(query: URLSearchParams): TemplatePrefill | null {
  if (query.get('new') !== '1') return null;
  const language = query.get('language') ?? '';
  const samples: string[] = [];
  for (let i = 1; query.has(`example_${i}`); i++) samples.push(query.get(`example_${i}`) ?? '');
  return {
    name: normalizeTemplateName(query.get('name') ?? ''),
    category: query.get('category') === 'Utility' ? 'Utility' : 'Marketing',
    language: isSupportedTemplateLanguage(language) ? language : null,
    body_text: (query.get('body') ?? '').slice(0, TEMPLATE_LIMITS.bodyMaxLength),
    body_samples: samples,
    footer_text: (query.get('footer') ?? '').slice(0, TEMPLATE_LIMITS.footerMaxLength),
  };
}
