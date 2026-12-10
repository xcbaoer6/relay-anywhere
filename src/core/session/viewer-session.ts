import { FramePipeline } from '../frames/frame-pipeline.js';
import type { CursorMessage, CursorPositionMessage } from '../protocol/nsl1.js';
import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { HostTransport, SessionRef, StreamHandle } from '../../ports/host-transport.js';
import { backoffDelayMs } from './reconnect.js';
import {
  initialState,
  transition,
  type MachineState,
  type SessionEvent,
} from './session-machine.js';

interface ViewerSessionEvents {
  changed(state: MachineState): void;
  releaseInput(): void;
  resetInput(): void;
  cursor(cursor: CursorMessage | null): void;
  /** Remote pointer position, or null when the stream goes away and
   *  any drawn overlay must come down with it. */
  cursorPosition(position: CursorPositionMessage | null): void;
  clipboard(): void;
}

const PRESENT_TIMEOUT = 10_000;

export class ViewerSession {
  private state = initialState;
  private activeStream: StreamHandle | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private videoDeadline: ReturnType<typeof setTimeout> | undefined;
  private readonly pipeline: FramePipeline;

  constructor(
    private readonly host: HostTransport,
    private readonly session: SessionRef,
    decoder: FrameDecoder,
    private readonly events: ViewerSessionEvents,
  ) {
    this.pipeline = new FramePipeline(
      decoder,
      (generation, sequence, wait) => {
        this.activeStream?.sendAck(generation, sequence, wait);
      },
      () => {
        clearTimeout(this.videoDeadline);
        this.videoDeadline = undefined;
        if (this.state.status === 'connecting') this.dispatch({ type: 'ready' });
      },
      () => {
        this.activeStream?.sendKeyframeRequest();
      },
    );
  }

  get snapshot() {
    return this.state;
  }
  get stream() {
    return this.activeStream;
  }
  get stats() {
    return this.pipeline.stats;
  }

  dispatch(event: SessionEvent): void {
    if (event.type === 'take' && this.session.scope === 'watch') return;
    const { state, effects } = transition(this.state, event);
    if (state === this.state && effects.length === 0) return;
    if (effects.includes('releaseInput')) this.events.releaseInput();
    this.state = state;
    for (const effect of effects) {
      switch (effect) {
        case 'resetInput':
          this.events.resetInput();
          break;
        case 'closeSocket':
          this.closeStream();
          break;
        case 'openSocket':
          this.openStream();
          break;
        case 'cancelRetry':
          clearTimeout(this.retry);
          break;
        case 'scheduleRetry':
          this.retry = setTimeout(
            () => this.dispatch({ type: 'retryFired' }),
            backoffDelayMs(state.attempt),
          );
          break;
      }
    }
    if (state.status === 'grantEnded' || state.status === 'closed') this.pipeline.clear();
    this.events.changed(state);
  }

  dispose(): void {
    clearTimeout(this.retry);
    this.closeStream();
    this.pipeline.close();
  }

  private openStream(): void {
    this.closeStream();
    const stream = this.host.openStream(this.session, this.state.mode, {
      onFrame: (frame) => {
        if (this.activeStream !== stream) return;
        if (this.videoDeadline === undefined) this.armVideoDeadline();
        this.pipeline.handleFrame(frame);
      },
      onCursor: (cursor) => {
        if (this.activeStream === stream) this.pipeline.handleCursor(cursor, this.events.cursor);
      },
      onCursorPosition: (position) => {
        if (this.activeStream === stream) this.events.cursorPosition(position);
      },
      onClipboardNotice: () => {
        if (this.activeStream === stream) this.events.clipboard();
      },
      onClose: (error) => {
        if (this.activeStream === stream)
          this.dispatch({ type: 'connectionLost', reason: error.kind });
      },
    });
    this.activeStream = stream;
    this.armVideoDeadline();
  }

  private armVideoDeadline(): void {
    clearTimeout(this.videoDeadline);
    this.videoDeadline = setTimeout(() => {
      this.dispatch({ type: 'connectionLost', reason: 'timeout' });
    }, PRESENT_TIMEOUT);
  }

  private closeStream(): void {
    clearTimeout(this.videoDeadline);
    this.videoDeadline = undefined;
    const stream = this.activeStream;
    this.activeStream = null;
    stream?.close();
    this.pipeline.reset();
    this.events.cursor(null);
    this.events.cursorPosition(null);
  }
}
