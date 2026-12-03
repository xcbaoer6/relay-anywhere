import type { ThemePreference } from '../../ports/theme-preference.js';
import { all } from './dom.js';

export function bindTheme(root: HTMLElement, preference: ThemePreference): void {
  let theme = preference.read();
  const buttons = all(root, '[data-toggle-theme]');
  const apply = () => {
    document.documentElement.dataset.theme = theme;
    for (const button of buttons) {
      button.querySelector('use')?.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
    }
  };
  for (const button of buttons) {
    button.addEventListener('click', () => {
      theme = theme === 'dark' ? 'light' : 'dark';
      apply();
      preference.write(theme);
    });
  }
  apply();
}
