import './ui/shared/tokens.css';
import './ui/shared/foundation.css';
import './ui/viewer/styles.css';
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { browserKeyPreferences } from './adapters/browser/key-preferences.js';
import { resolveSharedSession } from './adapters/browser/shared-session.js';
import { browserTheme } from './adapters/browser/theme-preference.js';
import { LocalVault, MemoryVault } from './adapters/browser/vaults.js';
import { WebCodecsDecoder } from './adapters/browser/webcodecs-decoder.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import { ViewerApp, type ViewerDeps } from './ui/viewer/viewer-app.js';

async function resolveEntry(): Promise<ViewerDeps | null> {
  const browser = {
    theme: browserTheme,
    keys: browserKeyPreferences,
    createDecoder: (canvas: HTMLCanvasElement) =>
      WebCodecsDecoder.supported() ? new WebCodecsDecoder(canvas) : null,
  };
  const ephemeralVault = new MemoryVault();
  const shared = await resolveSharedSession(ephemeralVault);
  if (shared) return { ...browser, ...shared, host: new ScreenRelayHost(ephemeralVault) };
  const sessionId = new URLSearchParams(location.search).get('s');
  if (!sessionId) return null;
  const stored = await new IndexedDbSessionStore().get(sessionId);
  if (!stored) return null;
  return {
    ...browser,
    host: new ScreenRelayHost(new LocalVault()),
    session: stored,
    title: stored.label,
  };
}

const app = document.querySelector('ra-viewer');
if (app instanceof ViewerApp) {
  void resolveEntry().then(
    (deps) => {
      if (deps) app.init(deps);
      else location.replace('./');
    },
    () => {
      location.replace('./');
    },
  );
}
