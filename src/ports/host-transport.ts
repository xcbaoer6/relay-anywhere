// The host capability surface. core and UI depend only on this interface;
// each controlled-host kind (screen-relay today, others later) ships an
// adapter implementing it. See ARCHITECTURE.md for the capability matrix.
import type { FrameMessage, CursorMessage } from '../core/protocol/nsl1.js';
import type { InputEvent } from '../core/protocol/input-records.js';
import type { TransportError } from './errors.js';

/** A stored session: engine endpoint plus the scope its credential carries. */
export interface SessionRef {
  id: string;
  /** '' means same origin (deployment form A); absolute URL for form B. */
  engineUrl: string;
  scope: 'full' | 'watch' | 'control';
}

/** The controlled host's operating system family, as reported by the
 * host itself. 'unknown' when the host does not say (or cannot be
 * asked); consumers fall back to the default behaviour for it. */
export type HostPlatform = 'linux' | 'windows' | 'macos' | 'unknown';

export interface SessionProbe {
  reachable: boolean;
  latencyMs?: number;
  width?: number;
  height?: number;
  platform?: HostPlatform;
  /** Structured reason when unreachable (TransportErrorKind). */
  reason?: string;
}

export interface SnapshotRef {
  url: string;
  width: number;
  height: number;
  takenAt: number;
}

/** Viewing never requests input ownership. Claim is an explicit takeover. */
export type StreamMode = 'view' | 'claim';

export interface StreamEvents {
  onFrame(frame: FrameMessage): void;
  onCursor(cursor: CursorMessage): void;
  onClipboardNotice(): void;
  onClose(error: TransportError): void;
}

export interface StreamHandle {
  sendAck(generation: number, sequence: number, waitMicros: number): void;
  /** Concatenated 16-byte records; the adapter emits one NSL1 input
   *  message per record (the engine's stream input shape). */
  sendInputBatch(batch: Uint8Array): void;
  close(): void;
}

export interface ControlHandle {
  readonly width: number;
  readonly height: number;
  /** Resolves when the engine acknowledges the event (status 0). */
  sendInput(event: InputEvent): Promise<void>;
  close(): void;
}

export type HostFeature = 'grants' | 'clipboard' | 'clipboard-image' | 'files' | 'metrics';

export interface HostTransport {
  probe(session: SessionRef): Promise<SessionProbe>;
  getSnapshot(session: SessionRef): Promise<SnapshotRef>;
  openStream(session: SessionRef, mode: StreamMode, events: StreamEvents): StreamHandle;
  /** Batched input over HTTP (records = concatenated 16-byte records). */
  sendInput(session: SessionRef, records: Uint8Array): Promise<void>;
  connectControl(session: SessionRef): Promise<ControlHandle>;
  readClipboard(session: SessionRef): Promise<string>;
  writeClipboard(session: SessionRef, text: string): Promise<void>;
  /** The host clipboard's image, or null when it holds none. Only
   *  callable when supports('clipboard-image') is true. */
  readClipboardImage(session: SessionRef): Promise<Blob | null>;
  /** Replace the host clipboard's content with an image. Only
   *  callable when supports('clipboard-image') is true. */
  writeClipboardImage(session: SessionRef, image: Blob): Promise<void>;
  supports(feature: HostFeature): boolean;
}
