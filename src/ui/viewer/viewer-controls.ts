import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import type { KeyPreferences } from '../../ports/key-preferences.js';
import { all, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';
import { ViewerClipboardImage } from './viewer-clipboard-image.js';
import type { ViewerInputController } from './viewer-input.js';

export class ViewerControls {
  private panel: HTMLElement | null = null;
  private clipboardRevision = 0;
  private busy = false;
  private holding = false;
  private readonly clipboardImage: ViewerClipboardImage;

  constructor(
    private readonly root: HTMLElement,
    private readonly session: SessionRef,
    private readonly host: HostTransport,
    private readonly input: ViewerInputController,
    private readonly keys: KeyPreferences,
  ) {
    this.input.setCmdAsCtrl(this.keys.readCmdAsCtrl());
    this.clipboardImage = new ViewerClipboardImage(root, session, host);
    this.bind();
    this.trackKeyboardInset();
  }

  /** Keep the bottom-anchored panels glued above the software
   * keyboard. Mobile browsers shrink the visual viewport when the
   * keyboard opens but leave the layout viewport (and with it every
   * `bottom` offset) untouched, so the panel used to end up hidden
   * behind the keys. The overlap is published as --kb-inset on the
   * app root; the panel styles add it to their bottom offset, and it
   * falls back to 0 when no keyboard is up. */
  private trackKeyboardInset(): void {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      this.root.style.setProperty('--kb-inset', `${Math.round(inset)}px`);
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    update();
  }

  get hasOpenPanel(): boolean {
    return this.panel !== null;
  }

  /** Open the text input panel (its textarea raises the soft keyboard). */
  openTextPanel(): void {
    this.openPanel('#textPanel');
  }

  update(holding: boolean): void {
    if (this.holding !== holding) {
      this.holding = holding;
      if (!holding) this.clearSensitiveState();
    }
    find<HTMLButtonElement>(this.root, '[data-open-clip]').hidden =
      this.session.scope !== 'full' || !this.host.supports('clipboard');
    for (const button of all(this.root, '[data-view-action=take]')) {
      button.hidden = this.session.scope === 'watch';
    }
    this.updateClipboardActions();
  }

  clipboardChanged(): void {
    if (this.panel?.id === 'clipPanel') this.clipboardFeedback(tr('远程剪贴板有更新。'));
  }

  clearSensitiveState(): void {
    this.clipboardRevision += 1;
    this.busy = false;
    this.closePanels();
    this.clipboardImage.clear();
    for (const node of all<HTMLTextAreaElement>(this.root, 'textarea')) node.value = '';
    this.clipboardFeedback('');
    this.clipboardFeedback('', true);
  }

  private bind(): void {
    find(this.root, '[data-open-clip]').addEventListener('click', () =>
      this.openPanel('#clipPanel'),
    );
    for (const button of all(this.root, '[data-close-panels]')) {
      button.addEventListener('click', () => this.closePanels());
    }
    find(this.root, '[data-view-action=send-text]').addEventListener('click', () =>
      this.sendText(),
    );
    find(this.root, '[data-view-action=pull]').addEventListener(
      'click',
      () => void this.readClipboard(),
    );
    find(this.root, '[data-push]').addEventListener('click', () => void this.writeClipboard());
  }

  private openPanel(id: string): void {
    if (this.panel?.matches(id)) {
      this.closePanels();
      return;
    }
    this.closePanels();
    this.panel = find(this.root, id);
    this.panel.inert = false;
    this.panel.classList.add('is-open');
    this.panel.querySelector('textarea')?.focus();
  }

  closePanels(): void {
    this.panel?.classList.remove('is-open');
    if (this.panel) this.panel.inert = true;
    this.panel = null;
  }

  private sendText(): void {
    if (!this.holding) return;
    const field = find<HTMLTextAreaElement>(this.root, '#textPanel textarea');
    const feedback = find(this.root, '[data-text-feedback]');
    feedback.hidden = true;
    if (!field.value) return;
    try {
      this.input.sendText(field.value);
      this.closePanels();
      field.value = '';
    } catch {
      feedback.textContent = tr('文字包含无法发送的字符。');
      feedback.hidden = false;
    }
  }

  private updateClipboardActions(): void {
    find<HTMLButtonElement>(this.root, '[data-view-action=pull]').disabled = this.busy;
    find<HTMLButtonElement>(this.root, '[data-push]').disabled = this.busy || !this.holding;
  }

  private clipboardFeedback(message: string, writing = false): void {
    find(this.root, writing ? '[data-push-feedback]' : '[data-clipboard-feedback]').textContent =
      message;
  }

  private async readClipboard(): Promise<void> {
    if (this.busy || this.session.scope !== 'full') return;
    const revision = this.beginClipboardOperation();
    try {
      const text = await this.host.readClipboard(this.session);
      if (revision !== this.clipboardRevision) return;
      find<HTMLTextAreaElement>(this.root, '#cp-pull textarea').value = text;
      this.clipboardFeedback(tr('刚刚拉取'));
    } catch {
      if (revision === this.clipboardRevision) this.clipboardFeedback(tr('拉取失败，请检查连接。'));
    } finally {
      this.finishClipboardOperation(revision);
    }
    // The image half runs even when the text half fails: when the
    // remote clipboard holds an image, the text read answers
    // unavailable by design — the image is the actual payload.
    if (revision === this.clipboardRevision) await this.clipboardImage.pullRemote();
  }

  private async writeClipboard(): Promise<void> {
    if (this.busy || !this.holding || this.session.scope !== 'full') return;
    const revision = this.beginClipboardOperation();
    try {
      await this.host.writeClipboard(
        this.session,
        find<HTMLTextAreaElement>(this.root, '#cp-push textarea').value,
      );
      await this.clipboardImage.pushRemote();
      if (revision === this.clipboardRevision) this.clipboardFeedback(tr('已推送到远程剪贴板。'), true);
    } catch {
      if (revision === this.clipboardRevision)
        this.clipboardFeedback(tr('推送失败，请检查连接。'), true);
    } finally {
      this.finishClipboardOperation(revision);
    }
  }

  private beginClipboardOperation(): number {
    this.busy = true;
    this.updateClipboardActions();
    return ++this.clipboardRevision;
  }

  private finishClipboardOperation(revision: number): void {
    if (revision !== this.clipboardRevision) return;
    this.busy = false;
    this.updateClipboardActions();
  }
}
