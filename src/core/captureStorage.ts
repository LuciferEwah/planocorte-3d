import type { RecordedSpaceCapture } from './roomRecorder';

const DB_NAME = 'planocorte-captures-db';
const DB_VERSION = 1;
const STORE_NAME = 'captures';

// Fallback en memoria para entornos sin IndexedDB (p. ej. tests en Bun o navegación privada estricta)
const memoryStore = new Map<string, RecordedSpaceCapture>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveRecordedCapture(capture: RecordedSpaceCapture): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryStore.set(capture.id, capture);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(capture);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('No se pudo guardar la grabación'));
    };
  });
}

export async function listRecordedCaptures(): Promise<RecordedSpaceCapture[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memoryStore.values()).sort((a, b) => b.createdAt - a.createdAt);
  }
  return new Promise<RecordedSpaceCapture[]>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      db.close();
      const rows = (req.result as RecordedSpaceCapture[]) ?? [];
      rows.sort((a, b) => b.createdAt - a.createdAt);
      resolve(rows);
    };
    req.onerror = () => {
      db.close();
      resolve([]);
    };
  });
}

export async function deleteRecordedCapture(id: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryStore.delete(id);
    return;
  }
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}
