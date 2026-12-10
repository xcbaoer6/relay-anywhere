import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { CursorMessage, FrameMessage } from '../protocol/nsl1.js';
import { detectCodecFromKeyframe, type FrameCodecKind } from './codec.js';

interface PendingFrame {
  generation: number;
  sequence: number;
  receivedAt: number;
  done: boolean;
  /** Dropped without decoding: its ack carries no wait, so it
   *  cannot dilute the engine's decoder-pressure signal. */
  dropped: boolean;
}

/** Shortest gap between keyframe requests. A request can be lost
 *  (stream still opening, socket hiccup), so dropped frames re-ask —
 *  but at most this often, never per frame. */
const KEYFRAME_REQUEST_INTERVAL_MS = 1000;

export class FramePipeline {
  private generation = 0;
  private configured = false;
  /** Decode queue overflowed: delta frames are dropped until the
   *  requested keyframe lands. The decoder itself is left alone —
   *  queued frames keep presenting, unlike a full state discard. */
  private awaitingKeyframe = false;
  private lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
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
      waitMicros: number | undefined,
    ) => void,
    private readonly onPresent: () => void,
    private readonly onKeyframeNeeded: () => void,
  ) {
    decoder.setListeners(
      (timestamp, presented) => {
        if (this.settle(timestamp) && presented) {
          this.stats.presented += 1;
          this.onPresent();
        }
      },
      () => {
        // A real decode error poisons the reference chain: discard
        // everything and start over from a fresh keyframe.
        this.discardDecoderState();
        this.requestKeyframe();
      },
    );
  }

  handleFrame(frame: FrameMessage): void {
    if (frame.generation < this.generation) {
      // Stale generation, never decoded: ack without a wait.
      this.acknowledge(frame.generation, frame.sequence, undefined);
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
      dropped: false,
    });
    if (!frame.keyframe && (this.awaitingKeyframe || !this.configured)) {
      // Dropped frames still settle so their acks go out in order,
      // but without a wait: they never decoded, and a near-zero
      // wait would read as decoder headroom at the engine.
      this.settle(timestamp, true);
      this.requestKeyframe();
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
      if (this.decoder.decode(frame.data, frame.keyframe, timestamp)) {
        if (frame.keyframe) this.awaitingKeyframe = false;
      } else if (frame.keyframe && this.awaitingKeyframe) {
        // The keyframe we asked for still could not enter the queue:
        // by now it should have drained, so the decoder is stuck or
        // dead rather than busy. Discard and reconfigure from the
        // next keyframe.
        this.discardDecoderState();
        this.requestKeyframe();
      } else {
        // Queue full. Keep the decoder and its queued frames; drop
        // deltas until a fresh keyframe re-anchors the chain.
        this.awaitingKeyframe = true;
        this.settle(timestamp, true);
        this.requestKeyframe();
      }
    } catch {
      this.discardDecoderState();
      this.requestKeyframe();
    }
  }

  handleCursor(cursor: CursorMessage, apply: (cursor: CursorMessage) => void): void {
    if (cursor.generation === this.generation || this.generation === 0) apply(cursor);
  }

  reset(): void {
    this.pending.clear();
    this.generation = 0;
    this.configured = false;
    this.awaitingKeyframe = false;
    this.lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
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
    this.awaitingKeyframe = false;
    this.decoder.reset();
    for (const frame of this.pending.values()) {
      if (!frame.done) frame.dropped = true;
      frame.done = true;
    }
    this.flushAcks();
  }

  private requestKeyframe(): void {
    const now = performance.now();
    if (now - this.lastKeyframeRequestAt < KEYFRAME_REQUEST_INTERVAL_MS) return;
    this.lastKeyframeRequestAt = now;
    this.onKeyframeNeeded();
  }

  private settle(timestamp: number, dropped = false): boolean {
    const frame = this.pending.get(timestamp);
    if (!frame) return false;
    frame.done = true;
    if (dropped) frame.dropped = true;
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
        frame.dropped ? undefined : (performance.now() - frame.receivedAt) * 1000,
      );
    }
  }
}
