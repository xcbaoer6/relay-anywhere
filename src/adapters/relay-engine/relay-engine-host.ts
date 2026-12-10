// Host adapter for the self-built engine (engine/ in this repo).
// It speaks the same NSL1 baseline as the upstream engine — that
// whole surface is inherited from ScreenRelayHost — and adds the
// extension surface only this engine has: codec negotiation and
// remote pointer positions on the stream, keyframe requests, the
// /files channel, clipboard images, the /audio channel and runtime
// capture retargeting (/windows + /capture/target).
//
// Which adapter a session gets is decided by the engine's own
// /capabilities answer (probe().engine === 'relay-engine'); the
// composition root seeds this adapter with that probe, and every
// later probe refreshes the cached capabilities that supports()
// reads.
import { checkClipboardImage } from '../../core/clipboard/image.js';
import { chooseNegotiatedCodec } from '../../core/frames/codec.js';
import type { CredentialVault } from '../../ports/credential-vault.js';
import { TransportError } from '../../ports/errors.js';
import type { FileSource } from '../../ports/file-transfer.js';
import type {
  AudioEvents,
  AudioHandle,
  CaptureTargetSelection,
  HostFeature,
  HostWindow,
  SessionProbe,
  SessionRef,
} from '../../ports/host-transport.js';
import { engineFetch } from '../screen-relay/http-client.js';
import { responseObject } from '../screen-relay/http-response.js';
import { ScreenRelayHost } from '../screen-relay/screen-relay-host.js';
import { openAudioChannel } from './audio-channel.js';
import { sendFileOverChannel } from './file-channel.js';

/** Representative HEVC Main string used only to ask the browser
 *  whether HEVC decoding exists at all; the exact string of a real
 *  stream is derived from its keyframe by the frame pipeline. */
const HEVC_PROBE_CODEC = 'hvc1.1.6.L93.B0';

let hevcSupport: Promise<boolean> | null = null;
function browserCanDecodeHevc(): Promise<boolean> {
  if (!hevcSupport) {
    hevcSupport = (async () => {
      if (typeof VideoDecoder === 'undefined') return false;
      try {
        const support = await VideoDecoder.isConfigSupported({ codec: HEVC_PROBE_CODEC });
        return support.supported === true;
      } catch {
        return false;
      }
    })();
  }
  return hevcSupport;
}

export class RelayEngineHost extends ScreenRelayHost {
  private readonly capabilities = new Map<string, SessionProbe>();

  constructor(vault: CredentialVault, seed?: { sessionId: string; probe: SessionProbe }) {
    super(vault);
    if (seed) this.capabilities.set(seed.sessionId, seed.probe);
  }

  override async probe(session: SessionRef): Promise<SessionProbe> {
    const probe = await super.probe(session);
    if (probe.reachable) this.capabilities.set(session.id, probe);
    return probe;
  }

  private cached(session: SessionRef): SessionProbe | undefined {
    return this.capabilities.get(session.id);
  }

  override supports(feature: HostFeature): boolean {
    // supports() is synchronous and session-less (the HostTransport
    // shape), so extension features read the most recent probe of
    // any session this adapter serves — in practice the viewer
    // serves exactly one session per adapter instance.
    const latest = [...this.capabilities.values()].at(-1);
    switch (feature) {
      case 'clipboard-image':
        return latest?.clipboardImage === true;
      case 'files':
        return latest?.files === true;
      case 'audio':
        return latest?.audio === true;
      case 'windows':
        return latest?.engine === 'relay-engine';
      default:
        return super.supports(feature);
    }
  }

  /** Stream URL negotiation. cursor=1 opts this stream into remote
   *  pointer-position messages (the engine withholds them from
   *  viewers that do not ask, so older viewers never see a message
   *  type they cannot parse). Codec: when the engine is streaming
   *  HEVC and this browser cannot decode it, also ask for the H.264
   *  fallback. */
  protected override async streamQuery(session: SessionRef): Promise<string> {
    const probe = await this.probe(session);
    if (!probe.reachable || !probe.codec) return 'cursor=1';
    const codec = chooseNegotiatedCodec(probe.codec, probe.codecs, await browserCanDecodeHevc());
    return codec ? `cursor=1&codec=${codec}` : 'cursor=1';
  }

  protected override keyframeRequestsEnabled(): boolean {
    return true;
  }

  override async writeClipboard(session: SessionRef, text: string): Promise<void> {
    const token = await this.fullToken(session);
    const response = await engineFetch(session.engineUrl, '/clipboard', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const { ok } = await responseObject(response);
    if (ok !== true) {
      throw new TransportError('protocol', 'The engine did not confirm the clipboard write');
    }
  }

  override async readClipboardImage(session: SessionRef): Promise<Blob | null> {
    const token = await this.fullToken(session);
    let response: Response;
    try {
      response = await engineFetch(session.engineUrl, '/clipboard/image', token);
    } catch (error) {
      // The engine answers 404 when the clipboard holds no image.
      if (error instanceof TransportError && error.status === 404) return null;
      throw error;
    }
    const blob = await response.blob();
    return blob.type === 'image/png' ? blob : null;
  }

  override async writeClipboardImage(session: SessionRef, image: Blob): Promise<void> {
    const bytes = new Uint8Array(await image.arrayBuffer());
    const checked = checkClipboardImage(bytes);
    if ('error' in checked || checked.kind !== 'png') {
      throw new TransportError('unsupported', 'The engine clipboard accepts PNG images only');
    }
    const token = await this.fullToken(session);
    await engineFetch(session.engineUrl, '/clipboard/image', token, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: bytes as BodyInit,
    });
  }

  override async sendFile(
    session: SessionRef,
    file: FileSource,
    onProgress: (sentBytes: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const token = await this.fullToken(session);
    await sendFileOverChannel(session, token, file, this.cached(session)?.filesMaxBytes, onProgress, signal);
  }

  override openAudio(session: SessionRef, events: AudioEvents): AudioHandle {
    if (this.cached(session)?.audio !== true) {
      throw new TransportError('unsupported', 'The engine audio channel is not enabled');
    }
    return openAudioChannel(session.engineUrl, this.token(session), events);
  }

  override async listWindows(session: SessionRef): Promise<HostWindow[]> {
    const token = await this.fullToken(session);
    const response = await engineFetch(session.engineUrl, '/windows', token);
    const { windows } = await responseObject(response);
    if (!Array.isArray(windows)) {
      throw new TransportError('protocol', 'The engine did not return a window list');
    }
    const out: HostWindow[] = [];
    for (const entry of windows) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { id, title, x, y, width, height } = entry as Record<string, unknown>;
      if (
        typeof id === 'number' &&
        typeof width === 'number' &&
        typeof height === 'number' &&
        typeof x === 'number' &&
        typeof y === 'number'
      ) {
        out.push({ id, title: typeof title === 'string' ? title : '', x, y, width, height });
      }
    }
    return out;
  }

  override async setCaptureTarget(
    session: SessionRef,
    target: CaptureTargetSelection,
  ): Promise<void> {
    const token = await this.fullToken(session);
    const body =
      target.kind === 'fullscreen'
        ? { target: 'fullscreen' }
        : { target: 'window', windowId: target.windowId };
    const response = await engineFetch(session.engineUrl, '/capture/target', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const { accepted } = await responseObject(response);
    if (accepted !== true) {
      throw new TransportError('protocol', 'The engine did not accept the capture target');
    }
  }
}
