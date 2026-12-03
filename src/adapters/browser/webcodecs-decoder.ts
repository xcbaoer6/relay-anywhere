import type { FrameDecoder } from '../../ports/frame-decoder.js';

const MAX_DECODE_QUEUE = 4;

export class WebCodecsDecoder implements FrameDecoder {
  private decoder: VideoDecoder | null = null;
  private readonly context: CanvasRenderingContext2D;
  private pending: VideoFrame | null = null;
  private animation = 0;
  private settled: (timestamp: number, presented: boolean) => void = () => {};
  private onError: () => void = () => {};

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas 2D context unavailable');
    this.context = context;
  }

  static supported(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  setListeners(settled: (timestamp: number, presented: boolean) => void, error: () => void): void {
    this.settled = settled;
    this.onError = error;
  }

  configure(codec: string, width: number, height: number): void {
    this.reset();
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.canvas.style.setProperty('--frame-aspect', String(width / height));
    const decoder = new VideoDecoder({
      output: (frame) => {
        if (this.decoder !== decoder) frame.close();
        else this.enqueue(frame);
      },
      error: () => {
        if (this.decoder === decoder) this.onError();
      },
    });
    this.decoder = decoder;
    decoder.configure({ codec, optimizeForLatency: true });
  }

  decode(data: Uint8Array, keyframe: boolean, timestamp: number): boolean {
    const decoder = this.decoder;
    if (decoder?.state !== 'configured' || decoder.decodeQueueSize >= MAX_DECODE_QUEUE)
      return false;
    decoder.decode(new EncodedVideoChunk({ type: keyframe ? 'key' : 'delta', timestamp, data }));
    return true;
  }

  reset(): void {
    if (this.animation) cancelAnimationFrame(this.animation);
    this.animation = 0;
    this.pending?.close();
    this.pending = null;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
  }

  clear(): void {
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  close(): void {
    this.reset();
  }

  private enqueue(frame: VideoFrame): void {
    if (this.pending) {
      const timestamp = this.pending.timestamp;
      this.pending.close();
      this.settled(timestamp, false);
    }
    this.pending = frame;
    if (!this.animation) this.animation = requestAnimationFrame(() => this.present());
  }

  private present(): void {
    this.animation = 0;
    const frame = this.pending;
    this.pending = null;
    if (!frame) return;
    try {
      this.context.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      this.settled(frame.timestamp, true);
    } finally {
      frame.close();
    }
  }
}
