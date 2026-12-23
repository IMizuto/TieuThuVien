/* Tiểu Thư Viện — Library Manager (Phase 6 · Step 6.2)
 * vBook-density 2:3 cover grid + List morph (#308), Sticky Shelf Tabs (#048/#242),
 * Smart empty state (#092), Sort FLIP (#317), Long-press bulk selection dock (#178),
 * Multi-select shelf chips (#019), and safe hold-to-delete (#003) with Undo.
 * All dynamic text strictly uses textContent (XSS-safe). Top-level is Node-safe for unit tests.
 */

import {
  uid,
  saveBook,
  getBook,
  listBooks,
  getBookFile,
  updateBook,
  deleteBook,
  restoreBook,
  listShelves,
  saveShelf,
  deleteShelf,
  listSeries,
  saveSeries,
  updateSeries,
  deleteSeries,
  assignBooksToSeries,
  reorderSeriesBooks,
  setBooksShelfMembership,
  batchUpdateBooks,
  computeBookFingerprint,
  ensureBookFingerprints
} from './db.js';
import { bindHoldToDelete } from './ui-buttons.js';
import {
  COVER_SCAN_FORMATS,
  extractCoverFromBookFile,
  imageFileToCoverDataUrl
} from './covers.js';
import { resolveEffectiveTranslatePrefs } from './translate.js';
import { formatTranslateChipLabel } from './translate-profile.js';
import { checkWebBookUpdates } from './web-reader.js';

export const LIBRARY_PREFS_KEY = 'ttv.libraryPrefs';
export const SYSTEM_SHELVES = [
  { id: 'all', label: 'Tất cả' },
  { id: 'reading', label: 'Đang đọc' },
  { id: 'favorite', label: 'Yêu thích' },
  { id: 'completed', label: 'Đã xong' }
];

const SUPPORTED_EXT = new Set([
  'epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'cbz', 'cbr', 'docx', 'txt', 'md', 'html', 'htm', 'pdf'
]);

const MIME_TO_EXT = {
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/x-cbz': 'cbz',
  'application/vnd.comicbook+zip': 'cbz',
  'application/x-cbr': 'cbr',
  'application/vnd.comicbook-rar': 'cbr',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt'
};

function detectFormat(fileName = '', mime = '') {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fbz';
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lower.slice(dot + 1);
    if (SUPPORTED_EXT.has(ext)) return ext;
  }
  const cleanMime = String(mime || '').split(';', 1)[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];
  return dot >= 0 ? lower.slice(dot + 1) : 'txt';
}

