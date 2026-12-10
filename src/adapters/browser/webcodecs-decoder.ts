import type { FrameDecoder } from '../../ports/frame-decoder.js';

/** Steady-state queue cap. This must clear the deepest decoder
 *  pipeline in the wild (WebKit holds roughly a dozen chunks in
 *  flight during normal flow): a cap below the pipeline depth
 *  refuses frames the decoder would happily take, breaks the
 *  delta chain, and forces a keyframe restart cycle that presents
 *  as one jump every second or two — far worse than the latency
 *  the cap was meant to bound. When the decoder keeps up, the
 *  queue stays near-empty whatever the cap; the cap only bites a
 *  decoder that is truly behind, and 16 still bounds that. */
const MAX_DECODE_QUEUE = 16;
/** Cap before the decoder has caught up. WebKit's VideoDecoder buffers
 *  roughly a dozen chunks (~1 s) before its first output; a tight cap
 *  starves it — the queue fills, deltas drop, the requested keyframe
 *  cannot enter either, and the pipeline resets a decoder that was
 *  never broken, forever (iOS/Safari never presents a frame). So the
 *  cap stays generous until the queue is first seen drained, which on
 *  Chrome happens immediately and on WebKit once it starts flowing. */
const MAX_DECODE_QUEUE_WARMUP = 24;

export class WebCodecsDecoder implements FrameDecoder {
  private decoder: VideoDecoder | null = null;
  private readonly context: CanvasRenderingContext2D;
  private pending: VideoFrame | null = null;
  private animation = 0;
  private settled: (timestamp: number, presented: boolean) => void = () => {};
  private onError: () => void = () => {};
  /** True once output has started and the queue has been seen drained
   *  below the steady-state cap; until then the warmup cap applies. */
  private caughtUp = false;
  private outputSeen = false;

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
    if (decoder?.state !== 'configured') return false;
    if (!this.caughtUp && this.outputSeen && decoder.decodeQueueSize < MAX_DECODE_QUEUE)
      this.caughtUp = true;
    const cap = this.caughtUp ? MAX_DECODE_QUEUE : MAX_DECODE_QUEUE_WARMUP;
    if (decoder.decodeQueueSize >= cap) return false;
    decoder.decode(new EncodedVideoChunk({ type: keyframe ? 'key' : 'delta', timestamp, data }));
    return true;
  }

  reset(): void {
    this.caughtUp = false;
    this.outputSeen = false;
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
    this.outputSeen = true;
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
