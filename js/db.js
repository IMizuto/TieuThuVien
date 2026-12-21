/* Tiểu Thư Viện — IndexedDB storage layer (ttv-db v3)
 * Keeps book metadata separate from raw Blob files to stay light on 8 GB RAM.
 * v2 adds `glossary` (two-tier: bookId or '*') & `dictCache` stores without touching v1 data.
 * v3 adds `chapterKey` index on `translations` plus `manual`/dynamic-glossary fields (additive, lossless).
 */

const DB_NAME = 'ttv-db';
const DB_VERSION = 3;
const FP_CHUNK_BYTES = 65536;

export const GLOSSARY_TYPES = ['character', 'place', 'term', 'skill', 'title'];
const TRANSIENT_TR_RE = /^(Đang dịch|Đang thử lại|Lỗi dịch|Lỗi:)/i;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function sha256Bytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const len = bytes.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
  return out;
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function sha256HexPure(bytes) {
  return bytesToHex(sha256Bytes(bytes));
}

export async function sha256Hex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', arr);
      return bytesToHex(new Uint8Array(digest));
    } catch (_) {}
  }
  return sha256HexPure(arr);
}

/**
 * Compute lightweight deterministic book fingerprint (`fp1:<size>:<32hex>`).
 * Reads at most 64 KB from head + 64 KB from tail to stay RAM 8 GB safe.
 */
export async function computeBookFingerprint(blob) {
  if (!blob || typeof blob.size !== 'number') return '';
  const size = Number(blob.size) || 0;
  const headLen = Math.min(size, FP_CHUNK_BYTES);
  const headBuf = headLen > 0 ? new Uint8Array(await blob.slice(0, headLen).arrayBuffer()) : new Uint8Array(0);
  const tailStart = Math.max(FP_CHUNK_BYTES, size - FP_CHUNK_BYTES);
  const tailBuf = size > FP_CHUNK_BYTES
    ? new Uint8Array(await blob.slice(tailStart, size).arrayBuffer())
    : new Uint8Array(0);
  const prefix = new TextEncoder().encode(`fp1|${size}|`);
  const combined = new Uint8Array(prefix.length + headBuf.length + tailBuf.length);
  combined.set(prefix, 0);
  combined.set(headBuf, prefix.length);
  combined.set(tailBuf, prefix.length + headBuf.length);
  const hex = await sha256Hex(combined);
  return `fp1:${size}:${hex.slice(0, 32)}`;
}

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
        tr.createIndex('chapterKey', 'chapterKey', { unique: false });
      } else if (req.transaction) {
        const tr = req.transaction.objectStore('translations');
        if (!tr.indexNames.contains('chapterKey')) {
          tr.createIndex('chapterKey', 'chapterKey', { unique: false });
        }
      }
      if (!db.objectStoreNames.contains('ocrCache')) {
        const ocr = db.createObjectStore('ocrCache', { keyPath: 'key' });
        ocr.createIndex('bookId', 'bookId', { unique: false });
      }
      // v2 stores (safe additive migration; preserves all v1 data)
      if (!db.objectStoreNames.contains('glossary')) {
        const gl = db.createObjectStore('glossary', { keyPath: 'id' });
        gl.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains('dictCache')) {
        const dc = db.createObjectStore('dictCache', { keyPath: 'key' });
        dc.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Không mở được IndexedDB'));
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('CSDL IndexedDB đang mở ở tab khác. Hãy đóng các tab Tiểu Thư Viện khác rồi tải lại trang.'));
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        dbPromise = null;
      };
      resolve(db);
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
  const record = {
    updatedAt: meta.updatedAt || meta.lastOpenedAt || meta.addedAt || Date.now(),
    ...meta
  };
  const tx = db.transaction(['books', 'files'], 'readwrite');
  tx.objectStore('books').put(record);
  if (blob) {
    tx.objectStore('files').put({ id: record.id, blob, type: blob.type || record.mime || '' });
  }
  await txDone(tx);
  return record;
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
  const updated = { ...existing, ...patch, updatedAt: patch.updatedAt ?? Date.now() };
  store.put(updated);
  await txDone(tx);
  return updated;
}

