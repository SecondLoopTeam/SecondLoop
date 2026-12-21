/**
 * Local, on-device protection for unsaved review drafts (Issue #52 §2).
 *
 * The review modals let an operator rewrite an artifact without committing it. Until they
 * hit 保存/放行 those bytes exist only in React state; a refresh, a tab crash or an accidental
 * close lost them. This module keeps a copy in IndexedDB so reopening the same run's node
 * restores the last uncommitted edit.
 *
 * It is deliberately generic: a key + a string, no knowledge of artifacts or graphs. The
 * stage-B batch review desk can reuse it by giving each row its own key. Everything degrades
 * to a no-op when IndexedDB is unavailable (private mode, a stripped-down test env): draft
 * protection is a safety net, never a prerequisite for the editor working.
 */

const DB_NAME = 'secondloop-drafts';
const STORE = 'drafts';
const DB_VERSION = 1;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

/** Persist one draft string. A failure is swallowed: the editor still works in memory. */
export async function saveLocalDraft(key: string, value: string): Promise<void> {
  const db = await openDb();
  if (db === null) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

/** Read a draft back, or `null` when none was stored / storage is unavailable. */
export async function loadLocalDraft(key: string): Promise<string | null> {
  const db = await openDb();
  if (db === null) return null;
  const value = await new Promise<string | null>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(key);
      request.onsuccess = () =>
        resolve(typeof request.result === 'string' ? request.result : null);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  db.close();
  return value;
}

/** Drop a draft once it has been committed (or the operator discards it). */
export async function clearLocalDraft(key: string): Promise<void> {
  const db = await openDb();
  if (db === null) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}
