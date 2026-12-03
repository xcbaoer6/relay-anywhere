import type { Theme, ThemePreference } from '../../ports/theme-preference.js';

const key = 'ra.theme';

export const browserTheme: ThemePreference = {
  read() {
    const saved = localStorage.getItem(key);
    if (saved === 'dark' || saved === 'light') return saved;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  },
  write(theme: Theme) {
    localStorage.setItem(key, theme);
  },
};
