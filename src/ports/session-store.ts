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

export interface SessionRegistry {
  register(form: FormData): Promise<StoredSession>;
  /** Register the engine that shares the portal's own origin (form A). */
  registerLocal(token: string): Promise<StoredSession>;
  remove(session: StoredSession): Promise<void>;
}

export class SessionRegistrationError extends Error {
  constructor(
    readonly field: 'engineUrl' | 'token',
    message: string,
  ) {
    super(message);
    this.name = 'SessionRegistrationError';
  }
}
