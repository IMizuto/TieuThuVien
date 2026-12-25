/* Tiểu Thư Viện — IndexedDB storage layer (ttv-db v7)
 * Keeps book metadata separate from raw Blob files to stay light on 8 GB RAM.
 * v2 adds `glossary` (two-tier: bookId or '*') & `dictCache` stores without touching v1 data.
 * v3 adds `chapterKey` index on `translations` plus `manual`/dynamic-glossary fields (additive, lossless).
 * v4 adds `shelves`, `series` stores and `seriesId` index on `books` for 2-layer shelves, series & 3-tier glossary (additive, lossless).
 * v5 adds `sources` & `webChapters` stores for external reading sources & offline chapter cache (additive, lossless).
 * v7 adds `batchJobs` store for persistent resumable batch-translation queue metadata (additive, lossless, zero-secret).
 */

import { memoryKey, normalizeMemory } from './story-memory.js';

const DB_NAME = 'ttv-db';
const DB_VERSION = 7;
const FP_CHUNK_BYTES = 65536;

export const GLOSSARY_TYPES = ['character', 'place', 'term', 'skill', 'title'];
export const BOOK_STATUSES = ['unread', 'reading', 'completed', 'paused'];
export const SERIES_STATUSES = ['ongoing', 'completed', 'paused'];
export const TRANSLATE_PROVIDER_IDS = ['free', 'openrouter', 'gemini', 'deepseek', 'openai', 'ollama', 'custom'];
export const TRANSLATE_GENRE_IDS = ['default', 'light-novel', 'xianxia', 'modern-zh', 'western-fantasy', 'nonfiction'];
export const MAX_STYLE_NOTE_LEN = 300;
export const MAX_NARRATOR_PRONOUN_LEN = 40;
export const MAX_PRONOUN_PAIRS = 30;
export const MAX_STORY_SUMMARY_LEN = 500;
export const SERIES_GLOSSARY_PREFIX = 'series:';
const TRANSIENT_TR_RE = /^(Đang dịch|Đang thử lại|Lỗi dịch|Lỗi:)/i;

/**
 * Normalize per-book / per-series non-secret translation preferences (Luật 91/2025/QH15).
 * Whitelists only safe metadata fields and strips any secret-like keys (apiKey/token/secret...).
 * Returns `null` when no effective override is set.
 */
export function normalizePronounPairs(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];

  const clean = (value, maxLen) =>
    typeof value === 'string'
      ? value.trim().slice(0, maxLen).trimEnd()
      : '';

  const seen = new Set();
  const out = [];

  // Duyệt ngược để bản hợp lệ sau cùng thắng khi trùng khóa.
  for (let i = raw.length - 1; i >= 0; i--) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

    const from = clean(entry.from, 60);
    const to = clean(entry.to, 60) || '*';
    const self = clean(entry.self, 30);
    const call = clean(entry.call, 30);

    if (!from || (!self && !call)) continue;

    const key = JSON.stringify([
      from.toLowerCase(),
      to.toLowerCase()
    ]);
    if (seen.has(key)) continue;

    seen.add(key);
    out.push({ from, to, self, call });
    if (out.length >= MAX_PRONOUN_PAIRS) break;
  }

  return out.reverse();
}

export function normalizeBookTranslatePrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};

  if (typeof raw.provider === 'string') {
    const p = raw.provider.trim().toLowerCase();
    if (TRANSLATE_PROVIDER_IDS.includes(p)) out.provider = p;
  }
  if (typeof raw.model === 'string') {
    const m = raw.model.trim().slice(0, 120);
    if (m) out.model = m;
  }
  if (typeof raw.sourceLang === 'string') {
    const sl = raw.sourceLang.trim().toLowerCase().slice(0, 16);
    if (sl) out.sourceLang = sl;
  }
  if (typeof raw.targetLang === 'string') {
    const tl = raw.targetLang.trim().toLowerCase().slice(0, 16);
    if (tl && tl !== 'auto') out.targetLang = tl;
  }
  if (typeof raw.genre === 'string') {
    const g = raw.genre.trim().toLowerCase();
    if (TRANSLATE_GENRE_IDS.includes(g)) out.genre = g;
  }
  if (typeof raw.styleNote === 'string') {
    const note = raw.styleNote.replace(/\r\n?/g, '\n').trim().slice(0, MAX_STYLE_NOTE_LEN);
    if (note) out.styleNote = note;
  }
  if (typeof raw.narratorPronoun === 'string') {
    const narrator = raw.narratorPronoun.trim()
      .slice(0, MAX_NARRATOR_PRONOUN_LEN).trimEnd();
    if (narrator) out.narratorPronoun = narrator;
  }

  const pronounPairs = normalizePronounPairs(raw.pronounPairs);
  if (pronounPairs.length) out.pronounPairs = pronounPairs;

  if (typeof raw.storySummary === 'string') {
    const summary = raw.storySummary.replace(/\r\n?/g, '\n').trim()
      .slice(0, MAX_STORY_SUMMARY_LEN).trimEnd();
    if (summary) out.storySummary = summary;
  }

  return Object.keys(out).length ? out : null;
}

export function seriesGlossaryScope(seriesId) {
  if (!seriesId) return null;
  const s = String(seriesId).trim();
  if (!s) return null;
  if (s.startsWith(SERIES_GLOSSARY_PREFIX)) {
    const id = s.slice(SERIES_GLOSSARY_PREFIX.length).trim();
    return id ? `${SERIES_GLOSSARY_PREFIX}${id}` : null;
  }
  return `${SERIES_GLOSSARY_PREFIX}${s}`;
}

export function parseSeriesGlossaryScope(scope) {
  if (typeof scope !== 'string' || !scope.startsWith(SERIES_GLOSSARY_PREFIX)) return null;
  const id = scope.slice(SERIES_GLOSSARY_PREFIX.length).trim();
  return id || null;
}

