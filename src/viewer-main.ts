// Viewer entry: resolve how this page was opened, then mount <ra-viewer>.
//   ?s=<sessionId>   portal flow: session metadata from the local store,
//                    token from the on-device vault.
//   #token=<t>&scope=watch|control
//                    shared/direct link: token lives in memory only, and the
//                    fragment is scrubbed from the address bar immediately.
import './ui/shared/tokens.css';
import './ui/shared/viewer.css';
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { LocalVault, MemoryVault } from './adapters/browser/vaults.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import { isSessionToken } from './ui/shared/format.js';
import './ui/viewer/viewer-app.js';
import type { ViewerDeps } from './ui/viewer/viewer-app.js';
import type { SessionRef } from './ports/host-transport.js';

const LINK_SESSION_ID = 'link-session';

async function resolveEntry(): Promise<ViewerDeps | null> {
  const hash = new URLSearchParams(location.hash.slice(1));
  const linkToken = hash.get('token');
  if (linkToken) {
    const scopeParam = hash.get('scope');
    history.replaceState(null, '', location.pathname + location.search);
    const vault = new MemoryVault();
    await vault.put(LINK_SESSION_ID, linkToken);
    const scope: SessionRef['scope'] =
      scopeParam === 'watch' || scopeParam === 'control'
        ? scopeParam
        : isSessionToken(linkToken) ? 'full' : 'control';
    return {
      host: new ScreenRelayHost(vault),
      session: { id: LINK_SESSION_ID, engineUrl: '', scope },
      title: scope === 'watch' ? '共享会话（观看）' : '共享会话',
    };
  }
  const sessionId = new URLSearchParams(location.search).get('s');
  if (sessionId) {
    const store = new IndexedDbSessionStore();
    const stored = await store.get(sessionId);
    if (stored) {
      return {
        host: new ScreenRelayHost(new LocalVault()),
        session: { id: stored.id, engineUrl: stored.engineUrl, scope: stored.scope },
        title: stored.label,
      };
    }
  }
  return null;
}

const app = document.querySelector('ra-viewer') as (HTMLElement & { init(deps: ViewerDeps): void }) | null;
if (app) {
  void resolveEntry().then((deps) => {
    if (deps) app.init(deps);
    else location.href = 'index.html';
  });
}
