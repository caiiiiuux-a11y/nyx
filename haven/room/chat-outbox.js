import { randomUUIDv4 } from './random-id.js';

// Each tab owns its pending turns. Reloading that tab reopens the same outbox.
let tabId = sessionStorage.getItem('haven.chat.outbox-tab');
if (!tabId) sessionStorage.setItem('haven.chat.outbox-tab', tabId = randomUUIDv4());
let database;
function open() {
  return database ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('haven.chat.outbox', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('threads');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { database = null; reject(req.error); };
  });
}

export async function outbox(thread, items) {
  const db = await open();
  const key = tabId + '/' + thread;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('threads', items ? 'readwrite' : 'readonly');
    const store = tx.objectStore('threads');
    const req = !items ? store.get(key) : items.length ? store.put(items, key) : store.delete(key);
    tx.oncomplete = () => resolve(items ? undefined : req.result ?? []);
    tx.onabort = () => reject(tx.error);
  });
}