function cleanTitle(fileName = '') {
  const noExt = fileName.replace(/\.(fb2\.zip|[^.]+)$/i, '');
  return noExt.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Tài liệu mới';
}

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function coverToneMod(fmt) {
  if (fmt === 'pdf' || fmt === 'cbz' || fmt === 'cbr') return 'is-ochre';
  if (['mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'docx'].includes(fmt)) return 'is-navy';
  return '';
}

/** Accent-insensitive Vietnamese text normalization for fast search. */
export function normalizeSearchText(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function sortVolumes(vols = []) {
  return vols.slice().sort((a, b) => {
    const ao = Number.isFinite(Number(a.volumeOrder)) && a.volumeOrder !== null ? Number(a.volumeOrder) : Number.POSITIVE_INFINITY;
    const bo = Number.isFinite(Number(b.volumeOrder)) && b.volumeOrder !== null ? Number(b.volumeOrder) : Number.POSITIVE_INFINITY;
    if (ao !== bo) return ao - bo;
    return String(a.title || '').localeCompare(String(b.title || ''), 'vi');
  });
}

function matchesShelfFilter(entry, shelf) {
  if (!shelf || shelf === 'all') return true;
  if (shelf === 'reading') {
    return entry.status === 'reading' || (entry.progress > 0 && entry.progress < 0.98);
  }
  if (shelf === 'favorite') return Boolean(entry.favorite);
  if (shelf === 'completed') {
    return entry.status === 'completed' || entry.progress >= 0.98;
  }
  return Array.isArray(entry.shelfIds) && entry.shelfIds.includes(shelf);
}

const ROMAN_MAP = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
  xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16, xvii: 17, xviii: 18, xix: 19, xx: 20
};

function parseNumOrRoman(tok = '') {
  const s = String(tok || '').trim().toLowerCase();
  if (/^\d{1,3}$/.test(s)) return Number(s);
  if (ROMAN_MAP[s]) return ROMAN_MAP[s];
  return null;
}

function cleanBaseTitle(raw = '') {
  return String(raw || '')
    .replace(/[\s\-–—:|._·/([{"'“‘]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure title parser for auto-suggesting series grouping.
 * Matches patterns like "Tập 1", "Quyển 02", "Vol. 3", "Volume IV", "Book 2", "Ch. 10", "#04", "v02", "Overlord 01".
 * Excludes 4-digit years (e.g. 1984, 2077, 2025).
 */
export function parseSeriesCandidate(title = '') {
  const text = String(title || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  // 1a) Explicit volume/chapter keyword (Vietnamese / English) with numeric or Roman numeral
  const kwMatch = text.match(/^(.*?)[\s\-–—:|.,([{"']+(?:tập|tap|quyển|quyen|q\.|phần|phan|chương|chuong|hồi|hoi|volume|vol\.?|book|part|chapter|ch\.?|ep\.?|episode)\s*\.?\s*(\d{1,3}|xx|xix|xviii|xvii|xvi|xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|iv|v|iii|ii|i)(?=$|[\s)\]}:\-–—.,])/i);
  if (kwMatch) {
    const baseTitle = cleanBaseTitle(kwMatch[1]);
    const volumeNumber = parseNumOrRoman(kwMatch[2]);
    const baseKey = normalizeSearchText(baseTitle);
    if (baseKey.length >= 2 && volumeNumber !== null && volumeNumber > 0) {
      return { baseTitle, baseKey, volumeNumber };
    }
  }

  // 1b) Compact shorthand `#03`, `v02`, `v2` (digits only — avoids matching Vietnamese "Việt" as v+i)
  const shortMatch = text.match(/^(.*?)[\s\-–—:|.,([{"']+(?:#|v)\s*\.?\s*(\d{1,3})(?=$|[\s)\]}:\-–—.,])/i);
  if (shortMatch) {
    const baseTitle = cleanBaseTitle(shortMatch[1]);
    const volumeNumber = Number(shortMatch[2]);
    const baseKey = normalizeSearchText(baseTitle);
    if (baseKey.length >= 2 && volumeNumber > 0 && volumeNumber < 1000) {
      return { baseTitle, baseKey, volumeNumber };
    }
  }

  // 2) Trailing bracketed/delimited number e.g. "Overlord - 01", "Doraemon (02)", "Manga [3]"
  const delimMatch = text.match(/^(.*?)(?:\s*[\-–—:]\s*|\s+[(\[])(\d{1,3})[)\]]?\s*$/);
  if (delimMatch) {
    const baseTitle = cleanBaseTitle(delimMatch[1]);
    const volumeNumber = Number(delimMatch[2]);
    const baseKey = normalizeSearchText(baseTitle);
    if (baseKey.length >= 2 && volumeNumber > 0 && volumeNumber < 1000) {
      return { baseTitle, baseKey, volumeNumber };
    }
  }

  // 3) Trailing plain 1-3 digit number after space (ignore 4-digit years like 1984 / 2077)
  const tailMatch = text.match(/^(.+?)\s+(\d{1,3})$/);
  if (tailMatch) {
    const baseTitle = cleanBaseTitle(tailMatch[1]);
    const volumeNumber = Number(tailMatch[2]);
    const baseKey = normalizeSearchText(baseTitle);
    if (baseKey.length >= 3 && volumeNumber > 0 && volumeNumber < 500) {
      return { baseTitle, baseKey, volumeNumber };
    }
  }

  return null;
}

/**
 * Pure series auto-grouping recommender.
 * Groups ungrouped books sharing the same `baseKey` when there are >= 2 books,
 * OR >= 1 book matching an existing series title.
 */
export function suggestSeriesGroups(books = [], existingSeries = [], dismissedKeys = []) {
  const seriesById = new Map();
  const seriesByKey = new Map();
  for (const s of Array.isArray(existingSeries) ? existingSeries : []) {
    if (!s || !s.id) continue;
    seriesById.set(s.id, s);
    const k = normalizeSearchText(s.title);
    if (k) seriesByKey.set(k, s);
  }
  const dismissed = new Set(Array.isArray(dismissedKeys) ? dismissedKeys : Array.from(dismissedKeys || []));

  const buckets = new Map();
  for (const b of Array.isArray(books) ? books : []) {
    if (!b || !b.id) continue;
    if (b.seriesId && seriesById.has(b.seriesId)) continue;
    const parsed = parseSeriesCandidate(b.title);
    if (!parsed || dismissed.has(parsed.baseKey)) continue;
    if (!buckets.has(parsed.baseKey)) {
      buckets.set(parsed.baseKey, { baseTitle: parsed.baseTitle, items: [] });
    }
    buckets.get(parsed.baseKey).items.push({ book: b, volumeNumber: parsed.volumeNumber });
  }

  const groups = [];
  for (const [baseKey, bucket] of buckets.entries()) {
    const matched = seriesByKey.get(baseKey) || null;
    if (bucket.items.length < 2 && !matched) continue;
    bucket.items.sort((a, b) => {
      if (a.volumeNumber !== b.volumeNumber) return a.volumeNumber - b.volumeNumber;
      return String(a.book.title || '').localeCompare(String(b.book.title || ''), 'vi');
    });
    groups.push({
      baseKey,
      suggestedTitle: matched?.title || bucket.baseTitle,
      author: matched?.author || bucket.items.find((x) => x.book.author)?.book.author || '',
      matchedSeriesId: matched?.id || null,
      matchedSeriesTitle: matched?.title || null,
      books: bucket.items.map((x) => ({ ...x.book, _suggestedOrder: x.volumeNumber }))
    });
  }

  groups.sort((a, b) => b.books.length - a.books.length || a.suggestedTitle.localeCompare(b.suggestedTitle, 'vi'));
  return groups;
}

/**
 * Pure entry builder: groups books belonging to an existing series into a single card,
 * filters by shelf & accent-insensitive search query, and sorts cleanly.
 */
export function buildLibraryEntries(
  books = [],
  seriesList = [],
  { shelf = 'all', query = '', sortBy = 'recent', sortDir = 'desc' } = {}
) {
  const seriesById = new Map();
  for (const s of Array.isArray(seriesList) ? seriesList : []) {
    if (s && s.id) seriesById.set(s.id, s);
  }

  const groupedBooks = new Map();
  const standalone = [];

  for (const b of Array.isArray(books) ? books : []) {
    if (!b || !b.id) continue;
    if (b.seriesId && seriesById.has(b.seriesId)) {
      if (!groupedBooks.has(b.seriesId)) groupedBooks.set(b.seriesId, []);
      groupedBooks.get(b.seriesId).push(b);
    } else {
      standalone.push(b);
    }
  }

  const entries = [];

  for (const [serId, rawVols] of groupedBooks.entries()) {
    const ser = seriesById.get(serId);
    const vols = sortVolumes(rawVols);
    const totalProg = vols.reduce((sum, b) => sum + (Number(b.progress) || 0), 0);
    const avgProg = vols.length ? totalProg / vols.length : 0;
    const allCompleted = vols.length > 0 && vols.every((b) => b.status === 'completed' || (Number(b.progress) || 0) >= 0.98);
    const anyProgress = vols.some((b) => (Number(b.progress) || 0) > 0 || b.status === 'reading');
    const lastOpenedAt = vols.reduce((m, b) => Math.max(m, Number(b.lastOpenedAt || b.addedAt || 0)), 0);
    const addedAt = vols.reduce((m, b) => Math.min(m, Number(b.addedAt || Date.now())), Number.MAX_SAFE_INTEGER);
    const shelfSet = new Set(Array.isArray(ser.shelfIds) ? ser.shelfIds : []);
    vols.forEach((b) => (b.shelfIds || []).forEach((sid) => shelfSet.add(sid)));
    const coverVol = vols.find((b) => b.coverDataUrl);

    entries.push({
      kind: 'series',
      id: `series:${serId}`,
      seriesId: serId,
      series: ser,
      books: vols,
      bookIds: vols.map((b) => b.id),
      title: ser.title || vols[0]?.title || 'Bộ truyện',
      author: ser.author || vols.find((b) => b.author)?.author || '',
      coverDataUrl: ser.coverDataUrl || coverVol?.coverDataUrl || '',
      format: (vols[0]?.format || 'epub').toLowerCase(),
      progress: avgProg,
      lastOpenedAt,
      addedAt: Number.isFinite(addedAt) ? addedAt : 0,
      favorite: Boolean(ser.favorite) || vols.some((b) => b.favorite),
      status: allCompleted ? 'completed' : (anyProgress ? 'reading' : 'unread'),
      shelfIds: Array.from(shelfSet),
      size: vols.reduce((sum, b) => sum + (Number(b.size) || 0), 0)
    });
  }

  for (const b of standalone) {
    const p = Number(b.progress) || 0;
    const status = b.status || (p >= 0.98 ? 'completed' : (p > 0 ? 'reading' : 'unread'));
    entries.push({
      kind: 'book',
      id: b.id,
      bookId: b.id,
      book: b,
      books: [b],
      bookIds: [b.id],
      title: b.title || 'Tài liệu',
      author: b.author || '',
      coverDataUrl: b.coverDataUrl || '',
      format: (b.format || 'txt').toLowerCase(),
      progress: p,
      lastOpenedAt: Number(b.lastOpenedAt || b.addedAt || 0),
      addedAt: Number(b.addedAt || 0),
      favorite: Boolean(b.favorite),
      status,
      shelfIds: Array.isArray(b.shelfIds) ? b.shelfIds.slice() : [],
      size: Number(b.size) || 0
    });
  }

  const qNorm = normalizeSearchText(query);
  const filtered = entries.filter((entry) => {
    if (!matchesShelfFilter(entry, shelf)) return false;
    if (!qNorm) return true;
    if (normalizeSearchText(entry.title).includes(qNorm)) return true;
    if (normalizeSearchText(entry.author).includes(qNorm)) return true;
    if (normalizeSearchText(entry.format).includes(qNorm)) return true;
    if (entry.kind === 'series') {
      return entry.books.some((b) =>
        normalizeSearchText(b.title).includes(qNorm) ||
        normalizeSearchText(b.author).includes(qNorm)
      );
    }
    return false;
  });

  const dir = sortDir === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    if (sortBy === 'title') {
      return dir * String(a.title || '').localeCompare(String(b.title || ''), 'vi');
    }
    if (sortBy === 'progress') {
      const diff = (Number(a.progress) || 0) - (Number(b.progress) || 0);
      if (diff !== 0) return dir * diff;
      return (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0);
    }
    // default: recent
    const diff = (Number(a.lastOpenedAt || a.addedAt || 0)) - (Number(b.lastOpenedAt || b.addedAt || 0));
    if (diff !== 0) return dir * diff;
    return String(a.title || '').localeCompare(String(b.title || ''), 'vi');
  });

  return filtered;
}

/** #092 — Compute filter-loosening suggestions when current shelf/query returns zero results. */
export function computeEmptyLoosenSuggestions(books = [], seriesList = [], { shelf = 'all', query = '' } = {}) {
  const hasQuery = Boolean(String(query || '').trim());
  const hasShelf = Boolean(shelf && shelf !== 'all');
  const suggestions = [];

  if (hasQuery) {
    const cnt = buildLibraryEntries(books, seriesList, { shelf, query: '' }).length;
    if (cnt > 0) suggestions.push({ action: 'clear-query', label: 'Bỏ từ khóa', count: cnt });
  }
  if (hasShelf) {
    const cnt = buildLibraryEntries(books, seriesList, { shelf: 'all', query }).length;
    if (cnt > 0) suggestions.push({ action: 'reset-shelf', label: 'Về kệ Tất cả', count: cnt });
  }
  if (!suggestions.length && (hasQuery || hasShelf)) {
    const cnt = buildLibraryEntries(books, seriesList, { shelf: 'all', query: '' }).length;
    if (cnt > 0) suggestions.push({ action: 'reset-all', label: 'Xóa mọi bộ lọc', count: cnt });
  }
  return suggestions;
}

function readLibraryPrefs() {
  try {
    const raw = localStorage.getItem(LIBRARY_PREFS_KEY);
    if (!raw) return { view: 'grid', sortBy: 'recent', sortDir: 'desc' };
    const p = JSON.parse(raw);
    return {
      view: p?.view === 'list' ? 'list' : 'grid',
      sortBy: ['recent', 'title', 'progress'].includes(p?.sortBy) ? p.sortBy : 'recent',
      sortDir: p?.sortDir === 'asc' ? 'asc' : 'desc'
    };
  } catch (_) {
    return { view: 'grid', sortBy: 'recent', sortDir: 'desc' };
  }
}

function writeLibraryPrefs(prefs) {
  try {
    localStorage.setItem(LIBRARY_PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {}
}

function makeSvg(viewBox, pathD) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', pathD);
  svg.append(path);
  return svg;
}

function pickResumeVolume(entry) {
  if (!entry?.books?.length) return null;
  const inProgress = entry.books
    .filter((b) => (Number(b.progress) || 0) > 0 && (Number(b.progress) || 0) < 0.98)
    .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
  return inProgress[0] || entry.books[0];
}

export function createLibrary({
  listEl,
  countEl,
  emptyEl,
  shelfTabsEl,
  shelfTabsWrapEl,
  shelfLineEl,
  stickyBarEl,
  sortGroupEl,
  viewGroupEl,
  selectModeBtn,
  filterEmptyEl,
  emptyTitleEl,
  emptySubEl,
  emptySuggestionsEl,
  bulkDockEl,
  bulkCountEl,
  suggestBarEl,
  onOpenBook,
  onOpenSeries,
  onOpenGlossary,
  onOpenTranslateProfile,
  onBooksChange,
  onToast,
  onToastUndo,
  onSearchSync
}) {
  const DISMISSED_SUGGEST_KEY = 'ttv.dismissedSeriesSuggest';
  const prefs = readLibraryPrefs();
  let cachedBooks = [];
  let cachedShelves = [];
  let cachedSeries = [];
  let currentEntries = [];
  let activeShelf = 'all';
  let searchQuery = '';
  let viewMode = prefs.view;
  let sortBy = prefs.sortBy;
  let sortDir = prefs.sortDir;
  let selecting = false;
  const selectedBookIds = new Set();
  let backfillRunning = false;
  let detailController = null;
  let openSeriesModalForIds = null;

  const readDismissedSuggests = () => {
    try {
      const raw = sessionStorage.getItem(DISMISSED_SUGGEST_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (_) {
      return [];
    }
  };
  const addDismissedSuggest = (baseKey) => {
    const cur = new Set(readDismissedSuggests());
    cur.add(baseKey);
    try { sessionStorage.setItem(DISMISSED_SUGGEST_KEY, JSON.stringify(Array.from(cur))); } catch (_) {}
  };

  const isReducedMotion = () =>
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function persistPrefs() {
    writeLibraryPrefs({ view: viewMode, sortBy, sortDir });
  }

  function updateEdgeFades() {
    if (!shelfTabsEl || !shelfTabsWrapEl) return;
    const max = shelfTabsEl.scrollWidth - shelfTabsEl.clientWidth;
    shelfTabsWrapEl.style.setProperty('--fl', shelfTabsEl.scrollLeft > 4 ? '1' : '0');
    shelfTabsWrapEl.style.setProperty('--fr', shelfTabsEl.scrollLeft < max - 4 ? '1' : '0');
  }

  function positionShelfUnderline(instant = false) {
    if (!shelfTabsEl || !shelfLineEl) return;
    const activeBtn = shelfTabsEl.querySelector('.u048-tab[aria-selected="true"]');
    if (!activeBtn) {
      shelfLineEl.style.transform = 'translateX(0) scaleX(0)';
      return;
    }
    const left = activeBtn.offsetLeft + 10;
    const width = Math.max(12, activeBtn.offsetWidth - 20);
    const scale = width / 100;
    if (instant || isReducedMotion()) shelfLineEl.style.transition = 'none';
    shelfLineEl.style.transform = `translateX(${left.toFixed(1)}px) scaleX(${scale.toFixed(4)})`;
    if (instant || isReducedMotion()) {
      void shelfLineEl.offsetWidth;
      shelfLineEl.style.transition = '';
    }
  }

  function countForShelf(shelfId) {
    return buildLibraryEntries(cachedBooks, cachedSeries, { shelf: shelfId, query: '' }).length;
  }

  function renderShelfTabs() {
    if (!shelfTabsEl) return;
    const allTabs = [
      ...SYSTEM_SHELVES.map((s) => ({ id: s.id, label: s.label })),
      ...cachedShelves.map((s) => ({ id: s.id, label: s.name }))
    ];
    if (!allTabs.some((t) => t.id === activeShelf)) activeShelf = 'all';

    // Remove old tab buttons, keep #shelf-tabs-line inside
    Array.from(shelfTabsEl.querySelectorAll('.u048-tab')).forEach((el) => el.remove());

    for (const tab of allTabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'u048-tab';
      btn.setAttribute('role', 'tab');
      const isSelected = tab.id === activeShelf;
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.shelfId = tab.id;
      const lab = document.createElement('span');
      lab.textContent = tab.label;
      btn.append(lab);
      const cnt = countForShelf(tab.id);
      if (cnt > 0 || tab.id === 'all') {
        const badge = document.createElement('span');
        badge.className = 'u048-tab-cnt';
        badge.textContent = String(cnt);
        btn.append(badge);
      }
      btn.addEventListener('click', () => {
        if (activeShelf === tab.id) return;
        activeShelf = tab.id;
        renderShelfTabs();
        renderList({ flipSort: true });
        const scrollLeft = btn.offsetLeft - (shelfTabsEl.clientWidth - btn.offsetWidth) / 2;
        shelfTabsEl.scrollTo({ left: Math.max(0, scrollLeft), behavior: isReducedMotion() ? 'auto' : 'smooth' });
      });
      if (shelfLineEl) shelfTabsEl.insertBefore(btn, shelfLineEl);
      else shelfTabsEl.append(btn);
    }

    requestAnimationFrame(() => {
      positionShelfUnderline(true);
      updateEdgeFades();
    });
  }

  function syncToolbarUI() {
    if (sortGroupEl) {
      sortGroupEl.querySelectorAll('[data-sort]').forEach((btn) => {
        const active = btn.dataset.sort === sortBy;
        btn.setAttribute('aria-pressed', String(active));
        btn.classList.toggle('is-desc', active && sortDir === 'desc');
      });
    }
    if (viewGroupEl) {
      viewGroupEl.querySelectorAll('[data-view]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.view === viewMode));
      });
    }
    if (selectModeBtn) {
      selectModeBtn.setAttribute('aria-pressed', String(selecting));
      selectModeBtn.textContent = selecting ? 'Xong' : 'Chọn';
    }
  }

  function syncBulkDockUI() {
    const count = selectedBookIds.size;
    const dockOpen = selecting && count > 0;
    if (bulkCountEl) bulkCountEl.textContent = `Đã chọn ${count} cuốn`;
    if (bulkDockEl) bulkDockEl.classList.toggle('is-open', dockOpen);
    document.body.classList.toggle('is-bulk-selecting', dockOpen);
    if (listEl) listEl.classList.toggle('is-selecting', selecting);
    syncToolbarUI();
  }

  function setSelectingMode(on) {
    selecting = Boolean(on);
    if (!selecting) selectedBookIds.clear();
    syncBulkDockUI();
    renderSelectionHighlights();
  }

  function renderSelectionHighlights() {
    if (!listEl) return;
    listEl.querySelectorAll('.lib-card').forEach((li) => {
      const ids = (li.dataset.bookIds || '').split(',').filter(Boolean);
      const isSel = ids.length > 0 && ids.every((id) => selectedBookIds.has(id));
      li.classList.toggle('is-selected', isSel);
      li.setAttribute('aria-selected', String(isSel));
    });
  }

  function toggleEntrySelection(entry) {
    const ids = entry.bookIds || [];
    const allSelected = ids.length > 0 && ids.every((id) => selectedBookIds.has(id));
    if (allSelected) ids.forEach((id) => selectedBookIds.delete(id));
    else ids.forEach((id) => selectedBookIds.add(id));
    syncBulkDockUI();
    renderSelectionHighlights();
  }

  async function toggleEntryFavorite(entry) {
    const nextFav = !entry.favorite;
    if (entry.kind === 'series' && entry.series) {
      await saveSeries({ ...entry.series, favorite: nextFav });
    }
    await batchUpdateBooks(entry.bookIds, { favorite: nextFav });
    await refresh();
    onToast?.(nextFav ? `Đã thêm "${entry.title}" vào Yêu thích` : `Đã bỏ yêu thích "${entry.title}"`);
  }

  function captureRects() {
    if (!listEl || isReducedMotion()) return null;
    const map = new Map();
    const cards = Array.from(listEl.children).slice(0, 24);
    for (const el of cards) {
      const id = el.dataset.entryId;
      if (id) map.set(id, el.getBoundingClientRect());
    }
    return map;
  }

  function playFlipFrom(prevRects, { morphCover = false } = {}) {
    if (!listEl || !prevRects || !prevRects.size || isReducedMotion()) return;
    const cards = Array.from(listEl.children).slice(0, 24);
    cards.forEach((el, idx) => {
      const id = el.dataset.entryId;
      const before = id ? prevRects.get(id) : null;
      if (!before) return;
      const after = el.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      const sx = morphCover ? Math.max(0.5, Math.min(2, before.width / Math.max(1, after.width))) : 1;
      const sy = morphCover ? Math.max(0.5, Math.min(2, before.height / Math.max(1, after.height))) : 1;
      el.animate(
        [
          { transformOrigin: '0 0', transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`, opacity: 0.85 },
          { transformOrigin: '0 0', transform: 'translate(0, 0) scale(1, 1)', opacity: 1 }
        ],
        {
          duration: morphCover ? 300 : 260,
          delay: Math.min(idx * 18, 120),
          easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)'
        }
      );
    });
  }

  function bindLongPress(targetEl, entry, onTap) {
    let timer = null;
    let startX = 0;
    let startY = 0;
    let triggered = false;

    const clear = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };

    targetEl.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      if (e.target.closest('.lib-fav-btn, .lib-list-fav, .lib-more-btn, .u003-btn')) return;
      triggered = false;
      startX = e.clientX;
      startY = e.clientY;
      if (selecting) return;
      clear();
      timer = setTimeout(() => {
        triggered = true;
        if (!selecting) selecting = true;
        toggleEntrySelection(entry);
        try { navigator.vibrate?.(12); } catch (_) {}
      }, 450);
    });

    targetEl.addEventListener('pointermove', (e) => {
      if (!timer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) clear();
    });
    targetEl.addEventListener('pointerup', clear);
    targetEl.addEventListener('pointercancel', clear);
    targetEl.addEventListener('click', (e) => {
      if (e.target.closest('.lib-fav-btn, .lib-list-fav, .lib-more-btn, .u003-btn')) return;
      if (triggered) {
        triggered = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (selecting) {
        e.preventDefault();
        toggleEntrySelection(entry);
        return;
      }
      onTap();
    });
  }

  function renderFilterEmpty() {
    if (!filterEmptyEl) return;
    const totalBooks = cachedBooks.length;
    const hasFilterEmpty = totalBooks > 0 && currentEntries.length === 0;
    filterEmptyEl.hidden = !hasFilterEmpty;
    if (!hasFilterEmpty) return;

    const q = searchQuery.trim();
    if (emptyTitleEl) {
      emptyTitleEl.textContent = q
        ? `Không tìm thấy "${q}"`
        : 'Kệ này chưa có cuốn sách nào';
    }
    if (emptySubEl) {
      emptySubEl.textContent = q
        ? 'Thử bỏ bớt từ khóa hoặc chuyển sang kệ Tất cả.'
        : 'Chuyển sang kệ Tất cả hoặc nhấn giữ sách để thêm vào kệ này.';
    }
    if (emptySuggestionsEl) {
      emptySuggestionsEl.replaceChildren();
      const sugs = computeEmptyLoosenSuggestions(cachedBooks, cachedSeries, { shelf: activeShelf, query: searchQuery });
      for (const sug of sugs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'u092-sg';
        const lab = document.createElement('span');
        lab.textContent = sug.label;
        const cnt = document.createElement('b');
        cnt.textContent = `${sug.count} mục`;
        btn.append(lab, cnt);
        btn.addEventListener('click', () => {
          if (sug.action === 'clear-query' || sug.action === 'reset-all') {
            searchQuery = '';
            onSearchSync?.('');
          }
          if (sug.action === 'reset-shelf' || sug.action === 'reset-all') {
            activeShelf = 'all';
            renderShelfTabs();
          }
          renderList({ flipSort: true });
        });
        emptySuggestionsEl.append(btn);
      }
    }
  }

  function renderList({ flipSort = false, morphCover = false } = {}) {
    if (!listEl) return;
    const prevRects = (flipSort || morphCover) ? captureRects() : null;

    currentEntries = buildLibraryEntries(cachedBooks, cachedSeries, {
      shelf: activeShelf,
      query: searchQuery,
      sortBy,
      sortDir
    });

    listEl.classList.toggle('is-list', viewMode === 'list');
    listEl.classList.toggle('is-selecting', selecting);
    listEl.replaceChildren();

    if (countEl) {
      const seriesCount = currentEntries.filter((e) => e.kind === 'series').length;
      if (seriesCount > 0) {
        countEl.textContent = `${cachedBooks.length} cuốn · ${seriesCount} bộ`;
      } else {
        countEl.textContent = `${currentEntries.length}/${cachedBooks.length} cuốn`;
      }
    }
    if (emptyEl) emptyEl.hidden = cachedBooks.length > 0;
    renderFilterEmpty();
    syncToolbarUI();

    for (const entry of currentEntries) {
      const li = document.createElement('li');
      li.className = 'lib-card';
      li.dataset.entryId = entry.id;
      li.dataset.bookIds = entry.bookIds.join(',');

      const isSelected = entry.bookIds.length > 0 && entry.bookIds.every((id) => selectedBookIds.has(id));
      if (isSelected) li.classList.add('is-selected');

      const pct = Math.round((Number(entry.progress) || 0) * 100);
      const isSeries = entry.kind === 'series';
      const fmtLabel = (entry.format || 'TXT').toUpperCase();

      const openEntry = () => {
        if (isSeries) {
          if (onOpenSeries) onOpenSeries(entry);
          else if (detailController) detailController.openSeries(entry.seriesId);
          else {
            const target = pickResumeVolume(entry);
            if (target) openById(target.id);
          }
        } else {
          openById(entry.bookId);
        }
      };

      // Cover wrapper (prevents nested <button> inside <button>)
      const coverWrap = document.createElement('div');
      coverWrap.className = 'lib-cover-wrap';

      // Cover button (2:3)
      const coverBtn = document.createElement('button');
      coverBtn.type = 'button';
      coverBtn.className = 'lib-cover-btn';
      coverBtn.setAttribute('aria-label', isSeries ? `Mở bộ ${entry.title}` : `Mở ${entry.title}`);

      if (entry.coverDataUrl) {
        const img = document.createElement('img');
        img.className = 'lib-cover-img';
        img.src = entry.coverDataUrl;
        img.alt = `Bìa ${entry.title}`;
        img.width = 160;
        img.height = 240;
        img.decoding = 'async';
        img.loading = 'lazy';
        coverBtn.append(img);
      } else {
        const fb = document.createElement('span');
        fb.className = `lib-cover-fb ${coverToneMod(entry.format)}`;
        const titleSpan = document.createElement('span');
        titleSpan.className = 'lib-cover-fb-title';
        titleSpan.textContent = entry.title;
        const ruleSpan = document.createElement('span');
        ruleSpan.className = 'lib-cover-fb-rule';
        ruleSpan.setAttribute('aria-hidden', 'true');
        fb.append(ruleSpan, titleSpan);
        coverBtn.append(fb);
      }

      // Top-left badge (format or volume count)
      const topBadge = document.createElement('span');
      topBadge.className = `lib-badge-top${isSeries ? ' is-series' : ''}`;
      topBadge.textContent = isSeries ? `${entry.books.length} tập` : fmtLabel;
      coverBtn.append(topBadge);

      // Bottom cover progress bar (Grid view)
      const foot = document.createElement('span');
      foot.className = 'lib-cover-foot';
      const pctPill = document.createElement('span');
      pctPill.className = 'lib-pct-pill';
      pctPill.textContent = pct >= 98 ? 'Xong' : (pct > 0 ? `${pct}%` : 'Mới');
      const bar = document.createElement('span');
      bar.className = 'lib-cover-bar';
      const fill = document.createElement('i');
      fill.style.width = `${pct}%`;
      bar.append(fill);
      foot.append(pctPill, bar);
      coverBtn.append(foot);

      // Top-right favorite quick toggle (sibling button — valid HTML)
      const favBtn = document.createElement('button');
      favBtn.type = 'button';
      favBtn.className = 'lib-fav-btn';
      favBtn.setAttribute('aria-pressed', String(Boolean(entry.favorite)));
      favBtn.setAttribute('aria-label', entry.favorite ? `Bỏ yêu thích ${entry.title}` : `Yêu thích ${entry.title}`);
      favBtn.append(makeSvg('0 0 24 24', 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z'));
      favBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleEntryFavorite(entry).catch(() => {});
      });

      coverWrap.append(coverBtn, favBtn);

      // Info block
      const infoBtn = document.createElement('button');
      infoBtn.type = 'button';
      infoBtn.className = 'lib-info-btn';
      const h3 = document.createElement('h3');
      h3.className = 'lib-title';
      h3.textContent = entry.title;
      const sub = document.createElement('p');
      sub.className = 'lib-sub';
      if (viewMode === 'list') {
        const metaParts = [
          entry.author || '',
          isSeries ? `${entry.books.length} tập` : formatBytes(entry.size),
          pct >= 98 ? 'Đã xong' : `Đã đọc ${pct}%`
        ].filter(Boolean);
        sub.textContent = metaParts.join(' · ');
      } else {
        sub.textContent = entry.author || (isSeries ? `${entry.books.length} tập` : fmtLabel);
      }
      const listBar = document.createElement('span');
      listBar.className = 'lib-list-progress';
      const listFill = document.createElement('i');
      listFill.style.width = `${pct}%`;
      listBar.append(listFill);
      infoBtn.append(h3, sub, listBar);

      // List-mode trailing actions (favorite + detail + #003 hold-to-delete for standalone books)
      const listActions = document.createElement('div');
      listActions.className = 'lib-list-actions';
      const listFav = document.createElement('button');
      listFav.type = 'button';
      listFav.className = 'lib-list-fav';
      listFav.setAttribute('aria-pressed', String(Boolean(entry.favorite)));
      listFav.setAttribute('aria-label', entry.favorite ? `Bỏ yêu thích ${entry.title}` : `Yêu thích ${entry.title}`);
      listFav.append(makeSvg('0 0 24 24', 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z'));
      listFav.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleEntryFavorite(entry).catch(() => {});
      });
      listActions.append(listFav);

      const listMore = document.createElement('button');
      listMore.type = 'button';
      listMore.className = 'lib-more-btn lib-more-btn--inline';
      listMore.setAttribute('aria-label', isSeries ? `Chi tiết bộ ${entry.title}` : `Chi tiết sách ${entry.title}`);
      listMore.textContent = '⋯';
      listMore.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSeries) detailController?.openSeries(entry.seriesId);
        else detailController?.openBook(entry.bookId);
      });
      listActions.append(listMore);

      if (!isSeries) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'u003-btn';
        delBtn.setAttribute('aria-label', `Nhấn giữ để xóa ${entry.title}`);
        const lab1 = document.createElement('span');
        lab1.className = 'u003-lab';
        lab1.append(makeSvg('0 0 24 24', 'M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7'), document.createTextNode('Giữ xóa'));
        const lab2 = document.createElement('span');
        lab2.className = 'u003-lab u003-fill';
        lab2.setAttribute('aria-hidden', 'true');
        lab2.append(makeSvg('0 0 24 24', 'M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7'), document.createTextNode('Xóa…'));
        delBtn.append(lab1, lab2);
        bindHoldToDelete(delBtn, async () => {
          const snapshot = await deleteBook(entry.bookId);
          await refresh();
          if (snapshot && onToastUndo) {
            onToastUndo(`Đã xóa "${entry.title}"`, async () => {
              await restoreBook(snapshot);
              await refresh();
              onToast?.(`Đã khôi phục "${entry.title}"`);
            });
          }
        });
        listActions.append(delBtn);
      }

      // Grid-mode quick detail button ('⋯') — sibling button inside .lib-cover-wrap
      const gridMoreBtn = document.createElement('button');
      gridMoreBtn.type = 'button';
      gridMoreBtn.className = 'lib-more-btn';
      gridMoreBtn.setAttribute('aria-label', isSeries ? `Chi tiết bộ ${entry.title}` : `Chi tiết sách ${entry.title}`);
      gridMoreBtn.textContent = '⋯';
      gridMoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSeries) detailController?.openSeries(entry.seriesId);
        else detailController?.openBook(entry.bookId);
      });
      coverWrap.append(gridMoreBtn);

      // Multi-select check circle
      const checkBadge = document.createElement('span');
      checkBadge.className = 'lib-sel-check';
      checkBadge.setAttribute('aria-hidden', 'true');
      checkBadge.append(makeSvg('0 0 16 16', 'M3.2 8.2l3 3 6.6-6.6'));

      bindLongPress(li, entry, openEntry);
      li.append(coverWrap, infoBtn, listActions, checkBadge);
      listEl.append(li);
    }

    if (prevRects) playFlipFrom(prevRects, { morphCover });
  }

  function renderSeriesSuggestions() {
    if (!suggestBarEl) return;
    if (searchQuery.trim() || activeShelf !== 'all') {
      suggestBarEl.hidden = true;
      return;
    }
    const groups = suggestSeriesGroups(cachedBooks, cachedSeries, readDismissedSuggests());
    if (!groups.length) {
      suggestBarEl.hidden = true;
      suggestBarEl.replaceChildren();
      return;
    }
    const g = groups[0];
    suggestBarEl.replaceChildren();
    suggestBarEl.hidden = false;

    const textWrap = document.createElement('div');
    textWrap.className = 'series-suggest-text';
    const title = document.createElement('strong');
    title.textContent = g.matchedSeriesId
      ? `Phát hiện ${g.books.length} tập khớp bộ «${g.matchedSeriesTitle}»`
      : `Phát hiện ${g.books.length} tập cùng bộ «${g.suggestedTitle}»`;
    const sub = document.createElement('small');
    const extra = groups.length > 1 ? ` (còn ${groups.length - 1} gợi ý khác)` : '';
    sub.textContent = g.books.slice(0, 3).map((b) => b.title).join(', ') + (g.books.length > 3 ? '…' : '') + extra;
    textWrap.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'series-suggest-actions';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'btn-mini btn-mini--active';
    applyBtn.textContent = g.matchedSeriesId ? 'Gộp thêm' : 'Gom bộ';
    applyBtn.addEventListener('click', async () => {
      let targetSeriesId = g.matchedSeriesId;
      if (!targetSeriesId) {
        const created = await saveSeries({ title: g.suggestedTitle, author: g.author });
        if (!created) return;
        targetSeriesId = created.id;
      }
      const orderedIds = g.books.map((b) => b.id);
      await assignBooksToSeries(orderedIds, targetSeriesId);
      if (!g.matchedSeriesId) {
        await reorderSeriesBooks(targetSeriesId, orderedIds);
      }
      await refresh();
      onToast?.(`Đã gom ${g.books.length} tập vào bộ «${g.suggestedTitle}»`);
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'btn-mini';
    dismissBtn.textContent = 'Ẩn';
    dismissBtn.addEventListener('click', () => {
      addDismissedSuggest(g.baseKey);
      renderSeriesSuggestions();
    });

    actions.append(applyBtn, dismissBtn);
    suggestBarEl.append(textWrap, actions);
  }

  async function refresh() {
    const [books, shelves, series] = await Promise.all([
      listBooks(),
      listShelves().catch(() => []),
      listSeries().catch(() => [])
    ]);
    cachedBooks = books;
    cachedShelves = shelves;
    cachedSeries = series;
    renderShelfTabs();
    renderSeriesSuggestions();
    renderList();
    syncBulkDockUI();
    detailController?.syncIfOpen();
    onBooksChange?.(cachedBooks);

    if (!backfillRunning && cachedBooks.some((b) => b && !b.fingerprint)) {
      backfillRunning = true;
      ensureBookFingerprints()
        .then(async (filled) => {
          if (filled > 0) cachedBooks = await listBooks();
        })
        .catch(() => {})
        .finally(() => { backfillRunning = false; });
    }
    return cachedBooks;
  }

  async function importFile(file) {
    if (!file) return null;
    const fmt = detectFormat(file.name, file.type);
    if (!SUPPORTED_EXT.has(fmt)) {
      onToast?.(`Chưa hỗ trợ định dạng .${fmt}`);
      return null;
    }
    const fingerprint = await computeBookFingerprint(file).catch(() => '');
    if (fingerprint) {
      const existingList = await listBooks();
      const matched = existingList.find((b) => b && b.fingerprint === fingerprint);
      if (matched) {
        const existingBlob = await getBookFile(matched.id).catch(() => null);
        if (existingBlob) {
          onToast?.(`Cuốn "${matched.title}" đã có sẵn trong thư viện`);
          await refresh();
          return matched;
        }
        const attached = {
          ...matched,
          fileName: file.name,
          mime: file.type || matched.mime || '',
          size: file.size,
          fingerprint,
          updatedAt: matched.updatedAt || matched.lastOpenedAt || Date.now()
        };
        await saveBook(attached, file);
        await refresh();
        onToast?.(`Đã ghép tệp vào tiến độ đã đồng bộ của "${matched.title}"`);
        return attached;
      }
    }
    const now = Date.now();
    const meta = {
      id: uid('book'),
      title: cleanTitle(file.name),
      author: '',
      fileName: file.name,
      format: fmt,
      mime: file.type || '',
      size: file.size,
      fingerprint,
      addedAt: now,
      lastOpenedAt: now,
      updatedAt: now,
      progress: 0,
      location: null,
      bookmarkCount: 0,
      shelfIds: !SYSTEM_SHELVES.some((s) => s.id === activeShelf) ? [activeShelf] : [],
      seriesId: null,
      volumeOrder: null,
      favorite: activeShelf === 'favorite',
      status: 'unread'
    };
    await saveBook(meta, file);
    await refresh();
    if (COVER_SCAN_FORMATS.has(fmt)) {
      extractCoverFromBookFile(file, fmt, meta).then((coverUrl) => {
        if (!coverUrl) return;
        meta.coverDataUrl = coverUrl;
        updateBook(meta.id, { coverDataUrl: coverUrl })
          .then(() => refresh())
          .catch(() => {});
      }).catch(() => {});
    }
    return meta;
  }

  async function importTextSnippet(title, content) {
    const clean = (content || '').trim();
    if (!clean) return null;
    const safeTitle = (title || '').trim() || 'Ghi chú đọc nhanh';
    const blob = new Blob([clean], { type: 'text/plain;charset=utf-8' });
    const fingerprint = await computeBookFingerprint(blob).catch(() => '');
    const now = Date.now();
    const meta = {
      id: uid('book'),
      title: safeTitle,
      author: 'Tự tạo',
      fileName: `${safeTitle}.txt`,
      format: 'txt',
      mime: 'text/plain;charset=utf-8',
      size: blob.size,
      fingerprint,
      addedAt: now,
      lastOpenedAt: now,
      updatedAt: now,
      progress: 0,
      location: 0,
      bookmarkCount: 0,
      shelfIds: [],
      seriesId: null,
      volumeOrder: null,
      favorite: false,
      status: 'unread'
    };
    await saveBook(meta, blob);
    await refresh();
    return meta;
  }

  async function openById(id) {
    const fresh = await getBook(id).catch(() => null);
    if (fresh) {
      const idx = cachedBooks.findIndex((b) => b.id === id);
      if (idx >= 0) cachedBooks[idx] = fresh;
    }
    const meta = fresh || cachedBooks.find((b) => b.id === id);
    if (!meta) return;
    const fmt = String(meta.format || '').toLowerCase();
    const isRemote = fmt === 'web' || fmt === 'mangadex';
    const blob = isRemote ? null : await getBookFile(id);
    if (!isRemote && !blob) {
      onToast?.('Chưa có tệp sách trên máy này — hãy dùng "Thêm sách" để nạp lại tệp gốc (tiến độ đã đồng bộ sẽ tự ghép)');
      return;
    }
    onOpenBook?.(meta, blob);
  }

  async function openMostRecent() {
    if (!cachedBooks.length) {
      onToast?.('Thư viện đang trống — hãy thêm một cuốn sách trước');
      return false;
    }
    await openById(cachedBooks[0].id);
    return true;
  }

  /* ---- Modals: Assign Shelves (#019), Group Series, Manage Shelves ---- */
  function bindModals() {
    if (typeof document === 'undefined') return;

    // 1) Assign Shelves (#019)
    const shAssignModal = document.getElementById('shelf-assign-modal');
    const shAssignSub = document.getElementById('shelf-assign-sub');
    const shAssignChips = document.getElementById('shelf-assign-chips');
    const shQuickName = document.getElementById('shelf-quick-name');
    const shQuickAdd = document.getElementById('btn-shelf-quick-add');
    const shAssignCancel = document.getElementById('btn-shelf-assign-cancel');
    const shAssignSave = document.getElementById('btn-shelf-assign-save');
    let pendingShelfIds = new Set();

    const renderAssignChips = () => {
      if (!shAssignChips) return;
      shAssignChips.replaceChildren();
      if (!cachedShelves.length) {
        const p = document.createElement('p');
        p.className = 'modal-sub';
        p.textContent = 'Chưa có kệ tự tạo nào — hãy thêm kệ nhanh bên dưới.';
        shAssignChips.append(p);
        return;
      }
      for (const sh of cachedShelves) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'u019-chip';
        const on = pendingShelfIds.has(sh.id);
        chip.setAttribute('aria-pressed', String(on));
        chip.append(makeSvg('0 0 16 16', 'M3.5 8.4l3 3 6-6.4'), document.createTextNode(sh.name));
        chip.addEventListener('click', () => {
          if (pendingShelfIds.has(sh.id)) pendingShelfIds.delete(sh.id);
          else pendingShelfIds.add(sh.id);
          chip.setAttribute('aria-pressed', String(pendingShelfIds.has(sh.id)));
        });
        shAssignChips.append(chip);
      }
    };

    const openAssignModal = () => {
      const ids = Array.from(selectedBookIds);
      if (!ids.length || !shAssignModal) return;
      const selBooks = cachedBooks.filter((b) => selectedBookIds.has(b.id));
      pendingShelfIds = new Set();
      // Pre-select shelves that ALL selected books belong to
      cachedShelves.forEach((sh) => {
        if (selBooks.length && selBooks.every((b) => (b.shelfIds || []).includes(sh.id))) {
          pendingShelfIds.add(sh.id);
        }
      });
      if (shAssignSub) shAssignSub.textContent = `Chọn kệ cho ${ids.length} cuốn đã chọn:`;
      renderAssignChips();
      shAssignModal.hidden = false;
    };

    shQuickAdd?.addEventListener('click', async () => {
      const name = (shQuickName?.value || '').trim();
      if (!name) return;
      const created = await saveShelf({ name, order: cachedShelves.length });
      if (created) {
        cachedShelves.push(created);
        pendingShelfIds.add(created.id);
        if (shQuickName) shQuickName.value = '';
        renderAssignChips();
        renderShelfTabs();
      }
    });
    shAssignCancel?.addEventListener('click', () => { if (shAssignModal) shAssignModal.hidden = true; });
    shAssignModal?.addEventListener('click', (e) => { if (e.target === shAssignModal) shAssignModal.hidden = true; });
    shAssignSave?.addEventListener('click', async () => {
      const ids = Array.from(selectedBookIds);
      for (const sh of cachedShelves) {
        await setBooksShelfMembership(ids, sh.id, pendingShelfIds.has(sh.id));
      }
      if (shAssignModal) shAssignModal.hidden = true;
      setSelectingMode(false);
      await refresh();
      onToast?.(`Đã cập nhật kệ cho ${ids.length} cuốn`);
    });

    // 2) Group into Series
    const serModal = document.getElementById('series-group-modal');
    const serSub = document.getElementById('series-group-sub');
    const serSelect = document.getElementById('series-pick-select');
    const serNewTitle = document.getElementById('series-new-title');
    const serNewAuthor = document.getElementById('series-new-author');
    const serCancel = document.getElementById('btn-series-group-cancel');
    const serSave = document.getElementById('btn-series-group-save');
    let groupTargetIds = [];
    let groupLockSeriesId = null;

    const openSeriesModal = (customIds = null, lockSeriesId = null) => {
      groupTargetIds = Array.isArray(customIds) ? customIds : Array.from(selectedBookIds);
      groupLockSeriesId = lockSeriesId || null;
      if (!groupTargetIds.length || !serModal) return;
      if (serSub) serSub.textContent = `Gom ${groupTargetIds.length} cuốn đã chọn vào chung một Bộ truyện (dùng chung Glossary).`;
      if (serSelect) {
        serSelect.replaceChildren();
        const optNew = document.createElement('option');
        optNew.value = '__new__';
        optNew.textContent = '+ Tạo bộ truyện mới';
        serSelect.append(optNew);
        cachedSeries.forEach((s) => {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = s.title;
          serSelect.append(opt);
        });
        const optDetach = document.createElement('option');
        optDetach.value = '__detach__';
        optDetach.textContent = 'Tách khỏi bộ truyện hiện tại';
        serSelect.append(optDetach);
        if (groupLockSeriesId && cachedSeries.some((s) => s.id === groupLockSeriesId)) {
          serSelect.value = groupLockSeriesId;
        }
      }
      if (serNewTitle) serNewTitle.value = '';
      if (serNewAuthor) serNewAuthor.value = '';
      serModal.hidden = false;
    };
    openSeriesModalForIds = openSeriesModal;

    serCancel?.addEventListener('click', () => { if (serModal) serModal.hidden = true; });
    serModal?.addEventListener('click', (e) => { if (e.target === serModal) serModal.hidden = true; });
    serSave?.addEventListener('click', async () => {
      const ids = groupTargetIds.length ? groupTargetIds : Array.from(selectedBookIds);
      const choice = serSelect?.value || '__new__';
      if (choice === '__detach__') {
        await assignBooksToSeries(ids, null);
        if (serModal) serModal.hidden = true;
        setSelectingMode(false);
        await refresh();
        onToast?.(`Đã tách ${ids.length} cuốn khỏi bộ`);
        return;
      }
      let targetSeriesId = choice;
      if (choice === '__new__') {
        const title = (serNewTitle?.value || '').trim();
        if (!title) {
          onToast?.('Vui lòng nhập tên bộ truyện mới');
          return;
        }
        const created = await saveSeries({
          title,
          author: (serNewAuthor?.value || '').trim()
        });
        if (!created) return;
        targetSeriesId = created.id;
      }
      await assignBooksToSeries(ids, targetSeriesId);
      if (serModal) serModal.hidden = true;
      setSelectingMode(false);
      await refresh();
      onToast?.(`Đã gom ${ids.length} cuốn vào bộ truyện`);
    });

    // 3) Manage Shelves Modal
    const manageModal = document.getElementById('shelf-manage-modal');
    const manageBtn = document.getElementById('btn-manage-shelves');
    const manageName = document.getElementById('shelf-manage-name');
    const manageAdd = document.getElementById('btn-shelf-manage-add');
    const manageList = document.getElementById('shelf-manage-list');
    const manageClose = document.getElementById('btn-shelf-manage-close');

    const renderManageList = () => {
      if (!manageList) return;
      manageList.replaceChildren();
      if (!cachedShelves.length) {
        const li = document.createElement('li');
        li.className = 'modal-sub';
        li.textContent = 'Chưa có kệ tự tạo nào.';
        manageList.append(li);
        return;
      }
      for (const sh of cachedShelves) {
        const li = document.createElement('li');
        li.className = 'shelf-manage-item';
        const span = document.createElement('span');
        span.className = 'shelf-manage-name';
        span.textContent = `${sh.name} (${countForShelf(sh.id)})`;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn-mini';
        del.textContent = 'Xóa kệ';
        del.addEventListener('click', async () => {
          await deleteShelf(sh.id);
          await refresh();
          renderManageList();
          onToast?.(`Đã xóa kệ "${sh.name}" (không xóa sách)`);
        });
        li.append(span, del);
        manageList.append(li);
      }
    };

    manageBtn?.addEventListener('click', () => {
      if (!manageModal) return;
      renderManageList();
      manageModal.hidden = false;
      manageName?.focus();
    });
    manageAdd?.addEventListener('click', async () => {
      const name = (manageName?.value || '').trim();
      if (!name) return;
      await saveShelf({ name, order: cachedShelves.length });
      if (manageName) manageName.value = '';
      await refresh();
      renderManageList();
      onToast?.(`Đã tạo kệ "${name}"`);
    });
    manageClose?.addEventListener('click', () => { if (manageModal) manageModal.hidden = true; });
    manageModal?.addEventListener('click', (e) => { if (e.target === manageModal) manageModal.hidden = true; });

    // Bulk dock buttons
    document.getElementById('btn-bulk-cancel')?.addEventListener('click', () => setSelectingMode(false));
    document.getElementById('btn-bulk-all')?.addEventListener('click', () => {
      const allIds = currentEntries.flatMap((e) => e.bookIds);
      const allOn = allIds.length > 0 && allIds.every((id) => selectedBookIds.has(id));
      if (allOn) selectedBookIds.clear();
      else allIds.forEach((id) => selectedBookIds.add(id));
      syncBulkDockUI();
      renderSelectionHighlights();
    });
    document.getElementById('btn-bulk-shelf')?.addEventListener('click', openAssignModal);
    document.getElementById('btn-bulk-series')?.addEventListener('click', () => openSeriesModal());
    document.getElementById('btn-bulk-fav')?.addEventListener('click', async () => {
      const ids = Array.from(selectedBookIds);
      if (!ids.length) return;
      const selBooks = cachedBooks.filter((b) => selectedBookIds.has(b.id));
      const allFav = selBooks.length > 0 && selBooks.every((b) => b.favorite);
      await batchUpdateBooks(ids, { favorite: !allFav });
      setSelectingMode(false);
      await refresh();
      onToast?.(!allFav ? `Đã yêu thích ${ids.length} cuốn` : `Đã bỏ yêu thích ${ids.length} cuốn`);
    });
    document.getElementById('btn-bulk-delete')?.addEventListener('click', async () => {
      const ids = Array.from(selectedBookIds);
      if (!ids.length) return;
      const snapshots = [];
      for (const id of ids) {
        const snap = await deleteBook(id);
        if (snap) snapshots.push(snap);
      }
      setSelectingMode(false);
      await refresh();
      if (snapshots.length && onToastUndo) {
        onToastUndo(`Đã xóa ${snapshots.length} cuốn`, async () => {
          for (const snap of snapshots) await restoreBook(snap);
          await refresh();
          onToast?.(`Đã khôi phục ${snapshots.length} cuốn`);
        });
      }
    });
  }

  // Bind toolbar & scroll listeners
  shelfTabsEl?.addEventListener('scroll', updateEdgeFades, { passive: true });
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      positionShelfUnderline(true);
      updateEdgeFades();
    }, { passive: true });
    window.addEventListener('scroll', () => {
      if (!stickyBarEl) return;
      const tbH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 64;
      const top = stickyBarEl.getBoundingClientRect().top;
      stickyBarEl.classList.toggle('is-stuck', top <= tbH + 2);
    }, { passive: true });
  }

  sortGroupEl?.querySelectorAll('[data-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextSort = btn.dataset.sort;
      if (nextSort === sortBy) {
        sortDir = sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        sortBy = nextSort;
        sortDir = nextSort === 'title' ? 'asc' : 'desc';
      }
      persistPrefs();
      renderList({ flipSort: true });
    });
  });

  viewGroupEl?.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextView = btn.dataset.view === 'list' ? 'list' : 'grid';
      if (nextView === viewMode) return;
      viewMode = nextView;
      persistPrefs();
      renderList({ morphCover: true });
    });
  });

  function bindDetailSheet() {
    if (typeof document === 'undefined') return null;
    const sheet = document.getElementById('detail-sheet');
    const backdrop = document.getElementById('detail-backdrop');
    if (!sheet) return null;

    const heading = document.getElementById('detail-sheet-heading');
    const closeBtn = document.getElementById('btn-detail-close');
    const coverBox = document.getElementById('detail-cover-box');
    const coverPickBtn = document.getElementById('btn-detail-cover-pick');
    const coverRescanBtn = document.getElementById('btn-detail-cover-rescan');
    const coverClearBtn = document.getElementById('btn-detail-cover-clear');
    const coverInput = document.getElementById('detail-cover-input');
    const titleEl = document.getElementById('detail-title');
    const authorEl = document.getElementById('detail-author');
    const badgesEl = document.getElementById('detail-badges');
    const descEl = document.getElementById('detail-desc');
    const favBtn = document.getElementById('btn-detail-fav');
    const readBtn = document.getElementById('btn-detail-read');
    const glBtn = document.getElementById('btn-detail-glossary');
    const trProfileBtn = document.getElementById('btn-detail-tr-profile');
    const editToggle = document.getElementById('btn-detail-edit-toggle');
    const editForm = document.getElementById('detail-edit-form');
    const editTitle = document.getElementById('detail-edit-title');
    const editAuthor = document.getElementById('detail-edit-author');
    const editStatus = document.getElementById('detail-edit-status');
    const editDescWrap = document.getElementById('detail-edit-desc-wrap');
    const editDesc = document.getElementById('detail-edit-desc');
    const editShelves = document.getElementById('detail-edit-shelves');
    const editCancel = document.getElementById('btn-detail-edit-cancel');
    const volSection = document.getElementById('detail-volumes-section');
    const volCount = document.getElementById('detail-volumes-count');
    const volList = document.getElementById('detail-volumes-list');
    const addVolBtn = document.getElementById('btn-detail-add-vol');
    const ungroupBtn = document.getElementById('btn-detail-ungroup-series');
    const bookActions = document.getElementById('detail-book-actions');
    const bookCheckUpdatesBtn = document.getElementById('btn-detail-check-updates');
    const bookSeriesBtn = document.getElementById('btn-detail-book-series');
    const bookDelBtn = document.getElementById('btn-detail-book-delete');

    const STATUS_LABEL_SERIES = { ongoing: 'Đang ra', completed: 'Hoàn thành', paused: 'Tạm dừng' };
    const STATUS_LABEL_BOOK = { unread: 'Chưa đọc', reading: 'Đang đọc', completed: 'Đã xong', paused: 'Tạm dừng' };

    let state = null; // { kind: 'series'|'book', id }
    let editShelfSet = new Set();

    const close = () => {
      sheet.classList.remove('is-open');
      backdrop?.classList.remove('is-open');
      if (editForm) editForm.hidden = true;
      editToggle?.setAttribute('aria-expanded', 'false');
      state = null;
    };

    const getEntryData = () => {
      if (!state) return null;
      if (state.kind === 'series') {
        const ser = cachedSeries.find((s) => s.id === state.id);
        if (!ser) return null;
        const vols = sortVolumes(cachedBooks.filter((b) => b.seriesId === ser.id));
        const avg = vols.length ? vols.reduce((s, b) => s + (Number(b.progress) || 0), 0) / vols.length : 0;
        const coverVol = vols.find((b) => b.coverDataUrl);
        return {
          kind: 'series',
          id: ser.id,
          series: ser,
          books: vols,
          title: ser.title,
          author: ser.author || '',
          description: ser.description || '',
          coverDataUrl: ser.coverDataUrl || coverVol?.coverDataUrl || '',
          hasOwnCover: Boolean(ser.coverDataUrl),
          status: ser.status || 'ongoing',
          favorite: Boolean(ser.favorite),
          shelfIds: Array.isArray(ser.shelfIds) ? ser.shelfIds.slice() : [],
          progress: avg,
          format: vols[0]?.format || 'epub'
        };
      }
      const b = cachedBooks.find((x) => x.id === state.id);
      if (!b) return null;
      return {
        kind: 'book',
        id: b.id,
        book: b,
        books: [b],
        title: b.title,
        author: b.author || '',
        description: '',
        coverDataUrl: b.coverDataUrl || '',
        hasOwnCover: Boolean(b.coverDataUrl),
        status: b.status || 'unread',
        favorite: Boolean(b.favorite),
        shelfIds: Array.isArray(b.shelfIds) ? b.shelfIds.slice() : [],
        progress: Number(b.progress) || 0,
        format: b.format || 'txt'
      };
    };

    const renderEditShelves = () => {
      if (!editShelves) return;
      editShelves.replaceChildren();
      if (!cachedShelves.length) {
        const p = document.createElement('p');
        p.className = 'modal-sub';
        p.textContent = 'Chưa có kệ tự tạo nào.';
        editShelves.append(p);
        return;
      }
      for (const sh of cachedShelves) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'u019-chip';
        chip.setAttribute('aria-pressed', String(editShelfSet.has(sh.id)));
        chip.append(makeSvg('0 0 16 16', 'M3.5 8.4l3 3 6-6.4'), document.createTextNode(sh.name));
        chip.addEventListener('click', () => {
          if (editShelfSet.has(sh.id)) editShelfSet.delete(sh.id);
          else editShelfSet.add(sh.id);
          chip.setAttribute('aria-pressed', String(editShelfSet.has(sh.id)));
        });
        editShelves.append(chip);
      }
    };

    const render = () => {
      const data = getEntryData();
      if (!data) { close(); return; }
      const isSeries = data.kind === 'series';
      const pct = Math.round(data.progress * 100);

      if (heading) heading.textContent = isSeries ? 'Chi tiết Bộ truyện' : 'Chi tiết Sách';
      if (titleEl) titleEl.textContent = data.title;
      if (authorEl) authorEl.textContent = data.author || (isSeries ? 'Chưa ghi tác giả' : `${(data.format || 'TXT').toUpperCase()} · ${formatBytes(data.book?.size || 0)}`);
      if (descEl) {
        descEl.hidden = !data.description;
        descEl.textContent = data.description;
      }
      if (coverClearBtn) coverClearBtn.hidden = !data.hasOwnCover;
      if (coverRescanBtn) {
        const fmtLower = String(data.format || '').toLowerCase();
        if (isSeries) {
          const scannable = data.books.filter((v) => {
            const vf = String(v.format || '').toLowerCase();
            return (vf === 'web' && Boolean(v.webCoverUrl)) || (vf !== 'web' && COVER_SCAN_FORMATS.has(vf));
          });
          const missing = scannable.filter((v) => !v.coverDataUrl);
          coverRescanBtn.hidden = scannable.length === 0;
          if (!coverRescanBtn.disabled) {
            coverRescanBtn.textContent = missing.length > 0 ? `Quét bìa (${missing.length})` : 'Quét lại bìa';
          }
        } else {
          const canRescan = (
            (fmtLower === 'web' && Boolean(data.book?.webCoverUrl)) ||
            (fmtLower !== 'web' && COVER_SCAN_FORMATS.has(fmtLower))
          );
          coverRescanBtn.hidden = !canRescan;
          if (!coverRescanBtn.disabled) {
            coverRescanBtn.textContent = 'Quét lại bìa';
          }
        }
      }
      if (coverBox) {
        coverBox.replaceChildren();
        if (data.coverDataUrl) {
          const img = document.createElement('img');
          img.src = data.coverDataUrl;
          img.alt = `Bìa ${data.title}`;
          img.width = 160;
          img.height = 240;
          img.decoding = 'async';
          coverBox.append(img);
        } else {
          const fb = document.createElement('span');
          fb.className = `lib-cover-fb lib-cover-fb--detail ${coverToneMod(data.format)}`;
          const f = document.createElement('span');
          f.className = 'lib-cover-fb-fmt';
          f.textContent = isSeries ? `${data.books.length} TẬP` : (data.format || 'TXT').toUpperCase();
          const t = document.createElement('span');
          t.className = 'lib-cover-fb-title';
          t.textContent = data.title;
          fb.append(f, t);
          coverBox.append(fb);
        }
      }
      if (badgesEl) {
        badgesEl.replaceChildren();
        const stMap = isSeries ? STATUS_LABEL_SERIES : STATUS_LABEL_BOOK;
        const stChip = document.createElement('span');
        stChip.className = 'chip chip--ok';
        stChip.textContent = stMap[data.status] || data.status;
        badgesEl.append(stChip);
        const pgChip = document.createElement('span');
        pgChip.className = 'chip';
        pgChip.textContent = isSeries ? `${data.books.length} tập · ${pct}%` : `Đã đọc ${pct}%`;
        badgesEl.append(pgChip);
        const parentSeries = !isSeries && data.book?.seriesId
          ? cachedSeries.find((s) => s.id === data.book.seriesId) || null
          : null;
        const effTr = resolveEffectiveTranslatePrefs({
          seriesMeta: isSeries ? data.series : parentSeries,
          bookMeta: isSeries ? null : data.book
        });
        const aiChipLabel = formatTranslateChipLabel(effTr);
        if (aiChipLabel) {
          const aiChip = document.createElement('span');
          aiChip.className = 'chip detail-chip-ai';
          aiChip.textContent = aiChipLabel;
          badgesEl.append(aiChip);
        }
      }
      if (favBtn) {
        favBtn.setAttribute('aria-pressed', String(data.favorite));
        favBtn.replaceChildren(
          makeSvg('0 0 24 24', 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z'),
          document.createTextNode(data.favorite ? 'Đã thích' : 'Yêu thích')
        );
      }
      if (readBtn) {
        if (isSeries) {
          const target = pickResumeVolume(data);
          readBtn.disabled = !target;
          readBtn.textContent = target ? `Đọc tiếp (${Math.round((Number(target.progress) || 0) * 100)}%)` : 'Chưa có tập';
        } else {
          readBtn.disabled = false;
          readBtn.textContent = pct > 0 && pct < 98 ? `Đọc tiếp (${pct}%)` : 'Mở đọc';
        }
      }
      if (glBtn) {
        glBtn.textContent = isSeries ? 'Glossary bộ' : 'Glossary sách';
      }

      if (volSection) volSection.hidden = !isSeries;
      if (bookActions) bookActions.hidden = isSeries;
      if (bookCheckUpdatesBtn) {
        const isWebWithOrigin = !isSeries && String(data.format || '').toLowerCase() === 'web' && Boolean(data.book?.webOriginUrl);
        bookCheckUpdatesBtn.hidden = !isWebWithOrigin;
        if (!bookCheckUpdatesBtn.disabled) bookCheckUpdatesBtn.textContent = 'Kiểm tra chương mới';
      }

      if (isSeries && volList) {
        if (volCount) volCount.textContent = String(data.books.length);
        volList.replaceChildren();
        data.books.forEach((vol, idx) => {
          const li = document.createElement('li');
          li.className = 'u183-row';

          const rank = document.createElement('span');
          rank.className = 'u183-rank';
          rank.textContent = String(idx + 1);

          const vBtn = document.createElement('button');
          vBtn.type = 'button';
          vBtn.className = 'u183-vol-btn';

          const thumb = document.createElement('span');
          thumb.className = 'u183-thumb';
          if (vol.coverDataUrl) {
            const img = document.createElement('img');
            img.className = 'u183-thumb-img';
            img.src = vol.coverDataUrl;
            img.alt = '';
            img.width = 34;
            img.height = 51;
            img.loading = 'lazy';
            img.decoding = 'async';
            thumb.append(img);
          } else {
            const fb = document.createElement('span');
            fb.className = `u183-thumb-fb lib-cover-fb ${coverToneMod(vol.format)}`;
            fb.setAttribute('aria-hidden', 'true');
            fb.textContent = (vol.format || 'TXT').toUpperCase().slice(0, 4);
            thumb.append(fb);
          }

          const vText = document.createElement('span');
          vText.className = 'u183-vol-text';
          const vTitle = document.createElement('b');
          vTitle.textContent = vol.title;
          const vMeta = document.createElement('small');
          vMeta.textContent = `${(vol.format || 'TXT').toUpperCase()} · ${Math.round((Number(vol.progress) || 0) * 100)}%`;
          vText.append(vTitle, vMeta);

          vBtn.append(thumb, vText);
          vBtn.addEventListener('click', () => {
            close();
            openById(vol.id);
          });

          const ctrl = document.createElement('div');
          ctrl.className = 'u183-ctrl';
          const up = document.createElement('button');
          up.type = 'button';
          up.className = 'u183-move';
          up.textContent = '↑';
          up.disabled = idx === 0;
          up.setAttribute('aria-label', `Chuyển ${vol.title} lên`);
          up.addEventListener('click', async () => {
            const ids = data.books.map((b) => b.id);
            [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
            await reorderSeriesBooks(data.id, ids);
            await refresh();
            if (!isReducedMotion()) {
              volList.animate([{ opacity: 0.72 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
            }
          });
          const dn = document.createElement('button');
          dn.type = 'button';
          dn.className = 'u183-move';
          dn.textContent = '↓';
          dn.disabled = idx === data.books.length - 1;
          dn.setAttribute('aria-label', `Chuyển ${vol.title} xuống`);
          dn.addEventListener('click', async () => {
            const ids = data.books.map((b) => b.id);
            [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
            await reorderSeriesBooks(data.id, ids);
            await refresh();
          });
          const detach = document.createElement('button');
          detach.type = 'button';
          detach.className = 'u183-detach';
          detach.textContent = 'Tách';
          detach.setAttribute('aria-label', `Tách ${vol.title} khỏi bộ`);
          detach.addEventListener('click', async () => {
            await assignBooksToSeries([vol.id], null);
            await refresh();
            onToast?.(`Đã tách "${vol.title}" khỏi bộ`);
          });
          ctrl.append(up, dn, detach);
          li.append(rank, vBtn, ctrl);
          volList.append(li);
        });
      }
    };

    const open = (kind, id) => {
      state = { kind, id };
      if (editForm) editForm.hidden = true;
      editToggle?.setAttribute('aria-expanded', 'false');
      render();
      backdrop?.classList.add('is-open');
      sheet.classList.add('is-open');
    };

    closeBtn?.addEventListener('click', close);
    backdrop?.addEventListener('click', close);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sheet.classList.contains('is-open')) {
        const glOpen = document.getElementById('reader-glossary-sheet')?.classList.contains('is-open');
        if (!glOpen) close();
      }
    });

    coverBox?.addEventListener('click', () => coverInput?.click());
    coverPickBtn?.addEventListener('click', () => coverInput?.click());
    coverInput?.addEventListener('change', async () => {
      const f = coverInput.files?.[0];
      coverInput.value = '';
      if (!f || !state) return;
      try {
        const url = await imageFileToCoverDataUrl(f);
        if (state.kind === 'series') await updateSeries(state.id, { coverDataUrl: url });
        else await updateBook(state.id, { coverDataUrl: url });
        await refresh();
        onToast?.('Đã cập nhật ảnh bìa');
      } catch (err) {
        onToast?.(err?.message || 'Không đổi được ảnh bìa');
      }
    });
    coverRescanBtn?.addEventListener('click', async () => {
      const data = getEntryData();
      if (!data) return;
      if (coverRescanBtn.disabled) return;
      coverRescanBtn.disabled = true;

      if (data.kind === 'series') {
        const scannable = data.books.filter((v) => {
          const vf = String(v.format || '').toLowerCase();
          return (vf === 'web' && Boolean(v.webCoverUrl)) || (vf !== 'web' && COVER_SCAN_FORMATS.has(vf));
        });
        const missing = scannable.filter((v) => !v.coverDataUrl);
        const targets = missing.length > 0 ? missing : scannable;
        if (!targets.length) {
          coverRescanBtn.disabled = false;
          onToast?.('Không có tập nào hỗ trợ quét ảnh bìa');
          return;
        }
        let updated = 0;
        let failed = 0;
        const activeSeriesId = data.id;
        try {
          for (let i = 0; i < targets.length; i++) {
            const vol = targets[i];
            const vf = String(vol.format || '').toLowerCase();
            coverRescanBtn.textContent = `Quét ${i + 1}/${targets.length}…`;
            try {
              const blob = vf === 'web' ? null : await getBookFile(vol.id).catch(() => null);
              if (vf !== 'web' && !blob) {
                failed++;
                continue;
              }
              const coverUrl = await extractCoverFromBookFile(blob, vf, vol);
              if (coverUrl) {
                await updateBook(vol.id, { coverDataUrl: coverUrl });
                updated++;
                if (updated % 3 === 0) await refresh();
              }
            } catch (_) {
              failed++;
            }
            if (state?.kind !== 'series' || state?.id !== activeSeriesId) break;
          }
          await refresh();
          if (updated > 0) {
            onToast?.(`Đã cập nhật ${updated}/${targets.length} ảnh bìa trong bộ`);
          } else {
            onToast?.(failed > 0 ? 'Không đọc được tệp sách để quét ảnh bìa' : 'Không tìm thấy ảnh bìa mới trong các tập');
          }
        } finally {
          coverRescanBtn.disabled = false;
          render();
        }
        return;
      }

      if (data.kind !== 'book' || !data.book) {
        coverRescanBtn.disabled = false;
        return;
      }
      const b = data.book;
      const fmtLower = String(b.format || '').toLowerCase();
      coverRescanBtn.textContent = 'Đang quét…';
      try {
        const blob = fmtLower === 'web' ? null : await getBookFile(b.id).catch(() => null);
        if (fmtLower !== 'web' && !blob) {
          onToast?.('Sách chưa có tệp lưu tại máy để quét lại bìa');
          return;
        }
        const coverUrl = await extractCoverFromBookFile(blob, fmtLower, b);
        if (!coverUrl) {
          onToast?.('Không tìm thấy ảnh bìa phù hợp trong sách này');
          return;
        }
        await updateBook(b.id, { coverDataUrl: coverUrl });
        await refresh();
        onToast?.('Đã cập nhật ảnh bìa từ nội dung sách');
      } catch (err) {
        onToast?.(err?.message || 'Không quét lại được ảnh bìa');
      } finally {
        coverRescanBtn.disabled = false;
        render();
      }
    });
    coverClearBtn?.addEventListener('click', async () => {
      if (!state) return;
      if (state.kind === 'series') await updateSeries(state.id, { coverDataUrl: '' });
      else await updateBook(state.id, { coverDataUrl: '' });
      await refresh();
      onToast?.('Đã gỡ ảnh bìa tùy chỉnh');
    });

    favBtn?.addEventListener('click', async () => {
      const data = getEntryData();
      if (!data) return;
      const next = !data.favorite;
      if (data.kind === 'series') {
        await updateSeries(data.id, { favorite: next });
        if (data.books.length) await batchUpdateBooks(data.books.map((b) => b.id), { favorite: next });
      } else {
        await updateBook(data.id, { favorite: next });
      }
      await refresh();
    });

    readBtn?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data) return;
      const target = data.kind === 'series' ? pickResumeVolume(data) : data.book;
      if (!target) return;
      close();
      openById(target.id);
    });

    glBtn?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data) return;
      if (data.kind === 'series') onOpenGlossary?.({ scope: 'series', seriesId: data.id });
      else onOpenGlossary?.({ scope: 'book', bookId: data.id, seriesId: data.book?.seriesId || null });
    });

    trProfileBtn?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data) return;
      if (data.kind === 'series') {
        onOpenTranslateProfile?.({ kind: 'series', id: data.id, seriesMeta: data.series });
      } else {
        const parentSeries = data.book?.seriesId
          ? cachedSeries.find((s) => s.id === data.book.seriesId) || null
          : null;
        onOpenTranslateProfile?.({ kind: 'book', id: data.id, bookMeta: data.book, seriesMeta: parentSeries });
      }
    });

    editToggle?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data || !editForm) return;
      const willOpen = editForm.hidden;
      editForm.hidden = !willOpen;
      editToggle.setAttribute('aria-expanded', String(willOpen));
      if (!willOpen) return;
      if (editTitle) editTitle.value = data.title;
      if (editAuthor) editAuthor.value = data.author;
      if (editStatus) {
        editStatus.replaceChildren();
        const opts = data.kind === 'series' ? STATUS_LABEL_SERIES : STATUS_LABEL_BOOK;
        Object.entries(opts).forEach(([k, v]) => {
          const o = document.createElement('option');
          o.value = k;
          o.textContent = v;
          editStatus.append(o);
        });
        editStatus.value = data.status;
      }
      if (editDescWrap) editDescWrap.hidden = data.kind !== 'series';
      if (editDesc) editDesc.value = data.description || '';
      editShelfSet = new Set(data.shelfIds || []);
      renderEditShelves();
      editTitle?.focus();
    });
    editCancel?.addEventListener('click', () => {
      if (editForm) editForm.hidden = true;
      editToggle?.setAttribute('aria-expanded', 'false');
    });
    editForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = getEntryData();
      if (!data) return;
      const nextTitle = (editTitle?.value || '').trim();
      if (!nextTitle) { onToast?.('Tiêu đề không được để trống'); return; }
      const patch = {
        title: nextTitle,
        author: (editAuthor?.value || '').trim(),
        status: editStatus?.value || data.status,
        shelfIds: Array.from(editShelfSet)
      };
      if (data.kind === 'series') {
        patch.description = (editDesc?.value || '').trim();
        await updateSeries(data.id, patch);
      } else {
        await updateBook(data.id, patch);
      }
      if (editForm) editForm.hidden = true;
      editToggle?.setAttribute('aria-expanded', 'false');
      await refresh();
      onToast?.('Đã lưu thay đổi thông tin');
    });

    addVolBtn?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data || data.kind !== 'series') return;
      const available = cachedBooks.filter((b) => b.seriesId !== data.id);
      if (!available.length) {
        onToast?.('Không còn sách lẻ nào khác để thêm vào bộ');
        return;
      }
      setSelectingMode(true);
      close();
      onToast?.('Hãy chọn các tập muốn thêm rồi bấm «Gom bộ»');
    });

    ungroupBtn?.addEventListener('click', async () => {
      const data = getEntryData();
      if (!data || data.kind !== 'series') return;
      await deleteSeries(data.id, { deleteGlossary: false });
      close();
      await refresh();
      onToast?.(`Đã giải tán bộ «${data.title}» (sách & Glossary vẫn được giữ)`);
    });

    bookCheckUpdatesBtn?.addEventListener('click', async () => {
      const data = getEntryData();
      if (!data || data.kind !== 'book' || !data.book?.webOriginUrl) return;
      bookCheckUpdatesBtn.disabled = true;
      bookCheckUpdatesBtn.textContent = 'Đang kiểm tra…';
      try {
        const out = await checkWebBookUpdates(data.book, { onLibraryChanged: refresh });
        await refresh();
        if (out.blocked && !out.addedCount) {
          onToast?.(out.blockedInfo?.message || 'Trang nguồn đang chặn kiểm tra tự động');
        } else if (out.addedCount > 0) {
          onToast?.(`Đã thêm ${out.addedCount} chương mới (tổng ${out.totalCount})`);
        } else {
          onToast?.('Chưa có chương mới');
        }
      } catch (err) {
        onToast?.(err?.message || 'Không kiểm tra được chương mới');
      } finally {
        bookCheckUpdatesBtn.disabled = false;
        render();
      }
    });

    bookSeriesBtn?.addEventListener('click', () => {
      const data = getEntryData();
      if (!data || data.kind !== 'book') return;
      close();
      openSeriesModalForIds?.([data.id]);
    });

    bookDelBtn?.addEventListener('click', async () => {
      const data = getEntryData();
      if (!data || data.kind !== 'book') return;
      const snap = await deleteBook(data.id);
      close();
      await refresh();
      if (snap && onToastUndo) {
        onToastUndo(`Đã xóa "${data.title}"`, async () => {
          await restoreBook(snap);
          await refresh();
          onToast?.(`Đã khôi phục "${data.title}"`);
        });
      }
    });

    return {
      openSeries: (id) => open('series', id),
      openBook: (id) => open('book', id),
      syncIfOpen: () => { if (state && sheet.classList.contains('is-open')) render(); },
      close
    };
  }

  selectModeBtn?.addEventListener('click', () => setSelectingMode(!selecting));
  bindModals();
  detailController = bindDetailSheet();

  return {
    refresh,
    importFile,
    importTextSnippet,
    openById,
    openMostRecent,
    setQuery: (q) => {
      searchQuery = String(q || '');
      renderList();
    },
    setShelf: (sid) => {
      activeShelf = sid || 'all';
      renderShelfTabs();
      renderList({ flipSort: true });
    },
    getBooks: () => cachedBooks,
    getShelves: () => cachedShelves,
    getSeries: () => cachedSeries,
    openSeriesDetail: (id) => detailController?.openSeries(id),
    openBookDetail: (id) => detailController?.openBook(id)
  };
}
