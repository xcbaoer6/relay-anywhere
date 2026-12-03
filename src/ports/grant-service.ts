// Time-limited share links (engine "grants"). Verified in M1: issuing with an
// empty body yields the engine default TTL (3600s max); the engine reports
// expiresInSeconds back, which is the only TTL source the UI may display.
import type { SessionRef } from './host-transport.js';

export type GrantScope = 'watch' | 'control';

export interface Grant {
  id: string;
  token: string;
  scope: GrantScope;
  expiresInSeconds: number;
}

export interface GrantService {
  issue(session: SessionRef, scope: GrantScope): Promise<Grant>;
  revoke(session: SessionRef, grantId: string): Promise<void>;
}
