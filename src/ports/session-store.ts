// Local session registry (metadata only — never tokens; tokens live in the
// CredentialVault). Persisted on this device only.
export interface StoredSession {
  id: string;
  label: string;
  /** '' = same origin (form A). */
  engineUrl: string;
  scope: 'full' | 'watch' | 'control';
  lastUsedAt: number;
  favorite: boolean;
}

export interface SessionStore {
  list(): Promise<StoredSession[]>;
  get(id: string): Promise<StoredSession | undefined>;
  put(session: StoredSession): Promise<void>;
  remove(id: string): Promise<void>;
}
