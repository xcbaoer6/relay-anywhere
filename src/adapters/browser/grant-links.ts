import { TransportError } from '../../ports/errors.js';
import type { GrantRecord } from '../../ports/grant-service.js';
import { sharedSessionLink } from './shared-session.js';

interface GrantLink {
  token: string;
  expiresAt: number;
  scope: GrantRecord['scope'];
  expiryTimer: ReturnType<typeof setTimeout>;
}

type GrantKey = Pick<GrantRecord, 'sessionId' | 'id'>;

export class BrowserGrantLinks {
  private readonly links = new Map<string, GrantLink>();

  private key(grant: GrantKey): string {
    return JSON.stringify([grant.sessionId, grant.id]);
  }

  remember(grant: GrantRecord, token: string): void {
    this.forget(grant);
    const expiryTimer = setTimeout(
      () => this.forget(grant),
      Math.max(0, grant.expiresAt - Date.now()),
    );
    this.links.set(this.key(grant), {
      token,
      expiryTimer,
      expiresAt: grant.expiresAt,
      scope: grant.scope,
    });
  }

  forget(grant: GrantKey): void {
    const key = this.key(grant);
    const link = this.links.get(key);
    if (link) clearTimeout(link.expiryTimer);
    this.links.delete(key);
  }

  has(grant: GrantRecord): boolean {
    const link = this.links.get(this.key(grant));
    return (
      !!link &&
      link.expiresAt === grant.expiresAt &&
      link.scope === grant.scope &&
      link.expiresAt > Date.now()
    );
  }

  private url(grant: GrantRecord): string {
    if (grant.expiresAt <= Date.now()) throw new TransportError('grantEnded', 'Grant has expired');
    const link = this.links.get(this.key(grant));
    if (!link || !this.has(grant)) {
      throw new TransportError('notFound', 'Grant link is not available in this tab');
    }
    return sharedSessionLink(link.token, link.scope);
  }

  async copy(grant: GrantRecord | Promise<GrantRecord>): Promise<void> {
    const clipboard = navigator.clipboard;
    if (!clipboard)
      throw new TransportError('unsupported', 'The browser clipboard is not available');

    if (!(grant instanceof Promise)) {
      await clipboard.writeText(this.url(grant));
      return;
    }
    if (typeof ClipboardItem === 'undefined') {
      await clipboard.writeText(this.url(await grant));
      return;
    }

    const content = grant.then((record) => new Blob([this.url(record)], { type: 'text/plain' }));
    // A browser may reject the write before it consumes the promised data.
    void content.catch(() => {});
    await clipboard.write([new ClipboardItem({ 'text/plain': content })]);
  }
}
