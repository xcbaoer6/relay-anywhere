// Viewer controls for the self-built engine's extension surface:
// remote audio (an explicit on/off — the channel is only opened
// when the user asks for sound, and it starts muted in effect
// until then — plus a volume slider) and capture-window selection
// in the "more" menu. Both exist only when the host adapter reports
// the capability; for upstream sessions this component stays
// invisible and inert, exactly as before.
import type {
  AudioHandle,
  HostTransport,
  SessionRef,
} from '../../ports/host-transport.js';
import { esc, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';

export class ViewerRelay {
  private audio: AudioHandle | null = null;
  private audioOn = false;
  private windowsBusy = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly session: SessionRef,
    private readonly host: HostTransport,
  ) {
    find<HTMLButtonElement>(root, '[data-open-audio]').hidden = !host.supports('audio');
    find<HTMLElement>(root, '[data-windows-section]').hidden = !host.supports('windows');
    find(root, '[data-audio-toggle]').addEventListener('click', () => this.toggleAudio());
    find<HTMLInputElement>(root, '[data-audio-volume]').addEventListener('input', (event) => {
      const value = Number((event.target as HTMLInputElement).value) / 100;
      this.audio?.setVolume(value);
    });
    find(root, '#morePop').addEventListener('toggle', (event) => {
      if ((event as ToggleEvent).newState === 'open' && host.supports('windows')) {
        void this.refreshWindows();
      }
    });
    find(root, '[data-windows-menu]').addEventListener('click', (event) => {
      const item = (event.target as Element).closest<HTMLElement>('[data-window-target]');
      if (item) void this.selectWindow(item.dataset.windowTarget!);
    });
  }

  /** Tear the audio channel down (session ended / viewer gone). */
  dispose(): void {
    this.audio?.close();
    this.audio = null;
    this.audioOn = false;
  }

  private audioState(text: string): void {
    find(this.root, '[data-audio-state]').textContent = tr(text);
  }

  private toggleAudio(): void {
    const note = find<HTMLElement>(this.root, '[data-audio-note]');
    if (!this.audio) {
      try {
        this.audio = this.host.openAudio(this.session, {
          onError: () => {
            this.audioState('声音不可用');
            note.hidden = false;
          },
        });
      } catch {
        this.audioState('声音不可用');
        note.hidden = false;
        return;
      }
    }
    this.audioOn = !this.audioOn;
    this.audio.setMuted(!this.audioOn);
    if (this.audioOn) {
      const volume = find<HTMLInputElement>(this.root, '[data-audio-volume]').value;
      this.audio.setVolume(Number(volume) / 100);
    }
    this.audioState(this.audioOn ? '已启用' : '已静音');
    find(this.root, '[data-audio-toggle]').textContent = tr(this.audioOn ? '静音' : '启用声音');
    note.hidden = true;
  }

  private async refreshWindows(): Promise<void> {
    if (this.windowsBusy) return;
    this.windowsBusy = true;
    const menu = find(this.root, '[data-windows-menu]');
    menu.innerHTML = `<p class="menu__note">${esc(tr('正在加载窗口'))}</p>`;
    try {
      const [windows, probe] = await Promise.all([
        this.host.listWindows(this.session),
        this.host.probe(this.session),
      ]);
      const activeWindow = probe.target === 'window' ? probe.windowId : undefined;
      const fullscreenActive = probe.target !== 'window';
      const items = [
        `<button type="button" class="menu__item" data-window-target="fullscreen" role="menuitemradio" aria-checked="${fullscreenActive}">${esc(tr('全屏显示'))}${fullscreenActive ? `<span class="menu__hint">${esc(tr('当前'))}</span>` : ''}</button>`,
        ...windows.map(
          (win) =>
            `<button type="button" class="menu__item" data-window-target="${win.id}" role="menuitemradio" aria-checked="${win.id === activeWindow}">${esc(win.title || tr('未命名窗口'))}<span class="menu__hint">${win.width}×${win.height}</span>${win.id === activeWindow ? `<span class="menu__hint">${esc(tr('当前'))}</span>` : ''}</button>`,
        ),
      ];
      menu.innerHTML = windows.length
        ? items.join('')
        : `${items[0]}<p class="menu__note">${esc(tr('没有可选择的窗口'))}</p>`;
    } catch {
      menu.innerHTML = `<p class="menu__note">${esc(tr('窗口列表加载失败'))}</p>`;
    } finally {
      this.windowsBusy = false;
    }
  }

  private async selectWindow(target: string): Promise<void> {
    try {
      await this.host.setCaptureTarget(
        this.session,
        target === 'fullscreen'
          ? { kind: 'fullscreen' }
          : { kind: 'window', windowId: Number(target) },
      );
      const popover = find(this.root, '#morePop');
      if (popover.matches(':popover-open')) popover.hidePopover();
    } catch {
      const menu = find(this.root, '[data-windows-menu]');
      menu.innerHTML = `<p class="menu__note">${esc(tr('切换失败，请检查连接。'))}</p>`;
    }
  }
}
