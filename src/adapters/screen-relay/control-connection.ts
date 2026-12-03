// /control channel: request/response input with per-sequence acknowledgment.
// M1 finding baked in: a sizeable share of /control connections hang silently
// (handshake succeeds, controlReady never arrives). Connect therefore runs
// with a ready timeout and retries; callers see one reliable connect call.
import { parseMessage, encodeMessage, MessageType, CodecError } from '../../core/protocol/nsl1.js';
import { encodeInputRecord, type InputEvent } from '../../core/protocol/input-records.js';
import { TransportError, kindFromCloseCode } from '../../ports/errors.js';
import type { ControlHandle } from '../../ports/host-transport.js';
import { wsBase } from './http-client.js';

const READY_TIMEOUT_MS = 1500;
const MAX_CONNECT_ATTEMPTS = 4;
const RESPONSE_TIMEOUT_MS = 5000;

interface Pending {
  resolve: () => void;
  reject: (error: TransportError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export async function connectControl(engineUrl: string, token: string): Promise<ControlHandle> {
  let lastError: TransportError = new TransportError('timeout', 'Control connection timed out');
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    try {
      return await attemptConnect(engineUrl, token);
    } catch (error) {
      lastError =
        error instanceof TransportError
          ? error
          : new TransportError('network', 'Control connection failed');
      if (lastError.kind !== 'timeout' && lastError.kind !== 'network') throw lastError;
    }
  }
  throw lastError;
}

function attemptConnect(engineUrl: string, token: string): Promise<ControlHandle> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsBase(engineUrl) + '/control', ['nsl1', `bearer.${token}`]);
    socket.binaryType = 'arraybuffer';
    let generation = 0;
    let sequence = 0;
    let settled = false;
    let readyWidth = 0;
    let readyHeight = 0;
    const pending = new Map<number, Pending>();

    const failAll = (error: TransportError) => {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
    };
    const readyTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      reject(new TransportError('timeout', 'Control ready timed out'));
    }, READY_TIMEOUT_MS);

    const protocolFailure = () => {
      const error = new TransportError('protocol', 'Invalid message on the control connection');
      clearTimeout(readyTimer);
      if (!settled) {
        settled = true;
        reject(error);
      }
      failAll(error);
      if (socket.readyState < WebSocket.CLOSING) socket.close(4000, 'invalid control message');
    };

    socket.addEventListener('message', (event) => {
      if (!(event.data instanceof ArrayBuffer)) {
        protocolFailure();
        return;
      }
      let message;
      try {
        message = parseMessage(new Uint8Array(event.data));
      } catch (error) {
        if (!(error instanceof CodecError)) throw error;
        protocolFailure();
        return;
      }
      if (!generation) {
        if (message.type !== 'controlReady') {
          protocolFailure();
          return;
        }
        generation = message.generation;
        readyWidth = message.width;
        readyHeight = message.height;
        clearTimeout(readyTimer);
        settled = true;
        resolve(handle);
        return;
      }
      if (message.type === 'inputResponse' && message.generation === generation) {
        const item = pending.get(message.sequence);
        if (!item) return;
        pending.delete(message.sequence);
        clearTimeout(item.timer);
        if (message.status === 0) item.resolve();
        else
          item.reject(
            new TransportError(
              message.status === 1 ? 'protocol' : 'unsupported',
              `Input rejected by engine (status ${message.status})`,
            ),
          );
      }
    });
    socket.addEventListener('close', (event) => {
      clearTimeout(readyTimer);
      const kind = kindFromCloseCode(event.code);
      const error = new TransportError(kind ?? 'network', 'Control connection closed', event.code);
      if (!settled) {
        settled = true;
        reject(error);
      }
      failAll(error);
    });
    socket.addEventListener('error', () => {
      /* close event carries the outcome */
    });

    const handle: ControlHandle = {
      get width() {
        return readyWidth;
      },
      get height() {
        return readyHeight;
      },
      async sendInput(event: InputEvent) {
        if (socket.readyState !== WebSocket.OPEN || !generation) {
          throw new TransportError('network', 'Control connection is not open');
        }
        if (sequence === 0xffffffff) {
          throw new TransportError('protocol', 'Reconnect the control channel to send more input');
        }
        const mySequence = ++sequence;
        let payload;
        try {
          payload = encodeInputRecord(event);
        } catch (error) {
          if (!(error instanceof CodecError)) throw error;
          throw new TransportError('protocol', 'Invalid control input');
        }
        return new Promise<void>((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(mySequence);
            rej(new TransportError('timeout', 'Input response timed out'));
          }, RESPONSE_TIMEOUT_MS);
          pending.set(mySequence, { resolve: res, reject: rej, timer });
          try {
            socket.send(encodeMessage(MessageType.Input, generation, mySequence, payload));
          } catch {
            pending.delete(mySequence);
            clearTimeout(timer);
            rej(new TransportError('network', 'Cannot write to the control connection'));
          }
        });
      },
      close() {
        failAll(new TransportError('network', 'Control connection closed'));
        if (socket.readyState < WebSocket.CLOSING) socket.close(1000);
      },
    };
  });
}
