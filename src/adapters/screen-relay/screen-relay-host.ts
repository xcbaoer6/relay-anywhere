import { INPUT_SIZE, MAX_INPUT_BATCH } from '../../core/protocol/input-records.js';
import type { CredentialVault } from '../../ports/credential-vault.js';
import { TransportError } from '../../ports/errors.js';
import type { FileSource, FileTransfer } from '../../ports/file-transfer.js';
import type { GrantRecord, GrantScope, GrantService, GrantTtl } from '../../ports/grant-service.js';
import type {
  AudioEvents,
  AudioHandle,
  CaptureTargetSelection,
  HostFeature,
  HostTransport,
  HostWindow,
  SessionProbe,
  SessionRef,
  SnapshotRef,
  StreamEvents,
  StreamMode,
} from '../../ports/host-transport.js';
import { connectControl } from './control-connection.js';
import { GrantClient } from './grant-client.js';
import { engineFetch } from './http-client.js';
import { readCapabilities, readSnapshot, responseObject } from './http-response.js';
import { openStreamConnection } from './stream-connection.js';

export class ScreenRelayHost implements HostTransport, GrantService, FileTransfer {
  private readonly grants = new GrantClient();

  constructor(private readonly vault: CredentialVault) {}

  protected async token(session: SessionRef): Promise<string> {
    const token = await this.vault.get(session.id);
    if (!token) throw new TransportError('unauthorized', 'No credential stored for this session');
    return token;
  }

  protected fullToken(session: SessionRef): Promise<string> {
    if (session.scope !== 'full') {
      throw new TransportError('unauthorized', 'This operation requires the session credential');
    }
    return this.token(session);
  }

  /** Extra /stream query for engine-specific negotiation, computed
   *  while the stream opens. The upstream engine needs none. */
  protected streamQuery(_session: SessionRef): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  /** Whether this engine understands keyframe requests (NSL1 type 8).
   *  The upstream protocol has no such message, so requests are
   *  dropped here rather than sent into the unknown. */
  protected keyframeRequestsEnabled(): boolean {
    return false;
  }

  async probe(session: SessionRef): Promise<SessionProbe> {
    const started = performance.now();
    try {
      const token = await this.fullToken(session);
      const response = await engineFetch(session.engineUrl, '/capabilities', token, {}, 5000);
      const capabilities = await readCapabilities(response);
      return {
        reachable: true,
        latencyMs: Math.round(performance.now() - started),
        ...capabilities,
      };
    } catch (error) {
      return {
        reachable: false,
        reason: error instanceof TransportError ? error.kind : 'unknown',
      };
    }
  }

  async getSnapshot(session: SessionRef): Promise<SnapshotRef> {
    const token = await this.fullToken(session);
    const shot = await engineFetch(session.engineUrl, '/screenshot.png', token);
    const { blob, width, height } = await readSnapshot(shot);
    return { url: URL.createObjectURL(blob), width, height, takenAt: Date.now() };
  }

  openStream(session: SessionRef, mode: StreamMode, events: StreamEvents) {
    // Token lookup can finish after the caller has switched sessions or modes.
    let inner: ReturnType<typeof openStreamConnection> | null = null;
    let closed = false;
    void Promise.all([this.token(session), this.streamQuery(session)])
      .then(([token, query]) => {
        if (closed) return;
        if (mode === 'claim' && session.scope === 'watch') {
          throw new TransportError('unauthorized', 'A watch grant cannot own input');
        }
        inner = openStreamConnection(session, token, mode, events, query);
      })
      .catch((error: unknown) => {
        if (!closed) {
          events.onClose(
            error instanceof TransportError
              ? error
              : new TransportError('network', 'Could not open stream'),
          );
        }
      });
    return {
      sendAck(generation: number, sequence: number, waitMicros?: number) {
        inner?.sendAck(generation, sequence, waitMicros);
      },
      sendKeyframeRequest: () => {
        if (this.keyframeRequestsEnabled()) inner?.sendKeyframeRequest();
      },
      sendInputBatch(batch: Uint8Array) {
        if (!inner) throw new TransportError('network', 'Stream is not open yet');
        inner.sendInputBatch(batch);
      },
      close() {
        closed = true;
        inner?.close();
      },
    };
  }

