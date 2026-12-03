// WebSocket frame-stream connection: subprotocol auth, message parsing and
// dispatch, ACK and per-record input sending. The engine's legal path
// combinations (M1-verified) are the only ones produced here.
import { parseMessage, encodeAck, encodeMessage, MessageType, CodecError } from '../../core/protocol/nsl1.js';
import { TransportError } from '../../ports/errors.js';
import type { StreamEvents, StreamHandle, StreamMode } from '../../ports/host-transport.js';
import { wsBase } from './http-client.js';

const PATHS: Record<StreamMode, string> = {
  view: '/stream?view=1',
  clipboard: '/stream?clipboard=1',
  claim: '/stream?take=1',
};

export function openStreamConnection(
  engineUrl: string,
  token: string,
  mode: StreamMode,
  events: StreamEvents,
): StreamHandle {
  const socket = new WebSocket(wsBase(engineUrl) + PATHS[mode], ['nsl1', `bearer.${token}`]);
  socket.binaryType = 'arraybuffer';
  let generation = 0;
  let closed = false;

  socket.addEventListener('open', () => events.onOpen());
  socket.addEventListener('message', (event) => {
    if (!(event.data instanceof ArrayBuffer)) {
      socket.close(1002, 'non-binary message');
      return;
    }
    let message;
    try {
      message = parseMessage(new Uint8Array(event.data));
    } catch (error) {
      if (error instanceof CodecError) {
        socket.close(1002, 'protocol error');
        return;
      }
      throw error;
    }
    generation = message.generation;
    switch (message.type) {
      case 'frame': events.onFrame(message); break;
      case 'cursor': events.onCursor(message); break;
      case 'clipboard': events.onClipboardNotice(); break;
      default: break; // controlReady/inputResponse do not belong on a stream
    }
  });
  socket.addEventListener('close', (event) => {
    if (closed) return;
    closed = true;
    events.onClose(event.code, event.reason);
  });
  socket.addEventListener('error', () => {
    // The close event that follows carries the outcome; nothing to do here.
  });

  return {
    sendAck(gen, seq) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(encodeAck(gen, seq));
      }
    },
    sendInputBatch(batch) {
      if (socket.readyState !== WebSocket.OPEN) {
        throw new TransportError('network', 'Stream is not open');
      }
      if (generation === 0) {
        throw new TransportError('protocol', 'Stream generation unknown: no frame received yet');
      }
      // Stream input messages must carry sequence 0 (M1 addendum, verified
      // against the real engine): nonzero sequences are silently dropped.
      // This differs from /control, where sequence is a request id.
      for (let offset = 0; offset + 16 <= batch.byteLength; offset += 16) {
        socket.send(encodeMessage(MessageType.Input, generation, 0, batch.subarray(offset, offset + 16)));
      }
    },
    close() {
      closed = true;
      if (socket.readyState < WebSocket.CLOSING) socket.close(1000);
    },
  };
}
