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
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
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
    const host = new ScreenRelayHost(ephemeralVault);
    return { ...browser, ...shared, host, fileTransfer: host };
  }
  const sessionId = new URLSearchParams(location.search).get('s');
  if (!sessionId) return null;
  const stored = await new IndexedDbSessionStore().get(sessionId);
  if (!stored) return null;
  const host = new ScreenRelayHost(new LocalVault());
  return {
    ...browser,
    host,
    fileTransfer: host,
    session: stored,
    title: stored.label,
  };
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
