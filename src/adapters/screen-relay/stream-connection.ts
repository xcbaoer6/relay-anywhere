import {
  parseMessage,
  encodeAck,
  encodeKeyframeRequest,
  encodeMessage,
  MessageType,
  CodecError,
} from '../../core/protocol/nsl1.js';
import { INPUT_SIZE } from '../../core/protocol/input-records.js';
import { TransportError, kindFromCloseCode } from '../../ports/errors.js';
import type {
  SessionRef,
  StreamEvents,
  StreamHandle,
  StreamMode,
} from '../../ports/host-transport.js';
import { wsBase } from './http-client.js';

const OPEN_TIMEOUT_MS = 5000;
const FIRST_FRAME_TIMEOUT_MS = 8000;

export function openStreamConnection(
  session: SessionRef,
  token: string,
  mode: StreamMode,
  events: StreamEvents,
  /** Extra query parameters appended verbatim (e.g. a negotiated
   *  codec). Engines that do not know a parameter ignore it. */
  extraQuery?: string,
): StreamHandle {
  const base =
    mode === 'view'
      ? '/stream?view=1'
      : session.scope === 'full'
        ? '/stream?take=1&clipboard=1'
        : '/stream?take=1';
  const path = extraQuery ? `${base}&${extraQuery}` : base;
  const socket = new WebSocket(wsBase(session.engineUrl) + path, ['nsl1', `bearer.${token}`]);
  socket.binaryType = 'arraybuffer';
  let generation = 0;
  let closed = false;
  let ready = false;
  let deadline = setTimeout(
    () => fail(new TransportError('timeout', 'Stream handshake timed out')),
    OPEN_TIMEOUT_MS,
  );

  function close(code = 1000, reason = ''): void {
    closed = true;
    clearTimeout(deadline);
    if (socket.readyState < WebSocket.CLOSING) socket.close(code, reason);
  }

  function fail(error: TransportError): void {
    if (closed) return;
    if (error.kind === 'protocol') close(4000, 'invalid stream message');
    else close();
    events.onClose(error);
  }

  socket.addEventListener('open', () => {
    if (closed) return;
    clearTimeout(deadline);
    deadline = setTimeout(
      () => fail(new TransportError('timeout', 'First frame timed out')),
      FIRST_FRAME_TIMEOUT_MS,
    );
  });
  socket.addEventListener('message', (event) => {
    if (closed) return;
    if (!(event.data instanceof ArrayBuffer)) {
      fail(new TransportError('protocol', 'Expected a binary stream message'));
      return;
    }
    let message;
    try {
      message = parseMessage(new Uint8Array(event.data));
    } catch (error) {
      if (!(error instanceof CodecError)) throw error;
      fail(new TransportError('protocol', 'Invalid stream message'));
      return;
    }
    switch (message.type) {
      case 'frame':
        if (!ready) {
          ready = true;
          clearTimeout(deadline);
        }
        generation = message.generation;
        events.onFrame(message);
        break;
      case 'cursor':
        events.onCursor(message);
        break;
      case 'cursorPosition':
        events.onCursorPosition(message);
        break;
      case 'clipboard':
        events.onClipboardNotice();
        break;
      default:
        fail(new TransportError('protocol', 'Unexpected message on video stream'));
    }
  });
  socket.addEventListener('close', (event) => {
    if (closed) return;
    const kind =
      event.code === 1008 && session.scope === 'full'
        ? 'unauthorized'
        : (kindFromCloseCode(event.code) ?? 'network');
    fail(new TransportError(kind, 'Stream connection closed', event.code));
  });

  return {
    sendAck(gen, seq, waitMicros) {
      if (socket.readyState === WebSocket.OPEN) socket.send(encodeAck(gen, seq, waitMicros));
    },
    sendKeyframeRequest() {
      // No frame yet means no generation to ask against; the engine
      // sends a keyframe on join anyway.
      if (socket.readyState === WebSocket.OPEN && generation !== 0) {
        socket.send(encodeKeyframeRequest(generation));
      }
    },
    sendInputBatch(batch) {
      if (socket.readyState !== WebSocket.OPEN || !ready) {
        throw new TransportError('network', 'Stream is not ready');
      }
      if (mode !== 'claim') {
        throw new TransportError('unauthorized', 'Viewing connections cannot send input');
      }
      for (let offset = 0; offset + INPUT_SIZE <= batch.byteLength; offset += INPUT_SIZE) {
        socket.send(
          encodeMessage(
            MessageType.Input,
            generation,
            0,
            batch.subarray(offset, offset + INPUT_SIZE),
          ),
        );
      }
    },
    close: () => close(),
  };
}
