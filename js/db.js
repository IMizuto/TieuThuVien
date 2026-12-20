/* Tiểu Thư Viện — IndexedDB storage layer (ttv-db v1)
 * Keeps book metadata separate from raw Blob files to stay light on 8 GB RAM.
 * Pre-creates translations & ocrCache stores for Steps 3 and 5 (no future migration needed).
 */

const DB_NAME = 'ttv-db';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        const books = db.createObjectStore('books', { keyPath: 'id' });
        books.createIndex('lastOpenedAt', 'lastOpenedAt', { unique: false });
        books.createIndex('addedAt', 'addedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('bookmarks')) {
        const bm = db.createObjectStore('bookmarks', { keyPath: 'id' });
        bm.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains('translations')) {
        const tr = db.createObjectStore('translations', { keyPath: 'key' });
        tr.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains('ocrCache')) {
        const ocr = db.createObjectStore('ocrCache', { keyPath: 'key' });
        ocr.createIndex('bookId', 'bookId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Không mở được IndexedDB'));
    };
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Giao dịch IndexedDB bị hủy'));
  });
}

export function uid(prefix = 'b') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** Save a new book metadata record + binary Blob atomically. */
export async function saveBook(meta, blob) {
  const db = await openDB();
  const tx = db.transaction(['books', 'files'], 'readwrite');
  tx.objectStore('books').put(meta);
  if (blob) {
    tx.objectStore('files').put({ id: meta.id, blob, type: blob.type || meta.mime || '' });
  }
  await txDone(tx);
  return meta;
}

/** Return metadata list sorted by lastOpenedAt (desc), then addedAt (desc). No Blobs loaded. */
export async function listBooks() {
  const db = await openDB();
  const tx = db.transaction('books', 'readonly');
  const items = await reqToPromise(tx.objectStore('books').getAll());
  return items.sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0));
}

export async function getBook(id) {
  const db = await openDB();
  const tx = db.transaction('books', 'readonly');
  return reqToPromise(tx.objectStore('books').get(id));
}

export async function getBookFile(id) {
  const db = await openDB();
  const tx = db.transaction('files', 'readonly');
  const rec = await reqToPromise(tx.objectStore('files').get(id));
  return rec ? rec.blob : null;
}

export async function updateBook(id, patch) {
  const db = await openDB();
  const tx = db.transaction('books', 'readwrite');
  const store = tx.objectStore('books');
  const existing = await reqToPromise(store.get(id));
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  store.put(updated);
  await txDone(tx);
  return updated;
}

/** Delete book metadata, raw Blob, bookmarks, cached translations, and OCR cache (returns backup snapshot for Undo). */
export async function deleteBook(id) {
  const db = await openDB();
  const snapTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache'], 'readonly');
  const meta = await reqToPromise(snapTx.objectStore('books').get(id));
  const fileRec = await reqToPromise(snapTx.objectStore('files').get(id));
  const bookmarks = await reqToPromise(snapTx.objectStore('bookmarks').index('bookId').getAll(id));
  const translations = await reqToPromise(snapTx.objectStore('translations').index('bookId').getAll(id));
  const ocrItems = await reqToPromise(snapTx.objectStore('ocrCache').index('bookId').getAll(id));
  await txDone(snapTx);

  if (!meta) return null;

  const delTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache'], 'readwrite');
  delTx.objectStore('books').delete(id);
  delTx.objectStore('files').delete(id);
  const bmStore = delTx.objectStore('bookmarks');
  bookmarks.forEach((b) => bmStore.delete(b.id));
  const trStore = delTx.objectStore('translations');
  translations.forEach((t) => trStore.delete(t.key));
  const ocrStore = delTx.objectStore('ocrCache');
  ocrItems.forEach((o) => ocrStore.delete(o.key));
  await txDone(delTx);

  return { meta, fileRec, bookmarks, translations, ocrItems };
}

export async function restoreBook(snapshot) {
  if (!snapshot || !snapshot.meta) return null;
  const db = await openDB();
  const tx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache'], 'readwrite');
  tx.objectStore('books').put(snapshot.meta);
  if (snapshot.fileRec) tx.objectStore('files').put(snapshot.fileRec);
  const bmStore = tx.objectStore('bookmarks');
  (snapshot.bookmarks || []).forEach((b) => bmStore.put(b));
  const trStore = tx.objectStore('translations');
  (snapshot.translations || []).forEach((t) => trStore.put(t));
  const ocrStore = tx.objectStore('ocrCache');
  (snapshot.ocrItems || []).forEach((o) => ocrStore.put(o));
  await txDone(tx);
  return snapshot.meta;
}