function dedupeStringIds(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const id = String(raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function inferBookStatus(progress = 0) {
  const p = Number(progress) || 0;
  if (p >= 0.98) return 'completed';
  if (p > 0) return 'reading';
  return 'unread';
}

const READ_ANCHOR_MODES = new Set(['foliate', 'docx', 'web', 'text', 'pdf', 'comic']);
const round4 = (v) => Math.round(v * 10000) / 10000;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

export function normalizeReadAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  if (!READ_ANCHOR_MODES.has(mode)) return null;
  const out = { mode };
  if (typeof raw.cfi === 'string') {
    const cfi = raw.cfi.trim().slice(0, 400);
    if (cfi) out.cfi = cfi;
  }
  if (Number.isSafeInteger(raw.sectionIndex) && raw.sectionIndex >= 0) {
    out.sectionIndex = raw.sectionIndex;
  }
  if (Number.isSafeInteger(raw.chapterIdx) && raw.chapterIdx >= 0) {
    out.chapterIdx = raw.chapterIdx;
  }
  if (typeof raw.url === 'string') {
    const url = raw.url.trim().slice(0, 1024);
    if (url.startsWith('https://')) out.url = url;
  }
  if (Number.isSafeInteger(raw.pageNum) && raw.pageNum >= 1) {
    out.pageNum = raw.pageNum;
  }
  if (Number.isSafeInteger(raw.blockIndex) && raw.blockIndex >= 0) {
    out.blockIndex = raw.blockIndex;
  }
  if (typeof raw.blockOffset === 'number' && Number.isFinite(raw.blockOffset)) {
    out.blockOffset = round4(clamp01(raw.blockOffset));
  }
  if (typeof raw.scrollRatio === 'number' && Number.isFinite(raw.scrollRatio)) {
    out.scrollRatio = round4(clamp01(raw.scrollRatio));
  }
  const savedAt = Number(raw.savedAt);
  out.savedAt = Number.isFinite(savedAt) && savedAt > 0 ? Math.floor(savedAt) : 0;
  return out;
}

export function pickNewerReadAnchor(a, b) {
  const na = normalizeReadAnchor(a);
  const nb = normalizeReadAnchor(b);
  if (!na) return nb;
  if (!nb) return na;
  return nb.savedAt > na.savedAt ? nb : na;
}

export function normalizeBookMeta(meta, now = Date.now()) {
  if (!meta || typeof meta !== 'object') return meta;
  const hasVolOrder = meta.volumeOrder !== null && meta.volumeOrder !== undefined && meta.volumeOrder !== '';
  const volNum = hasVolOrder ? Number(meta.volumeOrder) : NaN;
  const seriesId = meta.seriesId ? String(meta.seriesId).trim() : null;
  return {
    ...meta,
    shelfIds: dedupeStringIds(meta.shelfIds),
    seriesId: seriesId || null,
    volumeOrder: Number.isFinite(volNum) ? volNum : null,
    favorite: Boolean(meta.favorite),
    status: BOOK_STATUSES.includes(meta.status) ? meta.status : inferBookStatus(meta.progress),
    translatePrefs: normalizeBookTranslatePrefs(meta.translatePrefs),
    readAnchor: normalizeReadAnchor(meta.readAnchor),
    updatedAt: meta.updatedAt || meta.lastOpenedAt || meta.addedAt || now
  };
}

export function normalizeShelfRecord(shelf, now = Date.now()) {
  if (!shelf || typeof shelf !== 'object') return null;
  const name = String(shelf.name ?? '').trim();
  if (!name) return null;
  const orderNum = Number(shelf.order);
  return {
    id: shelf.id || uid('sh'),
    name,
    color: String(shelf.color || '').trim(),
    order: Number.isFinite(orderNum) ? orderNum : 0,
    createdAt: Number(shelf.createdAt) || Number(shelf.updatedAt) || now,
    updatedAt: Number(shelf.updatedAt) || now
  };
}

export function normalizeSeriesRecord(series, now = Date.now()) {
  if (!series || typeof series !== 'object') return null;
  const title = String(series.title ?? '').trim();
  if (!title) return null;
  return {
    id: series.id || uid('ser'),
    title,
    author: String(series.author || '').trim(),
    description: String(series.description || '').trim(),
    coverDataUrl: String(series.coverDataUrl || ''),
    status: SERIES_STATUSES.includes(series.status) ? series.status : 'ongoing',
    favorite: Boolean(series.favorite),
    shelfIds: dedupeStringIds(series.shelfIds),
    translatePrefs: normalizeBookTranslatePrefs(series.translatePrefs),
    createdAt: Number(series.createdAt) || Number(series.updatedAt) || now,
    updatedAt: Number(series.updatedAt) || now
  };
}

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
        books.createIndex('seriesId', 'seriesId', { unique: false });
      } else if (req.transaction) {
        const books = req.transaction.objectStore('books');
        if (!books.indexNames.contains('seriesId')) {
          books.createIndex('seriesId', 'seriesId', { unique: false });
        }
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
      // v4 stores (safe additive migration; preserves all v1-v3 data)
      if (!db.objectStoreNames.contains('shelves')) {
        const sh = db.createObjectStore('shelves', { keyPath: 'id' });
        sh.createIndex('order', 'order', { unique: false });
      }
      if (!db.objectStoreNames.contains('series')) {
        const ser = db.createObjectStore('series', { keyPath: 'id' });
        ser.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('storyMemory')) {
        const memory = db.createObjectStore('storyMemory', { keyPath: 'key' });
        memory.createIndex('bookId', 'bookId', { unique: false });
      }
      // v5 stores (safe additive migration; preserves all v1-v4 data)
      if (!db.objectStoreNames.contains('sources')) {
        const src = db.createObjectStore('sources', { keyPath: 'id' });
        src.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('webChapters')) {
        const wc = db.createObjectStore('webChapters', { keyPath: 'key' });
        wc.createIndex('bookId', 'bookId', { unique: false });
      }
      // v7 store (safe additive migration; preserves all v1-v6 data)
      if (!db.objectStoreNames.contains('batchJobs')) {
        const bj = db.createObjectStore('batchJobs', { keyPath: 'id' });
        bj.createIndex('bookId', 'bookId', { unique: false });
        bj.createIndex('updatedAt', 'updatedAt', { unique: false });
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
  const record = normalizeBookMeta(meta);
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
  return items
    .map((b) => normalizeBookMeta(b))
    .sort((a, b) => (b.lastOpenedAt || b.addedAt || 0) - (a.lastOpenedAt || a.addedAt || 0));
}

export async function getBook(id) {
  const db = await openDB();
  const tx = db.transaction('books', 'readonly');
  const item = await reqToPromise(tx.objectStore('books').get(id));
  return item ? normalizeBookMeta(item) : item;
}

export async function getBookFile(id) {
  const db = await openDB();
  const tx = db.transaction('files', 'readonly');
  const rec = await reqToPromise(tx.objectStore('files').get(id));
  return rec ? rec.blob : null;
}

export async function updateBook(id, patch = {}) {
  const db = await openDB();
  const tx = db.transaction('books', 'readwrite');
  const store = tx.objectStore('books');
  const existing = await reqToPromise(store.get(id));
  if (!existing) return null;
  let nextStatus = patch.status;
  if (patch.progress !== undefined && nextStatus === undefined && existing.status !== 'paused') {
    const p = Number(patch.progress) || 0;
    if (p >= 0.98) nextStatus = 'completed';
    else if (p > 0 && (!existing.status || existing.status === 'unread')) nextStatus = 'reading';
    else nextStatus = existing.status;
  }
  const merged = {
    ...existing,
    ...patch,
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
    updatedAt: patch.updatedAt ?? Date.now()
  };
  const updated = normalizeBookMeta(merged);
  store.put(updated);
  await txDone(tx);
  return updated;
}

/** Backfill missing `fingerprint` sequentially (1 Blob slice at a time) without bumping `updatedAt`. */
export async function ensureBookFingerprints() {
  const books = await listBooks();
  const missing = books.filter((b) => b && b.id && !b.fingerprint && String(b.format || '').toLowerCase() !== 'web');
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
  const snapTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'webChapters', 'storyMemory', 'batchJobs'], 'readonly');
  const meta = await reqToPromise(snapTx.objectStore('books').get(id));
  const fileRec = await reqToPromise(snapTx.objectStore('files').get(id));
  const bookmarks = await reqToPromise(snapTx.objectStore('bookmarks').index('bookId').getAll(id));
  const translations = await reqToPromise(snapTx.objectStore('translations').index('bookId').getAll(id));
  const ocrItems = await reqToPromise(snapTx.objectStore('ocrCache').index('bookId').getAll(id));
  const glossaryItems = await reqToPromise(snapTx.objectStore('glossary').index('bookId').getAll(id));
  const webChapters = await reqToPromise(snapTx.objectStore('webChapters').index('bookId').getAll(id));
  const storyMemory = await reqToPromise(snapTx.objectStore('storyMemory').index('bookId').getAll(id));
  const batchJobs = await reqToPromise(snapTx.objectStore('batchJobs').index('bookId').getAll(id));
  await txDone(snapTx);

  if (!meta) return null;

  const delTx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'webChapters', 'storyMemory', 'batchJobs'], 'readwrite');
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
  const wcStore = delTx.objectStore('webChapters');
  webChapters.forEach((c) => wcStore.delete(c.key));
  storyMemory.forEach(r => delTx.objectStore('storyMemory').delete(r.key));
  const bjStore = delTx.objectStore('batchJobs');
  batchJobs.forEach((j) => bjStore.delete(j.id));
  await txDone(delTx);

  return { meta, fileRec, bookmarks, translations, ocrItems, glossaryItems, webChapters, storyMemory };
}

