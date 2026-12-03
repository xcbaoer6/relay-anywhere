// SessionStore on IndexedDB: metadata only, one object store keyed by id.
import type { SessionStore, StoredSession } from '../../ports/session-store.js';

const DB_NAME = 'relay-anywhere';
const STORE = 'sessions';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function request<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const req = run(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  }));
}

export class IndexedDbSessionStore implements SessionStore {
  async list(): Promise<StoredSession[]> {
    const all = await request<StoredSession[]>((store) => store.getAll() as IDBRequest<StoredSession[]>);
    return all.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.lastUsedAt - a.lastUsedAt);
  }

  async get(id: string): Promise<StoredSession | undefined> {
    return request<StoredSession | undefined>(
      (store) => store.get(id) as IDBRequest<StoredSession | undefined>,
    );
  }

  async put(session: StoredSession): Promise<void> {
    await request((store) => store.put(session));
  }

  async remove(id: string): Promise<void> {
    await request((store) => store.delete(id));
  }
}
