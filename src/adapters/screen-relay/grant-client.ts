import { TransportError } from '../../ports/errors.js';
import type { GrantRecord, GrantScope, GrantTtl } from '../../ports/grant-service.js';
import type { SessionRef } from '../../ports/host-transport.js';
import { BrowserGrantLinks } from '../browser/grant-links.js';
import { EngineHttpError, engineFetch } from './http-client.js';
import { isGrantId, readIssuedGrant, responseObject } from './http-response.js';

export class GrantClient {
  private readonly links = new BrowserGrantLinks();

  async issue(
    session: SessionRef,
    token: string,
    scope: GrantScope,
    ttl: GrantTtl,
  ): Promise<GrantRecord> {
    if (session.engineUrl) {
      throw new TransportError('unsupported', 'Shared links require same-origin deployment');
    }
    if (scope !== 'watch' && scope !== 'control') {
      throw new TransportError('protocol', 'Invalid grant scope');
    }
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600) {
      throw new TransportError('protocol', 'Invalid grant lifetime');
    }
    const response = await engineFetch(session.engineUrl, `/grants/${scope}?ttl=${ttl}`, token, {
      method: 'POST',
    });
    const { id, token: grantToken, expiresInSeconds } = await readIssuedGrant(response, scope, ttl);
    const grant = {
      id,
      sessionId: session.id,
      scope,
      expiresAt: Date.now() + expiresInSeconds * 1000,
      expiresInSeconds,
    };
    this.links.remember(grant, grantToken);
    return grant;
  }

  async revoke(session: SessionRef, token: string, grantId: string): Promise<void> {
    if (!isGrantId(grantId)) throw new TransportError('protocol', 'Invalid grant ID');
    try {
      const response = await engineFetch(session.engineUrl, `/grants/${grantId}`, token, {
        method: 'DELETE',
      });
      const { revoked } = await responseObject(response);
      if (revoked !== true)
        throw new TransportError('protocol', 'Invalid grant revocation response');
    } catch (error) {
      // The pinned engine returns not_found when a grant has already ended.
      if (!(
        error instanceof EngineHttpError &&
        error.status === 404 &&
        error.code === 'not_found'
      )) {
        throw error;
      }
    }
    this.links.forget({ sessionId: session.id, id: grantId });
  }

  canCopy(grant: GrantRecord): boolean {
    return this.links.has(grant);
  }

  copyLink(grant: GrantRecord | Promise<GrantRecord>): Promise<void> {
    return this.links.copy(grant);
  }
}