export async function listBookmarks(bookId) {
  const db = await openDB();
  const tx = db.transaction('bookmarks', 'readonly');
  const items = await reqToPromise(tx.objectStore('bookmarks').index('bookId').getAll(bookId));
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function addBookmark(bookmark) {
  const db = await openDB();
  const record = { id: bookmark.id || uid('bm'), createdAt: Date.now(), ...bookmark };
  const tx = db.transaction('bookmarks', 'readwrite');
  tx.objectStore('bookmarks').put(record);
  await txDone(tx);
  return record;
}

export async function deleteBookmark(id) {
  const db = await openDB();
  const tx = db.transaction('bookmarks', 'readwrite');
  tx.objectStore('bookmarks').delete(id);
  await txDone(tx);
}

/* ---- Translations cache CRUD (ttv-db v1 `translations` store) ---- */

export async function getTranslation(key) {
  const db = await openDB();
  const tx = db.transaction('translations', 'readonly');
  return reqToPromise(tx.objectStore('translations').get(key));
}

export async function getTranslationsByKeys(keys = []) {
  const map = new Map();
  if (!keys.length) return map;
  const db = await openDB();
  const tx = db.transaction('translations', 'readonly');
  const store = tx.objectStore('translations');
  await Promise.all(
    keys.map((k) =>
      reqToPromise(store.get(k)).then((rec) => {
        if (rec && typeof rec.dst === 'string') map.set(k, rec);
      })
    )
  );
  await txDone(tx);
  return map;
}

export async function putTranslation(record) {
  const db = await openDB();
  const tx = db.transaction('translations', 'readwrite');
  tx.objectStore('translations').put(record);
  await txDone(tx);
  return record;
}

export async function putTranslationsBatch(records = []) {
  if (!records.length) return;
  const db = await openDB();
  const tx = db.transaction('translations', 'readwrite');
  const store = tx.objectStore('translations');
  records.forEach((rec) => store.put(rec));
  await txDone(tx);
}

export async function getTranslationsByBook(bookId) {
  const db = await openDB();
  const tx = db.transaction('translations', 'readonly');
  return reqToPromise(tx.objectStore('translations').index('bookId').getAll(bookId));
}

export async function countTranslations() {
  const db = await openDB();
  const tx = db.transaction('translations', 'readonly');
  return reqToPromise(tx.objectStore('translations').count());
}

export async function deleteTranslationsByBook(bookId) {
  const db = await openDB();
  const readTx = db.transaction('translations', 'readonly');
  const items = await reqToPromise(readTx.objectStore('translations').index('bookId').getAll(bookId));
  await txDone(readTx);
  if (!items.length) return 0;
  const delTx = db.transaction('translations', 'readwrite');
  const store = delTx.objectStore('translations');
  items.forEach((it) => store.delete(it.key));
  await txDone(delTx);
  return items.length;
}

export async function clearAllTranslations() {
  const db = await openDB();
  const tx = db.transaction('translations', 'readwrite');
  tx.objectStore('translations').clear();
  await txDone(tx);
}

/* ---- OCR cache CRUD (ttv-db v1 `ocrCache` store) ---- */

export async function getOcrPage(key) {
  const db = await openDB();
  const tx = db.transaction('ocrCache', 'readonly');
  return reqToPromise(tx.objectStore('ocrCache').get(key));
}

export async function putOcrPage(record) {
  const db = await openDB();
  const tx = db.transaction('ocrCache', 'readwrite');
  tx.objectStore('ocrCache').put(record);
  await txDone(tx);
  return record;
}

export async function getOcrByBook(bookId) {
  const db = await openDB();
  const tx = db.transaction('ocrCache', 'readonly');
  return reqToPromise(tx.objectStore('ocrCache').index('bookId').getAll(bookId));
}

export async function countOcrPages() {
  const db = await openDB();
  const tx = db.transaction('ocrCache', 'readonly');
  return reqToPromise(tx.objectStore('ocrCache').count());
}

export async function deleteOcrByBook(bookId) {
  const db = await openDB();
  const readTx = db.transaction('ocrCache', 'readonly');
  const items = await reqToPromise(readTx.objectStore('ocrCache').index('bookId').getAll(bookId));
  await txDone(readTx);
  if (!items.length) return 0;
  const delTx = db.transaction('ocrCache', 'readwrite');
  const store = delTx.objectStore('ocrCache');
  items.forEach((it) => store.delete(it.key));
  await txDone(delTx);
  return items.length;
}

export async function clearAllOcr() {
  const db = await openDB();
  const tx = db.transaction('ocrCache', 'readwrite');
  tx.objectStore('ocrCache').clear();
  await txDone(tx);
}

/* ---- Backup / Restore helpers (metadata, bookmarks, translations, ocrCache — no binary Blobs) ---- */

export async function dumpBackupData() {
  const db = await openDB();
  const tx = db.transaction(['books', 'bookmarks', 'translations', 'ocrCache'], 'readonly');
  const [books, bookmarks, translations, ocrCache] = await Promise.all([
    reqToPromise(tx.objectStore('books').getAll()),
    reqToPromise(tx.objectStore('bookmarks').getAll()),
    reqToPromise(tx.objectStore('translations').getAll()),
    reqToPromise(tx.objectStore('ocrCache').getAll())
  ]);
  await txDone(tx);
  return { books, bookmarks, translations, ocrCache };
}

export async function mergeBackupData({ books = [], bookmarks = [], translations = [], ocrCache = [] } = {}) {
  const db = await openDB();
  const tx = db.transaction(['books', 'bookmarks', 'translations', 'ocrCache'], 'readwrite');
  const bStore = tx.objectStore('books');
  const bmStore = tx.objectStore('bookmarks');
  const trStore = tx.objectStore('translations');
  const oStore = tx.objectStore('ocrCache');

  let bCount = 0;
  for (const b of books) {
    if (b && b.id) { bStore.put(b); bCount++; }
  }
  let bmCount = 0;
  for (const bm of bookmarks) {
    if (bm && bm.id) { bmStore.put(bm); bmCount++; }
  }
  let trCount = 0;
  for (const tr of translations) {
    if (tr && tr.key) { trStore.put(tr); trCount++; }
  }
  let oCount = 0;
  for (const o of ocrCache) {
    if (o && o.key) { oStore.put(o); oCount++; }
  }
  await txDone(tx);
  return { books: bCount, bookmarks: bmCount, translations: trCount, ocrCache: oCount };
}
