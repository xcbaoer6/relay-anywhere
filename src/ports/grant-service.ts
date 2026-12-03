// Time-limited share links (engine "grants"). Verified in M1: issuing with an
// empty body yields the engine default TTL (3600s max); the engine reports
// expiresInSeconds back, which is the only TTL source the UI may display.
export type GrantScope = 'watch' | 'control';

export interface Grant {
  id: string;
  token: string;
  scope: GrantScope;
  expiresInSeconds: number;
}

export interface GrantService {
  issue(sessionId: string, scope: GrantScope): Promise<Grant>;
  revoke(sessionId: string, grantId: string): Promise<void>;
}
