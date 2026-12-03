import type { CredentialVault } from '../../ports/credential-vault.js';
import {
  type SessionStore,
  type SessionRegistry,
  type StoredSession,
  SessionRegistrationError,
} from '../../ports/session-store.js';
import { normalizeEngineOrigin } from './engine-origin.js';
import { isSessionToken } from './shared-session.js';

function textField(form: FormData, field: string): string {
  const value = form.get(field);
  return typeof value === 'string' ? value.trim() : '';
}

export class BrowserSessionRegistry implements SessionRegistry {
  constructor(
    private readonly store: SessionStore,
    private readonly vault: CredentialVault,
  ) {}

  async register(form: FormData): Promise<StoredSession> {
    const token = textField(form, 'token');
    if (!isSessionToken(token)) {
      throw new SessionRegistrationError('token', '请输入 64 位十六进制会话令牌');
    }
    const session: StoredSession = {
      id: crypto.randomUUID(),
      label: textField(form, 'label') || '未命名会话',
      engineUrl: normalizeEngineOrigin(textField(form, 'engineUrl')),
      scope: 'full',
      lastUsedAt: Date.now(),
      favorite: false,
    };

    await this.vault.put(session.id, token);
    try {
      await this.store.put(session);
    } catch (error) {
      await this.vault.remove(session.id);
      throw error;
    }
    return session;
  }

  async remove(session: StoredSession): Promise<void> {
    const sessionId = session.id;
    const token = await this.vault.get(sessionId);
    await this.vault.remove(sessionId);
    try {
      await this.store.remove(sessionId);
    } catch (error) {
      if (token !== undefined) await this.vault.put(sessionId, token);
      throw error;
    }
  }
}
