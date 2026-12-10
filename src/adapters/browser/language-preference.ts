import { isLocaleId } from '../../core/i18n/locale.js';
import type { LanguagePreference } from '../../ports/language-preference.js';

const key = 'ra.lang';

export const browserLanguage: LanguagePreference = {
  read() {
    const saved = localStorage.getItem(key);
    return isLocaleId(saved) ? saved : null;
  },
  write(locale: string) {
    localStorage.setItem(key, locale);
  },
};
