// Frame pipeline: the path a frame travels from wire message to decoder.
// Responsibilities: generation tracking, decoder (re)configuration from the
// keyframe's SPS, dropping deltas that arrive before a keyframe, ACK
// accounting (delegated to the transport callback), and counters.
// Ordering/flow-control policy: frames are ACKed in arrival order; the
// engine's own window bounds in-flight frames, so receipt-ACK is correct.
import type { FrameMessage, CursorMessage } from '../protocol/nsl1.js';
import { codecStringFromKeyframe } from '../protocol/h264.js';
import type { FrameDecoder } from '../../ports/frame-decoder.js';

export interface PipelineStats {
  received: number;
  decoded: number;
  presented: number;
  droppedNoKeyframe: number;
  droppedStaleGeneration: number;
  generationChanges: number;
  lastFrameAtMs: number;
  width: number;
  height: number;
}

export class FramePipeline {
  private generation = 0;
  private configured = false;
  private width = 0;
  private height = 0;
  readonly stats: PipelineStats = {
    received: 0, decoded: 0, presented: 0, droppedNoKeyframe: 0,
    droppedStaleGeneration: 0, generationChanges: 0, lastFrameAtMs: 0, width: 0, height: 0,
  };

  constructor(
    private readonly decoder: FrameDecoder,
    private readonly now: () => number = () => performance.now(),
  ) {
    decoder.setPresentListener(() => { this.stats.presented += 1; });
  }

  /** Handle one frame message. Returns true when an ACK should be sent for it. */
  handleFrame(frame: FrameMessage): boolean {
    this.stats.received += 1;
    this.stats.lastFrameAtMs = this.now();
    if (frame.generation < this.generation) {
      this.stats.droppedStaleGeneration += 1;
      return true; // still ACK: keeps the engine's window moving
    }
    if (frame.generation !== this.generation) {
      this.generation = frame.generation;
      this.configured = false;
      this.stats.generationChanges += 1;
      this.decoder.reset();
    }
    if (frame.width !== this.width || frame.height !== this.height) {
      this.width = frame.width;
      this.height = frame.height;
      this.stats.width = frame.width;
      this.stats.height = frame.height;
      this.configured = false; // resolution change: reconfigure on next keyframe
    }
    if (!this.configured) {
      if (!frame.keyframe) {
        this.stats.droppedNoKeyframe += 1;
        return true;
      }
      this.decoder.configure(codecStringFromKeyframe(frame.data), frame.width, frame.height);
      this.configured = true;
    }
    this.decoder.decode(frame.data, frame.keyframe, frame.timestamp);
    this.stats.decoded += 1;
    return true;
  }

  handleCursor(cursor: CursorMessage, apply: (cursor: CursorMessage) => void): void {
    if (cursor.generation === this.generation || this.generation === 0) apply(cursor);
  }

  /** Current stream generation (0 before the first frame). */
  get currentGeneration(): number {
    return this.generation;
  }

  close(): void {
    this.decoder.setPresentListener(null);
    this.decoder.close();
  }
}
