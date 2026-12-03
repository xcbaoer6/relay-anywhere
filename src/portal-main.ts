import './ui/shared/tokens.css';
import './ui/shared/foundation.css';
import './ui/portal/styles.css';
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { BrowserSessionRegistry } from './adapters/browser/session-registry.js';
import { browserTheme } from './adapters/browser/theme-preference.js';
import { LocalVault } from './adapters/browser/vaults.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import { GrantManager } from './core/session/grant-manager.js';
import { PortalApp } from './ui/portal/portal-app.js';

const store = new IndexedDbSessionStore();
const vault = new LocalVault();
const host = new ScreenRelayHost(vault);

const app = document.querySelector('ra-portal');
if (app instanceof PortalApp)
  app.init({
    store,
    registry: new BrowserSessionRegistry(store, vault),
    host,
    grants: new GrantManager(host, store),
    theme: browserTheme,
    copy: async (text) => navigator.clipboard.writeText(text),
  });
