// File transfer queue: files dropped on the viewer are sent one at
// a time, in drop order, each in fixed-size chunks through the
// FileTransfer port. One file's failure never blocks the rest of
// the queue; cancelling is per file. Pure orchestration — the port
// does the I/O, this class owns order, progress and state.
import type { FileSource, FileTransfer } from '../../ports/file-transfer.js';
import type { SessionRef } from '../../ports/host-transport.js';

export const FILE_CHUNK_BYTES = 64 * 1024;

export type QueuedFileState = 'queued' | 'sending' | 'done' | 'failed' | 'cancelled';

export interface QueuedFile {
  id: string;
  source: FileSource;
  state: QueuedFileState;
  sentBytes: number;
  /** TransportErrorKind or 'aborted' when failed/cancelled. */
  error?: string;
}

export class FileTransferQueue {
  private readonly items: QueuedFile[] = [];
  private readonly controllers = new Map<string, AbortController>();
  private running = false;
  private sequence = 0;

  constructor(
    private readonly transfer: FileTransfer,
    private readonly session: SessionRef,
    private readonly onChange: (items: readonly QueuedFile[]) => void,
  ) {}

  get snapshot(): readonly QueuedFile[] {
    return this.items;
  }

  enqueue(source: FileSource): QueuedFile {
    const item: QueuedFile = {
      id: `f${++this.sequence}`,
      source,
      state: 'queued',
      sentBytes: 0,
    };
    this.items.push(item);
    this.emit();
    void this.pump();
    return item;
  }

  cancel(id: string): void {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;
    if (item.state === 'queued') {
      item.state = 'cancelled';
      this.emit();
    } else if (item.state === 'sending') {
      this.controllers.get(id)?.abort();
    }
  }

  /** Drop finished entries (done/failed/cancelled) from the list. */
  clearFinished(): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const state = this.items[i]!.state;
      if (state === 'done' || state === 'failed' || state === 'cancelled') {
        this.items.splice(i, 1);
      }
    }
    this.emit();
  }

  private emit(): void {
    this.onChange(this.items);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.items.find((item) => item.state === 'queued');
        if (!next) return;
        await this.send(next);
      }
    } finally {
      this.running = false;
    }
  }

  private async send(item: QueuedFile): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(item.id, controller);
    item.state = 'sending';
    this.emit();
    try {
      await this.transfer.sendFile(
        this.session,
        item.source,
        (sentBytes) => {
          item.sentBytes = sentBytes;
          this.emit();
        },
        controller.signal,
      );
      item.state = 'done';
      item.sentBytes = item.source.size;
    } catch (error) {
      if (controller.signal.aborted) {
        item.state = 'cancelled';
      } else {
        item.state = 'failed';
        item.error =
          error && typeof error === 'object' && 'kind' in error
            ? String((error as { kind: unknown }).kind)
            : 'unknown';
      }
    } finally {
      this.controllers.delete(item.id);
      this.emit();
    }
  }
}