export async function restoreBook(snapshot) {
  if (!snapshot || !snapshot.meta) return null;
  const db = await openDB();
  const tx = db.transaction(['books', 'files', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'webChapters', 'storyMemory'], 'readwrite');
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
  const wcStore = tx.objectStore('webChapters');
  (snapshot.webChapters || []).forEach((c) => wcStore.put(c));
  (snapshot.storyMemory || []).forEach(r => tx.objectStore('storyMemory').put(r));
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

const GLOSSARY_ALIAS_KINDS = new Set(['spelling', 'reading', 'public', 'secret']);

/** Whitelist optional per-alias metadata so unclassified aliases stay fail-closed. */
export function normalizeAliasMeta(rawMeta, aliases = []) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
  const validAliases = new Set(Array.isArray(aliases) ? aliases : []);
  if (!validAliases.size) return undefined;
  const out = {};
  let count = 0;
  for (const [alias, info] of Object.entries(rawMeta)) {
    const cleanAlias = String(alias || '').trim();
    if (!cleanAlias || !validAliases.has(cleanAlias) || !info || typeof info !== 'object') continue;
    const kind = String(info.kind || '').trim().toLowerCase();
    if (!GLOSSARY_ALIAS_KINDS.has(kind)) continue;
    const vi = String(info.vi ?? info.dst ?? '').trim().slice(0, 120);
    const entry = kind === 'public' && vi ? { kind, vi } : { kind };
    out[cleanAlias] = entry;
    count++;
  }
  return count ? out : undefined;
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

  const aliasMeta = normalizeAliasMeta(item.aliasMeta, aliases);
  const type = GLOSSARY_TYPES.includes(item.type) ? item.type : 'term';
  const status = item.status === 'auto' ? 'auto' : 'locked';
  const record = {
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
  if (aliasMeta) record.aliasMeta = aliasMeta;
  return record;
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
  const store = tx.objectStore('translations');
  const existing = !clean.manual && await reqToPromise(store.get(clean.key));
  if (existing?.manual) return existing;
  store.put(clean);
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
  // The reader may have saved a manual correction while the provider was responding.
  let saved = 0;
  await Promise.all(valid.map(async rec => {
    if (!rec.manual && (await reqToPromise(store.get(rec.key)))?.manual) return;
    store.put(rec);
    saved++;
  }));
  await txDone(tx);
  return saved;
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

/* ---- Shelves CRUD (ttv-db v4 `shelves` store) ---- */

export async function listShelves() {
  const db = await openDB();
  const tx = db.transaction('shelves', 'readonly');
  const items = await reqToPromise(tx.objectStore('shelves').getAll());
  return items
    .map((s) => normalizeShelfRecord(s))
    .filter(Boolean)
    .sort((a, b) => (a.order - b.order) || ((a.createdAt || 0) - (b.createdAt || 0)));
}

export async function getShelf(id) {
  const db = await openDB();
  const tx = db.transaction('shelves', 'readonly');
  const item = await reqToPromise(tx.objectStore('shelves').get(id));
  return item ? normalizeShelfRecord(item) : null;
}

export async function saveShelf(shelf) {
  const now = Date.now();
  const record = normalizeShelfRecord({ ...shelf, updatedAt: now }, now);
  if (!record) return null;
  const db = await openDB();
  const tx = db.transaction('shelves', 'readwrite');
  tx.objectStore('shelves').put(record);
  await txDone(tx);
  return record;
}

/** Delete a shelf and detach it from books/series without deleting any books. */
export async function deleteShelf(id) {
  if (!id) return false;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction(['shelves', 'books', 'series'], 'readwrite');
  const shStore = tx.objectStore('shelves');
  const bStore = tx.objectStore('books');
  const serStore = tx.objectStore('series');

  const [books, seriesList] = await Promise.all([
    reqToPromise(bStore.getAll()),
    reqToPromise(serStore.getAll())
  ]);
  shStore.delete(id);

  for (const b of books) {
    if (Array.isArray(b.shelfIds) && b.shelfIds.includes(id)) {
      bStore.put(normalizeBookMeta({
        ...b,
        shelfIds: b.shelfIds.filter((sid) => sid !== id),
        updatedAt: now
      }, now));
    }
  }
  for (const ser of seriesList) {
    if (Array.isArray(ser.shelfIds) && ser.shelfIds.includes(id)) {
      const updated = normalizeSeriesRecord({
        ...ser,
        shelfIds: ser.shelfIds.filter((sid) => sid !== id),
        updatedAt: now
      }, now);
      if (updated) serStore.put(updated);
    }
  }
  await txDone(tx);
  return true;
}

/* ---- Series CRUD & Batch book operations (ttv-db v4 `series` store) ---- */

export async function listSeries() {
  const db = await openDB();
  const tx = db.transaction('series', 'readonly');
  const items = await reqToPromise(tx.objectStore('series').getAll());
  return items
    .map((s) => normalizeSeriesRecord(s))
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

export async function getSeries(id) {
  const db = await openDB();
  const tx = db.transaction('series', 'readonly');
  const item = await reqToPromise(tx.objectStore('series').get(id));
  return item ? normalizeSeriesRecord(item) : null;
}

export async function saveSeries(series) {
  const now = Date.now();
  const record = normalizeSeriesRecord({ ...series, updatedAt: now }, now);
  if (!record) return null;
  const db = await openDB();
  const tx = db.transaction('series', 'readwrite');
  tx.objectStore('series').put(record);
  await txDone(tx);
  return record;
}

export async function updateSeries(id, patch = {}) {
  const db = await openDB();
  const tx = db.transaction('series', 'readwrite');
  const store = tx.objectStore('series');
  const existing = await reqToPromise(store.get(id));
  if (!existing) return null;
  const now = Date.now();
  const updated = normalizeSeriesRecord({ ...existing, ...patch, id: existing.id, updatedAt: patch.updatedAt ?? now }, now);
  if (!updated) return null;
  store.put(updated);
  await txDone(tx);
  return updated;
}

/** Delete a series and detach its books (never deletes books). Optionally deletes series-scoped glossary. */
export async function deleteSeries(id, { deleteGlossary = false } = {}) {
  if (!id) return false;
  const db = await openDB();
  const now = Date.now();
  const stores = ['series', 'books'];
  if (deleteGlossary) stores.push('glossary');
  const tx = db.transaction(stores, 'readwrite');
  const serStore = tx.objectStore('series');
  const bStore = tx.objectStore('books');

  const books = await reqToPromise(bStore.index('seriesId').getAll(id));
  serStore.delete(id);
  for (const b of books) {
    bStore.put(normalizeBookMeta({
      ...b,
      seriesId: null,
      volumeOrder: null,
      updatedAt: now
    }, now));
  }

  if (deleteGlossary) {
    const scope = seriesGlossaryScope(id);
    if (scope) {
      const glStore = tx.objectStore('glossary');
      const glItems = await reqToPromise(glStore.index('bookId').getAll(scope));
      glItems.forEach((g) => glStore.delete(g.id));
    }
  }
  await txDone(tx);
  return true;
}

export async function assignBooksToSeries(bookIds = [], seriesId = null, { startOrder = 1 } = {}) {
  const ids = dedupeStringIds(bookIds);
  if (!ids.length) return 0;
  const cleanSeriesId = seriesId ? String(seriesId).trim() : null;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction(['books', 'series'], 'readwrite');
  const bStore = tx.objectStore('books');
  const serStore = tx.objectStore('series');

  let nextOrder = Math.max(1, Number(startOrder) || 1);
  if (cleanSeriesId) {
    const existingInSeries = await reqToPromise(bStore.index('seriesId').getAll(cleanSeriesId));
    let maxExisting = nextOrder - 1;
    for (const b of existingInSeries) {
      const vo = Number(b.volumeOrder);
      if (Number.isFinite(vo) && vo > maxExisting) maxExisting = vo;
    }
    nextOrder = maxExisting + 1;
  }

  let updatedCount = 0;
  for (const bid of ids) {
    const book = await reqToPromise(bStore.get(bid));
    if (!book) continue;
    if (cleanSeriesId) {
      const keepOrder = book.seriesId === cleanSeriesId && Number.isFinite(Number(book.volumeOrder)) && book.volumeOrder !== null;
      const volumeOrder = keepOrder ? Number(book.volumeOrder) : nextOrder++;
      bStore.put(normalizeBookMeta({
        ...book,
        seriesId: cleanSeriesId,
        volumeOrder,
        updatedAt: now
      }, now));
    } else {
      bStore.put(normalizeBookMeta({
        ...book,
        seriesId: null,
        volumeOrder: null,
        updatedAt: now
      }, now));
    }
    updatedCount++;
  }

  if (cleanSeriesId && updatedCount > 0) {
    const ser = await reqToPromise(serStore.get(cleanSeriesId));
    if (ser) {
      const updatedSer = normalizeSeriesRecord({ ...ser, updatedAt: now }, now);
      if (updatedSer) serStore.put(updatedSer);
    }
  }
  await txDone(tx);
  return updatedCount;
}

export async function reorderSeriesBooks(seriesId, orderedBookIds = []) {
  const cleanSeriesId = seriesId ? String(seriesId).trim() : null;
  const ids = dedupeStringIds(orderedBookIds);
  if (!cleanSeriesId || !ids.length) return 0;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction(['books', 'series'], 'readwrite');
  const bStore = tx.objectStore('books');
  const serStore = tx.objectStore('series');

  let updatedCount = 0;
  for (let i = 0; i < ids.length; i++) {
    const book = await reqToPromise(bStore.get(ids[i]));
    if (!book || book.seriesId !== cleanSeriesId) continue;
    bStore.put(normalizeBookMeta({
      ...book,
      volumeOrder: i + 1,
      updatedAt: now
    }, now));
    updatedCount++;
  }
  const ser = await reqToPromise(serStore.get(cleanSeriesId));
  if (ser && updatedCount > 0) {
    const updatedSer = normalizeSeriesRecord({ ...ser, updatedAt: now }, now);
    if (updatedSer) serStore.put(updatedSer);
  }
  await txDone(tx);
  return updatedCount;
}

export async function setBooksShelfMembership(bookIds = [], shelfId, present = true) {
  const ids = dedupeStringIds(bookIds);
  const sid = String(shelfId ?? '').trim();
  if (!ids.length || !sid) return 0;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction('books', 'readwrite');
  const bStore = tx.objectStore('books');

  let updatedCount = 0;
  for (const bid of ids) {
    const book = await reqToPromise(bStore.get(bid));
    if (!book) continue;
    const cur = dedupeStringIds(book.shelfIds);
    const next = present
      ? dedupeStringIds([...cur, sid])
      : cur.filter((x) => x !== sid);
    if (next.length !== cur.length || present && !cur.includes(sid)) {
      bStore.put(normalizeBookMeta({ ...book, shelfIds: next, updatedAt: now }, now));
      updatedCount++;
    }
  }
  await txDone(tx);
  return updatedCount;
}

export async function batchUpdateBooks(bookIds = [], patchOrFn) {
  const ids = dedupeStringIds(bookIds);
  if (!ids.length) return 0;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction('books', 'readwrite');
  const bStore = tx.objectStore('books');

  let updatedCount = 0;
  for (const bid of ids) {
    const book = await reqToPromise(bStore.get(bid));
    if (!book) continue;
    const norm = normalizeBookMeta(book, now);
    const patch = typeof patchOrFn === 'function' ? patchOrFn(norm) : patchOrFn;
    if (!patch || typeof patch !== 'object') continue;
    bStore.put(normalizeBookMeta({ ...norm, ...patch, id: norm.id, updatedAt: patch.updatedAt ?? now }, now));
    updatedCount++;
  }
  await txDone(tx);
  return updatedCount;
}

/* ---- Glossary CRUD (ttv-db v2/v4 `glossary` store; '*' global, 'series:<id>' series, '<bookId>' book) ---- */

export async function listGlossary(bookId = null, seriesId = null) {
  const db = await openDB();
  const tx = db.transaction('glossary', 'readonly');
  const store = tx.objectStore('glossary');
  if ((bookId === null || bookId === undefined) && (seriesId === null || seriesId === undefined)) {
    const all = await reqToPromise(store.getAll());
    await txDone(tx);
    return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  const idx = store.index('bookId');
  const seriesScope = seriesGlossaryScope(seriesId);
  const queries = [
    reqToPromise(idx.getAll('*')),
    seriesScope ? reqToPromise(idx.getAll(seriesScope)) : Promise.resolve([]),
    (bookId && bookId !== '*' && bookId !== seriesScope)
      ? reqToPromise(idx.getAll(bookId))
      : Promise.resolve([])
  ];
  const [globalItems, seriesItems, bookItems] = await Promise.all(queries);
  await txDone(tx);
  const byId = new Map();
  for (const item of [...bookItems, ...seriesItems, ...globalItems]) {
    if (item && item.id && !byId.has(item.id)) byId.set(item.id, item);
  }
  return Array.from(byId.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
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

/**
 * Atomically replace all glossary entries for a single scope (`bookId`, `series:<id>`, or `'*'`).
 * Normalizes and validates incoming items before opening the readwrite transaction so invalid input never wipes data.
 */
export async function replaceGlossaryByBook(bookId, items = [], { allowEmpty = false } = {}) {
  if (!bookId) throw new Error('Thiếu phạm vi glossary.');
  const now = Date.now();
  const valid = [];
  for (const item of Array.isArray(items) ? items : []) {
    const rec = normalizeGlossaryRecord({ ...item, bookId }, now);
    if (rec) valid.push(rec);
  }
  if (!valid.length && !allowEmpty) {
    throw new Error('Không có mục glossary hợp lệ để thay thế.');
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('glossary', 'readwrite');
    const store = tx.objectStore('glossary');
    let backup = [];
    const req = store.index('bookId').getAll(bookId);
    req.onsuccess = () => {
      backup = Array.isArray(req.result) ? req.result : [];
      for (const old of backup) store.delete(old.id);
      for (const rec of valid) store.put(rec);
    };
    req.onerror = () => reject(req.error || new Error('Không đọc được glossary cũ.'));
    tx.oncomplete = () => resolve({ deleted: backup.length, inserted: valid.length, backup });
    tx.onerror = () => reject(tx.error || new Error('Không thay thế được glossary.'));
    tx.onabort = () => reject(tx.error || new Error('Giao dịch thay thế glossary đã bị hủy.'));
  });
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

/* ---- External sources CRUD (ttv-db v5 `sources` store) ---- */

const SOURCE_ALLOWED_LANGS = new Set(['auto', 'ja', 'zh', 'en', 'vi', 'ko']);
const SOURCE_ALLOWED_CHARSETS = new Set(['auto', 'utf-8', 'shift_jis', 'euc-jp', 'gbk', 'gb18030']);
const SOURCE_FORBIDDEN_KEYS = new Set(['js', 'script', 'code', 'eval', 'exec', 'handler', 'function', 'plugin']);

function safeSourceHttpsUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || /^(javascript|data|vbscript|blob|file):/i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    return u.href;
  } catch (_) {
    return '';
  }
}

/**
 * Pure, dependency-free validator/sanitizer for custom external sources
 * included in backup/sync payloads (no circular import with `sources.js`).
 * Rejects built-in presets, non-HTTPS URLs, and executable keys.
 */
export function sanitizeSourceRecordForBackup(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (SOURCE_FORBIDDEN_KEYS.has(key.toLowerCase())) return null;
  }
  const idRaw = String(raw.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!idRaw || idRaw.startsWith('builtin-') || raw.builtin === true) return null;
  const name = String(raw.name || '').trim().slice(0, 80);
  if (!name) return null;

  const langRaw = String(raw.lang || 'auto').trim().toLowerCase();
  const lang = SOURCE_ALLOWED_LANGS.has(langRaw) ? langRaw : 'auto';
  const csRaw = String(raw.charset || 'auto').trim().toLowerCase().replace('-', '_');
  const charset = csRaw === 'euc_jp'
    ? 'euc-jp'
    : csRaw === 'utf_8'
      ? 'utf-8'
      : SOURCE_ALLOWED_CHARSETS.has(csRaw) ? csRaw : 'auto';

  let homeUrl = '';
  if (raw.homeUrl) {
    homeUrl = safeSourceHttpsUrl(raw.homeUrl);
    if (!homeUrl) return null;
  }
  const sampleUrl = raw.sampleUrl ? safeSourceHttpsUrl(raw.sampleUrl) : '';

  const hostPatterns = Array.isArray(raw.hostPatterns)
    ? Array.from(new Set(raw.hostPatterns.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))).slice(0, 20)
    : [];

  const selRaw = (raw.selectors && typeof raw.selectors === 'object' && !Array.isArray(raw.selectors))
    ? raw.selectors
    : {};
  for (const key of Object.keys(selRaw)) {
    if (SOURCE_FORBIDDEN_KEYS.has(key.toLowerCase())) return null;
  }
  const cleanSel = (v) => String(v || '').trim().slice(0, 300);
  const remove = Array.isArray(selRaw.remove)
    ? selRaw.remove.map((s) => cleanSel(s)).filter(Boolean).slice(0, 40)
    : [];

  let search = null;
  if (raw.search !== undefined && raw.search !== null) {
    if (typeof raw.search !== 'object' || Array.isArray(raw.search)) return null;
    for (const key of Object.keys(raw.search)) {
      if (SOURCE_FORBIDDEN_KEYS.has(key.toLowerCase())) return null;
    }
    const urlTemplate = String(raw.search.urlTemplate || '').trim().slice(0, 400);
    const items = cleanSel(raw.search.items);
    if (urlTemplate) {
      if (/^(javascript|data|vbscript|file|blob):/i.test(urlTemplate)) return null;
      if (!urlTemplate.includes('{query}')) return null;
      if (!safeSourceHttpsUrl(urlTemplate.replaceAll('{query}', 'test'))) return null;
      if (!items) return null;
      search = {
        urlTemplate,
        items,
        title: cleanSel(raw.search.title),
        url: cleanSel(raw.search.url),
        author: cleanSel(raw.search.author),
        cover: cleanSel(raw.search.cover),
        desc: cleanSel(raw.search.desc)
      };
    }
  }

  return {
    id: idRaw,
    builtin: false,
    name,
    lang,
    charset,
    homeUrl,
    sampleUrl,
    hostPatterns,
    notes: String(raw.notes || '').trim().slice(0, 300),
    selectors: {
      title: cleanSel(selRaw.title),
      author: cleanSel(selRaw.author),
      description: cleanSel(selRaw.description),
      cover: cleanSel(selRaw.cover),
      content: cleanSel(selRaw.content),
      toc: cleanSel(selRaw.toc),
      tocTitle: cleanSel(selRaw.tocTitle),
      tocNext: cleanSel(selRaw.tocNext),
      prev: cleanSel(selRaw.prev),
      next: cleanSel(selRaw.next),
      remove
    },
    ...(search ? { search } : {}),
    updatedAt: Number(raw.updatedAt) || 0
  };
}

export async function listSources() {
  const db = await openDB();
  const tx = db.transaction('sources', 'readonly');
  const items = await reqToPromise(tx.objectStore('sources').getAll());
  return items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function getSource(id) {
  if (!id) return null;
  const db = await openDB();
  const tx = db.transaction('sources', 'readonly');
  return reqToPromise(tx.objectStore('sources').get(String(id)));
}

export async function saveSource(def) {
  if (!def || !def.id) throw new Error('Thiếu mã nguồn (id)');
  const db = await openDB();
  const record = { ...def, id: String(def.id), updatedAt: Number(def.updatedAt) || Date.now() };
  const tx = db.transaction('sources', 'readwrite');
  tx.objectStore('sources').put(record);
  await txDone(tx);
  return record;
}

export async function saveSourcesBulk(defs = []) {
  const list = Array.isArray(defs) ? defs.filter((d) => d && d.id) : [];
  if (!list.length) return 0;
  const db = await openDB();
  const now = Date.now();
  const tx = db.transaction('sources', 'readwrite');
  const store = tx.objectStore('sources');
  list.forEach((d) => store.put({ ...d, id: String(d.id), updatedAt: Number(d.updatedAt) || now }));
  await txDone(tx);
  return list.length;
}

export async function deleteSource(id) {
  if (!id) return;
  const db = await openDB();
  const tx = db.transaction('sources', 'readwrite');
  tx.objectStore('sources').delete(String(id));
  await txDone(tx);
}

/* ---- Web chapter offline cache CRUD (ttv-db v5 `webChapters` store) ---- */

export function makeWebChapterKey(bookId, chapterIdOrUrl) {
  return `${String(bookId || '').trim()}::${String(chapterIdOrUrl || '').trim()}`;
}

export async function putWebChapter(entry) {
  if (!entry || !entry.bookId || (!entry.url && !entry.chapterId)) {
    throw new Error('Dữ liệu chương web không hợp lệ');
  }
  const chapterId = String(entry.chapterId || entry.url).trim();
  const key = entry.key || makeWebChapterKey(entry.bookId, chapterId);
  const record = {
    ...entry,
    key,
    bookId: String(entry.bookId),
    chapterId,
    url: String(entry.url || ''),
    index: Number.isFinite(Number(entry.index)) ? Number(entry.index) : 0,
    title: String(entry.title || ''),
    html: String(entry.html || ''),
    prevUrl: String(entry.prevUrl || ''),
    nextUrl: String(entry.nextUrl || ''),
    charset: String(entry.charset || 'utf-8'),
    wordCount: Number(entry.wordCount) || 0,
    fetchedAt: Number(entry.fetchedAt) || Date.now()
  };
  const db = await openDB();
  const tx = db.transaction('webChapters', 'readwrite');
  tx.objectStore('webChapters').put(record);
  await txDone(tx);
  return record;
}

export async function getWebChapter(bookId, chapterIdOrUrl) {
  const key = makeWebChapterKey(bookId, chapterIdOrUrl);
  const db = await openDB();
  const tx = db.transaction('webChapters', 'readonly');
  return reqToPromise(tx.objectStore('webChapters').get(key));
}

export async function listWebChapters(bookId) {
  const db = await openDB();
  const tx = db.transaction('webChapters', 'readonly');
  const items = await reqToPromise(tx.objectStore('webChapters').index('bookId').getAll(String(bookId)));
  return items.sort((a, b) => (a.index - b.index) || ((a.fetchedAt || 0) - (b.fetchedAt || 0)));
}

export async function countWebChapters(bookId = null) {
  if (bookId) {
    const items = await listWebChapters(bookId);
    return items.length;
  }
  const db = await openDB();
  const tx = db.transaction('webChapters', 'readonly');
  return reqToPromise(tx.objectStore('webChapters').count());
}

export async function deleteWebChaptersByBook(bookId) {
  const items = await listWebChapters(bookId);
  if (!items.length) return 0;
  const db = await openDB();
  const tx = db.transaction('webChapters', 'readwrite');
  const store = tx.objectStore('webChapters');
  items.forEach((it) => store.delete(it.key));
  await txDone(tx);
  return items.length;
}

/* ---- Backup / Restore helpers (metadata, bookmarks, translations, ocrCache, glossary, shelves, series — no binary Blobs) ---- */

export async function listMemory(bookId, targetLang) {
  const db = await openDB();
  const store = db.transaction('storyMemory').objectStore('storyMemory');
  const rows = await reqToPromise(store.index('bookId').getAll(bookId));
  return rows.filter(r => r.targetLang === targetLang);
}

// Compare and write in one transaction. Never attach a late result to a removed book.
export async function saveMemory(input, { expected, automatic = false, signal } = {}) {
  const row = normalizeMemory(input);
  if (!row) throw new Error('Mốc ghi nhớ chưa hợp lệ.');
  const db = await openDB();
  const tx = db.transaction(['books', 'storyMemory'], 'readwrite');
  const store = tx.objectStore('storyMemory');
  const [book, old] = await Promise.all([
    reqToPromise(tx.objectStore('books').getKey(row.bookId)),
    reqToPromise(store.get(row.key))
  ]);
  if (!book || signal?.aborted) return null;
  if (expected !== undefined && (old?.updatedAt ?? 0) !== expected) return null;
  if (automatic && old?.manual) return null;
  if (row.kind === 'summary') {
    store.delete(memoryKey({ ...row, slot: 'draft' }));
  }
  row.updatedAt = Math.max(Date.now(), (old?.updatedAt || 0) + 1);
  store.put(row);
  await txDone(tx);
  return row;
}

export async function clearAutoMemory(bookId, targetLang, { chapterId = null } = {}) {
  const db = await openDB();
  const tx = db.transaction(['books', 'storyMemory'], 'readwrite');
  const store = tx.objectStore('storyMemory');
  const [book, rows] = await Promise.all([
    reqToPromise(tx.objectStore('books').getKey(bookId)),
    reqToPromise(store.index('bookId').getAll(bookId))
  ]);
  if (!book) {
    await txDone(tx);
    return { cleared: 0 };
  }
  const targets = rows.filter(r => r.targetLang === targetLang && r.kind === 'event'
    && !r.manual && !r.deleted && (!chapterId || r.chapterId === chapterId));
  const now = Date.now();
  for (const r of targets) {
    store.put({
      ...r,
      deleted: true,
      updatedAt: Math.max(now, (r.updatedAt || 0) + 1)
    });
  }
  await txDone(tx);
  return { cleared: targets.length };
}

export async function dumpBackupData({ includeDictCache = false } = {}) {
  const db = await openDB();
  const stores = ['books', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'shelves', 'series', 'storyMemory', 'sources'];
  if (includeDictCache) stores.push('dictCache');
  const tx = db.transaction(stores, 'readonly');
  const reqs = [
    reqToPromise(tx.objectStore('books').getAll()),
    reqToPromise(tx.objectStore('bookmarks').getAll()),
    reqToPromise(tx.objectStore('translations').getAll()),
    reqToPromise(tx.objectStore('ocrCache').getAll()),
    reqToPromise(tx.objectStore('glossary').getAll()),
    reqToPromise(tx.objectStore('shelves').getAll()),
    reqToPromise(tx.objectStore('series').getAll()),
    reqToPromise(tx.objectStore('storyMemory').getAll()),
    reqToPromise(tx.objectStore('sources').getAll())
  ];
  if (includeDictCache) reqs.push(reqToPromise(tx.objectStore('dictCache').getAll()));
  const results = await Promise.all(reqs);
  await txDone(tx);
  const out = {
    books: results[0].map((b) => normalizeBookMeta(b)),
    bookmarks: results[1],
    translations: results[2],
    ocrCache: results[3],
    glossary: results[4],
    shelves: results[5].map((s) => normalizeShelfRecord(s)).filter(Boolean),
    series: results[6].map((s) => normalizeSeriesRecord(s)).filter(Boolean),
    storyMemory: results[7].filter(r => r.kind !== 'draft'),
    sources: results[8].map((s) => sanitizeSourceRecordForBackup(s)).filter(Boolean)
  };
  if (includeDictCache) out.dictCache = results[9];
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
  const localShelves = Array.isArray(localState.shelves) ? localState.shelves : [];
  const localSeries = Array.isArray(localState.series) ? localState.series : [];
  const localSources = Array.isArray(localState.sources) ? localState.sources : [];

  // Step A: Merge shelves (by id or normalized name)
  const shelfById = new Map();
  const shelfByName = new Map();
  const indexShelf = (sh) => {
    if (!sh || !sh.id) return;
    shelfById.set(sh.id, sh);
    shelfByName.set(String(sh.name || '').trim().toLowerCase(), sh);
  };
  localShelves.forEach((s) => {
    const norm = normalizeShelfRecord(s);
    if (norm) indexShelf(norm);
  });

  const shelfIdMap = new Map();
  const shelvesToPutMap = new Map();
  for (const incRaw of Array.isArray(incomingState.shelves) ? incomingState.shelves : []) {
    const inc = normalizeShelfRecord(incRaw);
    if (!inc) continue;
    const nameKey = inc.name.trim().toLowerCase();
    const loc = shelfById.get(inc.id) || shelfByName.get(nameKey) || null;
    if (loc) {
      shelfIdMap.set(inc.id, loc.id);
      const locTs = Number(loc.updatedAt || loc.createdAt || 0);
      const incTs = Number(inc.updatedAt || inc.createdAt || 0);
      if (incTs > locTs) {
        const merged = normalizeShelfRecord({
          ...loc,
          ...inc,
          id: loc.id,
          createdAt: Math.min(loc.createdAt || inc.createdAt, inc.createdAt || loc.createdAt),
          updatedAt: incTs
        });
        if (merged) {
          indexShelf(merged);
          shelvesToPutMap.set(merged.id, merged);
        }
      }
    } else {
      shelfIdMap.set(inc.id, inc.id);
      indexShelf(inc);
      shelvesToPutMap.set(inc.id, inc);
    }
  }
  const remapShelfIds = (ids) => dedupeStringIds(
    (Array.isArray(ids) ? ids : []).map((sid) => shelfIdMap.get(sid) || sid)
  );

  // Step B: Merge series (by id or normalized title|author)
  const seriesById = new Map();
  const seriesBySig = new Map();
  const seriesSig = (s) => `${String(s?.title || '').trim().toLowerCase()}|${String(s?.author || '').trim().toLowerCase()}`;
  const indexSeries = (ser) => {
    if (!ser || !ser.id) return;
    seriesById.set(ser.id, ser);
    seriesBySig.set(seriesSig(ser), ser);
  };
  localSeries.forEach((s) => {
    const norm = normalizeSeriesRecord(s);
    if (norm) indexSeries(norm);
  });

  const seriesIdMap = new Map();
  const seriesToPutMap = new Map();
  for (const incRaw of Array.isArray(incomingState.series) ? incomingState.series : []) {
    const incNorm = normalizeSeriesRecord(incRaw);
    if (!incNorm) continue;
    const inc = { ...incNorm, shelfIds: remapShelfIds(incNorm.shelfIds) };
    const loc = seriesById.get(inc.id) || seriesBySig.get(seriesSig(inc)) || null;
    if (loc) {
      seriesIdMap.set(inc.id, loc.id);
      const locTs = Number(loc.updatedAt || loc.createdAt || 0);
      const incTs = Number(inc.updatedAt || inc.createdAt || 0);
      const incWins = incTs > locTs;
      const hasIncTrPrefs = Object.prototype.hasOwnProperty.call(incRaw || {}, 'translatePrefs');
      const merged = normalizeSeriesRecord({
        ...loc,
        ...(incWins ? inc : {}),
        id: loc.id,
        title: incWins ? (inc.title || loc.title) : (loc.title || inc.title),
        author: incWins ? (inc.author || loc.author) : (loc.author || inc.author),
        description: incWins ? inc.description : (loc.description || inc.description),
        status: incWins ? inc.status : loc.status,
        favorite: incWins ? inc.favorite : loc.favorite,
        shelfIds: incWins ? inc.shelfIds : loc.shelfIds,
        translatePrefs: (incWins && hasIncTrPrefs) ? inc.translatePrefs : (loc.translatePrefs ?? null),
        coverDataUrl: (incWins ? inc.coverDataUrl : loc.coverDataUrl) || loc.coverDataUrl || inc.coverDataUrl || '',
        createdAt: Math.min(loc.createdAt || inc.createdAt, inc.createdAt || loc.createdAt),
        updatedAt: incWins ? incTs : locTs
      });
      if (merged && incWins) {
        indexSeries(merged);
        seriesToPutMap.set(merged.id, merged);
      } else if (merged) {
        indexSeries(merged);
      }
    } else {
      seriesIdMap.set(inc.id, inc.id);
      indexSeries(inc);
      seriesToPutMap.set(inc.id, inc);
    }
  }
  const remapSeriesId = (sid) => (sid && seriesIdMap.has(sid) ? seriesIdMap.get(sid) : sid);

  // Step C: Merge books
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

    const hasIncShelves = Array.isArray(inc.shelfIds);
    const hasIncSeries = Object.prototype.hasOwnProperty.call(inc, 'seriesId');
    const hasIncFav = Object.prototype.hasOwnProperty.call(inc, 'favorite');
    const hasIncStatus = BOOK_STATUSES.includes(inc.status);
    const hasIncTrPrefs = Object.prototype.hasOwnProperty.call(inc, 'translatePrefs');
    const remappedIncShelves = hasIncShelves ? remapShelfIds(inc.shelfIds) : [];
    const remappedIncSeriesId = inc.seriesId ? remapSeriesId(String(inc.seriesId).trim()) : null;

    if (loc) {
      idMap.set(inc.id, loc.id);
      if (matchedViaFp) booksMatchedByFingerprint++;
      const locTs = Number(loc.updatedAt || loc.lastOpenedAt || loc.addedAt || 0);
      const incTs = Number(inc.updatedAt || inc.lastOpenedAt || inc.addedAt || 0);
      const incWins = incTs > locTs || (incTs === locTs && (Number(inc.progress) || 0) > (Number(loc.progress) || 0));
      const now = Date.now();
      const mergedProgress = incWins ? (inc.progress ?? loc.progress) : (loc.progress ?? inc.progress);
      const merged = normalizeBookMeta({
        ...loc,
        ...(incWins ? inc : {}),
        id: loc.id,
        addedAt: Math.min(loc.addedAt || inc.addedAt || now, inc.addedAt || loc.addedAt || now),
        fingerprint: loc.fingerprint || inc.fingerprint || '',
        coverDataUrl: loc.coverDataUrl || inc.coverDataUrl || '',
        author: loc.author || inc.author || '',
        title: incWins ? (inc.title || loc.title) : (loc.title || inc.title),
        progress: mergedProgress,
        location: incWins ? (inc.location ?? loc.location) : (loc.location ?? inc.location),
        readAnchor: incWins
          ? (normalizeReadAnchor(inc.readAnchor) || normalizeReadAnchor(loc.readAnchor))
          : (normalizeReadAnchor(loc.readAnchor) || normalizeReadAnchor(inc.readAnchor)),
        lastOpenedAt: incWins ? (inc.lastOpenedAt ?? loc.lastOpenedAt) : (loc.lastOpenedAt ?? inc.lastOpenedAt),
        shelfIds: (incWins && hasIncShelves) ? remappedIncShelves : (Array.isArray(loc.shelfIds) ? loc.shelfIds : []),
        seriesId: (incWins && hasIncSeries) ? remappedIncSeriesId : (loc.seriesId ?? null),
        volumeOrder: (incWins && hasIncSeries) ? (inc.volumeOrder ?? null) : (loc.volumeOrder ?? null),
        favorite: (incWins && hasIncFav) ? Boolean(inc.favorite) : Boolean(loc.favorite),
        status: (incWins && hasIncStatus) ? inc.status : (BOOK_STATUSES.includes(loc.status) ? loc.status : inferBookStatus(mergedProgress)),
        translatePrefs: (incWins && hasIncTrPrefs) ? normalizeBookTranslatePrefs(inc.translatePrefs) : (loc.translatePrefs ?? null),
        updatedAt: incWins ? (inc.updatedAt || inc.lastOpenedAt || inc.addedAt || locTs) : (loc.updatedAt || loc.lastOpenedAt || loc.addedAt || incTs)
      }, now);
      indexBook(merged);
      booksToPutMap.set(merged.id, merged);
      booksMerged++;
    } else {
      idMap.set(inc.id, inc.id);
      const now = Date.now();
      const added = normalizeBookMeta({
        ...inc,
        shelfIds: hasIncShelves ? remappedIncShelves : [],
        seriesId: remappedIncSeriesId,
        updatedAt: inc.updatedAt || inc.lastOpenedAt || inc.addedAt || now
      }, now);
      indexBook(added);
      booksToPutMap.set(added.id, added);
      booksAdded++;
    }
  }

  const remapBookId = (bid) => (bid && idMap.has(bid) ? idMap.get(bid) : bid);

  const existingMemory = new Map((localState.storyMemory || []).map(r => [r.key, r]));
  const memoryToPut = new Map();
  for (const inc of Array.isArray(incomingState.storyMemory) ? incomingState.storyMemory : []) {
    if (!inc || inc.kind === 'draft') continue;
    const row = normalizeMemory({ ...inc, bookId: remapBookId(inc.bookId) });
    if (!row || !byId.has(row.bookId)) continue;
    const prev = existingMemory.get(row.key);
    if (prev && (prev.updatedAt >= row.updatedAt || (prev.manual && !row.manual && !row.deleted))) continue;
    existingMemory.set(row.key, row);
    memoryToPut.set(row.key, row);
  }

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

  // Step D: Glossary (3-tier: '*', 'series:<id>', '<bookId>' + dynamic auto/locked protection)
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
    const rawBookId = inc?.bookId;
    let newBookId = '*';
    if (rawBookId && rawBookId !== '*') {
      const serId = parseSeriesGlossaryScope(rawBookId);
      newBookId = serId ? seriesGlossaryScope(remapSeriesId(serId)) : remapBookId(rawBookId);
    }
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

  // Custom declarative sources (non-secret, validated, newer updatedAt wins)
  const srcById = new Map();
  localSources.forEach((s) => {
    const clean = sanitizeSourceRecordForBackup(s);
    if (clean) srcById.set(clean.id, clean);
  });
  const sourcesToPutMap = new Map();
  for (const incRaw of Array.isArray(incomingState.sources) ? incomingState.sources : []) {
    const clean = sanitizeSourceRecordForBackup(incRaw);
    if (!clean) continue;
    const loc = srcById.get(clean.id);
    if (!loc || (Number(clean.updatedAt) || 0) > (Number(loc.updatedAt) || 0)) {
      srcById.set(clean.id, clean);
      sourcesToPutMap.set(clean.id, clean);
    }
  }

  const booksToPut = Array.from(booksToPutMap.values());
  const bookmarksToPut = Array.from(bookmarksToPutMap.values());
  const translationsToPut = Array.from(translationsToPutMap.values());
  const ocrToPut = Array.from(ocrToPutMap.values());
  const glossaryToPut = Array.from(glossaryToPutMap.values());
  const dictToPut = Array.from(dictToPutMap.values());
  const shelvesToPut = Array.from(shelvesToPutMap.values());
  const seriesToPut = Array.from(seriesToPutMap.values());
  const sourcesToPut = Array.from(sourcesToPutMap.values());

  return {
    memoryToPut: Array.from(memoryToPut.values()),
    booksToPut,
    bookmarksToPut,
    translationsToPut,
    ocrToPut,
    glossaryToPut,
    dictToPut,
    shelvesToPut,
    seriesToPut,
    sourcesToPut,
    idMap,
    shelfIdMap,
    seriesIdMap,
    stats: {
      books: booksToPut.length,
      booksAdded,
      booksMerged,
      booksMatchedByFingerprint,
      bookmarks: bookmarksToPut.length,
      translations: translationsToPut.length,
      ocrCache: ocrToPut.length,
      glossary: glossaryToPut.length,
      dictCache: dictToPut.length,
      shelves: shelvesToPut.length,
      series: seriesToPut.length,
      sources: sourcesToPut.length
    }
  };
}

export async function smartMergeSyncData(incomingData = {}) {
  await ensureBookFingerprints().catch(() => {});
  const localState = await dumpBackupData({ includeDictCache: true });
  const plan = planSmartMerge(localState, incomingData);

  const db = await openDB();
  const tx = db.transaction(['books', 'bookmarks', 'translations', 'ocrCache', 'glossary', 'dictCache', 'shelves', 'series', 'storyMemory', 'sources'], 'readwrite');
  const bStore = tx.objectStore('books');
  const bmStore = tx.objectStore('bookmarks');
  const trStore = tx.objectStore('translations');
  const oStore = tx.objectStore('ocrCache');
  const glStore = tx.objectStore('glossary');
  const dcStore = tx.objectStore('dictCache');
  const shStore = tx.objectStore('shelves');
  const serStore = tx.objectStore('series');
  const srcStore = tx.objectStore('sources');

  plan.booksToPut.forEach((b) => bStore.put(b));
  plan.memoryToPut.forEach(r => tx.objectStore('storyMemory').put(r));
  plan.bookmarksToPut.forEach((bm) => bmStore.put(bm));
  plan.translationsToPut.forEach((tr) => trStore.put(tr));
  plan.ocrToPut.forEach((o) => oStore.put(o));
  plan.glossaryToPut.forEach((g) => glStore.put(g));
  plan.dictToPut.forEach((d) => dcStore.put(d));
  plan.shelvesToPut.forEach((s) => shStore.put(s));
  plan.seriesToPut.forEach((s) => serStore.put(s));
  plan.sourcesToPut.forEach((s) => srcStore.put(s));
  await txDone(tx);

  return plan.stats;
}

export async function mergeBackupData(data = {}) {
  return smartMergeSyncData(data);
}

/* ---- Batch Translation Queue Jobs (v7, zero-secret metadata only) ---- */

const BATCH_JOB_STATUSES = new Set(['idle', 'running', 'paused', 'completed', 'cancelled', 'error']);

export function normalizeBatchJobRecord(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const bookId = String(raw.bookId || '').trim();
  if (!bookId) return null;
  const now = Date.now();
  const totalChapters = Math.max(0, Math.floor(Number(raw.totalChapters) || 0));
  const maxIdx = Math.max(0, totalChapters - 1);
  const startIndex = Math.max(0, Math.min(maxIdx, Math.floor(Number(raw.startIndex) || 0)));
  const rawEnd = raw.endIndex == null ? maxIdx : Math.floor(Number(raw.endIndex) || 0);
  const endIndex = Math.max(startIndex, Math.min(maxIdx, rawEnd));
  const rawCurrent = raw.currentIndex == null ? startIndex : Math.floor(Number(raw.currentIndex) || 0);
  const currentIndex = Math.max(startIndex, Math.min(endIndex + 1, rawCurrent));
  const rawStatus = String(raw.status || 'idle');
  const status = BATCH_JOB_STATUSES.has(rawStatus) ? rawStatus : 'idle';
  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const logs = Array.isArray(raw.logs)
    ? raw.logs.map((l) => String(l || '').slice(0, 220)).filter(Boolean).slice(-30)
    : [];
  return {
    id: String(raw.id || uid('batch')).trim().slice(0, 80),
    bookId,
    bookTitle: String(raw.bookTitle || '').trim().slice(0, 160),
    format: String(raw.format || '').trim().toLowerCase().slice(0, 16),
    startIndex,
    endIndex,
    currentIndex,
    totalChapters,
    status,
    translateTitles: raw.translateTitles !== false,
    targetLang: String(raw.targetLang || 'vi').trim().slice(0, 16) || 'vi',
    stats: {
      completedChapters: Math.max(0, Math.floor(Number(rawStats.completedChapters) || 0)),
      skippedChapters: Math.max(0, Math.floor(Number(rawStats.skippedChapters) || 0)),
      failedChapters: Math.max(0, Math.floor(Number(rawStats.failedChapters) || 0)),
      translatedBlocks: Math.max(0, Math.floor(Number(rawStats.translatedBlocks) || 0)),
      cachedBlocks: Math.max(0, Math.floor(Number(rawStats.cachedBlocks) || 0))
    },
    lastError: String(raw.lastError || '').slice(0, 400),
    logs,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now
  };
}

export async function getBatchJob(id) {
  if (!id) return null;
  const db = await openDB();
  const tx = db.transaction('batchJobs', 'readonly');
  const rec = await reqToPromise(tx.objectStore('batchJobs').get(id));
  return rec ? normalizeBatchJobRecord(rec) : null;
}

export async function listBatchJobs() {
  const db = await openDB();
  const tx = db.transaction('batchJobs', 'readonly');
  const all = await reqToPromise(tx.objectStore('batchJobs').getAll());
  return (Array.isArray(all) ? all : [])
    .map(normalizeBatchJobRecord)
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveBatchJob(job) {
  const norm = normalizeBatchJobRecord({ ...job, updatedAt: Date.now() });
  if (!norm) throw new Error('Thiếu thông tin phiên dịch hàng loạt');
  const db = await openDB();
  const tx = db.transaction('batchJobs', 'readwrite');
  tx.objectStore('batchJobs').put(norm);
  await txDone(tx);
  return norm;
}

export async function deleteBatchJob(id) {
  if (!id) return;
  const db = await openDB();
  const tx = db.transaction('batchJobs', 'readwrite');
  tx.objectStore('batchJobs').delete(id);
  await txDone(tx);
}
