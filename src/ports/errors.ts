// Structured transport errors. Adapters map every engine/HTTP/WS failure to
// one of these kinds; UI copy is derived from the kind, never from raw text.
export type TransportErrorKind =
  | 'unauthorized'
  | 'notFound'
  | 'busy'
  | 'taken'
  | 'grantEnded'
  | 'protocol'
  | 'network'
  | 'timeout'
  | 'unsupported'
  | 'storage'
  | 'unknown';

export class TransportError extends Error {
  constructor(
    readonly kind: TransportErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

export function kindFromHttpStatus(status: number): TransportErrorKind {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'notFound';
  if (status === 409) return 'busy';
  return 'unknown';
}

export function kindFromCloseCode(code: number): TransportErrorKind | null {
  if (code === 4001) return 'taken';
  if (code === 4003) return 'busy';
  if (code === 1008) return 'grantEnded';
  return null;
}
