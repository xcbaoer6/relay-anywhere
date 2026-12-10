import { TransportError } from '../../ports/errors.js';
import type { GrantScope } from '../../ports/grant-service.js';
import type { HostPlatform } from '../../ports/host-transport.js';
import { isSessionToken } from '../browser/shared-session.js';

export async function responseObject(response: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TransportError('protocol', 'The engine did not return valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new TransportError('protocol', 'The engine response is not a JSON object');
  }
  return body as Record<string, unknown>;
}

function positiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

// The engine names its capture backend after the host OS family
// ("x11" / "wayland" on Linux, "windows", "macos" — screen-relay
// engine, /capabilities response). Anything unrecognised stays
// 'unknown' so consumers keep their fallback behaviour.
function hostPlatform(backend: unknown, wayland: unknown): HostPlatform {
  if (backend === 'macos') return 'macos';
  if (backend === 'windows') return 'windows';
  if (
    backend === 'wayland' ||
    wayland === true ||
    (typeof backend === 'string' && backend.startsWith('x11'))
  ) {
    return 'linux';
  }
  return 'unknown';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function optionalStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((entry): entry is string => typeof entry === 'string');
  return list.length ? list : undefined;
}

export async function readCapabilities(response: Response) {
  const body = await responseObject(response);
  const { width, height } = body;
  if (!positiveInteger(width, 65535) || !positiveInteger(height, 65535)) {
    throw new TransportError('protocol', 'The engine did not return valid desktop dimensions');
  }
  // Extension fields: engines that do not report them (the upstream
  // engine) simply leave them undefined, and consumers keep their
  // baseline behaviour.
  return {
    width,
    height,
    platform: hostPlatform(body.backend, body.wayland),
    engine: optionalString(body.engine),
    codec: optionalString(body.codec),
    codecs: optionalStringList(body.codecs),
    audio: typeof body.audio === 'boolean' ? body.audio : undefined,
    files: typeof body.files === 'boolean' ? body.files : undefined,
    filesMaxBytes:
      typeof body.filesMaxBytes === 'number' && body.filesMaxBytes > 0
        ? body.filesMaxBytes
        : undefined,
    clipboardImage: typeof body.clipboardImage === 'boolean' ? body.clipboardImage : undefined,
    target: optionalString(body.target),
    windowId: positiveInteger(body.windowId, 0xffffffff) ? body.windowId : undefined,
  };
}

export function isGrantId(id: unknown): id is string {
  return (
    typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn
  );
}

export async function readIssuedGrant(response: Response, scope: GrantScope, ttl: number) {
  const {
    id,
    token,
    expires_in: expiresInSeconds,
    scope: receivedScope,
  } = await responseObject(response);
  if (
    !isGrantId(id) ||
    typeof token !== 'string' ||
    !isSessionToken(token) ||
    receivedScope !== scope ||
    !positiveInteger(expiresInSeconds, ttl)
  ) {
    throw new TransportError('protocol', 'The engine did not return a valid grant');
  }
  return { id, token, expiresInSeconds };
}

export async function readSnapshot(response: Response) {
  let blob: Blob;
  try {
    blob = await response.blob();
  } catch {
    throw new TransportError('network', 'Could not download the desktop screenshot');
  }
  const header = new DataView(await blob.slice(0, 24).arrayBuffer());
  if (
    blob.type !== 'image/png' ||
    header.byteLength !== 24 ||
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452
  ) {
    throw new TransportError('protocol', 'The engine did not return a PNG snapshot');
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (!positiveInteger(width, 65535) || !positiveInteger(height, 65535)) {
    throw new TransportError('protocol', 'The engine did not return valid snapshot dimensions');
  }
  return { blob, width, height };
}
