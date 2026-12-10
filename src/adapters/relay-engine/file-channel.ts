// The /files channel client: one WebSocket per transfer, RFL1
// framing (core/protocol/files). Upload only — the FileTransfer
// port's shape; the same channel also serves downloads engine-side,
// which no viewer surface consumes yet.
//
// Progress is the engine's own accounting: the engine answers a
// Progress frame after every chunk it has taken, and the transfer
// completes only when the engine's Done frame confirms the stored
// file's SHA-256 matched, so a resolved sendFile means the bytes
// are on the host, verified — not merely sent.
import {
  encodeFileFrame,
  FileKind,
  MAX_FILE_CHUNK_BYTES,
  parseFileFrame,
  progressBytes,
  type FileFrame,
} from '../../core/protocol/files.js';
import { TransportError } from '../../ports/errors.js';
import type { FileSource } from '../../ports/file-transfer.js';
import type { SessionRef } from '../../ports/host-transport.js';
import { wsBase } from '../screen-relay/http-client.js';

const OPEN_TIMEOUT_MS = 10_000;

interface Channel {
  send(frame: FileFrame): void;
  next(): Promise<FileFrame>;
  close(): void;
}

function openChannel(engineUrl: string, token: string, signal: AbortSignal): Promise<Channel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsBase(engineUrl) + '/files', ['nsl1', `bearer.${token}`]);
    socket.binaryType = 'arraybuffer';
    const queue: FileFrame[] = [];
    const waiters: ((frame: FileFrame) => void)[] = [];
    let settled = false;
    const timer = setTimeout(() => fail(new TransportError('timeout', 'File channel open timed out')), OPEN_TIMEOUT_MS);
    const onAbort = () => fail(new TransportError('network', 'File transfer aborted'));
    function fail(error: TransportError) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      reject(error);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    socket.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        send: (frame) => socket.send(encodeFileFrame(frame).slice().buffer as ArrayBuffer),
        next: () =>
          queue.length
            ? Promise.resolve(queue.shift()!)
            : new Promise<FileFrame>((done) => waiters.push(done)),
        close: () => {
          signal.removeEventListener('abort', onAbort);
          socket.close();
        },
      });
    });
    socket.addEventListener('message', (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const frame = parseFileFrame(new Uint8Array(event.data));
      if (!frame) return;
      if (waiters.length) waiters.shift()!(frame);
      else queue.push(frame);
    });
    socket.addEventListener('error', () => fail(new TransportError('network', 'File channel failed')));
    socket.addEventListener('close', () => {
      // A close mid-transfer surfaces as the pending next() never
      // resolving; the caller's own abort/timeout path owns that.
    });
  });
}

function errorFromFrame(frame: FileFrame): TransportError {
  try {
    const body = JSON.parse(new TextDecoder().decode(frame.payload)) as {
      error?: string;
      detail?: string;
    };
    const kind =
      body.error === 'too_large' || body.error === 'invalid_name'
        ? 'protocol'
        : body.error === 'not_found'
          ? 'notFound'
          : body.error === 'busy'
            ? 'busy'
            : 'protocol';
    return new TransportError(kind, body.detail ?? body.error ?? 'File transfer failed');
  } catch {
    return new TransportError('protocol', 'File transfer failed');
  }
}

export async function sendFileOverChannel(
  session: SessionRef,
  token: string,
  file: FileSource,
  maxBytes: number | undefined,
  onProgress: (sentBytes: number) => void,
  signal: AbortSignal,
): Promise<void> {
  if (maxBytes !== undefined && file.size > maxBytes) {
    throw new TransportError('protocol', 'The file exceeds the engine size limit');
  }
  // Read the file once, in channel-sized slices: the End frame
  // needs the whole file's SHA-256, and the port's read() is the
  // only way in.
  const bytes = new Uint8Array(file.size);
  for (let offset = 0; offset < file.size; offset += MAX_FILE_CHUNK_BYTES) {
    const slice = await file.read(offset, Math.min(MAX_FILE_CHUNK_BYTES, file.size - offset));
    bytes.set(slice, offset);
    if (signal.aborted) throw new TransportError('network', 'File transfer aborted');
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

  const channel = await openChannel(session.engineUrl, token, signal);
  const transferId = new Uint32Array(crypto.getRandomValues(new Uint32Array(1)))[0]!;
  try {
    channel.send({
      kind: FileKind.MetaUpload,
      transferId,
      total: file.size,
      payload: new TextEncoder().encode(JSON.stringify({ name: file.name, size: file.size })),
    });
    for (let offset = 0; offset < bytes.length; offset += MAX_FILE_CHUNK_BYTES) {
      channel.send({
        kind: FileKind.Chunk,
        transferId,
        total: 0,
        payload: bytes.subarray(offset, offset + MAX_FILE_CHUNK_BYTES),
      });
      const frame = await channel.next();
      if (frame.kind === FileKind.Error) throw errorFromFrame(frame);
      if (frame.kind !== FileKind.Progress) {
        throw new TransportError('protocol', 'Unexpected frame on the file channel');
      }
      onProgress(Math.min(progressBytes(frame), file.size));
    }
    channel.send({ kind: FileKind.End, transferId, total: 0, payload: digest });
    const done = await channel.next();
    if (done.kind === FileKind.Error) throw errorFromFrame(done);
    if (done.kind !== FileKind.Done) {
      throw new TransportError('protocol', 'The engine did not confirm the transfer');
    }
    onProgress(file.size);
  } finally {
    channel.close();
  }
}
