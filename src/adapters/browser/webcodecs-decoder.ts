// WebCodecs FrameDecoder: H.264 access units -> canvas, via VideoDecoder.
// Backpressure policy: if the decoder queue grows past 4, delta frames are
// dropped (counted) instead of letting latency accumulate; keyframes and the
// pipeline's resync path recover the picture.
import type { FrameDecoder } from '../../ports/frame-decoder.js';

const MAX_DECODE_QUEUE = 4;

export class WebCodecsDecoder implements FrameDecoder {
  private decoder: VideoDecoder | null = null;
  private ctx: CanvasRenderingContext2D;
  private presentListener: ((presentedAtMs: number) => void) | null = null;
  private generation = 0;
  droppedForLatency = 0;
  onError: ((error: DOMException) => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    this.ctx = ctx;
  }

  static supported(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  configure(codec: string, width: number, height: number): void {
    this.generation += 1;
    this.closeDecoder();
    this.canvas.width = width;
    this.canvas.height = height;
    const generation = this.generation;
    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (generation === this.generation) {
          this.ctx.drawImage(frame, 0, 0, width, height);
          this.presentListener?.(performance.now());
        }
        frame.close();
      },
      error: (error) => {
        if (generation === this.generation) this.onError?.(error);
      },
    });
    this.decoder.configure({ codec, optimizeForLatency: true });
  }

  decode(data: Uint8Array, keyframe: boolean, timestampMicros: number): void {
    const decoder = this.decoder;
    if (!decoder || decoder.state !== 'configured') return;
    if (!keyframe && decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      this.droppedForLatency += 1;
      return;
    }
    try {
      decoder.decode(new EncodedVideoChunk({
        type: keyframe ? 'key' : 'delta',
        timestamp: timestampMicros,
        data: data as BufferSource,
      }));
    } catch {
      // A malformed unit must not kill the stream; the next keyframe resyncs.
      this.droppedForLatency += 1;
    }
  }

  reset(): void {
    this.generation += 1;
    this.closeDecoder();
  }

  close(): void {
    this.generation += 1;
    this.closeDecoder();
    this.presentListener = null;
  }

  setPresentListener(listener: ((presentedAtMs: number) => void) | null): void {
    this.presentListener = listener;
  }

  private closeDecoder(): void {
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch { /* already closed */ }
    }
    this.decoder = null;
  }
}
