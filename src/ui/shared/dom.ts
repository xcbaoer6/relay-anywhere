export function esc(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );
}

export function define(name: string, ctor: CustomElementConstructor): void {
  if (!customElements.get(name)) customElements.define(name, ctor);
}

export function find<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing UI element: ${selector}`);
  return element;
}

export function all<T extends Element = HTMLElement>(root: ParentNode, selector: string): T[] {
  return Array.from(root.querySelectorAll<T>(selector));
}

export function icon(name: string): string {
  return `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/** Whether the viewer ancestor currently has CSS 90deg rotation active. */
export function isViewerRotated(element: Element | null): boolean {
  const viewer = element?.closest?.('.viewer') as HTMLElement | null | undefined;
  return viewer?.dataset?.rotate === 'true';
}

export function bindTabs(root: HTMLElement): void {
  for (const group of all(root, '[role=tablist]')) {
    const tabs = all<HTMLButtonElement>(group, '[role=tab]');
    const select = (active: HTMLButtonElement) => {
      for (const tab of tabs) {
        const selected = tab === active;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        const panel = tab.getAttribute('aria-controls') ?? tab.dataset.ks;
        if (panel) find(root, `#${panel}`).hidden = !selected;
      }
    };
    const initial = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
    if (initial) select(initial);
    for (const tab of tabs) {
      tab.addEventListener('click', () => select(tab));
      tab.addEventListener('keydown', (event) => {
        const index = tabs.indexOf(tab);
        const destination = {
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        }[event.key];
        if (destination === undefined) return;
        event.preventDefault();
        const next = tabs[destination]!;
        select(next);
        next.focus();
      });
    }
  }
}

export function bindPopovers(root: HTMLElement, alignment: 'center' | 'right' = 'right'): void {
  const anchors = new Map<string, HTMLButtonElement>();
  for (const button of all<HTMLButtonElement>(root, '[data-anchor][popovertarget]')) {
    button.addEventListener('click', () => {
      const popover = button.popoverTargetElement;
      if (popover instanceof HTMLElement) anchors.set(popover.id, button);
    });
  }
  for (const popover of all(root, '[popover]')) {
    popover.addEventListener('toggle', (event) => {
      if (event.newState !== 'open') return;
      const anchor = anchors.get(popover.id);
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = popover.offsetWidth;
      const height = popover.offsetHeight;
      const left =
        alignment === 'center' ? rect.left + (rect.width - width) / 2 : rect.right - width;
      const top = rect.bottom + height + 8 <= innerHeight ? rect.bottom + 8 : rect.top - height - 8;
      Object.assign(popover.style, {
        position: 'fixed',
        inset: 'auto',
        left: `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`,
        top: `${Math.max(8, top)}px`,
      });
    });
  }
}