/** Backfill missing `fingerprint` sequentially (1 Blob slice at a time) without bumping `updatedAt`. */
export async function ensureBookFingerprints() {
  const books = await listBooks();
  const missing = books.filter((b) => b && b.id && !b.fingerprint);
  let filled = 0;
  for (const book of missing) {
    try {
      const blob = await getBookFile(book.id);
      if (!blob) continue;
      const fp = await computeBookFingerprint(blob);
      if (!fp) continue;
      await updateBook(book.id, {
        fingerprint: fp,
        updatedAt: book.updatedAt || book.lastOpenedAt || book.addedAt || Date.now()
      });
      filled++;
    } catch (_) {}
  }
  return filled;
}

/** Delete book metadata, raw Blob, bookmarks, cached translations, OCR cache, and book-scoped glossary (returns backup snapshot for Undo). */
export async function deleteBook(id) {
  const db = await openDB();
  const snapTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary'], 'readonly');
  const meta = await reqToPromise(snapTx.objectStore('books').get(id));
  const fileRec = await reqToPromise(snapTx.objectStore('files').get(id));
  const bookmarks = await reqToPromise(snapTx.objectStore('bookmarks').index('bookId').getAll(id));
  const translations = await reqToPromise(snapTx.objectStore('translations').index('bookId').getAll(id));
  const ocrItems = await reqToPromise(snapTx.objectStore('ocrCache').index('bookId').getAll(id));
  const glossaryItems = await reqToPromise(snapTx.objectStore('glossary').index('bookId').getAll(id));
  await txDone(snapTx);

  if (!meta) return null;

  const delTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary'], 'readwrite');
  delTx.objectStore('books').delete(id);
  delTx.objectStore('files').delete(id);
  const bmStore = delTx.objectStore('bookmarks');
  bookmarks.forEach((b) => bmStore.delete(b.id));
  const trStore = delTx.objectStore('translations');
  translations.forEach((t) => trStore.delete(t.key));
  const ocrStore = delTx.objectStore('ocrCache');
  ocrItems.forEach((o) => ocrStore.delete(o.key));
  const glStore = delTx.objectStore('glossary');
  glossaryItems.forEach((g) => glStore.delete(g.id));
  await txDone(delTx);

  return { meta, fileRec, bookmarks, translations, ocrItems, glossaryItems };
}

