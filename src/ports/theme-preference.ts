export type Theme = 'light' | 'dark';

export interface ThemePreference {
  read(): Theme;
  write(theme: Theme): void;
}
