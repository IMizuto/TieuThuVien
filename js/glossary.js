/* Tiểu Thư Viện — Three-Tier Glossary & Terminology Manager (Phase 2 · Phase 6)
 *
 * Features:
 *  - Three tiers: book-specific (`bookId`) overrides series (`series:<id>`) overrides global (`'*'`).
 *  - Pure token-saving matcher `matchGlossaryForText()` injects only terms present in the text.
 *  - Word-boundary safe for Latin/Vietnamese terms; exact substring for CJK (zh/ja/ko).
 *  - Import/Export JSON & CSV (RFC 4180) with merge or overwrite modes.
 *  - Sheet UI (`#reader-glossary-sheet`) uses `Warm Folio` tokens & strict `textContent` (no XSS).
 */

import {
  uid,
  GLOSSARY_TYPES,
  normalizeAliasMeta,
  getBook,
  listGlossary,
  putGlossaryItem,
  putGlossaryBatch,
  deleteGlossaryItem,
  deleteGlossaryByBook,
  replaceGlossaryByBook,
  seriesGlossaryScope,
  parseSeriesGlossaryScope
} from './db.js';
import { saveTextFile } from './android-bridge.js';

export { GLOSSARY_TYPES, seriesGlossaryScope, parseSeriesGlossaryScope };
export const GLOBAL_BOOK_ID = '*';
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

// Honorifics stripped only during character deduplication (JA / ZH / EN)
const JA_HONORIFIC_RE = /(さん|くん|ちゃん|様|さま|殿|どの|先輩|せんぱい|先生|せんせい|氏)$/;
const ZH_HONORIFIC_RE = /(师兄|师姐|师弟|师妹|師兄|師姐|師弟|師妹|公子|大人|老祖|前辈|前輩|小姐|先生|姑娘|道友|长老|長老)$/;
const EN_HONORIFIC_RE = /^(?:Mr|Mrs|Ms|Miss|Lord|Lady|Sir|Dr|Prof|Master|Prince|Princess|King|Queen)\.?\s+/i;

function normKey(src, caseSensitive = false) {
  const s = String(src || '').replace(/\s+/g, ' ').trim();
  return caseSensitive ? s : s.toLowerCase();
}

function normalizeAliases(aliases, excludeSrc = '') {
  const raw = Array.isArray(aliases)
    ? aliases
    : (typeof aliases === 'string' && aliases.trim() ? aliases.split(/[,;|]+/) : []);
  const seen = new Set();
  if (excludeSrc) seen.add(normKey(excludeSrc, false));
  const out = [];
  for (const a of raw) {
    const clean = String(a ?? '').trim();
    if (!clean) continue;
    const k = normKey(clean, false);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
  }
  return out;
}

function normalizeEntryShape(it) {
  const src = String(it?.src ?? it?.raw ?? '').trim();
  const dst = String(it?.dst ?? it?.vi ?? '').trim();
  if (!src || !dst) return null;
  const aliases = normalizeAliases(it?.aliases, src);
  const aliasMeta = normalizeAliasMeta(it?.aliasMeta, aliases);
  const type = GLOSSARY_TYPES.includes(it?.type) ? it.type : 'term';
  const status = it?.status === 'auto' ? 'auto' : 'locked';
  const out = {
    ...it,
    src,
    dst,
    aliases,
    type,
    note: String(it?.note || '').trim(),
    status,
    pinned: Boolean(it?.pinned),
    caseSensitive: Boolean(it?.caseSensitive)
  };
  if (aliasMeta) out.aliasMeta = aliasMeta;
  else delete out.aliasMeta;
  return out;
}

/**
 * Strip common JA/ZH/EN character honorifics for deduplication while keeping case.
 * Never returns an empty string for a non-empty input.
 */
export function stripCharacterHonorifics(raw = '') {
  const original = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!original) return '';
  let cur = original;

  // Strip English prefix honorifics if remainder has >= 2 chars
  const enMatch = cur.match(EN_HONORIFIC_RE);
  if (enMatch) {
    const rest = cur.slice(enMatch[0].length).trim();
    if (rest.length >= 2) cur = rest;
  }

  // Strip Japanese suffix honorifics (up to 2 passes) if remainder has >= 1 char
  for (let i = 0; i < 2; i++) {
    const m = cur.match(JA_HONORIFIC_RE);
    if (!m) break;
    const rest = cur.slice(0, cur.length - m[0].length).trim();
    if (rest.length >= 1) cur = rest;
    else break;
  }

  // Strip Chinese suffix honorifics if remainder has >= 1 char
  const zhMatch = cur.match(ZH_HONORIFIC_RE);
  if (zhMatch) {
    const rest = cur.slice(0, cur.length - zhMatch[0].length).trim();
    if (rest.length >= 1) cur = rest;
  }

  return cur || original;
}

export function normalizeCharacterBase(raw = '') {
  return normKey(stripCharacterHonorifics(raw), false);
}

/**
 * Merge global (`'*'`), optional series (`series:<seriesId>`), and book-specific (`bookId`) glossary entries.
 * Precedence: Book > Series > Global on duplicate normalized `src`.
 */
