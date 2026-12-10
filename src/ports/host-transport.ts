// The host capability surface. core and UI depend only on this interface;
// each controlled-host kind (screen-relay today, others later) ships an
// adapter implementing it. See ARCHITECTURE.md for the capability matrix.
import type {
  FrameMessage,
  CursorMessage,
  CursorPositionMessage,
} from '../core/protocol/nsl1.js';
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
  /** Engine identity when the host says which engine it is
   *  ('relay-engine' for the self-built engine; undefined for the
   *  upstream engine, which does not name itself). */
  engine?: string;
  /** Codec the engine is currently streaming, when it reports one. */
  codec?: string;
  /** Codecs the engine can switch to on negotiation. */
  codecs?: string[];
  /** The engine's remote-audio channel is live. */
  audio?: boolean;
  /** The engine accepts file transfers. */
  files?: boolean;
  /** Largest single file the engine's file channel accepts. */
  filesMaxBytes?: number;
  /** The engine's clipboard carries images as well as text. */
  clipboardImage?: boolean;
  /** Capture target currently in force ('fullscreen' | 'window' | …). */
  target?: string;
  /** Window id when the current target is a single window. */
  windowId?: number;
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
  /** Remote pointer moved (agent or another controller). Only engines
   *  with the cursor-position extension ever emit this. */
  onCursorPosition(position: CursorPositionMessage): void;
  onClipboardNotice(): void;
  onClose(error: TransportError): void;
}

export interface StreamHandle {
  /** Acknowledge a frame. `waitMicros` is the receive-to-present
   *  wait for frames that actually decoded; dropped frames omit it,
   *  so the engine never mistakes a drop for decoder headroom. */
  sendAck(generation: number, sequence: number, waitMicros?: number): void;
  /** Ask the engine for a fresh keyframe. Adapters for engines without
   *  the keyframe-request extension drop this silently. */
  sendKeyframeRequest(): void;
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

export type HostFeature =
  | 'grants'
  | 'clipboard'
  | 'clipboard-image'
  | 'files'
  | 'metrics'
  | 'audio'
  | 'windows';

export interface AudioEvents {
  onError(error: TransportError): void;
}

/** A live remote-audio playback. Starts muted in effect: nothing
 *  plays until the UI un-mutes it (the viewer opens the channel
 *  only on the user's explicit action). Volume is 0..1. */
export interface AudioHandle {
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
  close(): void;
}

/** One top-level window on the host, as the window list reports it. */
export interface HostWindow {
  id: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the capture should be pointed at. */
export type CaptureTargetSelection =
  | { kind: 'fullscreen' }
  | { kind: 'window'; windowId: number };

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
  /** Open the host's remote-audio channel for playback. Only
   *  callable when supports('audio') is true. */
  openAudio(session: SessionRef, events: AudioEvents): AudioHandle;
  /** List the host's top-level windows. Only callable when
   *  supports('windows') is true. */
  listWindows(session: SessionRef): Promise<HostWindow[]>;
  /** Point the capture at the whole screen or one window. Only
   *  callable when supports('windows') is true. The engine applies
   *  the switch asynchronously; probe() reports the target actually
   *  in force. */
  setCaptureTarget(session: SessionRef, target: CaptureTargetSelection): Promise<void>;
  supports(feature: HostFeature): boolean;
}
