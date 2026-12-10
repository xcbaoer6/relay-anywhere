// Clipboard images in the viewer: the panel half of image sync.
// When the host supports image clipboards, pulling also fetches the
// remote image and pushing sends the staged one. The current engine
// carries text only (see the screen-relay adapter), so the section
// then honestly says sync is unavailable — but the local half still
// works in full: read an image from this device's clipboard,
// preview it, copy it back, or download it. Pure viewer-side value,
// no fake sync.
import { checkClipboardImage, imageMimeType } from '../../core/clipboard/image.js';
import { TransportError } from '../../ports/errors.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import { find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';

export class ViewerClipboardImage {
  private staged: Blob | null = null;
  private previewUrl: string | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly session: SessionRef,
    private readonly host: HostTransport,
  ) {
    find(root, '[data-clip-image-note]').hidden = this.host.supports('clipboard-image');
    find(root, '[data-clip-image-read]').addEventListener('click', () => void this.readLocal());
    find(root, '[data-clip-image-copy]').addEventListener('click', () => void this.copyLocal());
    find(root, '[data-clip-image-download]').addEventListener('click', () => this.download());
  }

  /** Called by the controls when the panel's Pull runs: also fetch
   *  the remote image when the host supports it. */
  async pullRemote(): Promise<void> {
    if (!this.host.supports('clipboard-image') || this.session.scope !== 'full') return;
    try {
      const image = await this.host.readClipboardImage(this.session);
      if (image) this.stage(image);
    } catch {
      // The text pull reports its own failures; image stays silent.
    }
  }

  /** Called by the controls when the panel's Push runs while an
   *  image is staged: send it when the host supports it. */
  async pushRemote(): Promise<void> {
    if (!this.staged || !this.host.supports('clipboard-image')) return;
    try {
      await this.host.writeClipboardImage(this.session, this.staged);
    } catch (error) {
      if (error instanceof TransportError && error.kind === 'unsupported') return;
      throw error;
    }
  }

  clear(): void {
    this.stage(null);
  }

  private feedback(message: string): void {
    find(this.root, '[data-clip-image-feedback]').textContent = message;
  }

  private stage(image: Blob | null): void {
    if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
    this.previewUrl = null;
    this.staged = image;
    const preview = find<HTMLImageElement>(this.root, '[data-clip-image-preview]');
    preview.hidden = !image;
    if (image) {
      this.previewUrl = URL.createObjectURL(image);
      preview.src = this.previewUrl;
    } else {
      preview.removeAttribute('src');
    }
    find(this.root, '[data-clip-image-copy]').hidden = !image;
    find(this.root, '[data-clip-image-download]').hidden = !image;
  }

  private async readLocal(): Promise<void> {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((candidate) => candidate.startsWith('image/'));
        if (!type) continue;
        const blob = await item.getType(type);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const checked = checkClipboardImage(bytes);
        if ('error' in checked) {
          this.feedback(tr(checked.error === 'too-large' ? '图片超过大小上限' : '本机剪贴板里没有图片'));
          return;
        }
        this.stage(new Blob([bytes], { type: imageMimeType(checked.kind) }));
        this.feedback('');
        return;
      }
      this.feedback(tr('本机剪贴板里没有图片'));
    } catch {
      this.feedback(tr('读取图片失败'));
    }
  }

  private async copyLocal(): Promise<void> {
    if (!this.staged) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ [this.staged.type]: this.staged })]);
      this.feedback(tr('图片已复制到本机剪贴板'));
    } catch {
      this.feedback(tr('复制失败，请检查浏览器的剪贴板权限。'));
    }
  }

  private download(): void {
    if (!this.staged || !this.previewUrl) return;
    const anchor = document.createElement('a');
    anchor.href = this.previewUrl;
    anchor.download = 'clipboard-image';
    anchor.click();
  }
}