export function resolveEffectiveGlossary(items = [], bookId = null, seriesId = null) {
  const map = new Map();
  const serScope = seriesGlossaryScope(seriesId);
  // 1) Seed global entries first
  for (const it of items) {
    if (!it || it.bookId !== GLOBAL_BOOK_ID) continue;
    const norm = normalizeEntryShape(it);
    if (!norm) continue;
    map.set(normKey(norm.src, false), norm);
  }
  // 2) Override with series-level entries
  if (serScope) {
    for (const it of items) {
      if (!it || it.bookId !== serScope) continue;
      const norm = normalizeEntryShape(it);
      if (!norm) continue;
      map.set(normKey(norm.src, false), norm);
    }
  }
  // 3) Override with book-specific entries
  if (bookId && bookId !== GLOBAL_BOOK_ID && bookId !== serScope) {
    for (const it of items) {
      if (!it || it.bookId !== bookId) continue;
      const norm = normalizeEntryShape(it);
      if (!norm) continue;
      map.set(normKey(norm.src, false), norm);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.src.length - a.src.length);
}

function containsTerm(haystack, needle, caseSensitive) {
  if (!needle) return false;
  if (CJK_RE.test(needle)) {
    return haystack.includes(needle);
  }
  const h = caseSensitive ? haystack : haystack.toLowerCase();
  const n = caseSensitive ? needle : needle.toLowerCase();
  let from = 0;
  while (from <= h.length - n.length) {
    const idx = h.indexOf(n, from);
    if (idx < 0) return false;
    const prev = idx > 0 ? h[idx - 1] : '';
    const next = idx + n.length < h.length ? h[idx + n.length] : '';
    const leftOk = !prev || !WORD_CHAR_RE.test(prev) || !WORD_CHAR_RE.test(n[0]);
    const rightOk = !next || !WORD_CHAR_RE.test(next) || !WORD_CHAR_RE.test(n[n.length - 1]);
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
  return false;
}

// Scope even pinned terms and aliases to the present text in timeline mode.
// Fail-closed: when only an unclassified alias matches, never leak entry.dst.
export function sceneGlossary(text, entries, settings) {
  if (!settings) return filterRelevantGlossary(text, entries);
  const out = [];
  for (const entry of filterRelevantGlossary(text, entries, 50, { maxPinned: 0 })) {
    const matchSrc = containsTerm(text, entry.src, entry.caseSensitive);
    const matchedAliases = (entry.aliases || [])
      .filter(name => containsTerm(text, name, entry.caseSensitive));
    const meta = entry.aliasMeta || {};
    if (matchSrc) {
      const safeAliases = matchedAliases.filter(name => {
        const kind = meta[name]?.kind;
        return kind === 'spelling' || kind === 'reading';
      });
      out.push({ ...entry, src: entry.src, raw: entry.src, aliases: safeAliases,
        note: settings.useNotes ? entry.note : '' });
      continue;
    }
    const safe = matchedAliases.find(name => {
      const m = meta[name];
      return m?.kind === 'spelling' || m?.kind === 'reading' || (m?.kind === 'public' && m?.vi);
    });
    if (!safe) continue;
    const m = meta[safe];
    const neutralDst = (m?.kind === 'public' && m?.vi) ? m.vi : entry.dst;
    out.push({ ...entry, src: safe, raw: safe, dst: neutralDst, vi: neutralDst, aliases: [],
      note: settings.useNotes && m?.kind !== 'public' ? entry.note : '' });
  }
  return out;
}

function entryMatchesText(hay, entry) {
  if (containsTerm(hay, entry.src, entry.caseSensitive)) return true;
  if (Array.isArray(entry.aliases) && entry.aliases.length) {
    return entry.aliases.some((alias) => containsTerm(hay, alias, entry.caseSensitive));
  }
  return false;
}

function toMatchedGlossaryItem(entry) {
  const item = {
    src: entry.src,
    dst: entry.dst,
    raw: entry.src,
    vi: entry.dst,
    aliases: entry.aliases || [],
    type: entry.type || 'term',
    note: entry.note || '',
    status: entry.status || 'locked',
    pinned: Boolean(entry.pinned),
    caseSensitive: Boolean(entry.caseSensitive)
  };
  if (entry.aliasMeta) item.aliasMeta = entry.aliasMeta;
  return item;
}

/**
 * Filter active glossary entries to only those occurring inside `text` (matches `src` or `aliases`).
 * Sorted longest-first so compound terms precede shorter substrings.
 */
export function matchGlossaryForText(text, activeItems = [], maxItems = 40) {
  const hay = String(text || '');
  if (!hay || !activeItems.length) return [];
  const sorted = activeItems
    .map(normalizeEntryShape)
    .filter(Boolean)
    .sort((a, b) => b.src.length - a.src.length);
  const seen = new Set();
  const hits = [];
  for (const it of sorted) {
    const key = normKey(it.src, false);
    if (seen.has(key)) continue;
    if (entryMatchesText(hay, it)) {
      seen.add(key);
      hits.push(toMatchedGlossaryItem(it));
      if (hits.length >= maxItems) break;
    }
  }
  return hits;
}

/**
 * Dynamic glossary selector for LLM batches:
 * always includes `pinned === true` entries first, then entries whose `src` or `aliases` appear in `text`.
 */
export function filterRelevantGlossary(text, activeItems = [], maxItems = 50, opts = {}) {
  if (!Array.isArray(activeItems) || !activeItems.length) return [];

  const limit = Number.isFinite(maxItems)
    ? Math.max(0, Math.floor(maxItems))
    : 50;
  if (!limit) return [];

  const maxPinned = Math.min(limit, Number.isFinite(opts?.maxPinned)
    ? Math.max(0, Math.floor(opts.maxPinned))
    : Math.min(20, Math.floor(limit * 0.4)));

  const hay = String(text || '').trim();
  const normalized = activeItems.map(normalizeEntryShape).filter(Boolean);
  const matchedPinned = [];
  const matchedOther = [];
  const passivePinned = [];
  const seen = new Set();
  const out = [];

  // Chỉ tính vào trần pinned các mục được bổ sung thụ động.
  for (const it of normalized) {
    if (hay && entryMatchesText(hay, it)) {
      if (it.pinned) matchedPinned.push(it);
      else matchedOther.push(it);
    } else if (it.pinned) {
      passivePinned.push(it);
    }
  }

  const append = (entries, maxCount = limit) => {
    let added = 0;
    for (const entry of entries) {
      if (out.length >= limit || added >= maxCount) break;

      const key = normKey(entry.src, false);
      if (seen.has(key)) continue;

      seen.add(key);
      out.push({
        ...toMatchedGlossaryItem(entry),
        aliases: entry.aliases || []
      });
      added++;
    }
  };

  // Văn bản rỗng vẫn cho phép lấy danh sách ghim mặc định.
  if (!hay) {
    append(passivePinned, Math.min(limit, maxPinned > 0 ? maxPinned : limit));
    return out;
  }

  // 1) Mục ghim xuất hiện thật.
  append(matchedPinned);
  if (out.length >= limit) return out;

  // 2) Mục thường xuất hiện thật, ưu tiên tên dài.
  matchedOther.sort((a, b) => b.src.length - a.src.length);
  append(matchedOther);
  if (out.length >= limit) return out;

  // 3) Bổ sung mục ghim chưa xuất hiện trong giới hạn riêng.
  append(passivePinned, maxPinned);
  return out;
}

/**
 * Pure, safe merge for AI-discovered `new_terms` (3-tier: Global '*', Series 'series:<id>', Book '<bookId>').
 *  - When a book belongs to a series (or `targetScope` is passed), new auto terms are saved to `series:<id>`.
 *  - Never overwrites entries with `status !== 'auto'` (locked or legacy entries) in any tier.
 *  - Deduplicates characters across JA/ZH/EN honorifics and merges variants into `aliases`.
 */
export function mergeNewTerms({ bookId, seriesId = null, targetScope = null, existingItems = [], newTerms = [], now = Date.now() } = {}) {
  const serScope = seriesGlossaryScope(seriesId);
  const cleanBookId = (bookId && bookId !== GLOBAL_BOOK_ID) ? bookId : null;
  const targetScopeId = targetScope || serScope || cleanBookId || GLOBAL_BOOK_ID;
  const stats = { added: 0, mergedAlias: 0, skippedLocked: 0, skippedDup: 0, skippedInvalid: 0 };
  if (!Array.isArray(newTerms) || !newTerms.length) return { toPut: [], stats };

  const scopeRank = (bid) => {
    if (cleanBookId && bid === cleanBookId && cleanBookId !== serScope) return 3;
    if (serScope && bid === serScope) return 2;
    if (bid === targetScopeId && bid !== GLOBAL_BOOK_ID) return 2;
    if (bid === GLOBAL_BOOK_ID) return 1;
    return 0;
  };

  const exactMap = new Map();
  const charMap = new Map();
  const putMap = new Map();

  const indexEntry = (entry) => {
    if (!entry) return;
    const rank = scopeRank(entry.bookId);
    const registerExact = (key) => {
      if (!key) return;
      const cur = exactMap.get(key);
      if (!cur || rank >= scopeRank(cur.bookId)) exactMap.set(key, entry);
    };
    const registerChar = (key) => {
      if (!key) return;
      const cur = charMap.get(key);
      if (!cur || rank >= scopeRank(cur.bookId)) charMap.set(key, entry);
    };

    registerExact(normKey(entry.src, false));
    for (const a of entry.aliases || []) registerExact(normKey(a, false));
    if (entry.type === 'character') {
      registerChar(normalizeCharacterBase(entry.src));
      for (const a of entry.aliases || []) registerChar(normalizeCharacterBase(a));
    }
  };

  for (const rawItem of Array.isArray(existingItems) ? existingItems : []) {
    if (!rawItem) continue;
    if (scopeRank(rawItem.bookId) === 0) continue;
    const norm = normalizeEntryShape(rawItem);
    if (norm) indexEntry(norm);
  }

  for (const term of newTerms) {
    const raw = String(term?.raw ?? term?.src ?? '').trim();
    const vi = String(term?.vi ?? term?.dst ?? '').trim();
    if (!raw || !vi || raw.length > 80 || vi.length > 120) {
      stats.skippedInvalid++;
      continue;
    }
    const type = GLOSSARY_TYPES.includes(term?.type) ? term.type : 'term';
    const note = String(term?.note || '').trim();
    const stripped = type === 'character' ? stripCharacterHonorifics(raw) : raw;
    const extraAliases = normalizeAliases(term?.aliases, '');

    const hit =
      exactMap.get(normKey(raw, false)) ||
      (stripped && stripped !== raw ? exactMap.get(normKey(stripped, false)) : null) ||
      (type === 'character' ? charMap.get(normalizeCharacterBase(raw)) : null) ||
      null;

    if (hit) {
      if (hit.status !== 'auto') {
        stats.skippedLocked++;
        continue;
      }
      if (hit.bookId === targetScopeId) {
        const curAliases = hit.aliases || [];
        const candidates = [raw, ...extraAliases];
        const mergedAliases = normalizeAliases([...curAliases, ...candidates], hit.src);
        const aliasChanged = mergedAliases.length > curAliases.length;
        const noteChanged = !hit.note && Boolean(note);
        if (aliasChanged || noteChanged) {
          const updated = {
            ...hit,
            aliases: mergedAliases,
            note: hit.note || note,
            updatedAt: now
          };
          putMap.set(updated.id, updated);
          indexEntry(updated);
          stats.mergedAlias++;
        } else {
          stats.skippedDup++;
        }
      } else {
        stats.skippedDup++;
      }
      continue;
    }

    const useStripped = type === 'character' && stripped && stripped !== raw;
    const canonicalSrc = useStripped ? stripped : raw;
    const aliases = normalizeAliases(useStripped ? [raw, ...extraAliases] : extraAliases, canonicalSrc);
    const created = {
      id: uid('gl'),
      bookId: targetScopeId,
      src: canonicalSrc,
      dst: vi,
      aliases,
      type,
      note,
      status: 'auto',
      pinned: false,
      caseSensitive: false,
      createdAt: now,
      updatedAt: now
    };
    putMap.set(created.id, created);
    indexEntry(created);
    stats.added++;
  }

  return { toPut: Array.from(putMap.values()), stats };
}

/** Persist AI-discovered terms into IndexedDB safely (respecting `locked` entries across all 3 tiers). */
export async function applyNewTermsToBook(bookId, newTerms = [], { seriesId } = {}) {
  if (!Array.isArray(newTerms) || !newTerms.length) {
    return { toPut: [], stats: { added: 0, mergedAlias: 0, skippedLocked: 0, skippedDup: 0, skippedInvalid: 0 } };
  }
  let resolvedSeriesId = seriesId;
  let queryBookId = bookId || GLOBAL_BOOK_ID;
  if (resolvedSeriesId === undefined && queryBookId && queryBookId !== GLOBAL_BOOK_ID) {
    const scopeSerId = parseSeriesGlossaryScope(queryBookId);
    if (scopeSerId) {
      resolvedSeriesId = scopeSerId;
      queryBookId = GLOBAL_BOOK_ID;
    } else {
      const book = await getBook(queryBookId).catch(() => null);
      resolvedSeriesId = book?.seriesId || null;
    }
  }
  const existingItems = await listGlossary(queryBookId, resolvedSeriesId || null).catch(() => []);
  const result = mergeNewTerms({ bookId: queryBookId, seriesId: resolvedSeriesId || null, existingItems, newTerms });
  if (result.toPut.length) {
    await putGlossaryBatch(result.toPut).catch(() => {});
  }
  return result;
}

/** Short deterministic FNV-1a hash for matched glossary pairs (used in cache key invalidation). */
export function glossaryFingerprint(pairs = []) {
  if (!pairs || !pairs.length) return '';
  const canonical = pairs
    .map((p) => `${p.src}=>${p.dst}`)
    .sort()
    .join('\n');
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Load merged effective glossary (global + series + book) from IndexedDB. */
export async function getEffectiveGlossaryForBook(bookId = null, seriesId = undefined) {
  try {
    let resolvedSeriesId = seriesId;
    let queryBookId = bookId || GLOBAL_BOOK_ID;
    if (resolvedSeriesId === undefined && queryBookId && queryBookId !== GLOBAL_BOOK_ID) {
      const scopeSerId = parseSeriesGlossaryScope(queryBookId);
      if (scopeSerId) {
        resolvedSeriesId = scopeSerId;
        queryBookId = GLOBAL_BOOK_ID;
      } else {
        const book = await getBook(queryBookId).catch(() => null);
        resolvedSeriesId = book?.seriesId || null;
      }
    }
    const items = await listGlossary(queryBookId, resolvedSeriesId || null);
    return resolveEffectiveGlossary(items, queryBookId, resolvedSeriesId || null);
  } catch (_) {
    return [];
  }
}

/* ---- CSV / JSON Import & Export helpers (pure functions) ---- */

function glossaryScopeLabel(bookId) {
  if (bookId === GLOBAL_BOOK_ID) return 'global';
  if (parseSeriesGlossaryScope(bookId)) return 'series';
  return 'book';
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function exportGlossaryCsv(items = []) {
  const lines = ['src,dst,note,scope,caseSensitive,type,aliases,status,pinned'];
  for (const it of items) {
    const norm = normalizeEntryShape(it) || it;
    lines.push([
      csvCell(norm.src),
      csvCell(norm.dst),
      csvCell(norm.note || ''),
      csvCell(glossaryScopeLabel(norm.bookId)),
      csvCell(norm.caseSensitive ? '1' : '0'),
      csvCell(norm.type || 'term'),
      csvCell(Array.isArray(norm.aliases) ? norm.aliases.join('|') : ''),
      csvCell(norm.status === 'auto' ? 'auto' : 'locked'),
      csvCell(norm.pinned ? '1' : '0')
    ].join(','));
  }
  return lines.join('\n');
}

export function exportGlossaryJson(items = [], meta = {}) {
  return JSON.stringify({
    format: 'tieu-thu-vien-glossary',
    version: 2,
    exportedAt: new Date().toISOString(),
    scope: meta.scope || 'mixed',
    items: items.map((it) => {
      const norm = normalizeEntryShape(it) || it;
      const row = {
        src: String(norm.src || '').trim(),
        dst: String(norm.dst || '').trim(),
        aliases: Array.isArray(norm.aliases) ? norm.aliases : [],
        type: GLOSSARY_TYPES.includes(norm.type) ? norm.type : 'term',
        note: String(norm.note || '').trim(),
        status: norm.status === 'auto' ? 'auto' : 'locked',
        pinned: Boolean(norm.pinned),
        scope: glossaryScopeLabel(norm.bookId),
        caseSensitive: Boolean(norm.caseSensitive)
      };
      if (norm.aliasMeta) row.aliasMeta = norm.aliasMeta;
      return row;
    })
  }, null, 2);
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);
  return rows;
}

export function parseGlossaryCsv(csvText, defaultBookId = GLOBAL_BOOK_ID, seriesScopeId = null) {
  const rows = parseCsvRows(csvText);
  if (!rows.length) return [];
  let startIdx = 0;
  const head = rows[0].map((c) => c.trim().toLowerCase());
  const hasHeader = head.includes('src') || head.includes('nguồn') || head.includes('source');
  let colSrc = 0;
  let colDst = 1;
  let colNote = 2;
  let colScope = 3;
  let colCase = 4;
  let colType = 5;
  let colAliases = 6;
  let colStatus = 7;
  let colPinned = 8;
  if (hasHeader) {
    startIdx = 1;
    const find = (names) => head.findIndex((h) => names.includes(h));
    const sIdx = find(['src', 'source', 'nguon', 'nguồn']);
    const dIdx = find(['dst', 'target', 'dich', 'đích']);
    const nIdx = find(['note', 'ghi chú', 'ghichu']);
    const scIdx = find(['scope', 'pham vi', 'phạm vi']);
    const csIdx = find(['casesensitive', 'case_sensitive', 'case']);
    const tIdx = find(['type', 'loai', 'loại']);
    const alIdx = find(['aliases', 'alias', 'ten khac', 'tên khác']);
    const stIdx = find(['status', 'trang thai', 'trạng thái']);
    const pinIdx = find(['pinned', 'pin', 'ghim']);
    if (sIdx >= 0) colSrc = sIdx;
    if (dIdx >= 0) colDst = dIdx;
    colNote = nIdx;
    colScope = scIdx;
    colCase = csIdx;
    colType = tIdx;
    colAliases = alIdx;
    colStatus = stIdx;
    colPinned = pinIdx;
  }
  const serScope = seriesGlossaryScope(seriesScopeId);
  const out = [];
  for (let i = startIdx; i < rows.length; i++) {
    const r = rows[i];
    const src = String(r[colSrc] || '').trim();
    const dst = String(r[colDst] || '').trim();
    if (!src || !dst) continue;
    const rawScope = colScope >= 0 ? String(r[colScope] || '').trim().toLowerCase() : '';
    let bookId = defaultBookId || GLOBAL_BOOK_ID;
    if (rawScope === 'global' || rawScope === '*') bookId = GLOBAL_BOOK_ID;
    else if (rawScope === 'series' && serScope) bookId = serScope;
    const rawCase = colCase >= 0 ? String(r[colCase] || '').trim().toLowerCase() : '';
    const rawType = colType >= 0 ? String(r[colType] || '').trim().toLowerCase() : '';
    const rawAliases = colAliases >= 0 ? String(r[colAliases] || '').trim() : '';
    const rawStatus = colStatus >= 0 ? String(r[colStatus] || '').trim().toLowerCase() : '';
    const rawPinned = colPinned >= 0 ? String(r[colPinned] || '').trim().toLowerCase() : '';
    out.push({
      id: uid('gl'),
      bookId,
      src,
      dst,
      aliases: normalizeAliases(rawAliases, src),
      type: GLOSSARY_TYPES.includes(rawType) ? rawType : 'term',
      note: colNote >= 0 ? String(r[colNote] || '').trim() : '',
      status: rawStatus === 'auto' ? 'auto' : 'locked',
      pinned: rawPinned === '1' || rawPinned === 'true' || rawPinned === 'yes',
      caseSensitive: rawCase === '1' || rawCase === 'true' || rawCase === 'yes'
    });
  }
  return out;
}

export function parseGlossaryJson(jsonText, defaultBookId = GLOBAL_BOOK_ID, seriesScopeId = null) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || '').replace(/^\uFEFF/, ''));
  } catch (_) {
    throw new Error('Tệp JSON glossary không hợp lệ');
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : null);
  if (!list) throw new Error('Không tìm thấy danh sách mục glossary trong JSON');
  const serScope = seriesGlossaryScope(seriesScopeId);
  const out = [];
  for (const it of list) {
    const src = String(it?.src || it?.source || it?.raw || '').trim();
    const dst = String(it?.dst || it?.target || it?.vi || '').trim();
    if (!src || !dst) continue;
    const rawScope = String(it?.scope || '').trim().toLowerCase();
    let bookId = defaultBookId || GLOBAL_BOOK_ID;
    if (rawScope === 'global' || it?.bookId === GLOBAL_BOOK_ID) bookId = GLOBAL_BOOK_ID;
    else if (rawScope === 'series' && serScope) bookId = serScope;
    else if (parseSeriesGlossaryScope(it?.bookId)) bookId = seriesGlossaryScope(it.bookId);
    const aliases = normalizeAliases(it?.aliases, src);
    const aliasMeta = normalizeAliasMeta(it?.aliasMeta, aliases);
    const rawType = String(it?.type || '').trim().toLowerCase();
    const row = {
      id: uid('gl'),
      bookId,
      src,
      dst,
      aliases,
      type: GLOSSARY_TYPES.includes(rawType) ? rawType : 'term',
      note: String(it?.note || '').trim(),
      status: it?.status === 'auto' ? 'auto' : 'locked',
      pinned: Boolean(it?.pinned),
      caseSensitive: Boolean(it?.caseSensitive)
    };
    if (aliasMeta) row.aliasMeta = aliasMeta;
    out.push(row);
  }
  return out;
}