export async function restoreBook(snapshot) {
  if (!snapshot || !snapshot.meta) return null;
  const db = await openDB();
  const tx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary'], 'readwrite');
  tx.objectStore('books').put(snapshot.meta);
  if (snapshot.fileRec) tx.objectStore('files').put(snapshot.fileRec);
  const bmStore = tx.objectStore('bookmarks');
  (snapshot.bookmarks || []).forEach((b) => bmStore.put(b));
  const trStore = tx.objectStore('translations');
  (snapshot.translations || []).forEach((t) => trStore.put(t));
  const ocrStore = tx.objectStore('ocrCache');
  (snapshot.ocrItems || []).forEach((o) => ocrStore.put(o));
  const glStore = tx.objectStore('glossary');
  (snapshot.glossaryItems || []).forEach((g) => glStore.put(g));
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

/* ---- Translations cache CRUD (ttv-db v3 `translations` store) ---- */

export function makeChapterKey(bookId, chapterId) {
  return `${bookId || '_global'}::${chapterId || 'ch0'}`;
}

export function makeSegmentKey(bookId, chapterId, id) {
  return `${makeChapterKey(bookId, chapterId)}::${String(id ?? '0')}`;
}

export function isTransientTranslationText(text) {
  const s = String(text ?? '').trim();
  if (!s) return true;
  return TRANSIENT_TR_RE.test(s);
}

export function normalizeTranslationRecord(record, now = Date.now()) {
  if (!record || !record.key) return null;
  const dst = String(record.dst ?? record.vi ?? '').trim();
  if (!dst || isTransientTranslationText(dst)) return null;
  const hasChapterId = record.chapterId !== undefined && record.chapterId !== null && String(record.chapterId) !== '';
  const createdAt = Number(record.createdAt) || Number(record.updatedAt) || now;
  const updatedAt = Number(record.updatedAt) || Number(record.createdAt) || now;
  const out = {
    ...record,
    key: String(record.key),
    bookId: record.bookId || '_global',
    dst,
    manual: Boolean(record.manual),
    createdAt,
    updatedAt
  };
  if (hasChapterId) {
    out.chapterId = String(record.chapterId);
    out.chapterKey = record.chapterKey ? String(record.chapterKey) : makeChapterKey(out.bookId, out.chapterId);
  }
  return out;
}

export function normalizeGlossaryRecord(item, now = Date.now()) {
  if (!item) return null;
  const src = String(item.src ?? item.raw ?? '').trim();
  const dst = String(item.dst ?? item.vi ?? '').trim();
  if (!src || !dst) return null;

  const rawAliases = Array.isArray(item.aliases)
    ? item.aliases
    : (typeof item.aliases === 'string' && item.aliases.trim()
      ? item.aliases.split(/[,;]+/)
      : []);
  const seen = new Set([src.toLowerCase()]);
  const aliases = [];
  for (const a of rawAliases) {
    const clean = String(a ?? '').trim();
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    aliases.push(clean);
  }

  const type = GLOSSARY_TYPES.includes(item.type) ? item.type : 'term';
  const status = item.status === 'auto' ? 'auto' : 'locked';
  return {
    id: item.id || uid('gl'),
    bookId: item.bookId || '*',
    src,
    dst,
    aliases,
    type,
    note: String(item.note || '').trim(),
    status,
    pinned: Boolean(item.pinned),
    caseSensitive: Boolean(item.caseSensitive),
    createdAt: Number(item.createdAt) || Number(item.updatedAt) || now,
    updatedAt: Number(item.updatedAt) || now
  };
}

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
        if (rec && typeof rec.dst === 'string' && !isTransientTranslationText(rec.dst)) map.set(k, rec);
      })
    )
  );
  await txDone(tx);
  return map;
}

export async function getTranslationsByChapter(bookId, chapterId) {
  const db = await openDB();
  const tx = db.transaction('translations', 'readonly');
  return reqToPromise(tx.objectStore('translations').index('chapterKey').getAll(makeChapterKey(bookId, chapterId)));
}

export async function deleteTranslationsByChapter(bookId, chapterId, { keepManual = true } = {}) {
  const db = await openDB();
  const readTx = db.transaction('translations', 'readonly');
  const items = await reqToPromise(readTx.objectStore('translations').index('chapterKey').getAll(makeChapterKey(bookId, chapterId)));
  await txDone(readTx);
  if (!items.length) return { deleted: 0, keptManual: 0 };
  const toDelete = [];
  let keptManual = 0;
  for (const rec of items) {
    if (keepManual && rec?.manual) {
      keptManual++;
      continue;
    }
    toDelete.push(rec.key);
  }
  if (!toDelete.length) return { deleted: 0, keptManual };
  const delTx = db.transaction('translations', 'readwrite');
  const store = delTx.objectStore('translations');
  toDelete.forEach((k) => store.delete(k));
  await txDone(delTx);
  return { deleted: toDelete.length, keptManual };
}

export async function putTranslation(record) {
  const clean = normalizeTranslationRecord(record);
  if (!clean) return null;
  const db = await openDB();
  const tx = db.transaction('translations', 'readwrite');
  tx.objectStore('translations').put(clean);
  await txDone(tx);
  return clean;
}

