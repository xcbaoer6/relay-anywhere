import { TransportError } from '../../ports/errors.js';
import type { GrantRecord, GrantStore } from '../../ports/grant-service.js';
import type { SessionStore, StoredSession } from '../../ports/session-store.js';

const DB_NAME = 'relay-anywhere';
const SESSIONS = 'sessions';
const GRANTS = 'grants';
const GRANT_SESSION = 'sessionId';
const GRANT_EXPIRY = 'expiresAt';

function storageError(message: string): TransportError {
  return new TransportError('storage', message);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    let blocked = false;
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSIONS)) {
        db.createObjectStore(SESSIONS, { keyPath: 'id' });
      }
      const grants = db.createObjectStore(GRANTS, { keyPath: ['sessionId', 'id'] });
      grants.createIndex(GRANT_SESSION, 'sessionId');
      grants.createIndex(GRANT_EXPIRY, 'expiresAt');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
    request.onerror = () => reject(storageError('Could not open local session storage'));
    request.onblocked = () => {
      blocked = true;
      reject(storageError('Close other portal tabs so local session storage can be upgraded'));
    };
  });
}

async function transact<T>(
  name: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const request = run(tx.objectStore(name));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(storageError('Local session storage transaction failed'));
    });
  } finally {
    db.close();
  }
}

export class IndexedDbSessionStore implements SessionStore, GrantStore {
  async list(): Promise<StoredSession[]> {
    const all = await transact<StoredSession[]>(SESSIONS, 'readonly', (store) => store.getAll());
    return all.sort(
      (a, b) => Number(b.favorite) - Number(a.favorite) || b.lastUsedAt - a.lastUsedAt,
    );
  }

  get(id: string): Promise<StoredSession | undefined> {
    return transact<StoredSession | undefined>(SESSIONS, 'readonly', (store) => store.get(id));
  }

  async put(session: StoredSession): Promise<void> {
    await transact(SESSIONS, 'readwrite', (store) => store.put(session));
  }

  async remove(id: string): Promise<void> {
    await transact(SESSIONS, 'readwrite', (store) => store.delete(id));
  }

  async listGrants(sessionId: string, now: number): Promise<GrantRecord[]> {
    const grants = await transact<GrantRecord[]>(GRANTS, 'readwrite', (store) => {
      const expired = store.index(GRANT_EXPIRY).openCursor(IDBKeyRange.upperBound(now));
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      return store.index(GRANT_SESSION).getAll(sessionId);
    });
    return grants
      .filter((grant) => grant.expiresAt > now)
      .sort((a, b) => a.expiresAt - b.expiresAt);
  }

  getGrant(sessionId: string, grantId: string): Promise<GrantRecord | undefined> {
    return transact<GrantRecord | undefined>(GRANTS, 'readonly', (store) =>
      store.get([sessionId, grantId]),
    );
  }

  async putGrant(grant: GrantRecord): Promise<void> {
    await transact(GRANTS, 'readwrite', (store) => store.put(grant));
  }

  async removeGrant(grant: GrantRecord): Promise<void> {
    await transact(GRANTS, 'readwrite', (store) => {
      const key = [grant.sessionId, grant.id];
      const request: IDBRequest<GrantRecord | undefined> = store.get(key);
      request.onsuccess = () => {
        if (request.result?.expiresAt === grant.expiresAt) store.delete(key);
      };
      return request;
    });
  }
}
