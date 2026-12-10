import './ui/shared/tokens.css';
import './ui/shared/foundation.css';
import './ui/viewer/styles.css';
import { installPageGuards } from './ui/shared/page-guards.js';

installPageGuards();
import { browserEnhancePreference } from './adapters/browser/enhance-preference.js';
import { createFrameEnhancer } from './adapters/browser/frame-enhancer.js';
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { browserKeyPreferences } from './adapters/browser/key-preferences.js';
import { browserLanguage } from './adapters/browser/language-preference.js';
import { resolveSharedSession } from './adapters/browser/shared-session.js';
import { browserTheme } from './adapters/browser/theme-preference.js';
import { LocalVault, MemoryVault } from './adapters/browser/vaults.js';
import { WebCodecsDecoder } from './adapters/browser/webcodecs-decoder.js';
import { RelayEngineHost } from './adapters/relay-engine/relay-engine-host.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import type { CredentialVault } from './ports/credential-vault.js';
import type { SessionRef } from './ports/host-transport.js';
import { I18n } from './ui/shared/i18n.js';
import { ViewerApp, type ViewerDeps } from './ui/viewer/viewer-app.js';

const i18n = new I18n(browserLanguage);

async function resolveEntry(): Promise<ViewerDeps | null> {
  const browser = {
    theme: browserTheme,
    keys: browserKeyPreferences,
    enhance: browserEnhancePreference,
    i18n,
    createDecoder: (canvas: HTMLCanvasElement) =>
      WebCodecsDecoder.supported() ? new WebCodecsDecoder(canvas) : null,
    createEnhancer: () =>
      createFrameEnhancer(new URL('models/fsrcnn-small-x2.bin', location.href).href),
  };
  const ephemeralVault = new MemoryVault();
  const shared = await resolveSharedSession(ephemeralVault);
  if (shared) {
    const host = await chooseHost(ephemeralVault, shared.session);
    return { ...browser, ...shared, host, fileTransfer: host };
  }
  const sessionId = new URLSearchParams(location.search).get('s');
  if (!sessionId) return null;
  const stored = await new IndexedDbSessionStore().get(sessionId);
  if (!stored) return null;
  const vault = new LocalVault();
  const host = await chooseHost(vault, stored);
  return {
    ...browser,
    host,
    fileTransfer: host,
    session: stored,
    title: stored.label,
  };
}

/**
 * Pick the host adapter by the engine's own capabilities answer:
 * an engine that names itself 'relay-engine' gets the extension
 * adapter seeded with that probe; anything else (the upstream
 * engine, or an engine that cannot be probed) keeps the baseline
 * adapter and its exact current behaviour.
 */
async function chooseHost(
  vault: CredentialVault,
  session: SessionRef,
): Promise<ScreenRelayHost> {
  const bootstrap = new ScreenRelayHost(vault);
  const probe = await bootstrap.probe(session).catch(() => null);
  if (probe?.reachable && probe.engine === 'relay-engine') {
    return new RelayEngineHost(vault, { sessionId: session.id, probe });
  }
  return bootstrap;
}

const app = document.querySelector('ra-viewer');
if (app instanceof ViewerApp) {
  void Promise.all([resolveEntry(), i18n.init()]).then(
    ([deps]) => {
      if (deps) app.init(deps);
      else location.replace('./');
    },
    () => {
      location.replace('./');
    },
  );
}
