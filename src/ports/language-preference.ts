// The UI language preference. Locale ids are BCP-47 tags; 'zh-CN' is
// the source language the UI is authored in, the rest are translations
// loaded on demand. core owns the catalogue (core/i18n/locale.ts);
// this port is only about persisting the user's choice.
export interface LanguagePreference {
  /** The stored choice, or null when the user never picked one. */
  read(): string | null;
  write(locale: string): void;
}
