// Minimal engine HTTP client: bearer auth + structured error mapping.
// One responsibility: turn fetch outcomes into responses or TransportErrors.
import { TransportError, kindFromHttpStatus } from '../../ports/errors.js';

export function httpBase(engineUrl: string): string {
  if (engineUrl) return engineUrl.replace(/\/$/, '');
  return `${location.protocol}//${location.host}`;
}

export function wsBase(engineUrl: string): string {
  if (engineUrl) {
    return engineUrl.replace(/^http/, 'ws').replace(/\/$/, '');
  }
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;
}

export async function engineFetch(
  engineUrl: string,
  path: string,
  token: string,
  init: RequestInit = {},
  timeoutMs = 10000,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(httpBase(engineUrl) + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new TransportError('timeout', `Engine request timed out: ${path}`);
    }
    throw new TransportError('network', `Engine unreachable: ${path}`);
  }
  if (!response.ok) {
    throw new TransportError(
      kindFromHttpStatus(response.status),
      `Engine answered ${response.status} for ${path}`,
      response.status,
    );
  }
  return response;
}
