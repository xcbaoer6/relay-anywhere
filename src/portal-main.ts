import './ui/shared/tokens.css';
import './ui/shared/foundation.css';
import './ui/portal/styles.css';
import { installPageGuards } from './ui/shared/page-guards.js';

installPageGuards();
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { BrowserSessionRegistry } from './adapters/browser/session-registry.js';
import { takePortalLinkToken } from './adapters/browser/shared-session.js';
import { browserTheme } from './adapters/browser/theme-preference.js';
import { LocalVault } from './adapters/browser/vaults.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import { GrantManager } from './core/session/grant-manager.js';
import { PortalApp } from './ui/portal/portal-app.js';

const store = new IndexedDbSessionStore();
const vault = new LocalVault();
const host = new ScreenRelayHost(vault);
const registry = new BrowserSessionRegistry(store, vault);

/**
 * A portal link carrying the co-located engine's token (`#token=…`)
 * registers that engine as the local session before the portal loads:
 * an existing same-origin session just gets its token refreshed (the
 * engine token rotates whenever the engine restarts). A bad link must
 * never keep the portal from opening, so failures are swallowed here.
 */
async function bootstrapLinkSession(): Promise<void> {
  const token = takePortalLinkToken();
  if (!token) return;
  try {
    const local = (await store.list()).find((session) => session.engineUrl === '');
    if (local) await vault.put(local.id, token);
    else await registry.registerLocal(token);
  } catch {
    // Ignored: the portal still opens; the session can be added by hand.
  }
}

const app = document.querySelector('ra-portal');
if (app instanceof PortalApp) {
  void bootstrapLinkSession().then(() =>
    app.init({
      store,
      registry,
      host,
      grants: new GrantManager(host, store),
      theme: browserTheme,
      copy: async (text) => navigator.clipboard.writeText(text),
    }),
  );
}
