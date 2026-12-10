// NSL1 wire codec: 20-byte header + typed payloads.
// Byte layout mirrors the upstream protocol definition (see PROTOCOL.md):
//   0  u32 magic "NSL1" | 4 u8 version | 5 u8 type | 6 u16 flags
//   8  u32 generation   | 12 u32 sequence | 16 u32 payload length
// Pure functions only: no I/O, no globals mutated.

export const MAGIC = 1314081841; // "NSL1"
export const VERSION = 1;
export const HEADER_SIZE = 20;
export const MAX_PAYLOAD = 8388608 + 12;

export const MessageType = {
  Frame: 1,
  Ack: 2,
  Input: 3,
  ControlReady: 4,
  InputResponse: 5,
  Cursor: 6,
  Clipboard: 7,
  /** Client -> server: ask the engine for a fresh keyframe. Empty payload. */
  KeyframeRequest: 8,
  /** Server -> client: remote pointer position, 4-byte payload. Only
   *  sent to streams that opted in with cursor=1 on the stream URL. */
  CursorPosition: 9,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodecError';
  }
}

function checkInt(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CodecError(`Invalid ${name}: ${value}`);
  }
  return value;
}

export function encodeHeader(
  type: MessageType,
  generation: number,
  sequence: number,
  payloadLength: number,
): Uint8Array<ArrayBuffer> {
  checkInt(type, 1, 9, 'message type');
  checkInt(generation, 1, 4294967295, 'generation');
  checkInt(sequence, 0, 4294967295, 'sequence');
  checkInt(payloadLength, 0, MAX_PAYLOAD, 'payload length');
  const bytes = new Uint8Array(HEADER_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC);
  view.setUint8(4, VERSION);
  view.setUint8(5, type);
  view.setUint32(8, generation);
  view.setUint32(12, sequence);
  view.setUint32(16, payloadLength);
  return bytes;
}

export function encodeMessage(
  type: MessageType,
  generation: number,
  sequence: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const head = encodeHeader(type, generation, sequence, payload.byteLength);
  const out = new Uint8Array(HEADER_SIZE + payload.byteLength);
  out.set(head, 0);
  out.set(payload, HEADER_SIZE);
  return out;
}

/** ACK for a received frame. With viewerWaitMicros, carries the 4-byte wait field. */
export function encodeAck(
  generation: number,
  sequence: number,
  viewerWaitMicros?: number,
): Uint8Array<ArrayBuffer> {
  if (viewerWaitMicros === undefined) return encodeHeader(MessageType.Ack, generation, sequence, 0);
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(
    0,
    Math.min(4294967295, Math.max(0, Math.round(viewerWaitMicros))),
  );
  return encodeMessage(MessageType.Ack, generation, sequence, payload);
}

/** Ask the engine for a fresh keyframe on this stream (empty payload). */
export function encodeKeyframeRequest(generation: number): Uint8Array<ArrayBuffer> {
  return encodeHeader(MessageType.KeyframeRequest, generation, 0, 0);
}

export interface FrameMessage {
  type: 'frame';
  generation: number;
  sequence: number;
  keyframe: boolean;
  width: number;
  height: number;
  /** Engine timestamp, microseconds. */
  timestamp: number;
  /** H.264 Annex B access unit (payload after the 12-byte frame header). */
  data: Uint8Array;
}
export interface CursorMessage {
  type: 'cursor';
  generation: number;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}
export interface ControlReadyMessage {
  type: 'controlReady';
  generation: number;
  width: number;
  height: number;
}
export interface InputResponseMessage {
  type: 'inputResponse';
  generation: number;
  sequence: number;
  /** 0 = applied, 1 = invalid input, 2 = unsupported input. */
  status: 0 | 1 | 2;
}
export interface ClipboardNoticeMessage {
  type: 'clipboard';
  generation: number;
}
export interface CursorPositionMessage {
  type: 'cursorPosition';
  generation: number;
  /** Normalized pointer position, 0..1 across the frame. */
  x: number;
  y: number;
}
export type ServerMessage =
  | FrameMessage
  | CursorMessage
  | ControlReadyMessage
  | InputResponseMessage
  | ClipboardNoticeMessage
  | CursorPositionMessage;

/** Validate and decode one server->client message. Throws CodecError on anything malformed. */
export function parseMessage(input: Uint8Array<ArrayBuffer>): ServerMessage {
  const data = input;
  if (data.byteLength < HEADER_SIZE || data.byteLength > HEADER_SIZE + MAX_PAYLOAD) {
    throw new CodecError('Invalid message length');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const type = view.getUint8(5) as MessageType;
  const flags = view.getUint16(6);
  const generation = view.getUint32(8);
  const sequence = view.getUint32(12);
  const size = view.getUint32(16);
  if (
    view.getUint32(0) !== MAGIC ||
    view.getUint8(4) !== VERSION ||
    type < 1 ||
    type > 9 ||
    flags > (type === MessageType.Frame ? 1 : 0) ||
    generation === 0 ||
    size !== data.byteLength - HEADER_SIZE
  ) {
    throw new CodecError('Invalid message envelope');
  }
  const payload = new DataView(data.buffer, data.byteOffset + HEADER_SIZE, size);
  switch (type) {
    case MessageType.Frame: {
      if (size < 13 || sequence === 0) throw new CodecError('Invalid frame header');
      const width = payload.getUint16(0);
      const height = payload.getUint16(2);
      const timestamp = payload.getBigUint64(4);
      if (!width || !height || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new CodecError('Invalid frame header');
      }
      return {
        type: 'frame',
        generation,
        sequence,
        keyframe: flags === 1,
        width,
        height,
        timestamp: Number(timestamp),
        data: data.subarray(HEADER_SIZE + 12),
      };
    }
    case MessageType.Cursor: {
      if (size < 8 || sequence !== 0) throw new CodecError('Invalid cursor envelope');
      const width = payload.getUint16(0);
      const height = payload.getUint16(2);
      const hotX = payload.getUint16(4);
      const hotY = payload.getUint16(6);
      if (width > 256 || height > 256 || size !== 8 + width * height * 4) {
        throw new CodecError('Invalid cursor image');
      }
      return {
        type: 'cursor',
        generation,
        width,
        height,
        hotX,
        hotY,
        pixels: new Uint8ClampedArray(data.buffer, data.byteOffset + HEADER_SIZE + 8, size - 8),
      };
    }
    case MessageType.ControlReady: {
      if (size !== 4 || sequence !== 0 || !payload.getUint16(0) || !payload.getUint16(2)) {
        throw new CodecError('Invalid ready message');
      }
      return {
        type: 'controlReady',
        generation,
        width: payload.getUint16(0),
        height: payload.getUint16(2),
      };
    }
    case MessageType.InputResponse: {
      if (size !== 1 || sequence === 0) throw new CodecError('Invalid input response');
      const status = payload.getUint8(0);
      if (status > 2) throw new CodecError('Invalid input response');
      return { type: 'inputResponse', generation, sequence, status: status as 0 | 1 | 2 };
    }
    case MessageType.Clipboard: {
      if (size !== 0 || sequence !== 0) throw new CodecError('Invalid clipboard notice');
      return { type: 'clipboard', generation };
    }
    case MessageType.CursorPosition: {
      if (size !== 4 || sequence !== 0) throw new CodecError('Invalid cursor position');
      return {
        type: 'cursorPosition',
        generation,
        x: payload.getUint16(0) / 65535,
        y: payload.getUint16(2) / 65535,
      };
    }
    default:
      throw new CodecError(`Client-bound message type ${type}`);
  }
}
