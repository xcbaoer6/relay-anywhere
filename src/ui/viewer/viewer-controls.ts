import { HID_KEYS } from '../../core/protocol/hid-keys.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import { all, find } from '../shared/dom.js';
import type { ViewerInputController } from './viewer-input.js';

export class ViewerControls {
  private panel: HTMLElement | null = null;
  private clipboardRevision = 0;
  private busy = false;
  private holding = false;
  private readonly modifiers: HTMLButtonElement[];

  constructor(
    private readonly root: HTMLElement,
    private readonly session: SessionRef,
    private readonly host: HostTransport,
    private readonly input: ViewerInputController,
    private readonly focusStage: () => void,
  ) {
    this.modifiers = all(root, '[data-mod]');
    this.bind();
  }

  get hasOpenPanel(): boolean {
    return this.panel !== null;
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
    if (this.panel?.id === 'clipPanel') this.clipboardFeedback('远程剪贴板有更新。');
  }

  resetModifiers(): void {
    for (const button of this.modifiers) {
      button.setAttribute('aria-pressed', 'false');
      delete button.dataset.locked;
    }
  }

  clearSensitiveState(): void {
    this.clipboardRevision += 1;
    this.busy = false;
    this.closePanels();
    for (const node of all<HTMLTextAreaElement>(this.root, 'textarea')) node.value = '';
    this.clipboardFeedback('');
    this.clipboardFeedback('', true);
    this.resetModifiers();
  }

  private bind(): void {
    for (const key of all<HTMLButtonElement>(this.root, '[data-key]')) {
      key.addEventListener('click', () => {
        const codes = key.dataset.key!.split(' ').map((code) => HID_KEYS[code]!);
        this.input.chord(codes);
        this.clearOneShotModifiers();
        this.focusStage();
      });
    }
    for (const button of this.modifiers) {
      button.addEventListener('click', () => {
        const pressed = button.getAttribute('aria-pressed') === 'true';
        const locked = button.dataset.locked === 'true';
        button.setAttribute('aria-pressed', String(!locked));
        button.dataset.locked = String(pressed && !locked);
        this.syncModifiers();
      });
    }
    find(this.root, '[data-toggle-dock]').addEventListener('click', (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const collapsed = find(this.root, '#dock').classList.toggle('is-collapsed');
      find(this.root, '.control-bar__keys').inert = collapsed;
      button.setAttribute('aria-label', collapsed ? '展开快捷键' : '收起快捷键');
      button.setAttribute('aria-expanded', String(!collapsed));
    });
    find(this.root, '[data-open-clip]').addEventListener('click', () =>
      this.openPanel('#clipPanel'),
    );
    find(this.root, '[data-open-text]').addEventListener('click', () =>
      this.openPanel('#textPanel'),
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

  private closePanels(): void {
    this.panel?.classList.remove('is-open');
    if (this.panel) this.panel.inert = true;
    this.panel = null;
  }

  private syncModifiers(): void {
    this.input.stickyChange(
      this.modifiers
        .filter((button) => button.getAttribute('aria-pressed') === 'true')
        .map((button) => HID_KEYS[button.dataset.mod!]!),
    );
  }

  private clearOneShotModifiers(): void {
    for (const button of this.modifiers) {
      if (button.dataset.locked !== 'true') button.setAttribute('aria-pressed', 'false');
    }
    this.syncModifiers();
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
      feedback.textContent = '文字包含无法发送的字符。';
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
      this.clipboardFeedback('刚刚拉取');
    } catch {
      if (revision === this.clipboardRevision) this.clipboardFeedback('拉取失败，请检查连接。');
    } finally {
      this.finishClipboardOperation(revision);
    }
  }

  private async writeClipboard(): Promise<void> {
    if (this.busy || !this.holding || this.session.scope !== 'full') return;
    const revision = this.beginClipboardOperation();
    try {
      await this.host.writeClipboard(
        this.session,
        find<HTMLTextAreaElement>(this.root, '#cp-push textarea').value,
      );
      if (revision === this.clipboardRevision) this.clipboardFeedback('已推送到远程剪贴板。', true);
    } catch {
      if (revision === this.clipboardRevision)
        this.clipboardFeedback('推送失败，请检查连接。', true);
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
