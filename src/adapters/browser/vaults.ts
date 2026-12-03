// CredentialVault adapters: memory-only, or persisted on this device.
import { TransportError } from '../../ports/errors.js';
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
    try {
      localStorage.setItem(this.key(sessionId), token);
    } catch {
      throw new TransportError('storage', 'Could not save the session credential');
    }
  }
  async get(sessionId: string): Promise<string | undefined> {
    try {
      return localStorage.getItem(this.key(sessionId)) ?? undefined;
    } catch {
      throw new TransportError('storage', 'Could not read the session credential');
    }
  }
  async remove(sessionId: string): Promise<void> {
    try {
      localStorage.removeItem(this.key(sessionId));
    } catch {
      throw new TransportError('storage', 'Could not remove the session credential');
    }
  }
}
