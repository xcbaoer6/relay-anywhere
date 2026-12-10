// The language switcher menu: one radio item per locale, showing
// each language's own name. Shared by the portal header and the
// viewer menu; the owning app re-renders and re-applies translations
// through the I18n change notification.
import { esc } from './dom.js';
import type { I18n } from './i18n.js';

export function renderLanguageMenu(container: HTMLElement, i18n: I18n): void {
  container.innerHTML = i18n.locales
    .map(
      (locale) => `<button type="button" class="menu__item" data-locale="${locale.id}" role="menuitemradio" aria-checked="${locale.id === i18n.locale}">${esc(locale.nativeName)}</button>`,
    )
    .join('');
}

export function bindLanguageMenu(container: HTMLElement, i18n: I18n, afterPick: () => void): void {
  renderLanguageMenu(container, i18n);
  container.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLElement>('[data-locale]');
    if (!button) return;
    const locale = i18n.locales.find(({ id }) => id === button.dataset.locale);
    if (!locale || locale.id === i18n.locale) {
      afterPick();
      return;
    }
    void i18n.setLocale(locale.id).then(() => {
      renderLanguageMenu(container, i18n);
      afterPick();
    });
  });
}
