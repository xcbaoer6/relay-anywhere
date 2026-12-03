// CredentialVault adapters: memory-only, or persisted on this device.
import type { CredentialVault } from '../../ports/credential-vault.js';

export class MemoryVault implements CredentialVault {
  private tokens = new Map<string, string>();
  async put(sessionId: string, token: string): Promise<void> {
    this.tokens.set(sessionId, token);
  }
  async get(sessionId: string): Promise<string | undefined> {
    return this.tokens.get(sessionId);
  }
  async remove(sessionId: string): Promise<void> {
    this.tokens.delete(sessionId);
  }
}

/** Token persisted in localStorage on this device only (form A same-origin). */
export class LocalVault implements CredentialVault {
  private key(sessionId: string): string {
    return `ra.token.${sessionId}`;
  }
  async put(sessionId: string, token: string): Promise<void> {
    localStorage.setItem(this.key(sessionId), token);
  }
  async get(sessionId: string): Promise<string | undefined> {
    return localStorage.getItem(this.key(sessionId)) ?? undefined;
  }
  async remove(sessionId: string): Promise<void> {
    localStorage.removeItem(this.key(sessionId));
  }
}
