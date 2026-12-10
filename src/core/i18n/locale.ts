// The locale catalogue: ten UI languages, switching without reload.
// 'zh-CN' is the source language — every UI string is authored in it
// and used as its own dictionary key (see translate.ts), so zh-CN
// needs no dictionary at all. Pure data + resolution logic.

export type LocaleId =
  | 'zh-CN'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'de'
  | 'es'
  | 'fr'
  | 'pt'
  | 'ru';

export interface LocaleInfo {
  id: LocaleId;
  /** The language's own name for itself, shown in the switcher. */
  nativeName: string;
}

export const SOURCE_LOCALE: LocaleId = 'zh-CN';

export const LOCALES: readonly LocaleInfo[] = [
  { id: 'zh-CN', nativeName: '简体中文' },
  { id: 'zh-TW', nativeName: '繁體中文' },
  { id: 'en', nativeName: 'English' },
  { id: 'ja', nativeName: '日本語' },
  { id: 'ko', nativeName: '한국어' },
  { id: 'de', nativeName: 'Deutsch' },
  { id: 'es', nativeName: 'Español' },
  { id: 'fr', nativeName: 'Français' },
  { id: 'pt', nativeName: 'Português' },
  { id: 'ru', nativeName: 'Русский' },
];

const KNOWN = new Set<string>(LOCALES.map(({ id }) => id));

export function isLocaleId(value: string | null | undefined): value is LocaleId {
  return value != null && KNOWN.has(value);
}

/**
 * Resolve any BCP-47-ish tag to a supported locale: exact match
 * first, then the primary language subtag (zh-HK → zh-TW for
 * traditional-script regions, pt-BR → pt, en-US → en), else the
 * source locale.
 */
export function resolveLocale(tag: string | null | undefined): LocaleId {
  if (!tag) return SOURCE_LOCALE;
  const normalized = tag.trim().replace('_', '-');
  if (isLocaleId(normalized)) return normalized;
  const [primary, region] = normalized.split('-');
  switch ((primary ?? '').toLowerCase()) {
    case 'zh':
      return region && /^(TW|HK|MO)$/i.test(region) ? 'zh-TW' : 'zh-CN';
    case 'en':
      return 'en';
    case 'ja':
      return 'ja';
    case 'ko':
      return 'ko';
    case 'de':
      return 'de';
    case 'es':
      return 'es';
    case 'fr':
      return 'fr';
    case 'pt':
      return 'pt';
    case 'ru':
      return 'ru';
    default:
      return SOURCE_LOCALE;
  }
}
