import { english } from './english.ts';

export type Locale = 'en' | 'zh-CN';
export const localeKey = 'data-governor.studio.locale';

export function resolveLocale(preference: string | null, language: string): Locale {
  if (preference === 'en' || preference === 'zh-CN') return preference;
  return /^zh(?:-|$)/i.test(language) ? 'zh-CN' : 'en';
}

function initialLocale(): Locale {
  if (typeof window === 'undefined') return 'zh-CN';
  let preference = new URLSearchParams(window.location.search).get('lang');
  try {
    preference ??= localStorage.getItem(localeKey);
  } catch {
    // Embedded pages may have no access to browser storage.
  }
  return resolveLocale(preference, navigator.language);
}

export const locale = initialLocale();

export function t(message: keyof typeof english, ...values: unknown[]): string {
  const template = locale === 'en' ? english[message] : message;
  return template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}
