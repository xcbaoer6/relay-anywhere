import { TransportError, kindFromHttpStatus } from '../../ports/errors.js';
import { normalizeEngineOrigin } from '../browser/engine-origin.js';
import { responseObject } from './http-response.js';

export class EngineHttpError extends TransportError {
  constructor(
    status: number,
    readonly code?: string,
  ) {
    const kind =
      code === 'busy' || code === 'clipboard_busy' || code === 'grant_limit'
        ? 'busy'
        : code === 'clipboard_unavailable'
          ? 'unsupported'
          : kindFromHttpStatus(status);
    super(kind, `Engine answered HTTP ${status}`, status);
  }
}

async function engineError(response: Response): Promise<EngineHttpError> {
  if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    return new EngineHttpError(response.status);
  }
  try {
    const { error } = await responseObject(response);
    return new EngineHttpError(response.status, typeof error === 'string' ? error : undefined);
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    return new EngineHttpError(response.status);
  }
}

export function httpBase(engineUrl: string): string {
  try {
    return normalizeEngineOrigin(engineUrl) || location.origin;
  } catch {
    throw new TransportError('unsupported', 'The stored engine address is unsupported');
  }
}

export function wsBase(engineUrl: string): string {
  const url = new URL(httpBase(engineUrl));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.origin;
}

export async function engineFetch(
  engineUrl: string,
  path: string,
  token: string,
  init: RequestInit = {},
  timeoutMs = 10000,
): Promise<Response> {
  const url = httpBase(engineUrl) + path;
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  } catch {
    if (timeout.aborted) throw new TransportError('timeout', 'Engine request timed out');
    throw new TransportError('network', 'Could not reach the engine');
  }
  if (!response.ok) {
    throw await engineError(response);
  }
  return response;
}
