/* Tiểu Thư Viện — Two-Tier Glossary & Terminology Manager (Phase 2 · Step 1)
 *
 * Features:
 *  - Two tiers: book-specific (`bookId`) overrides global (`'*'`) on duplicate `src`.
 *  - Pure token-saving matcher `matchGlossaryForText()` injects only terms present in the text.
 *  - Word-boundary safe for Latin/Vietnamese terms; exact substring for CJK (zh/ja/ko).
 *  - Import/Export JSON & CSV (RFC 4180) with merge or overwrite modes.
 *  - Sheet UI (`#reader-glossary-sheet`) uses `Warm Folio` tokens & strict `textContent` (no XSS).
 */

import {
  uid,
  listGlossary,
  putGlossaryItem,
  putGlossaryBatch,
  deleteGlossaryItem
} from './db.js';

export const GLOBAL_BOOK_ID = '*';
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function normKey(src, caseSensitive = false) {
  const s = String(src || '').replace(/\s+/g, ' ').trim();
  return caseSensitive ? s : s.toLowerCase();
}

/**
 * Merge global (`'*'`) and book-specific (`bookId`) glossary entries.
 * Book-specific entries override global entries with the same normalized `src`.
 */
export function resolveEffectiveGlossary(items = [], bookId = null) {
  const map = new Map();
  // 1) Seed global entries first
  for (const it of items) {
    if (!it || it.bookId !== GLOBAL_BOOK_ID) continue;
    const src = String(it.src || '').trim();
    const dst = String(it.dst || '').trim();
    if (!src || !dst) continue;
    map.set(normKey(src, false), { ...it, src, dst });
  }
  // 2) Override with book-specific entries
  if (bookId && bookId !== GLOBAL_BOOK_ID) {
    for (const it of items) {
      if (!it || it.bookId !== bookId) continue;
      const src = String(it.src || '').trim();
      const dst = String(it.dst || '').trim();
      if (!src || !dst) continue;
      map.set(normKey(src, false), { ...it, src, dst });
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

/**
 * Filter active glossary entries to only those occurring inside `text`.
 * Sorted longest-first so compound terms (e.g., "Đại Tông Môn") precede shorter substrings.
 */
export function matchGlossaryForText(text, activeItems = [], maxItems = 40) {
  const hay = String(text || '');
  if (!hay || !activeItems.length) return [];
  const sorted = [...activeItems].sort((a, b) => String(b.src || '').length - String(a.src || '').length);
  const seen = new Set();
  const hits = [];
  for (const it of sorted) {
    const src = String(it?.src || '').trim();
    const dst = String(it?.dst || '').trim();
    if (!src || !dst) continue;
    const key = normKey(src, false);
    if (seen.has(key)) continue;
    if (containsTerm(hay, src, Boolean(it.caseSensitive))) {
      seen.add(key);
      hits.push({
        src,
        dst,
        note: String(it.note || '').trim(),
        caseSensitive: Boolean(it.caseSensitive)
      });
      if (hits.length >= maxItems) break;
    }
  }
  return hits;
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

/** Load merged effective glossary (global + book) from IndexedDB. */
export async function getEffectiveGlossaryForBook(bookId = null) {
  try {
    const items = await listGlossary(bookId || GLOBAL_BOOK_ID);
    return resolveEffectiveGlossary(items, bookId);
  } catch (_) {
    return [];
  }
}

/* ---- CSV / JSON Import & Export helpers (pure functions) ---- */

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function exportGlossaryCsv(items = []) {
  const lines = ['src,dst,note,scope,caseSensitive'];
  for (const it of items) {
    lines.push([
      csvCell(it.src),
      csvCell(it.dst),
      csvCell(it.note || ''),
      csvCell(it.bookId === GLOBAL_BOOK_ID ? 'global' : 'book'),
      csvCell(it.caseSensitive ? '1' : '0')
    ].join(','));
  }
  return lines.join('\n');
}

export function exportGlossaryJson(items = [], meta = {}) {
  return JSON.stringify({
    format: 'tieu-thu-vien-glossary',
    version: 1,
    exportedAt: new Date().toISOString(),
    scope: meta.scope || 'mixed',
    items: items.map((it) => ({
      src: String(it.src || '').trim(),
      dst: String(it.dst || '').trim(),
      note: String(it.note || '').trim(),
      scope: it.bookId === GLOBAL_BOOK_ID ? 'global' : 'book',
      caseSensitive: Boolean(it.caseSensitive)
    }))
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

export function parseGlossaryCsv(csvText, defaultBookId = GLOBAL_BOOK_ID) {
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
  if (hasHeader) {
    startIdx = 1;
    const find = (names) => head.findIndex((h) => names.includes(h));
    const sIdx = find(['src', 'source', 'nguon', 'nguồn']);
    const dIdx = find(['dst', 'target', 'dich', 'đích']);
    const nIdx = find(['note', 'ghi chú', 'ghichu']);
    const scIdx = find(['scope', 'pham vi', 'phạm vi']);
    const csIdx = find(['casesensitive', 'case_sensitive', 'case']);
    if (sIdx >= 0) colSrc = sIdx;
    if (dIdx >= 0) colDst = dIdx;
    colNote = nIdx;
    colScope = scIdx;
    colCase = csIdx;
  }
  const out = [];
  for (let i = startIdx; i < rows.length; i++) {
    const r = rows[i];
    const src = String(r[colSrc] || '').trim();
    const dst = String(r[colDst] || '').trim();
    if (!src || !dst) continue;
    const rawScope = colScope >= 0 ? String(r[colScope] || '').trim().toLowerCase() : '';
    const bookId = rawScope === 'global' || rawScope === '*' ? GLOBAL_BOOK_ID : (defaultBookId || GLOBAL_BOOK_ID);
    const rawCase = colCase >= 0 ? String(r[colCase] || '').trim().toLowerCase() : '';
    out.push({
      id: uid('gl'),
      bookId,
      src,
      dst,
      note: colNote >= 0 ? String(r[colNote] || '').trim() : '',
      caseSensitive: rawCase === '1' || rawCase === 'true' || rawCase === 'yes'
    });
  }
  return out;
}

export function parseGlossaryJson(jsonText, defaultBookId = GLOBAL_BOOK_ID) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || '').replace(/^\uFEFF/, ''));
  } catch (_) {
    throw new Error('Tệp JSON glossary không hợp lệ');
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : null);
  if (!list) throw new Error('Không tìm thấy danh sách mục glossary trong JSON');
  const out = [];
  for (const it of list) {
    const src = String(it?.src || it?.source || '').trim();
    const dst = String(it?.dst || it?.target || '').trim();
    if (!src || !dst) continue;
    const rawScope = String(it?.scope || '').trim().toLowerCase();
    const bookId = rawScope === 'global' || it?.bookId === GLOBAL_BOOK_ID
      ? GLOBAL_BOOK_ID
      : (defaultBookId || GLOBAL_BOOK_ID);
    out.push({
      id: uid('gl'),
      bookId,
      src,
      dst,
      note: String(it?.note || '').trim(),
      caseSensitive: Boolean(it?.caseSensitive)
    });
  }
  return out;
}

function downloadText(content, fileName, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/* ---- Sheet UI Controller (`#reader-glossary-sheet`) ---- */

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
  const tabBtns = Array.from(sheetEl.querySelectorAll('[data-gl-scope]'));
  const searchInput = document.getElementById('gl-search');
  const formEl = document.getElementById('gl-form');
  const srcInput = document.getElementById('gl-src');
  const dstInput = document.getElementById('gl-dst');
  const noteInput = document.getElementById('gl-note');
  const caseInput = document.getElementById('gl-case');
  const submitBtn = document.getElementById('btn-gl-save');
  const cancelEditBtn = document.getElementById('btn-gl-cancel-edit');
  const listEl = document.getElementById('gl-list');
  const emptyEl = document.getElementById('gl-empty');
  const countBookEl = document.getElementById('gl-count-book');
  const countGlobalEl = document.getElementById('gl-count-global');
  const btnExpJson = document.getElementById('btn-gl-exp-json');
  const btnExpCsv = document.getElementById('btn-gl-exp-csv');
  const btnImport = document.getElementById('btn-gl-import');
  const fileInput = document.getElementById('gl-import-file');

  let activeScope = 'book'; // 'book' | 'global'
  let editingId = null;
  let allItems = [];
  let activeCount = 0;

  function activeBookId() {
    return getActiveBook?.()?.meta?.id || null;
  }

  function effectiveScopeBookId() {
    if (activeScope === 'global') return GLOBAL_BOOK_ID;
    return activeBookId() || GLOBAL_BOOK_ID;
  }

  async function loadAll() {
    const bid = activeBookId();
    try {
      allItems = await listGlossary(bid || GLOBAL_BOOK_ID);
    } catch (_) {
      allItems = [];
    }
    const bookItems = bid ? allItems.filter((it) => it.bookId === bid) : [];
    const globalItems = allItems.filter((it) => it.bookId === GLOBAL_BOOK_ID);
    const effective = resolveEffectiveGlossary(allItems, bid);
    activeCount = effective.length;
    if (countBookEl) countBookEl.textContent = String(bookItems.length);
    if (countGlobalEl) countGlobalEl.textContent = String(globalItems.length);
    renderList();
    onGlossaryChange?.(activeCount);
    return activeCount;
  }

  function renderList() {
    if (!listEl) return;
    const bid = activeBookId();
    const targetBookId = activeScope === 'book' ? bid : GLOBAL_BOOK_ID;
    const q = (searchInput?.value || '').trim().toLowerCase();

    const filtered = allItems
      .filter((it) => targetBookId && it.bookId === targetBookId)
      .filter((it) => {
        if (!q) return true;
        return (
          String(it.src || '').toLowerCase().includes(q) ||
          String(it.dst || '').toLowerCase().includes(q) ||
          String(it.note || '').toLowerCase().includes(q)
        );
      });

    listEl.replaceChildren();
    if (emptyEl) {
      emptyEl.hidden = filtered.length > 0;
      emptyEl.textContent = activeScope === 'book' && !bid
        ? 'Hãy mở một cuốn sách để thêm từ riêng cho sách.'
        : (q ? 'Không tìm thấy mục nào khớp.' : 'Chưa có thuật ngữ nào. Thêm ở ô phía trên hoặc chọn nhanh từ popup #220.');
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

      if (it.note || it.caseSensitive) {
        const meta = document.createElement('div');
        meta.className = 'gl-item-meta';
        meta.textContent = [it.caseSensitive ? 'Phân biệt hoa/thường' : '', it.note || '']
          .filter(Boolean)
          .join(' · ');
        main.append(meta);
      }

      const actions = document.createElement('div');
      actions.className = 'gl-item-actions';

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

      actions.append(editBtn, delBtn);
      li.append(main, actions);
      listEl.append(li);
    }
  }

  function resetForm() {
    editingId = null;
    if (srcInput) srcInput.value = '';
    if (dstInput) dstInput.value = '';
    if (noteInput) noteInput.value = '';
    if (caseInput) caseInput.checked = false;
    if (submitBtn) submitBtn.textContent = 'Thêm thuật ngữ';
    if (cancelEditBtn) cancelEditBtn.hidden = true;
  }

  function startEdit(item) {
    editingId = item.id;
    activeScope = item.bookId === GLOBAL_BOOK_ID ? 'global' : 'book';
    syncTabs();
    if (srcInput) srcInput.value = item.src || '';
    if (dstInput) dstInput.value = item.dst || '';
    if (noteInput) noteInput.value = item.note || '';
    if (caseInput) caseInput.checked = Boolean(item.caseSensitive);
    if (submitBtn) submitBtn.textContent = 'Lưu thay đổi';
    if (cancelEditBtn) cancelEditBtn.hidden = false;
    srcInput?.focus();
    renderList();
  }

  function syncTabs() {
    const hasBook = Boolean(activeBookId());
    if (!hasBook && activeScope === 'book') activeScope = 'global';
    tabBtns.forEach((b) => {
      const s = b.dataset.glScope;
      b.classList.toggle('is-on', s === activeScope);
      if (s === 'book') b.disabled = !hasBook;
    });
    if (submitBtn && !editingId) {
      submitBtn.textContent = activeScope === 'global' ? 'Thêm vào Toàn thư viện' : 'Thêm vào Sách này';
    }
  }

  async function open({ prefillSrc = '', prefillDst = '', scope = null } = {}) {
    if (scope === 'global' || scope === 'book') activeScope = scope;
    else activeScope = activeBookId() ? 'book' : 'global';
    editingId = null;
    if (srcInput) srcInput.value = prefillSrc;
    if (dstInput) dstInput.value = prefillDst;
    if (noteInput) noteInput.value = '';
    if (caseInput) caseInput.checked = false;
    if (cancelEditBtn) cancelEditBtn.hidden = true;
    syncTabs();
    onOpenBackdrop?.();
    sheetEl.classList.add('is-open');
    await loadAll();
    if (prefillSrc && !prefillDst) dstInput?.focus();
    else srcInput?.focus();
  }

  function close() {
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

    await putGlossaryItem({
      id: editingId || dup?.id || uid('gl'),
      bookId,
      src,
      dst,
      note: (noteInput?.value || '').trim(),
      caseSensitive: Boolean(caseInput?.checked),
      createdAt: dup?.createdAt
    });

    resetForm();
    syncTabs();
    await loadAll();
    onToast?.(dup ? `Đã cập nhật "${src}" → "${dst}"` : `Đã lưu "${src}" → "${dst}"`);
  }

  async function handleExport(fmt) {
    const bid = activeBookId();
    const targetBookId = activeScope === 'book' ? bid : GLOBAL_BOOK_ID;
    const subset = allItems.filter((it) => targetBookId && it.bookId === targetBookId);
    if (!subset.length) {
      onToast?.('Không có mục nào trong thẻ hiện tại để xuất');
      return;
    }
    const tag = activeScope === 'global' ? 'global' : 'book';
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

  async function handleImportFile(file) {
    if (!file) return;
    const text = await file.text();
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const targetBookId = effectiveScopeBookId();
    let parsed;
    try {
      parsed = isCsv ? parseGlossaryCsv(text, targetBookId) : parseGlossaryJson(text, targetBookId);
    } catch (err) {
      onToast?.(err?.message || 'Không đọc được tệp glossary');
      return;
    }
    if (!parsed.length) {
      onToast?.('Tệp không có mục glossary hợp lệ');
      return;
    }
    // Merge cleanly by normalized `src` within same `bookId`
    const existingByKey = new Map(
      allItems.map((it) => [`${it.bookId}|${normKey(it.src, false)}`, it])
    );
    const toPut = parsed.map((it) => {
      const k = `${it.bookId}|${normKey(it.src, false)}`;
      const prev = existingByKey.get(k);
      return prev ? { ...it, id: prev.id, createdAt: prev.createdAt } : it;
    });
    const n = await putGlossaryBatch(toPut);
    await loadAll();
    onToast?.(`Đã nhập ${n} thuật ngữ vào glossary`);
  }

  // Event bindings
  closeBtn?.addEventListener('click', close);
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      activeScope = btn.dataset.glScope === 'global' ? 'global' : 'book';
      resetForm();
      syncTabs();
      renderList();
    });
  });
  searchInput?.addEventListener('input', renderList);
  formEl?.addEventListener('submit', handleSave);
  cancelEditBtn?.addEventListener('click', () => { resetForm(); syncTabs(); });
  btnExpJson?.addEventListener('click', () => handleExport('json'));
  btnExpCsv?.addEventListener('click', () => handleExport('csv'));
  btnImport?.addEventListener('click', () => fileInput?.click());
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