export async function putTranslationsBatch(records = []) {
  if (!records.length) return 0;
  const now = Date.now();
  const valid = [];
  for (const rec of records) {
    const clean = normalizeTranslationRecord(rec, now);
    if (clean) valid.push(clean);
  }
  if (!valid.length) return 0;
  const db = await openDB();
  const tx = db.transaction('translations', 'readwrite');
  const store = tx.objectStore('translations');
  valid.forEach((rec) => store.put(rec));
  await txDone(tx);
  return valid.length;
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

/* ---- Glossary CRUD (ttv-db v2 `glossary` store; bookId === '*' for global) ---- */

export async function listGlossary(bookId = null) {
  const db = await openDB();
  const tx = db.transaction('glossary', 'readonly');
  const store = tx.objectStore('glossary');
  if (bookId === null || bookId === undefined) {
    const all = await reqToPromise(store.getAll());
    await txDone(tx);
    return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  const idx = store.index('bookId');
  const [globalItems, bookItems] = await Promise.all([
    reqToPromise(idx.getAll('*')),
    bookId && bookId !== '*' ? reqToPromise(idx.getAll(bookId)) : Promise.resolve([])
  ]);
  await txDone(tx);
  return [...bookItems, ...globalItems].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function putGlossaryItem(item) {
  const now = Date.now();
  const record = normalizeGlossaryRecord({ ...item, updatedAt: now }, now);
  if (!record) return null;
  const db = await openDB();
  const tx = db.transaction('glossary', 'readwrite');
  tx.objectStore('glossary').put(record);
  await txDone(tx);
  return record;
}

export async function putGlossaryBatch(items = []) {
  if (!items.length) return 0;
  const now = Date.now();
  const valid = [];
  for (const item of items) {
    const record = normalizeGlossaryRecord(item, now);
    if (record) valid.push(record);
  }
  if (!valid.length) return 0;
  const db = await openDB();
  const tx = db.transaction('glossary', 'readwrite');
  const store = tx.objectStore('glossary');
  valid.forEach((record) => store.put(record));
  await txDone(tx);
  return valid.length;
}

export async function deleteGlossaryItem(id) {
  const db = await openDB();
  const tx = db.transaction('glossary', 'readwrite');
  tx.objectStore('glossary').delete(id);
  await txDone(tx);
}

export async function deleteGlossaryByBook(bookId) {
  const db = await openDB();
  const readTx = db.transaction('glossary', 'readonly');
  const items = await reqToPromise(readTx.objectStore('glossary').index('bookId').getAll(bookId));
  await txDone(readTx);
  if (!items.length) return 0;
  const delTx = db.transaction('glossary', 'readwrite');
  const store = delTx.objectStore('glossary');
  items.forEach((it) => store.delete(it.id));
  await txDone(delTx);
  return items.length;
}

export async function countGlossary(bookId = null) {
  if (bookId !== null && bookId !== undefined) {
    const items = await listGlossary(bookId);
    return items.length;
  }
  const db = await openDB();
  const tx = db.transaction('glossary', 'readonly');
  return reqToPromise(tx.objectStore('glossary').count());
}

/* ---- Dictionary cache CRUD (ttv-db v2 `dictCache` store) ---- */

export async function getDictCache(key) {
  const db = await openDB();
  const tx = db.transaction('dictCache', 'readonly');
  return reqToPromise(tx.objectStore('dictCache').get(key));
}

export async function putDictCache(entry) {
  const db = await openDB();
  const record = { ...entry, updatedAt: Date.now() };
  const tx = db.transaction('dictCache', 'readwrite');
  tx.objectStore('dictCache').put(record);
  await txDone(tx);
  return record;
}

export async function countDictCache() {
  const db = await openDB();
  const tx = db.transaction('dictCache', 'readonly');
  return reqToPromise(tx.objectStore('dictCache').count());
}

export async function clearDictCache() {
  const db = await openDB();
  const tx = db.transaction('dictCache', 'readwrite');
  tx.objectStore('dictCache').clear();
  await txDone(tx);
}

/* ---- Backup / Restore helpers (metadata, bookmarks, translations, ocrCache, glossary — no binary Blobs) ---- */

export async function dumpBackupData({ includeDictCache = false } = {}) {
  const db = await openDB();
  const stores = ['books', 'bookmarks', 'translations', 'ocrCache', 'glossary'];
  if (includeDictCache) stores.push('dictCache');
  const tx = db.transaction(stores, 'readonly');
  const reqs = [
    reqToPromise(tx.objectStore('books').getAll()),
    reqToPromise(tx.objectStore('bookmarks').getAll()),
    reqToPromise(tx.objectStore('translations').getAll()),
    reqToPromise(tx.objectStore('ocrCache').getAll()),
    reqToPromise(tx.objectStore('glossary').getAll())
  ];
  if (includeDictCache) reqs.push(reqToPromise(tx.objectStore('dictCache').getAll()));
  const results = await Promise.all(reqs);
  await txDone(tx);
  const out = {
    books: results[0],
    bookmarks: results[1],
    translations: results[2],
    ocrCache: results[3],
    glossary: results[4]
  };
  if (includeDictCache) out.dictCache = results[5];
  return out;
}

function looseBookKey(b) {
  if (!b || !(Number(b.size) > 0) || !b.format || !b.fileName) return '';
  return `${String(b.format).toLowerCase()}|${Number(b.size)}|${String(b.fileName).trim().toLowerCase()}`;
}

function remapPrefixedKey(key, prefix, oldBookId, newBookId) {
  const k = String(key || '');
  if (!oldBookId || !newBookId || oldBookId === newBookId) return k;
  const needle = `${prefix}|${oldBookId}|`;
  if (k.startsWith(needle)) {
    return `${prefix}|${newBookId}|${k.slice(needle.length)}`;
  }
  return k;
}

function remapTranslationKey(key, oldBookId, newBookId) {
  const k = String(key || '');
  if (!oldBookId || !newBookId || oldBookId === newBookId) return k;
  const legacyNeedle = `tr1|${oldBookId}|`;
  if (k.startsWith(legacyNeedle)) {
    return `tr1|${newBookId}|${k.slice(legacyNeedle.length)}`;
  }
  const v3Needle = `${oldBookId}::`;
  if (k.startsWith(v3Needle)) {
    return `${newBookId}::${k.slice(v3Needle.length)}`;
  }
  return k;
}

function bmSig(bm) {
  const body = String(bm?.text || bm?.snippet || '').trim().slice(0, 120);
  return `${bm?.bookId || ''}|${bm?.kind || 'bm'}|${String(bm?.location ?? '')}|${body}`;
}

function glSig(g) {
  const src = String(g?.src || '').trim();
  const norm = g?.caseSensitive ? src : src.toLowerCase();
  return `${g?.bookId || '*'}|${norm}`;
}

/**
 * Pure smart-merge planner for cross-device sync & backup restore.
 * Matches books across devices by `id`, `fingerprint`, or fallback `looseBookKey`
 * (only when either side lacks a fingerprint). Prefers newer timestamps.
 */
export function planSmartMerge(localState = {}, incomingState = {}) {
  const localBooks = Array.isArray(localState.books) ? localState.books : [];
  const localBookmarks = Array.isArray(localState.bookmarks) ? localState.bookmarks : [];
  const localTranslations = Array.isArray(localState.translations) ? localState.translations : [];
  const localOcr = Array.isArray(localState.ocrCache) ? localState.ocrCache : [];
  const localGlossary = Array.isArray(localState.glossary) ? localState.glossary : [];
  const localDict = Array.isArray(localState.dictCache) ? localState.dictCache : [];

  const byId = new Map();
  const byFp = new Map();
  const byLoose = new Map();
  const indexBook = (b) => {
    if (!b || !b.id) return;
    byId.set(b.id, b);
    if (b.fingerprint) byFp.set(b.fingerprint, b);
    const lk = looseBookKey(b);
    if (lk) byLoose.set(lk, b);
  };
  localBooks.forEach(indexBook);

  const idMap = new Map();
  const booksToPutMap = new Map();
  let booksAdded = 0;
  let booksMerged = 0;
  let booksMatchedByFingerprint = 0;

  for (const inc of Array.isArray(incomingState.books) ? incomingState.books : []) {
    if (!inc || !inc.id) continue;
    let loc = byId.get(inc.id) || null;
    let matchedViaFp = false;
    if (!loc && inc.fingerprint && byFp.has(inc.fingerprint)) {
      loc = byFp.get(inc.fingerprint);
      matchedViaFp = loc.id !== inc.id;
    }
    if (!loc) {
      const lk = looseBookKey(inc);
      const looseHit = lk ? byLoose.get(lk) : null;
      if (looseHit && (!inc.fingerprint || !looseHit.fingerprint)) {
        loc = looseHit;
      }
    }

    if (loc) {
      idMap.set(inc.id, loc.id);
      if (matchedViaFp) booksMatchedByFingerprint++;
      const locTs = Number(loc.updatedAt || loc.lastOpenedAt || loc.addedAt || 0);
      const incTs = Number(inc.updatedAt || inc.lastOpenedAt || inc.addedAt || 0);
      const incWins = incTs > locTs || (incTs === locTs && (Number(inc.progress) || 0) > (Number(loc.progress) || 0));
      const now = Date.now();
      const merged = {
        ...loc,
        ...(incWins ? inc : {}),
        id: loc.id,
        addedAt: Math.min(loc.addedAt || inc.addedAt || now, inc.addedAt || loc.addedAt || now),
        fingerprint: loc.fingerprint || inc.fingerprint || '',
        coverDataUrl: loc.coverDataUrl || inc.coverDataUrl || '',
        author: loc.author || inc.author || '',
        title: incWins ? (inc.title || loc.title) : (loc.title || inc.title),
        progress: incWins ? (inc.progress ?? loc.progress) : (loc.progress ?? inc.progress),
        location: incWins ? (inc.location ?? loc.location) : (loc.location ?? inc.location),
        lastOpenedAt: incWins ? (inc.lastOpenedAt ?? loc.lastOpenedAt) : (loc.lastOpenedAt ?? inc.lastOpenedAt),
        updatedAt: incWins ? (inc.updatedAt || inc.lastOpenedAt || inc.addedAt || locTs) : (loc.updatedAt || loc.lastOpenedAt || loc.addedAt || incTs)
      };
      indexBook(merged);
      booksToPutMap.set(merged.id, merged);
      booksMerged++;
    } else {
      idMap.set(inc.id, inc.id);
      const added = {
        ...inc,
        updatedAt: inc.updatedAt || inc.lastOpenedAt || inc.addedAt || Date.now()
      };
      indexBook(added);
      booksToPutMap.set(added.id, added);
      booksAdded++;
    }
  }

  const remapBookId = (bid) => (bid && idMap.has(bid) ? idMap.get(bid) : bid);

  // Bookmarks & highlights
  const bmById = new Map();
  const bmBySig = new Map();
  const finalBookmarksById = new Map();
  const indexBookmark = (bm) => {
    if (!bm || !bm.id) return;
    bmById.set(bm.id, bm);
    bmBySig.set(bmSig(bm), bm);
    finalBookmarksById.set(bm.id, bm);
  };
  localBookmarks.forEach(indexBookmark);

  const bookmarksToPutMap = new Map();
  const touchedBookmarkBooks = new Set();
  for (const inc of Array.isArray(incomingState.bookmarks) ? incomingState.bookmarks : []) {
    if (!inc || !inc.id || !inc.bookId) continue;
    const targetBookId = remapBookId(inc.bookId);
    const candidate = { ...inc, bookId: targetBookId };
    const loc = bmById.get(candidate.id) || bmBySig.get(bmSig(candidate)) || null;
    if (loc) {
      if ((Number(candidate.createdAt) || 0) > (Number(loc.createdAt) || 0)) {
        const updated = { ...loc, ...candidate, id: loc.id, bookId: targetBookId };
        indexBookmark(updated);
        bookmarksToPutMap.set(updated.id, updated);
        touchedBookmarkBooks.add(targetBookId);
      }
    } else {
      indexBookmark(candidate);
      bookmarksToPutMap.set(candidate.id, candidate);
      touchedBookmarkBooks.add(targetBookId);
    }
  }

  // Recalculate bookmarkCount for affected books without bumping updatedAt
  if (touchedBookmarkBooks.size > 0) {
    const counts = new Map();
    for (const bm of finalBookmarksById.values()) {
      if (bm.kind === 'highlight') continue;
      if (!touchedBookmarkBooks.has(bm.bookId)) continue;
      counts.set(bm.bookId, (counts.get(bm.bookId) || 0) + 1);
    }
    for (const bookId of touchedBookmarkBooks) {
      const book = byId.get(bookId);
      if (!book) continue;
      const nextCount = counts.get(bookId) || 0;
      if ((book.bookmarkCount || 0) !== nextCount) {
        const updatedBook = { ...book, bookmarkCount: nextCount };
        byId.set(bookId, updatedBook);
        booksToPutMap.set(bookId, updatedBook);
      }
    }
  }

  // Translations cache (legacy v1 `tr1|...` and v3 `bookId::chapterId::id`, manual-safe)
  const trByKey = new Map();
  localTranslations.forEach((tr) => { if (tr && tr.key) trByKey.set(tr.key, tr); });
  const translationsToPutMap = new Map();
  for (const inc of Array.isArray(incomingState.translations) ? incomingState.translations : []) {
    if (!inc || !inc.key) continue;
    if (isTransientTranslationText(inc.dst ?? inc.vi)) continue;
    const oldBookId = inc.bookId;
    const newBookId = oldBookId ? remapBookId(oldBookId) : oldBookId;
    const newKey = remapTranslationKey(inc.key, oldBookId, newBookId);
    const oldChapKey = inc.chapterKey ? String(inc.chapterKey) : '';
    const newChapKey = oldChapKey && oldBookId && newBookId && oldBookId !== newBookId && oldChapKey.startsWith(`${oldBookId}::`)
      ? `${newBookId}::${oldChapKey.slice(oldBookId.length + 2)}`
      : (oldChapKey || (inc.chapterId !== undefined && inc.chapterId !== null && String(inc.chapterId) !== '' ? makeChapterKey(newBookId, inc.chapterId) : ''));
    const normalized = normalizeTranslationRecord({
      ...inc,
      key: newKey,
      bookId: newBookId,
      ...(newChapKey ? { chapterKey: newChapKey } : {})
    });
    if (!normalized) continue;
    const loc = trByKey.get(newKey);
    if (!loc) {
      trByKey.set(newKey, normalized);
      translationsToPutMap.set(newKey, normalized);
    } else {
      const locManual = Boolean(loc.manual);
      const incManual = Boolean(normalized.manual);
      let takeInc = false;
      if (locManual && !incManual) {
        takeInc = false;
      } else if (!locManual && incManual) {
        takeInc = true;
      } else {
        const locTs = Number(loc.updatedAt || loc.createdAt || 0);
        const incTs = Number(normalized.updatedAt || normalized.createdAt || 0);
        takeInc = incTs > locTs;
      }
      if (takeInc) {
        trByKey.set(newKey, normalized);
        translationsToPutMap.set(newKey, normalized);
      }
    }
  }

  // OCR cache
  const ocrByKey = new Map();
  localOcr.forEach((o) => { if (o && o.key) ocrByKey.set(o.key, o); });
  const ocrToPutMap = new Map();
  for (const inc of Array.isArray(incomingState.ocrCache) ? incomingState.ocrCache : []) {
    if (!inc || !inc.key) continue;
    const newBookId = inc.bookId ? remapBookId(inc.bookId) : inc.bookId;
    const newKey = remapPrefixedKey(inc.key, 'ocr1', inc.bookId, newBookId);
    const loc = ocrByKey.get(newKey);
    if (!loc || (Number(inc.createdAt) || 0) > (Number(loc.createdAt) || 0)) {
      const rec = { ...inc, key: newKey, bookId: newBookId };
      ocrByKey.set(newKey, rec);
      ocrToPutMap.set(newKey, rec);
    }
  }

  // Glossary (two-tier + dynamic auto/locked protection)
  const glById = new Map();
  const glBySig = new Map();
  const indexGl = (g) => {
    if (!g || !g.id || !g.src || !g.dst) return;
    glById.set(g.id, g);
    glBySig.set(glSig(g), g);
  };
  localGlossary.forEach(indexGl);
  const glossaryToPutMap = new Map();
  for (const inc of Array.isArray(incomingState.glossary) ? incomingState.glossary : []) {
    const newBookId = (inc?.bookId && inc.bookId !== '*') ? remapBookId(inc.bookId) : '*';
    const candidate = normalizeGlossaryRecord({ ...inc, bookId: newBookId });
    if (!candidate) continue;
    const loc = glBySig.get(glSig(candidate)) || glById.get(candidate.id) || null;
    if (loc) {
      const locIsAuto = loc.status === 'auto';
      const incIsAuto = candidate.status === 'auto';
      let takeInc = false;
      if (!locIsAuto && incIsAuto) {
        takeInc = false;
      } else if (locIsAuto && !incIsAuto) {
        takeInc = true;
      } else {
        const locTs = Number(loc.updatedAt || loc.createdAt || 0);
        const incTs = Number(candidate.updatedAt || candidate.createdAt || 0);
        takeInc = incTs > locTs;
      }
      if (takeInc) {
        const updated = { ...loc, ...candidate, id: loc.id, bookId: newBookId };
        indexGl(updated);
        glossaryToPutMap.set(updated.id, updated);
      }
    } else {
      indexGl(candidate);
      glossaryToPutMap.set(candidate.id, candidate);
    }
  }

  // Dictionary cache
  const dcByKey = new Map();
  localDict.forEach((d) => { if (d && d.key) dcByKey.set(d.key, d); });
  const dictToPutMap = new Map();
  for (const inc of Array.isArray(incomingState.dictCache) ? incomingState.dictCache : []) {
    if (!inc || !inc.key) continue;
    const loc = dcByKey.get(inc.key);
    if (!loc || (Number(inc.updatedAt) || 0) > (Number(loc.updatedAt) || 0)) {
      dcByKey.set(inc.key, inc);
      dictToPutMap.set(inc.key, inc);
    }
  }

  const booksToPut = Array.from(booksToPutMap.values());
  const bookmarksToPut = Array.from(bookmarksToPutMap.values());
  const translationsToPut = Array.from(translationsToPutMap.values());
  const ocrToPut = Array.from(ocrToPutMap.values());
  const glossaryToPut = Array.from(glossaryToPutMap.values());
  const dictToPut = Array.from(dictToPutMap.values());

  return {
    booksToPut,
    bookmarksToPut,
    translationsToPut,
    ocrToPut,
    glossaryToPut,
    dictToPut,
    idMap,
    stats: {
      books: booksToPut.length,
      booksAdded,
      booksMerged,
      booksMatchedByFingerprint,
      bookmarks: bookmarksToPut.length,
      translations: translationsToPut.length,
      ocrCache: ocrToPut.length,
      glossary: glossaryToPut.length,
      dictCache: dictToPut.length
    }
  };
}

export async function smartMergeSyncData(incomingData = {}) {
  await ensureBookFingerprints().catch(() => {});
  const localState = await dumpBackupData({ includeDictCache: true });
  const plan = planSmartMerge(localState, incomingData);

  const db = await openDB();
  const tx = db.transaction(['books', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'dictCache'], 'readwrite');
  const bStore = tx.objectStore('books');
  const bmStore = tx.objectStore('bookmarks');
  const trStore = tx.objectStore('translations');
  const oStore = tx.objectStore('ocrCache');
  const glStore = tx.objectStore('glossary');
  const dcStore = tx.objectStore('dictCache');

  plan.booksToPut.forEach((b) => bStore.put(b));
  plan.bookmarksToPut.forEach((bm) => bmStore.put(bm));
  plan.translationsToPut.forEach((tr) => trStore.put(tr));
  plan.ocrToPut.forEach((o) => oStore.put(o));
  plan.glossaryToPut.forEach((g) => glStore.put(g));
  plan.dictToPut.forEach((d) => dcStore.put(d));
  await txDone(tx);

  return plan.stats;
}

export async function mergeBackupData(data = {}) {
  return smartMergeSyncData(data);
}