function downloadText(content, fileName, mime) {
  saveTextFile(content, fileName, mime).catch(() => {});
}

/* ---- Sheet UI Controller (`#reader-glossary-sheet`) ---- */

const TYPE_LABELS = {
  character: 'Nhân vật',
  place: 'Địa danh',
  term: 'Thuật ngữ',
  skill: 'Kỹ năng',
  title: 'Danh hiệu'
};

export function createGlossaryController({ getActiveBook, onOpenBackdrop, onCloseBackdrop, onToast, onGlossaryChange }) {
  const sheetEl = document.getElementById('reader-glossary-sheet');
  if (!sheetEl) {
    return {
      open: () => {},
      close: () => {},
      isOpen: () => false,
      refreshCount: async () => 0,
      getActiveCount: () => 0
    };
  }

  const closeBtn = document.getElementById('btn-gl-close');
  const toggleFormBtn = document.getElementById('btn-gl-toggle-form');
  const tabBtns = Array.from(sheetEl.querySelectorAll('[data-gl-scope]'));
  const searchInput = document.getElementById('gl-search');
  const formEl = document.getElementById('gl-form');
  const srcInput = document.getElementById('gl-src');
  const dstInput = document.getElementById('gl-dst');
  const typeInput = document.getElementById('gl-type');
  const aliasesInput = document.getElementById('gl-aliases');
  const noteInput = document.getElementById('gl-note');
  const caseInput = document.getElementById('gl-case');
  const pinnedInput = document.getElementById('gl-pinned');
  const submitBtn = document.getElementById('btn-gl-save');
  const cancelEditBtn = document.getElementById('btn-gl-cancel-edit');
  const listEl = document.getElementById('gl-list');
  const emptyEl = document.getElementById('gl-empty');
  const countBookEl = document.getElementById('gl-count-book');
  const countSeriesEl = document.getElementById('gl-count-series');
  const countGlobalEl = document.getElementById('gl-count-global');
  const btnExpJson = document.getElementById('btn-gl-exp-json');
  const btnExpCsv = document.getElementById('btn-gl-exp-csv');
  const btnImport = document.getElementById('btn-gl-import');
  const btnClear = document.getElementById('btn-gl-clear');
  const actionBarEl = document.getElementById('gl-action-bar');
  const actionMsgEl = document.getElementById('gl-action-msg');
  const actionBtnsEl = document.getElementById('gl-action-btns');
  const fileInput = document.getElementById('gl-import-file');

  let activeScope = 'book'; // 'book' | 'series' | 'global'
  let overrideBookId = null;
  let overrideSeriesId = null;
  let editingId = null;
  let allItems = [];
  let activeCount = 0;
  let lastUndo = null;
  let actionBusy = false;

  const scopeDisplayName = (scope = activeScope) => (
    scope === 'global' ? 'Chung' : (scope === 'series' ? 'Bộ' : 'Sách')
  );

  function hideActionBar() {
    if (!actionBarEl) return;
    actionBarEl.hidden = true;
    if (actionMsgEl) actionMsgEl.textContent = '';
    if (actionBtnsEl) actionBtnsEl.replaceChildren();
  }

  function showActionBar(message, buttons = []) {
    if (!actionBarEl || !actionMsgEl || !actionBtnsEl) return;
    actionMsgEl.textContent = message;
    actionBtnsEl.replaceChildren();
    for (const def of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn-mini${def.active ? ' btn-mini--active' : ''}${def.danger ? ' gl-btn-danger' : ''}`;
      btn.textContent = def.label;
      btn.addEventListener('click', () => {
        if (actionBusy) return;
        def.onClick?.();
      });
      actionBtnsEl.append(btn);
    }
    actionBarEl.hidden = false;
  }

  function showUndoBar(message, snapshot) {
    lastUndo = snapshot;
    if (!snapshot?.items?.length) {
      hideActionBar();
      return;
    }
    showActionBar(message, [
      {
        label: 'Hoàn tác',
        active: true,
        onClick: async () => {
          const snap = lastUndo;
          if (!snap?.items?.length) return;
          actionBusy = true;
          try {
            const restored = await putGlossaryBatch(snap.items);
            lastUndo = null;
            hideActionBar();
            await loadAll();
            onToast?.(`Đã hoàn tác ${restored} mục vào tab ${snap.label}`);
          } catch (err) {
            onToast?.(err?.message || 'Không hoàn tác được glossary');
          } finally {
            actionBusy = false;
          }
        }
      },
      { label: 'Đóng', onClick: () => { lastUndo = null; hideActionBar(); } }
    ]);
  }

  function activeBookId() {
    return overrideBookId || getActiveBook?.()?.meta?.id || null;
  }

  function activeSeriesId() {
    return overrideSeriesId || getActiveBook?.()?.meta?.seriesId || null;
  }

  function hasSeriesTab() {
    return tabBtns.some((b) => b.dataset.glScope === 'series');
  }

  function targetBookIdForScope(scope = activeScope) {
    if (scope === 'global') return GLOBAL_BOOK_ID;
    if (scope === 'series') return seriesGlossaryScope(activeSeriesId()) || null;
    return activeBookId() || null;
  }

  function effectiveScopeBookId() {
    return targetBookIdForScope(activeScope) || activeBookId() || seriesGlossaryScope(activeSeriesId()) || GLOBAL_BOOK_ID;
  }

  async function loadAll() {
    const bid = activeBookId();
    const sid = activeSeriesId();
    const serScope = seriesGlossaryScope(sid);
    try {
      allItems = await listGlossary(bid || GLOBAL_BOOK_ID, sid || null);
    } catch (_) {
      allItems = [];
    }
    const bookItems = bid ? allItems.filter((it) => it.bookId === bid) : [];
    const seriesItems = serScope ? allItems.filter((it) => it.bookId === serScope) : [];
    const globalItems = allItems.filter((it) => it.bookId === GLOBAL_BOOK_ID);
    const effective = resolveEffectiveGlossary(allItems, bid, sid);
    activeCount = effective.length;
    if (countBookEl) countBookEl.textContent = String(bookItems.length);
    if (countSeriesEl) countSeriesEl.textContent = String(seriesItems.length);
    if (countGlobalEl) countGlobalEl.textContent = String(globalItems.length);
    renderList();
    onGlossaryChange?.(activeCount);
    return activeCount;
  }

  function renderList() {
    if (!listEl) return;
    const bid = activeBookId();
    const sid = activeSeriesId();
    const targetBookId = targetBookIdForScope(activeScope);
    const scopeItems = allItems.filter((it) => targetBookId && it.bookId === targetBookId);
    if (btnClear) btnClear.disabled = !scopeItems.length;
    const q = (searchInput?.value || '').trim().toLowerCase();

    const filtered = scopeItems
      .filter((it) => {
        if (!q) return true;
        return (
          String(it.src || '').toLowerCase().includes(q) ||
          String(it.dst || '').toLowerCase().includes(q) ||
          String(it.note || '').toLowerCase().includes(q) ||
          (Array.isArray(it.aliases) ? it.aliases.join(' ').toLowerCase().includes(q) : false)
        );
      });

    listEl.replaceChildren();
    if (emptyEl) {
      emptyEl.hidden = filtered.length > 0;
      if (activeScope === 'book' && !bid) {
        emptyEl.textContent = 'Hãy mở một cuốn sách để thêm từ riêng cho sách.';
      } else if (activeScope === 'series' && !sid) {
        emptyEl.textContent = 'Cuốn sách này chưa thuộc Bộ truyện nào.';
      } else {
        emptyEl.textContent = q
          ? 'Không tìm thấy mục nào khớp.'
          : 'Chưa có thuật ngữ nào. Bấm "+ Thêm" ở góc trên hoặc chọn nhanh từ popup dịch.';
      }
    }

    for (const it of filtered) {
      const li = document.createElement('li');
      li.className = 'gl-item';

      const main = document.createElement('div');
      main.className = 'gl-item-main';

      const pair = document.createElement('div');
      pair.className = 'gl-item-pair';
      const srcSpan = document.createElement('span');
      srcSpan.className = 'gl-item-src';
      srcSpan.textContent = it.src;
      const arrow = document.createElement('span');
      arrow.className = 'gl-item-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '→';
      const dstSpan = document.createElement('span');
      dstSpan.className = 'gl-item-dst';
      dstSpan.textContent = it.dst;
      pair.append(srcSpan, arrow, dstSpan);
      main.append(pair);

      const badges = document.createElement('div');
      badges.className = 'gl-badges';
      const typeBadge = document.createElement('span');
      typeBadge.className = 'gl-badge gl-badge--type';
      typeBadge.textContent = TYPE_LABELS[it.type] || TYPE_LABELS.term;
      badges.append(typeBadge);
      const isAuto = it.status === 'auto';
      const statusBadge = document.createElement('span');
      statusBadge.className = `gl-badge ${isAuto ? 'gl-badge--auto' : 'gl-badge--locked'}`;
      statusBadge.textContent = isAuto ? 'AI tự học' : 'Đã khóa';
      badges.append(statusBadge);
      if (it.pinned) {
        const pinBadge = document.createElement('span');
        pinBadge.className = 'gl-badge gl-badge--pin';
        pinBadge.textContent = 'Ghim';
        badges.append(pinBadge);
      }
      main.append(badges);

      const aliasText = Array.isArray(it.aliases) && it.aliases.length
        ? `Biến thể: ${it.aliases.join(', ')}`
        : '';
      if (it.note || it.caseSensitive || aliasText) {
        const meta = document.createElement('div');
        meta.className = 'gl-item-meta';
        meta.textContent = [aliasText, it.caseSensitive ? 'Phân biệt hoa/thường' : '', it.note || '']
          .filter(Boolean)
          .join(' · ');
        main.append(meta);
      }

      const actions = document.createElement('div');
      actions.className = 'gl-item-actions';

      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'btn-mini';
      lockBtn.textContent = isAuto ? 'Khóa' : 'Mở khóa';
      lockBtn.addEventListener('click', async () => {
        const nextStatus = isAuto ? 'locked' : 'auto';
        await putGlossaryItem({ ...it, status: nextStatus });
        await loadAll();
        onToast?.(nextStatus === 'locked' ? `Đã khóa "${it.src}"` : `Đã chuyển "${it.src}" sang tự học`);
      });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'btn-mini';
      pinBtn.textContent = it.pinned ? 'Bỏ ghim' : 'Ghim';
      pinBtn.addEventListener('click', async () => {
        const nextPinned = !it.pinned;
        await putGlossaryItem({ ...it, pinned: nextPinned });
        await loadAll();
        onToast?.(nextPinned ? `Đã ghim "${it.src}" (luôn gửi kèm)` : `Đã bỏ ghim "${it.src}"`);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-mini';
      editBtn.textContent = 'Sửa';
      editBtn.addEventListener('click', () => startEdit(it));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-mini gl-btn-del';
      delBtn.textContent = 'Xóa';
      delBtn.addEventListener('click', async () => {
        await deleteGlossaryItem(it.id);
        if (editingId === it.id) resetForm();
        await loadAll();
        onToast?.(`Đã xóa "${it.src}"`);
      });

      actions.append(lockBtn, pinBtn, editBtn, delBtn);
      li.append(main, actions);
      listEl.append(li);
    }
  }

  function setFormOpen(nextOpen, { focus = false } = {}) {
    const isOpenNow = Boolean(nextOpen);
    if (formEl) formEl.hidden = !isOpenNow;
    sheetEl.classList.toggle('is-form-open', isOpenNow);
    if (toggleFormBtn) {
      toggleFormBtn.setAttribute('aria-expanded', isOpenNow ? 'true' : 'false');
      toggleFormBtn.textContent = isOpenNow ? 'Thu gọn' : '+ Thêm';
    }
    if (isOpenNow && focus) {
      if ((srcInput?.value || '').trim() && !(dstInput?.value || '').trim()) dstInput?.focus();
      else srcInput?.focus();
    }
  }

  function resetForm({ collapse = false } = {}) {
    editingId = null;
    if (srcInput) srcInput.value = '';
    if (dstInput) dstInput.value = '';
    if (typeInput) typeInput.value = 'term';
    if (aliasesInput) aliasesInput.value = '';
    if (noteInput) noteInput.value = '';
    if (caseInput) caseInput.checked = false;
    if (pinnedInput) pinnedInput.checked = false;
    if (submitBtn) submitBtn.textContent = 'Thêm thuật ngữ';
    if (cancelEditBtn) cancelEditBtn.textContent = 'Hủy';
    if (collapse) setFormOpen(false);
  }

  function startEdit(item) {
    editingId = item.id;
    if (item.bookId === GLOBAL_BOOK_ID) activeScope = 'global';
    else if (parseSeriesGlossaryScope(item.bookId) && hasSeriesTab()) activeScope = 'series';
    else activeScope = 'book';
    syncTabs();
    if (srcInput) srcInput.value = item.src || '';
    if (dstInput) dstInput.value = item.dst || '';
    if (typeInput) typeInput.value = GLOSSARY_TYPES.includes(item.type) ? item.type : 'term';
    if (aliasesInput) aliasesInput.value = Array.isArray(item.aliases) ? item.aliases.join(', ') : '';
    if (noteInput) noteInput.value = item.note || '';
    if (caseInput) caseInput.checked = Boolean(item.caseSensitive);
    if (pinnedInput) pinnedInput.checked = Boolean(item.pinned);
    if (submitBtn) submitBtn.textContent = 'Lưu thay đổi';
    if (cancelEditBtn) cancelEditBtn.textContent = 'Hủy sửa';
    setFormOpen(true, { focus: true });
    renderList();
  }

  function syncTabs() {
    const hasBook = Boolean(activeBookId());
    const hasSeries = Boolean(activeSeriesId());
    if (activeScope === 'book' && !hasBook) activeScope = (hasSeries && hasSeriesTab()) ? 'series' : 'global';
    if (activeScope === 'series' && (!hasSeries || !hasSeriesTab())) activeScope = hasBook ? 'book' : 'global';
    tabBtns.forEach((b) => {
      const s = b.dataset.glScope;
      b.classList.toggle('is-on', s === activeScope);
      b.setAttribute('aria-selected', s === activeScope ? 'true' : 'false');
      if (s === 'book') b.disabled = !hasBook;
      if (s === 'series') b.disabled = !hasSeries;
    });
    if (submitBtn && !editingId) {
      if (activeScope === 'global') submitBtn.textContent = 'Thêm vào Chung';
      else if (activeScope === 'series') submitBtn.textContent = 'Thêm vào Bộ';
      else submitBtn.textContent = 'Thêm vào Sách';
    }
  }

  async function open({ prefillSrc = '', prefillDst = '', scope = null, bookId = null, seriesId = null } = {}) {
    overrideBookId = bookId || null;
    overrideSeriesId = seriesId || null;
    if (scope === 'global' || scope === 'book' || (scope === 'series' && (hasSeriesTab() || seriesId))) activeScope = scope;
    else activeScope = activeBookId() ? 'book' : (activeSeriesId() && hasSeriesTab() ? 'series' : 'global');
    resetForm();
    if (srcInput) srcInput.value = prefillSrc;
    if (dstInput) dstInput.value = prefillDst;
    const shouldExpand = Boolean((prefillSrc || '').trim() || (prefillDst || '').trim());
    setFormOpen(shouldExpand);
    syncTabs();
    onOpenBackdrop?.();
    sheetEl.classList.add('is-open');
    await loadAll();
    if (shouldExpand) {
      if (prefillSrc && !prefillDst) dstInput?.focus();
      else srcInput?.focus();
    }
  }

  function close() {
    overrideBookId = null;
    overrideSeriesId = null;
    lastUndo = null;
    hideActionBar();
    setFormOpen(false);
    sheetEl.classList.remove('is-open');
    onCloseBackdrop?.();
  }

  function isOpen() {
    return sheetEl.classList.contains('is-open');
  }

  async function handleSave(e) {
    e.preventDefault();
    const src = (srcInput?.value || '').trim();
    const dst = (dstInput?.value || '').trim();
    if (!src || !dst) {
      onToast?.('Cần nhập cả từ gốc và bản dịch quy ước');
      return;
    }
    const bookId = effectiveScopeBookId();
    // Avoid duplicates within same scope when adding a new entry
    const dup = !editingId
      ? allItems.find((it) => it.bookId === bookId && normKey(it.src, false) === normKey(src, false))
      : null;

    const prev = editingId ? allItems.find((it) => it.id === editingId) : dup;
    const rawAliases = aliasesInput ? aliasesInput.value : '';
    const nextAliases = aliasesInput
      ? normalizeAliases(rawAliases, src)
      : (prev?.aliases || []);
    const nextType = typeInput && GLOSSARY_TYPES.includes(typeInput.value)
      ? typeInput.value
      : (prev?.type || 'term');
    await putGlossaryItem({
      id: editingId || dup?.id || uid('gl'),
      bookId,
      src,
      dst,
      aliases: nextAliases,
      type: nextType,
      note: (noteInput?.value || '').trim(),
      status: 'locked',
      pinned: pinnedInput ? Boolean(pinnedInput.checked) : Boolean(prev?.pinned),
      caseSensitive: Boolean(caseInput?.checked),
      aliasMeta: prev?.aliasMeta,
      createdAt: prev?.createdAt
    });

    resetForm({ collapse: true });
    syncTabs();
    await loadAll();
    onToast?.(dup ? `Đã cập nhật "${src}" → "${dst}"` : `Đã lưu "${src}" → "${dst}"`);
  }

  async function handleExport(fmt) {
    const targetBookId = targetBookIdForScope(activeScope);
    const subset = allItems.filter((it) => targetBookId && it.bookId === targetBookId);
    if (!subset.length) {
      onToast?.('Không có mục nào trong thẻ hiện tại để xuất');
      return;
    }
    const tag = activeScope === 'global' ? 'global' : (activeScope === 'series' ? 'series' : 'book');
    const dateTag = new Date().toISOString().slice(0, 10);
    if (fmt === 'csv') {
      downloadText(exportGlossaryCsv(subset), `glossary-${tag}-${dateTag}.csv`, 'text/csv;charset=utf-8');
    } else {
      downloadText(
        exportGlossaryJson(subset, { scope: tag }),
        `glossary-${tag}-${dateTag}.json`,
        'application/json;charset=utf-8'
      );
    }
    onToast?.(`Đã xuất ${subset.length} thuật ngữ (${fmt.toUpperCase()})`);
  }

  async function applyMergeImport(parsed) {
    const existingByKey = new Map(
      allItems.map((it) => [`${it.bookId}|${normKey(it.src, false)}`, it])
    );
    const toPut = parsed.map((it) => {
      const k = `${it.bookId}|${normKey(it.src, false)}`;
      const prev = existingByKey.get(k);
      return prev ? { ...it, id: prev.id, createdAt: prev.createdAt, aliasMeta: it.aliasMeta || prev.aliasMeta } : it;
    });
    const n = await putGlossaryBatch(toPut);
    hideActionBar();
    await loadAll();
    onToast?.(`Đã gộp ${n} thuật ngữ vào glossary`);
  }

  async function applyReplaceImport(parsed, targetBookId, label) {
    const scoped = parsed.map((it) => ({ ...it, bookId: targetBookId }));
    const res = await replaceGlossaryByBook(targetBookId, scoped);
    await loadAll();
    showUndoBar(`Đã thay thế ${res.deleted} mục cũ bằng ${res.inserted} mục mới (tab ${label}).`, {
      label,
      items: res.backup
    });
    onToast?.(`Đã thay thế tab ${label}: ${res.inserted} thuật ngữ`);
  }

  async function handleClearScope() {
    const targetBookId = targetBookIdForScope(activeScope);
    if (!targetBookId) {
      onToast?.('Chưa chọn được phạm vi glossary để xóa');
      return;
    }
    const subset = allItems.filter((it) => it.bookId === targetBookId);
    if (!subset.length) {
      onToast?.('Tab hiện tại chưa có thuật ngữ nào');
      return;
    }
    const label = scopeDisplayName(activeScope);
    showActionBar(
      `Xóa hết ${subset.length} mục trong tab ${label}? Nên xuất JSON sao lưu trước khi xóa.`,
      [
        {
          label: `Xóa hết (${subset.length})`,
          danger: true,
          onClick: async () => {
            actionBusy = true;
            try {
              const snapshot = subset.map((it) => ({ ...it }));
              const count = await deleteGlossaryByBook(targetBookId);
              await loadAll();
              showUndoBar(`Đã xóa ${count} mục trong tab ${label}.`, { label, items: snapshot });
              onToast?.(`Đã xóa ${count} mục glossary (tab ${label})`);
            } catch (err) {
              onToast?.(err?.message || 'Không xóa được glossary');
            } finally {
              actionBusy = false;
            }
          }
        },
        { label: 'Hủy', onClick: hideActionBar }
      ]
    );
  }

  async function handleImportFile(file) {
    if (!file) return;
    const text = await file.text();
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const targetBookId = effectiveScopeBookId();
    const sid = activeSeriesId();
    let parsed;
    try {
      parsed = isCsv ? parseGlossaryCsv(text, targetBookId, sid) : parseGlossaryJson(text, targetBookId, sid);
    } catch (err) {
      onToast?.(err?.message || 'Không đọc được tệp glossary');
      return;
    }
    if (!parsed.length) {
      onToast?.('Tệp không có mục glossary hợp lệ');
      return;
    }
    const existingForTab = allItems.filter((it) => it.bookId === targetBookId);
    if (!existingForTab.length) {
      await applyMergeImport(parsed);
      return;
    }
    const label = scopeDisplayName(activeScope);
    const hasCrossScope = parsed.some((it) => it.bookId !== targetBookId);
    const crossNote = hasCrossScope ? ' Khi thay thế, toàn bộ mục nhập sẽ gắn vào tab này.' : '';
    showActionBar(
      `Tệp có ${parsed.length} mục hợp lệ. Tab ${label} đang có ${existingForTab.length} mục.${crossNote}`,
      [
        {
          label: 'Gộp vào hiện có',
          active: true,
          onClick: async () => {
            actionBusy = true;
            try {
              await applyMergeImport(parsed);
            } catch (err) {
              onToast?.(err?.message || 'Không gộp được glossary');
            } finally {
              actionBusy = false;
            }
          }
        },
        {
          label: 'Thay thế toàn bộ',
          danger: true,
          onClick: async () => {
            actionBusy = true;
            try {
              await applyReplaceImport(parsed, targetBookId, label);
            } catch (err) {
              onToast?.(err?.message || 'Không thay thế được glossary');
            } finally {
              actionBusy = false;
            }
          }
        },
        { label: 'Hủy', onClick: hideActionBar }
      ]
    );
  }

  // Event bindings
  closeBtn?.addEventListener('click', close);
  toggleFormBtn?.addEventListener('click', () => {
    const currentlyOpen = formEl ? !formEl.hidden : false;
    if (currentlyOpen) {
      resetForm({ collapse: true });
      syncTabs();
    } else {
      resetForm();
      syncTabs();
      setFormOpen(true, { focus: true });
    }
  });
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const sc = btn.dataset.glScope;
      activeScope = (sc === 'global' || sc === 'series') ? sc : 'book';
      hideActionBar();
      resetForm({ collapse: true });
      syncTabs();
      renderList();
    });
  });
  searchInput?.addEventListener('input', renderList);
  formEl?.addEventListener('submit', handleSave);
  cancelEditBtn?.addEventListener('click', () => { resetForm({ collapse: true }); syncTabs(); });
  btnExpJson?.addEventListener('click', () => handleExport('json'));
  btnExpCsv?.addEventListener('click', () => handleExport('csv'));
  btnImport?.addEventListener('click', () => fileInput?.click());
  btnClear?.addEventListener('click', handleClearScope);
  fileInput?.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (f) await handleImportFile(f);
  });

  return {
    open,
    close,
    isOpen,
    refreshCount: loadAll,
    getActiveCount: () => activeCount
  };
}
