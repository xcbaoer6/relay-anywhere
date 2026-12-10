// Viewer-side file transfer: drag files onto the picture and they
// are queued to the remote desktop. This component owns the drop
// overlay, the queue panel and the DOM File → FileSource glue; the
// queue itself is core, the channel is the FileTransfer port. When
// the host has no file channel, dropping still answers honestly
// (a notice in the panel) instead of pretending to send.
import { FileTransferQueue } from '../../core/files/transfer-queue.js';
import type { FileSource } from '../../ports/file-transfer.js';
import type { FileTransfer } from '../../ports/file-transfer.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import { esc, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';

class DomFileSource implements FileSource {
  constructor(private readonly file: File) {}
  get name(): string {
    return this.file.name;
  }
  get size(): number {
    return this.file.size;
  }
  get type(): string {
    return this.file.type;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    return new Uint8Array(await this.file.slice(offset, offset + length).arrayBuffer());
  }
}

const STATE_LABELS = {
  queued: '排队中',
  sending: '发送中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
} as const;

export class ViewerFiles {
  private readonly queue: FileTransferQueue;
  private dragDepth = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly stageEl: HTMLElement,
    session: SessionRef,
    private readonly host: HostTransport,
    transfer: FileTransfer,
    private readonly canSend: () => boolean,
  ) {
    this.queue = new FileTransferQueue(transfer, session, () => this.renderQueue());
    this.bind();
  }

  private get supported(): boolean {
    return this.host.supports('files');
  }

  private bind(): void {
    const stage = this.stageEl;
    stage.addEventListener('dragenter', (event) => {
      if (!this.hasFiles(event)) return;
      event.preventDefault();
      this.dragDepth += 1;
      this.showDropZone(true);
    });
    stage.addEventListener('dragover', (event) => {
      if (this.hasFiles(event)) event.preventDefault();
    });
    stage.addEventListener('dragleave', () => {
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.showDropZone(false);
    });
    stage.addEventListener('drop', (event) => {
      if (!this.hasFiles(event)) return;
      event.preventDefault();
      this.dragDepth = 0;
      this.showDropZone(false);
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length) this.accept(files);
    });
    find(this.root, '[data-files-clear]').addEventListener('click', () => {
      this.queue.clearFinished();
    });
    find(this.root, '[data-files-close]').addEventListener('click', () => {
      find(this.root, '[data-files-panel]').hidden = true;
    });
    find(this.root, '[data-files-list]').addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLElement>('[data-file-cancel]');
      if (button) this.queue.cancel(button.dataset.fileCancel!);
    });
  }

  private hasFiles(event: DragEvent): boolean {
    return [...(event.dataTransfer?.types ?? [])].includes('Files');
  }

  private showDropZone(show: boolean): void {
    find(this.root, '[data-drop-zone]').hidden = !show;
    find(this.root, '[data-drop-label]').textContent = tr(
      this.supported ? '松开，把文件发到远程桌面' : '当前引擎不支持文件传输通道',
    );
  }

  private accept(files: File[]): void {
    find(this.root, '[data-files-panel]').hidden = false;
    if (!this.supported || !this.canSend()) {
      // Nothing can be sent: say so in the panel instead of queueing
      // files that would fail one by one.
      const list = find(this.root, '[data-files-list]');
      list.innerHTML = `<li class="files-panel__note">${esc(
        tr(this.supported ? '接管后才能推送' : '当前引擎不支持文件传输通道'),
      )}</li>`;
      return;
    }
    for (const file of files) this.queue.enqueue(new DomFileSource(file));
  }

  private renderQueue(): void {
    const items = this.queue.snapshot;
    find(this.root, '[data-files-panel]').hidden = items.length === 0;
    find(this.root, '[data-files-list]').innerHTML = items
      .map((item) => {
        const percent =
          item.source.size > 0 ? Math.floor((item.sentBytes / item.source.size) * 100) : 100;
        const cancellable = item.state === 'queued' || item.state === 'sending';
        return `<li class="file-row">
          <span class="file-row__name">${esc(item.source.name)}</span>
          <span class="file-row__state num">${esc(tr(STATE_LABELS[item.state]))} ${item.state === 'sending' || item.state === 'done' ? `${percent}%` : ''}</span>
          ${cancellable ? `<button type="button" class="ibtn ibtn--xs" data-file-cancel="${esc(item.id)}" aria-label="${esc(tr('取消'))}"><svg class="i"><use href="#i-x"/></svg></button>` : ''}
          <span class="file-row__bar"><i style="width:${percent}%"></i></span>
        </li>`;
      })
      .join('');
  }
}
