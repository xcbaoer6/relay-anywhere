import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { CursorMessage, FrameMessage } from '../protocol/nsl1.js';
import { detectCodecFromKeyframe, type FrameCodecKind } from './codec.js';

interface PendingFrame {
  generation: number;
  sequence: number;
  receivedAt: number;
  done: boolean;
}

export class FramePipeline {
  private generation = 0;
  private configured = false;
  private width = 0;
  private height = 0;
  private timestamp = 0;
  private readonly pending = new Map<number, PendingFrame>();

  readonly stats: {
    presented: number;
    width: number;
    height: number;
    /** Codec of the live stream once the first keyframe identified it. */
    codecKind: FrameCodecKind | null;
    codecString: string | null;
  } = { presented: 0, width: 0, height: 0, codecKind: null, codecString: null };

  constructor(
    private readonly decoder: FrameDecoder,
    private readonly acknowledge: (
      generation: number,
      sequence: number,
      waitMicros: number,
    ) => void,
    private readonly onPresent: () => void,
  ) {
    decoder.setListeners(
      (timestamp, presented) => {
        if (this.settle(timestamp) && presented) {
          this.stats.presented += 1;
          this.onPresent();
        }
      },
      () => this.discardDecoderState(),
    );
  }

  handleFrame(frame: FrameMessage): void {
    if (frame.generation < this.generation) {
      this.acknowledge(frame.generation, frame.sequence, 0);
      return;
    }
    if (
      frame.generation !== this.generation ||
      frame.width !== this.width ||
      frame.height !== this.height
    ) {
      this.discardDecoderState();
      this.generation = frame.generation;
      this.width = frame.width;
      this.height = frame.height;
      this.stats.width = frame.width;
      this.stats.height = frame.height;
    }
    const timestamp = ++this.timestamp;
    this.pending.set(timestamp, {
      generation: frame.generation,
      sequence: frame.sequence,
      receivedAt: performance.now(),
      done: false,
    });
    if (!this.configured && !frame.keyframe) {
      this.settle(timestamp);
      return;
    }
    try {
      if (!this.configured) {
        const detected = detectCodecFromKeyframe(frame.data);
        if (!detected) throw new Error('Keyframe carries no recognisable codec');
        this.decoder.configure(detected.codec, frame.width, frame.height);
        this.stats.codecKind = detected.kind;
        this.stats.codecString = detected.codec;
        this.configured = true;
      }
      if (!this.decoder.decode(frame.data, frame.keyframe, timestamp)) this.discardDecoderState();
    } catch {
      this.discardDecoderState();
    }
  }

  handleCursor(cursor: CursorMessage, apply: (cursor: CursorMessage) => void): void {
    if (cursor.generation === this.generation || this.generation === 0) apply(cursor);
  }

  reset(): void {
    this.pending.clear();
    this.generation = 0;
    this.configured = false;
    this.decoder.reset();
  }

  clear(): void {
    this.decoder.clear();
  }

  close(): void {
    this.pending.clear();
    this.decoder.close();
  }

  private discardDecoderState(): void {
    this.configured = false;
    this.decoder.reset();
    for (const frame of this.pending.values()) frame.done = true;
    this.flushAcks();
  }

  private settle(timestamp: number): boolean {
    const frame = this.pending.get(timestamp);
    if (!frame) return false;
    frame.done = true;
    this.flushAcks();
    return true;
  }

  private flushAcks(): void {
    for (const [timestamp, frame] of this.pending) {
      if (!frame.done) break;
      this.pending.delete(timestamp);
      this.acknowledge(
        frame.generation,
        frame.sequence,
        (performance.now() - frame.receivedAt) * 1000,
      );
    }
  }
}
