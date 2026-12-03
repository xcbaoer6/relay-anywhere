// screen-relay adapter: HostTransport + GrantService over the engine's HTTP
// and WebSocket surface. Tokens come from the CredentialVault per session.
import { TransportError } from '../../ports/errors.js';
import type { CredentialVault } from '../../ports/credential-vault.js';
import type { Grant, GrantService } from '../../ports/grant-service.js';
import type {
  HostFeature, HostTransport, SessionProbe, SessionRef, SnapshotRef,
  StreamEvents, StreamMode,
} from '../../ports/host-transport.js';
import { engineFetch } from './http-client.js';
import { openStreamConnection } from './stream-connection.js';
import { connectControl } from './control-connection.js';

interface Capabilities {
  width: number;
  height: number;
  clipboard: boolean;
}

export class ScreenRelayHost implements HostTransport, GrantService {
  constructor(
    private readonly vault: CredentialVault,
    /** Resolves a session's engine base ('' = same origin) for grant calls. */
    private readonly resolveEngineUrl: (sessionId: string) => string = () => '',
  ) {}

  private async token(session: SessionRef): Promise<string> {
    const token = await this.vault.get(session.id);
    if (!token) throw new TransportError('unauthorized', 'No token stored for this session');
    return token;
  }

  async probe(session: SessionRef): Promise<SessionProbe> {
    const started = performance.now();
    try {
      const token = await this.token(session);
      const response = await engineFetch(session.engineUrl, '/capabilities', token, {}, 5000);
      const caps = (await response.json()) as Capabilities;
      return {
        reachable: true,
        latencyMs: Math.round(performance.now() - started),
        width: caps.width,
        height: caps.height,
      };
    } catch (error) {
      return {
        reachable: false,
        reason: error instanceof TransportError ? error.kind : 'unknown',
      };
    }
  }

  async getSnapshot(session: SessionRef): Promise<SnapshotRef> {
    const token = await this.token(session);
    const [shot, capsResponse] = await Promise.all([
      engineFetch(session.engineUrl, '/screenshot.png', token),
      engineFetch(session.engineUrl, '/capabilities', token),
    ]);
    const caps = (await capsResponse.json()) as Capabilities;
    const blob = await shot.blob();
    return {
      url: URL.createObjectURL(blob),
      width: caps.width,
      height: caps.height,
      takenAt: Date.now(),
    };
  }

  openStream(session: SessionRef, mode: StreamMode, events: StreamEvents) {
    // The token lookup is async; the handle defers opening until it resolves.
    let inner: ReturnType<typeof openStreamConnection> | null = null;
    let closed = false;
    const pendingAcks: Array<[number, number]> = [];
    void this.token(session).then((token) => {
      if (closed) return;
      inner = openStreamConnection(session.engineUrl, token, mode, events);
      for (const [gen, seq] of pendingAcks) inner.sendAck(gen, seq);
    }).catch((error: unknown) => {
      events.onClose(1008, error instanceof TransportError ? error.message : 'unauthorized');
    });
    return {
      sendAck(generation: number, sequence: number) {
        if (inner) inner.sendAck(generation, sequence);
        else pendingAcks.push([generation, sequence]);
      },
      sendInputRecords(records: readonly Uint8Array[]) {
        if (!inner) throw new TransportError('network', 'Stream is not open yet');
        inner.sendInputRecords(records);
      },
      close() {
        closed = true;
        inner?.close();
      },
    };
  }

  async sendInput(session: SessionRef, records: Uint8Array): Promise<void> {
    const token = await this.token(session);
    const response = await engineFetch(session.engineUrl, '/input', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: records as BodyInit,
    });
    const result = (await response.json()) as { applied: number };
    const expected = records.byteLength / 16;
    if (result.applied !== expected) {
      throw new TransportError('protocol', `Engine applied ${result.applied} of ${expected} records`);
    }
  }

  async connectControl(session: SessionRef) {
    const token = await this.token(session);
    return connectControl(session.engineUrl, token);
  }

  async readClipboard(session: SessionRef): Promise<string> {
    const token = await this.token(session);
    const response = await engineFetch(session.engineUrl, '/clipboard', token);
    const body = (await response.json()) as { text: string };
    return body.text;
  }

  async writeClipboard(session: SessionRef, text: string): Promise<void> {
    const token = await this.token(session);
    await engineFetch(session.engineUrl, '/clipboard', token, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: text,
    });
  }

  supports(feature: HostFeature): boolean {
    return feature === 'grants' || feature === 'clipboard' || feature === 'metrics';
  }

  // GrantService -------------------------------------------------------------
  async issue(sessionId: string, scope: 'watch' | 'control'): Promise<Grant> {
    const token = await this.vault.get(sessionId);
    if (!token) throw new TransportError('unauthorized', 'No token stored for this session');
    // M1-verified: an empty JSON body yields the engine default TTL (max).
    const response = await engineFetch(this.resolveEngineUrl(sessionId), `/grants/${scope}`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const body = (await response.json()) as {
      id: string; token: string; expires_in: number; scope: 'watch' | 'control';
    };
    return { id: body.id, token: body.token, scope: body.scope, expiresInSeconds: body.expires_in };
  }

  async revoke(sessionId: string, grantId: string): Promise<void> {
    const token = await this.vault.get(sessionId);
    if (!token) throw new TransportError('unauthorized', 'No token stored for this session');
    await engineFetch(this.resolveEngineUrl(sessionId), `/grants/${encodeURIComponent(grantId)}`, token, { method: 'DELETE' });
  }
}
