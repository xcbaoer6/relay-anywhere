// Session tokens, kept apart from session metadata. Two adapter flavors:
// memory-only (token dies with the tab) and on-device persisted.
export interface CredentialVault {
  put(sessionId: string, token: string): Promise<void>;
  get(sessionId: string): Promise<string | undefined>;
  remove(sessionId: string): Promise<void>;
}
