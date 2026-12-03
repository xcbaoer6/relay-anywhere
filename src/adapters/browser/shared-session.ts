import type { CredentialVault } from '../../ports/credential-vault.js';
import { TransportError } from '../../ports/errors.js';
import type { GrantScope } from '../../ports/grant-service.js';
import type { SessionRef } from '../../ports/host-transport.js';

const LINK_SESSION_ID = 'link-session';

export function isSessionToken(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

export function isShareToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{1,256}$/.test(value);
}

export function sharedSessionLink(token: string, scope: GrantScope): string {
  const url = new URL('viewer.html', location.href);
  url.hash = new URLSearchParams({ token, scope }).toString();
  return url.href;
}

/**
 * A portal link may carry the co-located engine's session token in its
 * hash (`#token=…`, no scope — grant links always carry one). Consuming
 * it registers that engine as the portal's local session, so a fresh
 * browser opening the link lands on a working session list instead of
 * an empty portal. Returns null when the URL carries no such token.
 */
export function takePortalLinkToken(url = new URL(location.href)): string | null {
  const hash = new URLSearchParams(url.hash.slice(1));
  if (!hash.has('token') || hash.has('scope')) return null;
  const token = hash.get('token');
  if (!token || hash.getAll('token').length !== 1 || !isSessionToken(token)) return null;
  history.replaceState(history.state, '', url.pathname + url.search);
  return token;
}

export async function resolveSharedSession(
  vault: CredentialVault,
  url = new URL(location.href),
): Promise<{ session: SessionRef; title: string } | null> {
  const hash = new URLSearchParams(url.hash.slice(1));
  if (!hash.has('token')) return null;

  history.replaceState(history.state, '', url.pathname + url.search);
  const token = hash.get('token');
  const scopeParam = hash.get('scope');
  if (
    !isShareToken(token) ||
    hash.getAll('token').length !== 1 ||
    hash.getAll('scope').length > 1
  ) {
    throw new TransportError('unauthorized', 'Invalid shared session credential');
  }

  let scope: SessionRef['scope'];
  if (scopeParam === 'watch' || scopeParam === 'control') scope = scopeParam;
  else if (scopeParam === null && isSessionToken(token)) scope = 'full';
  else throw new TransportError('unauthorized', 'Invalid shared session scope');

  await vault.put(LINK_SESSION_ID, token);
  return {
    session: { id: LINK_SESSION_ID, engineUrl: '', scope },
    title: scope === 'watch' ? '共享会话（观看）' : '共享会话',
  };
}
