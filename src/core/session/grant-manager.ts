import { TransportError } from '../../ports/errors.js';
import type {
  GrantRecord,
  GrantScope,
  GrantService,
  GrantStore,
  GrantTtl,
} from '../../ports/grant-service.js';
import type { SessionRef } from '../../ports/host-transport.js';

export class GrantManager {
  constructor(
    private readonly service: GrantService,
    private readonly store: GrantStore,
    private readonly now: () => number = Date.now,
  ) {}

  list(session: SessionRef): Promise<GrantRecord[]> {
    return this.store.listGrants(session.id, this.now());
  }

  async issue(session: SessionRef, scope: GrantScope, ttl: GrantTtl): Promise<GrantRecord> {
    const grant = await this.service.issue(session, scope, ttl);
    try {
      await this.store.putGrant(grant);
    } catch (storeError) {
      try {
        await this.service.revoke(session, grant.id);
      } catch (revokeError) {
        throw new AggregateError(
          [storeError, revokeError],
          'Grant created, but saving and revoking it both failed',
        );
      }
      throw storeError;
    }
    return grant;
  }

  async issueAndCopy(session: SessionRef, scope: GrantScope, ttl: GrantTtl) {
    const issued = this.issue(session, scope, ttl);
    // Start clipboard access while the click still grants user activation.
    const copied = this.service.copyLink(issued).then(
      () => true,
      () => false,
    );
    return { grant: await issued, copied: await copied };
  }

  canCopy(grant: GrantRecord): boolean {
    return this.service.canCopy(grant);
  }

  copyLink(grant: GrantRecord): Promise<void> {
    return this.service.copyLink(grant);
  }

  async revoke(session: SessionRef, grant: GrantRecord): Promise<void> {
    if (grant.sessionId !== session.id) {
      throw new TransportError('protocol', 'Grant belongs to another session');
    }
    const current = await this.store.getGrant(session.id, grant.id);
    if (!current) return;
    if (current.expiresAt !== grant.expiresAt || current.scope !== grant.scope) {
      throw new TransportError('notFound', 'This grant was replaced');
    }
    await this.service.revoke(session, grant.id);
    await this.store.removeGrant(grant);
  }
}