  async sendInput(session: SessionRef, records: Uint8Array): Promise<void> {
    const expected = records.byteLength / INPUT_SIZE;
    if (!Number.isInteger(expected) || expected < 1 || expected > MAX_INPUT_BATCH) {
      throw new TransportError('protocol', 'Invalid HTTP input batch length');
    }
    const token = await this.fullToken(session);
    const response = await engineFetch(session.engineUrl, '/input', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: records as BodyInit,
    });
    const { applied } = await responseObject(response);
    if (applied !== expected) {
      throw new TransportError('protocol', 'The engine did not apply the entire input batch');
    }
  }

  async connectControl(session: SessionRef) {
    if (session.scope === 'watch') {
      throw new TransportError('unauthorized', 'A watch grant cannot own input');
    }
    const token = await this.token(session);
    return connectControl(session.engineUrl, token);
  }

  async readClipboard(session: SessionRef): Promise<string> {
    const token = await this.fullToken(session);
    const response = await engineFetch(session.engineUrl, '/clipboard', token);
    const { text } = await responseObject(response);
    if (typeof text !== 'string') {
      throw new TransportError('protocol', 'The engine did not return clipboard text');
    }
    return text;
  }

  async writeClipboard(session: SessionRef, text: string): Promise<void> {
    const token = await this.fullToken(session);
    const response = await engineFetch(session.engineUrl, '/clipboard', token, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: text,
    });
    const { length } = await responseObject(response);
    if (length !== new TextEncoder().encode(text).byteLength) {
      throw new TransportError('protocol', 'The engine did not write all clipboard text');
    }
  }

  // The upstream protocol's clipboard endpoint carries text only
  // (PROTOCOL.md "Endpoints": GET|POST /clipboard is a text payload),
  // and no endpoint or stream message accepts files or images. The
  // image/file methods therefore report 'unsupported' honestly; the
  // capability flags keep the UI from offering them. If the upstream
  // grows a channel, only this adapter changes.
  async readClipboardImage(_session: SessionRef): Promise<Blob | null> {
    throw new TransportError('unsupported', 'The engine clipboard carries text only');
  }

  async writeClipboardImage(_session: SessionRef, _image: Blob): Promise<void> {
    throw new TransportError('unsupported', 'The engine clipboard carries text only');
  }

  async sendFile(
    _session: SessionRef,
    _file: FileSource,
    _onProgress: (sentBytes: number) => void,
    _signal: AbortSignal,
  ): Promise<void> {
    throw new TransportError('unsupported', 'The engine has no file transfer channel');
  }

  // The upstream engine has no audio channel and no runtime capture
  // retargeting either; same honest-unsupported treatment.
  openAudio(_session: SessionRef, _events: AudioEvents): AudioHandle {
    throw new TransportError('unsupported', 'The engine has no audio channel');
  }

  async listWindows(_session: SessionRef): Promise<HostWindow[]> {
    throw new TransportError('unsupported', 'The engine cannot retarget capture');
  }

  async setCaptureTarget(
    _session: SessionRef,
    _target: CaptureTargetSelection,
  ): Promise<void> {
    throw new TransportError('unsupported', 'The engine cannot retarget capture');
  }

  supports(feature: HostFeature): boolean {
    return feature === 'grants' || feature === 'clipboard' || feature === 'metrics';
  }

  async issue(session: SessionRef, scope: GrantScope, ttl: GrantTtl): Promise<GrantRecord> {
    return this.grants.issue(session, await this.fullToken(session), scope, ttl);
  }

  async revoke(session: SessionRef, grantId: string): Promise<void> {
    await this.grants.revoke(session, await this.fullToken(session), grantId);
  }

  canCopy(grant: GrantRecord): boolean {
    return this.grants.canCopy(grant);
  }

  copyLink(grant: GrantRecord | Promise<GrantRecord>): Promise<void> {
    return this.grants.copyLink(grant);
  }
}
