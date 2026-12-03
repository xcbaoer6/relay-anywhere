// Portal entry: build the adapter set and mount <ra-portal>.
import './ui/shared/tokens.css';
import './ui/shared/portal.css';
import { IndexedDbSessionStore } from './adapters/browser/indexeddb-store.js';
import { LocalVault } from './adapters/browser/vaults.js';
import { ScreenRelayHost } from './adapters/screen-relay/screen-relay-host.js';
import './ui/portal/portal-app.js';
import type { PortalDeps } from './ui/portal/portal-app.js';

const store = new IndexedDbSessionStore();
const vault = new LocalVault();
const host = new ScreenRelayHost(vault);

const app = document.querySelector('ra-portal') as (HTMLElement & { init(deps: PortalDeps): void }) | null;
if (app) app.init({ store, vault, host });
