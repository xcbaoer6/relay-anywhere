import type { SessionRef } from './host-transport.js';

export type GrantScope = 'watch' | 'control';
export type GrantTtl = 60 | 900 | 3600;

/** Metadata identifying a grant issued to a specific registered session. */
export interface GrantRecord {
  id: string;
  sessionId: string;
  scope: GrantScope;
  expiresAt: number;
  expiresInSeconds: number;
}

export interface GrantService {
  issue(session: SessionRef, scope: GrantScope, ttl: GrantTtl): Promise<GrantRecord>;
  revoke(session: SessionRef, grantId: string): Promise<void>;
  canCopy(grant: GrantRecord): boolean;
  copyLink(grant: GrantRecord | Promise<GrantRecord>): Promise<void>;
}

export interface GrantStore {
  listGrants(sessionId: string, now: number): Promise<GrantRecord[]>;
  getGrant(sessionId: string, grantId: string): Promise<GrantRecord | undefined>;
  putGrant(grant: GrantRecord): Promise<void>;
  removeGrant(grant: GrantRecord): Promise<void>;
}
