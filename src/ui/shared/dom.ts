// Tiny DOM helpers for light-DOM Web Components (no framework).
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]!));
}

export function define(name: string, ctor: CustomElementConstructor): void {
  if (!customElements.get(name)) customElements.define(name, ctor);
}

/** Dispatch a typed CustomEvent that crosses shadow boundaries if any. */
export function emit<T>(host: HTMLElement, name: string, detail: T): void {
  host.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
}
