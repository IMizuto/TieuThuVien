/* Tiểu Thư Viện — Bilingual Overlay & Lucian #220 Selection Popup (Step 3B)
 *
 * Features:
 *  - Mode selector: 'off' | 'tap' (selection / double-tap #220) | 'interleave' (chapter bilingual blocks)
 *  - Zero-PII: NEVER auto-calls translation API on book open; only runs on explicit user action.
 *  - Works in both main document (TXT/MD/HTML) and foliate-js chapter iframes (EPUB/MOBI/AZW3/FB2).
 *  - PDF text mode: translates current page extracted text inside the Translate sheet.
 *  - Persistent highlights saved to IndexedDB `bookmarks` store with `kind: 'highlight'`.
 *
 * Adapted from Lucian UX/UI Prompt #220 · MIT License (c) 2026 Seokwoooo
 */

import {
  PROVIDERS,
  getTranslatePrefs,
  saveTranslatePrefs,
  resolveEffectiveTranslatePrefs,
  translateText,
  translateBatch,
  explainTermWithAI,
  hashText,
  chunkItemsForBatch,
  lookupCachedChapterItems,
  formatTranslateErrorMessage,
  formatFallbackNotice
} from './translate.js';
import { countPendingMemory, readTimeline, translationMemory } from './memory-store.js';
import { showMemoryPanel } from './memory-panel.js';
import { formatTranslateSummary } from './translate-profile.js';
import {
  getTranslationsByChapter,
  deleteTranslationsByChapter,
  putTranslation,
  listMemory,
  makeChapterKey,
  makeSegmentKey,
  isTransientTranslationText
} from './db.js';
import { MAX_DICT_LEN, lookupTerm } from './dict.js';

const MODE_KEY = 'ttv.bilingualMode';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const MAX_SELECT_LEN = 1500;
const SKIP_SOURCE_TAGS = new Set(['RT', 'RP', 'SCRIPT', 'STYLE']);

/**
 * Pure source-text extractor: strips Japanese furigana (`<rt>`, `<rp>`), scripts/styles,
 * and injected bilingual UI nodes while leaving `<ruby>` intact in the rendered DOM.
 */
export function extractCleanSourceText(el) {
  if (!el) return '';
  let buf = '';
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      buf += String(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_SOURCE_TAGS.has(tag)) return;
    const cls = node.classList;
    if (cls?.contains?.('ttv-bi-dst') || cls?.contains?.('ttv-bi-edit')) return;
    const children = node.childNodes;
    if (children && children.length) {
      for (let i = 0; i < children.length; i++) walk(children[i]);
    } else if (typeof node.textContent === 'string' && !node.childNodes) {
      buf += node.textContent;
    }
  };
  walk(el);
  return buf.replace(/\s+/g, ' ').trim();
}

/** Reject volatile `blob:` URLs or empty IDs so IndexedDB chapter keys stay permanent. */
export function normalizeStableChapterId(rawId = '') {
  const s = String(rawId ?? '').trim();
  if (!s || /^blob:/i.test(s)) return 'ch0';
  return s.replace(/\s+/g, '_');
}

/** Compute sequential viewport window: active batch + up to `maxLookahead` next batches. */
export function computeViewportWindowBatchIndices(visibleBatchIndex, totalBatches, maxLookahead = 1) {
  const total = Math.max(0, Number(totalBatches) || 0);
  if (total === 0) return [];
  const start = Math.max(0, Math.min(total - 1, Number(visibleBatchIndex) || 0));
  const end = Math.min(total - 1, start + Math.max(0, Number(maxLookahead) || 0));
  const out = [];
  for (let i = start; i <= end; i++) out.push(i);
  return out;
}

function loadMode() {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v === 'off' || v === 'tap' || v === 'interleave' || v === 'parallel') return v;
  } catch (_) {}
  return 'tap';
}

function saveMode(mode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch (_) {}
}

function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  return fallbackCopy(text);
}

function fallbackCopy(text) {
  return new Promise((resolve) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    ta.remove();
    resolve();
  });
}

function providerBadgeLabel(out) {
  if (!out) return '';
  if (out.fromCache) return 'Cache cục bộ';
  if (out.provider === 'free') return out.fallbackUsed ? 'MyMemory' : 'Google GTX';
  const info = PROVIDERS[out.provider];
  return out.model || info?.label || out.provider;
}

function splitPdfParagraphs(text) {
  const cleaned = String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!cleaned) return [];
  // Try paragraph splits first; fall back to grouping sentences (~320 chars)
  const paras = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length > 1) return paras;
  const sents = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [cleaned];
  const groups = [];
  let buf = '';
  for (const s of sents) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (buf && (buf.length + trimmed.length) > 340) {
      groups.push(buf);
      buf = trimmed;
    } else {
      buf = buf ? `${buf} ${trimmed}` : trimmed;
    }
  }
  if (buf) groups.push(buf);
  return groups;
}

/**
 * Safely highlight a plain-text needle inside a root Element/Document using TreeWalker.
 * Only wraps single-text-node matches to keep EPUB DOM intact.
 */
function applyHighlightText(root, needle, hlId = '') {
  const target = String(needle || '').replace(/\s+/g, ' ').trim();
  if (!root || target.length < 3) return false;
  const searchKey = target.slice(0, 120);
  const doc = root.ownerDocument || root;
  const walker = doc.createTreeWalker(root.body || root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      const tag = p.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'MARK' || p.classList?.contains('ttv-bi-dst')) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && node.nodeValue.trim().length > 0
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    }
  });

  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const tn of nodes) {
    const idx = tn.nodeValue.indexOf(searchKey);
    if (idx < 0) continue;
    try {
      const range = doc.createRange();
      range.setStart(tn, idx);
      range.setEnd(tn, Math.min(tn.nodeValue.length, idx + searchKey.length));
      const mark = doc.createElement('mark');
      mark.className = 'ttv-hl';
      if (hlId) mark.dataset.hlId = hlId;
      range.surroundContents(mark);
      return true;
    } catch (_) {
      return false;
    }
  }
  return false;
}

export function createBilingualController({
  getActiveBook,
  getPdfPageText,
  getHighlights,
  onSaveHighlight,
  onOpenGlossary,
  onOpenTranslateProfile,
  getGlossaryCount,
  onGlossaryUpdated,
  onToast,
  onToastAction,
  onTranslateActiveChange
}) {
  // #220 Popup refs
  const tipEl = document.getElementById('u220-tip');
  const tipBtnTr = document.getElementById('u220-btn-tr');
  const tipBtnDict = document.getElementById('u220-btn-dict');
  const tipBtnHl = document.getElementById('u220-btn-hl');
  const tipBtnGl = document.getElementById('u220-btn-gl');
  const tipBtnCp = document.getElementById('u220-btn-cp');

  // Result card refs
  const cardEl = document.getElementById('u220-card');
  const cardBadge = document.getElementById('u220-badge');
  const cardTabTr = document.getElementById('u220-tab-tr');
  const cardTabDict = document.getElementById('u220-tab-dict');
  const cardTrView = document.getElementById('u220-tr-view');
  const cardDictView = document.getElementById('u220-dict-view');
  const cardDictWord = document.getElementById('u220-dict-word');
  const cardDictPhon = document.getElementById('u220-dict-phon');
  const cardDictHv = document.getElementById('u220-dict-hv');
  const cardDictChars = document.getElementById('u220-dict-chars');
  const cardDictEntries = document.getElementById('u220-dict-entries');
  const cardDictNote = document.getElementById('u220-dict-note');
  const cardDictAiBtn = document.getElementById('u220-dict-ai');
  const cardDictAiOut = document.getElementById('u220-dict-ai-out');
  const cardSrc = document.getElementById('u220-src');
  const cardDst = document.getElementById('u220-dst');
  const cardBtnCp = document.getElementById('u220-card-cp');
  const cardBtnHl = document.getElementById('u220-card-hl');
  const cardBtnGl = document.getElementById('u220-card-gl');
  const cardBtnClose = document.getElementById('u220-card-close');

  // Translate sheet refs
  const sheetModeBtns = Array.from(document.querySelectorAll('[data-bi-mode]'));
  const sheetSrcLang = document.getElementById('tr-sheet-src');
  const sheetDstLang = document.getElementById('tr-sheet-dst');
  const sheetBtnRun = document.getElementById('btn-tr-run-chapter');
  const sheetBtnCancel = document.getElementById('btn-tr-cancel');
  const sheetBtnRetranslate = document.getElementById('btn-tr-retranslate');
  const sheetBtnClear = document.getElementById('btn-tr-clear');
  const sheetBtnGlossary = document.getElementById('btn-tr-glossary');
  const sheetBtnMemory = document.getElementById('btn-tr-memory');
  const hudBtnTranslate = document.getElementById('btn-hud-translate');
  const hudTrPendingBadge = document.getElementById('hud-tr-pending-badge');
  const trMemPendingBadge = document.getElementById('tr-memory-pending-badge');
  const sheetBtnProfile = document.getElementById('btn-tr-profile');
  const sheetReConfirm = document.getElementById('tr-retranslate-confirm');
  const sheetReMsg = document.getElementById('tr-retranslate-msg');
  const sheetReKeep = document.getElementById('btn-tr-re-keep');
  const sheetReAll = document.getElementById('btn-tr-re-all');
  const sheetReCancel = document.getElementById('btn-tr-re-cancel');
  const sheetGlossaryCount = document.getElementById('tr-glossary-count');
  const sheetProgressWrap = document.getElementById('tr-sheet-progress');
  const sheetProgressFill = document.getElementById('tr-progress-fill');
  const sheetProgressLabel = document.getElementById('tr-progress-label');
  const sheetProgressCache = document.getElementById('tr-progress-cache');
  const sheetPdfWrap = document.getElementById('tr-pdf-result');
  const sheetProviderNote = document.getElementById('tr-sheet-provider');
  const sheetParallelHint = document.getElementById('tr-parallel-hint');

  const isWideViewport = () => window.matchMedia && window.matchMedia('(min-width: 768px)').matches;

  let mode = loadMode();
  let currentCtx = null; // { root, doc, bookId, chapterId, isIframe, iframe }
  let boundDocs = new WeakSet();
  let activeAbort = null;
  let cardAbort = null;
  let currentSel = null; // { text, range, doc, isIframe, iframe, dst }
  let cpTimer = null;
  let selDebounce = null;
  let runningChapter = false;
  let runningMode = ''; // '' | 'full' | 'viewport'
  let viewportObserver = null;
  let viewportChunks = [];
  let viewportPendingSet = new Set();
  let viewportQueuedSet = new Set();
  let viewportDoneSet = new Set();
  let viewportQueue = [];
  let viewportRunning = false;
  let viewportCtxToken = 0;
  let manualModal = null;
  let cardTab = 'tr'; // 'tr' | 'dict'
  let lastDictResult = null;
  let pendingBadgeToken = 0;

  function setCardTab(tab) {
    cardTab = tab === 'dict' ? 'dict' : 'tr';
    cardTabTr?.classList.toggle('is-on', cardTab === 'tr');
    cardTabDict?.classList.toggle('is-on', cardTab === 'dict');
    cardTabTr?.setAttribute('aria-selected', String(cardTab === 'tr'));
    cardTabDict?.setAttribute('aria-selected', String(cardTab === 'dict'));
    if (cardTrView) cardTrView.hidden = cardTab !== 'tr';
    if (cardDictView) cardDictView.hidden = cardTab !== 'dict';
  }

  const getTranslateCtx = () => {
    const active = getActiveBook?.();
    return {
      bookMeta: active?.meta || null,
      seriesMeta: active?.seriesMeta || null
    };
  };

  const getEffectivePrefs = () => {
    const { bookMeta, seriesMeta } = getTranslateCtx();
    return resolveEffectiveTranslatePrefs({
      globalPrefs: getTranslatePrefs(),
      seriesMeta,
      bookMeta
    });
  };

  const isCurrent = ctx => {
    const active = getActiveBook?.();
    return active?.meta?.id === ctx.bookId && (active.mode === 'pdf'
      ? ctx.chapterId === `pdf:p${active.pageNum || 1}`
      : currentCtx?.chapterId === ctx.chapterId && currentCtx?.root === ctx.root);
  };

  async function timelineFor(ctx, blocks) {
    if (!ctx || !isCurrent(ctx)) throw new DOMException('Đã đổi chương', 'AbortError');
    const signature = hashText(blocks.map(b => b.srcHash || hashText(b.text)).join('|'));
    const memory = await readTimeline(getActiveBook().meta, getEffectivePrefs().targetLang,
      ctx.chapterId, signature, blocks.length, ctx.webOrder);
    if (!isCurrent(ctx)) throw new DOMException('Đã đổi chương', 'AbortError');
    return memory;
  }

  function applyPendingBadge(pending) {
    const n = Number(pending?.chapter || 0);
    const label = n > 99 ? '99+' : String(n);
    if (hudTrPendingBadge) {
      hudTrPendingBadge.hidden = n <= 0;
      hudTrPendingBadge.textContent = n > 0 ? label : '';
    }
    if (trMemPendingBadge) {
      trMemPendingBadge.hidden = n <= 0;
      trMemPendingBadge.textContent = n > 0 ? label : '';
    }
    if (hudBtnTranslate) {
      hudBtnTranslate.setAttribute('aria-label', n > 0 ? `Dịch (${n} đề xuất chờ duyệt)` : 'Dịch');
    }
    if (sheetBtnMemory) {
      sheetBtnMemory.setAttribute('aria-label', n > 0 ? `Bộ nhớ truyện (${n} đề xuất chờ duyệt)` : 'Bộ nhớ truyện');
    }
  }

  function getActiveChapterRef() {
    const active = getActiveBook?.();
    if (!active?.meta?.id) return null;
    if (active.mode === 'pdf') {
      return { bookId: active.meta.id, chapterId: normalizeStableChapterId(`pdf:p${active.pageNum || 1}`) };
    }
    if (!currentCtx?.bookId) return null;
    return { bookId: currentCtx.bookId, chapterId: currentCtx.chapterId };
  }

  async function refreshPendingBadge() {
    const tok = ++pendingBadgeToken;
    const ref = getActiveChapterRef();
    if (!ref) {
      applyPendingBadge(null);
      return;
    }
    const targetLang = getEffectivePrefs().targetLang;
    const rows = await listMemory(ref.bookId, targetLang).catch(() => []);
    if (tok !== pendingBadgeToken) return;
    applyPendingBadge(countPendingMemory(rows, ref.chapterId));
  }

  function notifyPendingAdded(count, prefix = '') {
    if (!(count > 0)) return false;
    const suffix = `AI đề xuất ${count} thay đổi xưng hô chờ duyệt`;
    const msg = prefix ? `${prefix} · ${suffix}` : suffix;
    if (typeof onToastAction === 'function') {
      onToastAction(msg, 'Xem & duyệt', () => openMemory(null, { focusPending: true }), 6500);
    } else {
      onToast?.(msg);
    }
    return true;
  }

  async function memoryOptions(ctx, blocks, signal, onSuggestionSaved) {
    const memory = await timelineFor(ctx, blocks);
    if (signal.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
    return translationMemory(memory, {
      signal,
      isCurrent: () => isCurrent(ctx),
      warn: onToast,
      onSuggestionSaved
    });
  }

  async function openMemory(selection = null, { focusPending = false } = {}) {
    try {
      const active = getActiveBook?.();
      const pdf = active?.mode === 'pdf';
      const ctx = pdf ? { bookId: active.meta.id, chapterId: `pdf:p${active.pageNum || 1}` } : currentCtx;
      if (!ctx) return onToast?.('Mở một chương để xem bộ nhớ.');
      const blocks = pdf
        ? splitPdfParagraphs(await getPdfPageText?.() || '').map(text => ({ text }))
        : collectReadableBlocks(ctx.root);
      if (!blocks.length) return onToast?.('Chưa có văn bản để gắn mốc.');
      const load = () => timelineFor(ctx, blocks);
      const memory = await load();
      if (memory.order === null) return onToast?.('Chưa xác định được thứ tự chương.');
      applyPendingBadge(memory.pending);
      const selected = selection ? blocks.findIndex(b => b.el?.contains(selection.range.startContainer)) : -1;
      const firstVisible = pdf ? 0 : blocks.findIndex(b => b.el.getBoundingClientRect().bottom > 0);
      showMemoryPanel({
        memory,
        load,
        blocks,
        unplaced: getEffectivePrefs().storySummary,
        selected,
        visible: Math.max(0, firstVisible),
        isCurrent: () => isCurrent(ctx),
        focusPending,
        onChanged: (nextMem) => applyPendingBadge(nextMem?.pending)
      });
    } catch (error) {
      if (error.name !== 'AbortError') onToast?.(error.message);
    }
  }

  function syncSheetUI() {
    const eff = getEffectivePrefs();
    sheetModeBtns.forEach((b) => b.classList.toggle('is-on', b.dataset.biMode === mode));
    if (sheetSrcLang) sheetSrcLang.value = eff.sourceLang;
    if (sheetDstLang) sheetDstLang.value = eff.targetLang;
    if (sheetProviderNote) {
      sheetProviderNote.textContent = `Nguồn: ${formatTranslateSummary(eff)}`;
    }
    const active = getActiveBook?.();
    if (sheetBtnRun) {
      sheetBtnRun.textContent = active?.mode === 'pdf'
        ? 'Dịch trang PDF này'
        : 'Dịch cả chương';
      sheetBtnRun.disabled = (runningChapter && runningMode === 'full') || !active;
    }
    if (sheetBtnRetranslate) {
      sheetBtnRetranslate.disabled = (runningChapter && runningMode === 'full') || !active;
    }
    if (sheetBtnCancel) sheetBtnCancel.hidden = !runningChapter;
    if (sheetParallelHint) {
      sheetParallelHint.hidden = mode !== 'parallel';
      if (mode === 'parallel') {
        sheetParallelHint.textContent = !isWideViewport()
          ? 'Màn nhỏ (<768px) tự động gập về dạng xen kẽ.'
          : (active?.prefs?.flow === 'paginated'
            ? 'Mẹo: chuyển sang Cuộn dọc để xem 2 cột song song rộng rãi hơn.'
            : 'Đang đọc song song 2 cột (cuộn đồng bộ theo từng đoạn).');
      }
    }
    if (sheetGlossaryCount && typeof getGlossaryCount === 'function') {
      sheetGlossaryCount.textContent = String(getGlossaryCount() || 0);
    }
    const isBiActive = mode === 'interleave' || mode === 'parallel' || runningChapter;
    document.body.classList.toggle('is-bi-parallel', mode === 'parallel');
    if (onTranslateActiveChange) onTranslateActiveChange(isBiActive, mode === 'parallel');
  }

  function hideTip() {
    tipEl?.classList.remove('is-on', 'is-below');
  }

  function hideCard() {
    cardAbort?.abort();
    cardAbort = null;
    cardEl?.classList.remove('is-on');
  }

  function hideAllPopups() {
    hideTip();
    hideCard();
    currentSel = null;
  }

  function getSelectionViewportRect(range, isIframe, iframe) {
    const r = range.getBoundingClientRect();
    let offsetX = 0;
    let offsetY = 0;
    if (isIframe && iframe) {
      const ir = iframe.getBoundingClientRect();
      offsetX = ir.left;
      offsetY = ir.top;
    }
    return {
      left: r.left + offsetX,
      right: r.right + offsetX,
      top: r.top + offsetY,
      bottom: r.bottom + offsetY,
      width: r.width,
      height: r.height
    };
  }

  function positionTip(rect) {
    if (!tipEl) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const midX = rect.left + rect.width / 2;
    const halfW = Math.max(122, Math.min(vw / 2 - 8, (tipEl.offsetWidth || 296) / 2));
    const clampedX = Math.max(halfW, Math.min(vw - halfW, midX));
    const placeBelow = rect.top < 72 || rect.top > vh;
    const anchorY = placeBelow
      ? Math.max(18, Math.min(vh - 70, rect.bottom))
      : Math.max(54, Math.min(vh - 50, rect.top));
    tipEl.style.left = `${clampedX}px`;
    tipEl.style.top = `${anchorY}px`;
    tipEl.classList.toggle('is-below', placeBelow);
    tipEl.classList.add('is-on');
  }

  function inspectSelection(targetDoc, ctx) {
    if (mode === 'off') return;
    const sel = targetDoc.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      hideTip();
      return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 2 || text.length > MAX_SELECT_LEN) {
      hideTip();
      return;
    }
    // Ignore selection inside our own injected translation blocks or HUD controls
    const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (anchorEl?.closest?.('.ttv-bi-dst, .u220-tip, .u220-card, .reader-hud-top, .reader-hud-bottom, .u336-sheet, .u275-drawer')) {
      return;
    }
    const range = sel.getRangeAt(0).cloneRange();
    const rect = getSelectionViewportRect(range, ctx.isIframe, ctx.iframe);
    if (rect.width === 0 && rect.height === 0) return;

    currentSel = {
      text,
      range,
      doc: targetDoc,
      isIframe: ctx.isIframe,
      iframe: ctx.iframe,
      dst: ''
    };
    if (tipBtnDict) tipBtnDict.hidden = text.length > MAX_DICT_LEN;
    positionTip(rect);
  }

  async function translateSelection() {
    if (!currentSel?.text) return;
    const selSnap = { ...currentSel };
    hideTip();
    cardAbort?.abort();
    cardAbort = new AbortController();

    setCardTab('tr');
    if (cardEl) cardEl.classList.add('is-on');
    if (cardSrc) cardSrc.textContent = selSnap.text;
    if (cardDst) {
      cardDst.classList.remove('is-err');
      cardDst.classList.add('is-loading');
      cardDst.textContent = 'Đang dịch…';
    }
    if (cardBadge) {
      cardBadge.classList.remove('is-err');
      cardBadge.textContent = 'Đang dịch';
    }

    const active = getActiveBook?.();
    try {
      const blocks = collectReadableBlocks(currentCtx?.root);
      const at = blocks.findIndex(b => b.el.contains(selSnap.range.startContainer));
      const signal = cardAbort.signal;
      const memory = await timelineFor(currentCtx, blocks);
      const out = await translateText(selSnap.text, {
        memory, blockIndex: at < 0 ? null : at, skipCache: true,
        bookId: active?.meta?.id || '_global',
        bookMeta: active?.meta || null,
        seriesMeta: active?.seriesMeta || null,
        signal
      });
      if (currentSel) currentSel.dst = out.dst;
      selSnap.dst = out.dst;
      if (cardDst) {
        cardDst.classList.remove('is-loading', 'is-err');
        cardDst.textContent = out.dst;
      }
      if (cardBadge) {
        cardBadge.classList.remove('is-err');
        cardBadge.textContent = providerBadgeLabel(out);
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (cardDst) {
        cardDst.classList.remove('is-loading');
        cardDst.classList.add('is-err');
        cardDst.textContent = formatTranslateErrorMessage(err);
      }
      if (cardBadge) {
        cardBadge.classList.add('is-err');
        cardBadge.textContent = 'Lỗi';
      }
    }
  }

  async function highlightSelection() {
    if (!currentSel?.text) return;
    const selSnap = currentSel;
    let wrapped = false;
    try {
      const doc = selSnap.doc;
      const mark = doc.createElement('mark');
      mark.className = 'ttv-hl';
      selSnap.range.surroundContents(mark);
      wrapped = true;
    } catch (_) {
      // Cross-element selection fallback: try TreeWalker single-node match
      const root = currentCtx?.root || selSnap.doc;
      wrapped = applyHighlightText(root, selSnap.text);
    }

    // Clear visual text selection
    try { selSnap.doc.getSelection?.()?.removeAllRanges(); } catch (_) {}
    hideTip();

    if (onSaveHighlight) {
      await onSaveHighlight({
        text: selSnap.text,
        note: selSnap.dst || ''
      });
    } else if (onToast) {
      onToast(wrapped ? 'Đã tô sáng đoạn văn' : 'Đã lưu ghi chú tô sáng');
    }
  }

  async function copySelection(preferTranslation = false) {
    const text = preferTranslation
      ? (currentSel?.dst || currentSel?.text || '')
      : (currentSel?.text || '');
    if (!text) return;
    await copyToClipboard(text);
    if (!preferTranslation && tipBtnCp) {
      tipBtnCp.classList.add('is-ok');
      clearTimeout(cpTimer);
      cpTimer = setTimeout(() => tipBtnCp.classList.remove('is-ok'), 1400);
    }
    if (onToast) onToast(preferTranslation && currentSel?.dst ? 'Đã sao chép bản dịch' : 'Đã sao chép đoạn gốc');
  }

  /* ---- Interleaved / parallel chapter translation + hydration + manual edit ---- */

  function collectReadableBlocks(root) {
    if (!root) return [];
    const scope = root.body || root;
    const candidates = Array.from(scope.querySelectorAll(BLOCK_SELECTOR));
    const blocks = [];
    let idx = 0;
    for (const el of candidates) {
      if (el.classList.contains('ttv-bi-dst') || el.closest('.ttv-bi-dst')) continue;
      if (el.tagName === 'LI' && el.querySelector('p')) continue;
      if (el.tagName === 'BLOCKQUOTE' && el.querySelector('p')) continue;
      const text = extractCleanSourceText(el);
      if (text.length < 2) continue;
      el.dataset.ttvIdx = String(idx);
      blocks.push({ id: String(idx), el, text, srcHash: hashText(text) });
      idx++;
    }
    return blocks;
  }

  function unwrapParallelRows(root) {
    if (!root) return;
    const scope = root.body || root;
    scope.querySelectorAll('.ttv-bi-row').forEach((row) => {
      while (row.firstChild) row.before(row.firstChild);
      row.remove();
    });
    scope.classList?.remove('ttv-bi-parallel');
    if (root.documentElement) root.documentElement.classList.remove('ttv-bi-parallel');
  }

  function applyParallelLayout(root, enabled) {
    if (!root) return;
    const doc = root.ownerDocument || root;
    const scope = root.body || root;
    if (!enabled) {
      unwrapParallelRows(root);
      return;
    }
    scope.classList?.add('ttv-bi-parallel');
    if (root.documentElement) root.documentElement.classList.add('ttv-bi-parallel');
    const dstNodes = Array.from(scope.querySelectorAll('.ttv-bi-dst'));
    for (const dst of dstNodes) {
      if (dst.parentElement?.classList?.contains('ttv-bi-row')) continue;
      const src = dst.previousElementSibling;
      if (!src || src.classList.contains('ttv-bi-dst') || src.classList.contains('ttv-bi-row')) continue;
      const row = doc.createElement('div');
      row.className = 'ttv-bi-row';
      if (dst.dataset.ttvFor) row.dataset.ttvRow = dst.dataset.ttvFor;
      src.before(row);
      row.append(src, dst);
    }
  }

  function clearInjectedTranslations(root) {
    if (!root) return;
    unwrapParallelRows(root);
    const scope = root.body || root;
    scope.querySelectorAll('.ttv-bi-dst').forEach((n) => n.remove());
  }

  function ensureManualModal() {
    if (manualModal) return manualModal;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'ttv-manual-modal';
    backdrop.hidden = true;
    backdrop.innerHTML =
      '<div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="ttv-manual-title">' +
        '<h3 id="ttv-manual-title">Chỉnh sửa bản dịch</h3>' +
        '<p class="ttv-manual-src" id="ttv-manual-src"></p>' +
        '<textarea class="modal-field ttv-manual-textarea" id="ttv-manual-input" placeholder="Nhập bản dịch tiếng Việt..."></textarea>' +
        '<div class="ttv-manual-actions">' +
          '<button type="button" class="btn-mini" id="ttv-manual-retranslate">Dịch lại đoạn này</button>' +
          '<button type="button" class="btn-mini" id="ttv-manual-cancel">Hủy</button>' +
          '<button type="button" class="btn-primary btn-primary--sm" id="ttv-manual-save">Lưu sửa tay</button>' +
        '</div>' +
      '</div>';
    document.body.append(backdrop);

    const srcEl = backdrop.querySelector('#ttv-manual-src');
    const inputEl = backdrop.querySelector('#ttv-manual-input');
    const btnRetr = backdrop.querySelector('#ttv-manual-retranslate');
    const btnCancel = backdrop.querySelector('#ttv-manual-cancel');
    const btnSave = backdrop.querySelector('#ttv-manual-save');
    let state = null;

    const close = () => {
      backdrop.hidden = true;
      state = null;
    };

    btnCancel.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

    btnSave.addEventListener('click', async () => {
      if (!state) return;
      const text = (inputEl.value || '').trim();
      if (!text || isTransientTranslationText(text)) {
        if (onToast) onToast('Bản dịch không được để trống hoặc chứa chữ trạng thái tạm');
        return;
      }
      const { blk, dstEl, ctx } = state;
      const prefs = getEffectivePrefs();
      const now = Date.now();
      const rec = {
        key: makeSegmentKey(ctx.bookId, ctx.chapterId, blk.id),
        bookId: ctx.bookId,
        chapterId: ctx.chapterId,
        chapterKey: makeChapterKey(ctx.bookId, ctx.chapterId),
        id: String(blk.id),
        srcHash: blk.srcHash || hashText(blk.text),
        provider: 'manual',
        model: 'manual',
        sourceLang: prefs.sourceLang,
        targetLang: prefs.targetLang,
        dst: text,
        manual: true,
        fallbackUsed: false,
        createdAt: now,
        updatedAt: now
      };
      await putTranslation(rec).catch(() => {});
      renderDstContent(dstEl, text, { fromCache: true, manual: true, blk, ctx });
      if (onToast) onToast('Đã lưu bản dịch sửa tay');
      close();
    });

    btnRetr.addEventListener('click', async () => {
      if (!state) return;
      const { blk, dstEl, ctx } = state;
      btnRetr.disabled = true;
      btnSave.disabled = true;
      try {
        const { bookMeta, seriesMeta } = getTranslateCtx();
        const out = await translateText(blk.text, {
          bookId: ctx.bookId,
          chapterId: ctx.chapterId,
          id: blk.id,
          memory: await timelineFor(ctx, collectReadableBlocks(ctx.root)),
          bookMeta,
          seriesMeta,
          skipCache: true,
          manual: false
        });
        inputEl.value = out.dst;
        renderDstContent(dstEl, out.dst, { fromCache: false, manual: false, blk, ctx });
        if (onToast) onToast('Đã dịch lại đoạn này');
      } catch (err) {
        if (onToast) onToast(`Lỗi dịch lại: ${formatTranslateErrorMessage(err)}`, 4500);
      } finally {
        btnRetr.disabled = false;
        btnSave.disabled = false;
      }
    });

    manualModal = {
      open: (nextState) => {
        state = nextState;
        srcEl.textContent = nextState.blk.text;
        const curText = nextState.dstEl.querySelector('.ttv-bi-text')?.textContent || nextState.dstEl.textContent || '';
        inputEl.value = nextState.dstEl.classList.contains('is-loading') || nextState.dstEl.classList.contains('is-err') ? '' : curText;
        backdrop.hidden = false;
        setTimeout(() => inputEl.focus(), 20);
      },
      close
    };
    return manualModal;
  }

  function openManualEditModal(payload) {
    ensureManualModal().open(payload);
  }

  function bindDstEditInteractions(dstEl, blk, ctx) {
    if (dstEl.dataset.ttvEditBound === '1') return;
    dstEl.dataset.ttvEditBound = '1';
    let holdTimer = null;
    let startX = 0;
    let startY = 0;

    const clearHold = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    dstEl.addEventListener('pointerdown', (e) => {
      if (e.target?.closest?.('.ttv-bi-edit')) return;
      if (dstEl.classList.contains('is-loading') || dstEl.classList.contains('is-err')) return;
      startX = e.clientX;
      startY = e.clientY;
      clearHold();
      holdTimer = setTimeout(() => {
        holdTimer = null;
        const sel = (dstEl.ownerDocument || document).getSelection?.();
        if (sel && sel.toString().trim().length > 0) return;
        openManualEditModal({ blk, dstEl, ctx });
      }, 450);
    }, { passive: true });
    dstEl.addEventListener('pointermove', (e) => {
      if (holdTimer && Math.hypot(e.clientX - startX, e.clientY - startY) > 8) clearHold();
    }, { passive: true });
    dstEl.addEventListener('pointerup', clearHold, { passive: true });
    dstEl.addEventListener('pointercancel', clearHold, { passive: true });
    dstEl.addEventListener('pointerleave', clearHold, { passive: true });
  }

  function renderDstContent(dstEl, text, { fromCache = false, manual = false, blk = null, ctx = null } = {}) {
    const doc = dstEl.ownerDocument || document;
    dstEl.onclick = null;
    dstEl.classList.remove('is-loading', 'is-err');
    dstEl.classList.toggle('is-cache', Boolean(fromCache));
    dstEl.classList.toggle('is-manual', Boolean(manual));
    dstEl.dataset.ttvManual = manual ? '1' : '0';

    let textSpan = dstEl.querySelector('.ttv-bi-text');
    let editBtn = dstEl.querySelector('.ttv-bi-edit');
    if (!textSpan || !editBtn) {
      dstEl.replaceChildren();
      textSpan = doc.createElement('span');
      textSpan.className = 'ttv-bi-text';
      editBtn = doc.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'ttv-bi-edit';
      editBtn.textContent = '✎';
      editBtn.title = 'Sửa bản dịch đoạn này';
      editBtn.setAttribute('aria-label', 'Sửa bản dịch đoạn này');
      dstEl.append(textSpan, editBtn);
    }
    textSpan.textContent = text;

    if (blk && ctx) {
      editBtn.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        openManualEditModal({ blk, dstEl, ctx });
      };
      bindDstEditInteractions(dstEl, blk, ctx);
    }
  }

  function ensureDstNode(el, id, doc, useParallel = false) {
    const parentRow = el.parentElement?.classList?.contains('ttv-bi-row') ? el.parentElement : null;
    const existing = el.nextElementSibling;
    if (existing?.classList?.contains('ttv-bi-dst') && existing.dataset.ttvFor === id) {
      if (useParallel && !parentRow) {
        const row = doc.createElement('div');
        row.className = 'ttv-bi-row';
        row.dataset.ttvRow = id;
        el.before(row);
        row.append(el, existing);
      }
      return existing;
    }
    const div = doc.createElement('div');
    div.className = 'ttv-bi-dst is-loading';
    div.dataset.ttvFor = id;
    div.textContent = 'Đang dịch…';
    if (useParallel) {
      if (parentRow) {
        el.insertAdjacentElement('afterend', div);
      } else {
        const row = doc.createElement('div');
        row.className = 'ttv-bi-row';
        row.dataset.ttvRow = id;
        el.before(row);
        row.append(el, div);
      }
    } else {
      el.insertAdjacentElement('afterend', div);
    }
    return div;
  }

  function setProgressUI(done, total, cacheHits = 0) {
    if (!sheetProgressWrap) return;
    sheetProgressWrap.hidden = false;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    if (sheetProgressFill) sheetProgressFill.style.width = `${pct}%`;
    if (sheetProgressLabel) sheetProgressLabel.textContent = `${done} / ${total} đoạn (${pct}%)`;
    if (sheetProgressCache) sheetProgressCache.textContent = cacheHits > 0 ? `${cacheHits} từ cache` : '';
  }

  function disconnectViewportObserver() {
    if (viewportObserver) {
      viewportObserver.disconnect();
      viewportObserver = null;
    }
  }

  function abortChapter() {
    viewportCtxToken++;
    disconnectViewportObserver();
    viewportQueue = [];
    viewportPendingSet.clear();
    viewportQueuedSet.clear();
    viewportRunning = false;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    runningChapter = false;
    runningMode = '';
    if (sheetReConfirm) sheetReConfirm.hidden = true;
    syncSheetUI();
  }

  function attachRetryOnError(dstEl, blk, ctx, msg) {
    dstEl.classList.remove('is-loading');
    dstEl.classList.add('is-err');
    dstEl.textContent = `Lỗi dịch — chạm để thử lại (${msg})`;
    dstEl.onclick = async () => {
      dstEl.classList.remove('is-err');
      dstEl.classList.add('is-loading');
      dstEl.textContent = 'Đang thử lại…';
      try {
        const { bookMeta, seriesMeta } = getTranslateCtx();
        const out = await translateText(blk.text, {
          bookId: ctx.bookId,
          chapterId: ctx.chapterId,
          id: blk.id,
          memory: await timelineFor(ctx, collectReadableBlocks(ctx.root)),
          bookMeta,
          seriesMeta
        });
        renderDstContent(dstEl, out.dst, { fromCache: out.fromCache, manual: out.manual, blk, ctx });
      } catch (e2) {
        attachRetryOnError(dstEl, blk, ctx, e2?.message || String(e2));
      }
    };
  }

  /**
   * Hydrate cached translations from IndexedDB immediately (ZERO API calls).
   * Returns `{ blocks, hits, missing }`.
   */
  async function hydrateCachedChapter(ctx) {
    if (!ctx?.root || !ctx.bookId) return { blocks: [], hits: new Map(), missing: [] };
    const blocks = collectReadableBlocks(ctx.root);
    if (!blocks.length) return { blocks, hits: new Map(), missing: [] };
    const prefs = getEffectivePrefs();
    const recs = await getTranslationsByChapter(ctx.bookId, ctx.chapterId).catch(() => []);
    const { hits, missing } = lookupCachedChapterItems(blocks, recs, {
      bookId: ctx.bookId,
      chapterId: ctx.chapterId,
      targetLang: prefs.targetLang
    });
    const useParallel = mode === 'parallel';
    if (hits.size > 0) {
      hits.forEach((rec, id) => {
        const blk = blocks.find((b) => b.id === id);
        if (!blk) return;
        const dstEl = ensureDstNode(blk.el, blk.id, ctx.doc, useParallel);
        renderDstContent(dstEl, rec.dst, { fromCache: true, manual: Boolean(rec.manual), blk, ctx });
      });
      applyParallelLayout(ctx.root, useParallel);
    }
    if (hits.size > 0) setProgressUI(hits.size, blocks.length, hits.size);
    return { blocks, hits, missing };
  }

  async function runViewportQueue(ctx, token, totalBlocks, initialCacheHits) {
    if (viewportRunning) return;
    viewportRunning = true;
    runningChapter = true;
    runningMode = 'viewport';
    activeAbort = new AbortController();
    syncSheetUI();

    const useParallel = mode === 'parallel';
    let doneCount = initialCacheHits;
    let pendingAdded = 0;
    let abortedOrFailed = false;

    try {
      while (viewportQueue.length > 0) {
        if (token !== viewportCtxToken || !activeAbort || activeAbort.signal.aborted) {
          abortedOrFailed = true;
          break;
        }
        const bIdx = viewportQueue.shift();
        if (viewportDoneSet.has(bIdx)) continue;
        const chunk = viewportChunks[bIdx];
        if (!chunk || !chunk.length) continue;

        const mapById = new Map();
        for (const blk of chunk) {
          const dstEl = ensureDstNode(blk.el, blk.id, ctx.doc, useParallel);
          if (!dstEl.classList.contains('is-loading') && !dstEl.classList.contains('is-err') && dstEl.querySelector('.ttv-bi-text')?.textContent) {
            continue;
          }
          dstEl.classList.remove('is-err');
          dstEl.classList.add('is-loading');
          dstEl.textContent = 'Đang dịch…';
          mapById.set(blk.id, { blk, dstEl });
        }

        if (!mapById.size) {
          viewportDoneSet.add(bIdx);
          continue;
        }

        try {
          const { bookMeta, seriesMeta } = getTranslateCtx();
          await translateBatch(
            Array.from(mapById.values()).map(({ blk }) => ({ id: blk.id, text: blk.text, srcHash: blk.srcHash })),
            {
              bookId: ctx.bookId,
              chapterId: ctx.chapterId,
              bookMeta,
              seriesMeta,
              signal: activeAbort.signal,
              ...await memoryOptions(ctx, ctx.blocks, activeAbort.signal, () => {
                pendingAdded += 1;
                if (token === viewportCtxToken) refreshPendingBadge();
              }),
              onItemDone: (item, dst, fromCache, meta) => {
                if (token !== viewportCtxToken) return;
                const entry = mapById.get(String(item.id));
                if (!entry) return;
                renderDstContent(entry.dstEl, dst, { fromCache, manual: Boolean(meta?.manual), blk: entry.blk, ctx });
                if (!fromCache) doneCount++;
                setProgressUI(Math.min(doneCount, totalBlocks), totalBlocks, initialCacheHits);
              },
              onNewTerms: (merged) => {
                if (merged?.stats?.added > 0 || merged?.stats?.mergedAlias > 0) {
                  onGlossaryUpdated?.(merged);
                }
                if (merged?.stats?.added && onToast) {
                  onToast(`Đã tự học ${merged.stats.added} tên riêng mới`);
                }
              },
              onModelFallback: (info) => {
                if (onToast) onToast(formatFallbackNotice(info), 4000);
              }
            }
          );
          viewportDoneSet.add(bIdx);
        } catch (err) {
          if (err?.name === 'AbortError' || token !== viewportCtxToken) {
            abortedOrFailed = true;
            mapById.forEach(({ dstEl }) => {
              if (dstEl.classList.contains('is-loading')) {
                const row = dstEl.parentElement?.classList?.contains('ttv-bi-row') ? dstEl.parentElement : null;
                dstEl.remove();
                if (row) {
                  while (row.firstChild) row.before(row.firstChild);
                  row.remove();
                }
              }
            });
            break;
          }
          const msg = formatTranslateErrorMessage(err);
          mapById.forEach(({ blk, dstEl }) => {
            if (dstEl.classList.contains('is-loading')) attachRetryOnError(dstEl, blk, ctx, msg);
          });
          if (onToast) onToast(`Lỗi dịch vùng đang xem: ${msg}`, 5200);
          abortedOrFailed = true;
          break;
        }
      }
    } finally {
      if (token === viewportCtxToken) {
        viewportRunning = false;
        runningChapter = false;
        runningMode = '';
        activeAbort = null;
        syncSheetUI();
        refreshPendingBadge();
        if (!abortedOrFailed) notifyPendingAdded(pendingAdded);
      }
    }
  }

  function enqueueViewportBatch(visibleIdx, ctx, token, totalBlocks, initialCacheHits) {
    if (token !== viewportCtxToken) return;
    const indices = computeViewportWindowBatchIndices(visibleIdx, viewportChunks.length, 1);
    let added = false;
    for (const idx of indices) {
      if (viewportDoneSet.has(idx) || viewportQueuedSet.has(idx)) continue;
      viewportQueuedSet.add(idx);
      viewportQueue.push(idx);
      added = true;
    }
    if (added && !viewportRunning) {
      runViewportQueue(ctx, token, totalBlocks, initialCacheHits);
    }
  }

  async function hydrateAndArmViewport() {
    if (!currentCtx?.root || !currentCtx.bookId) return;
    const active = getActiveBook?.();
    if (active?.mode === 'pdf') return;

    abortChapter();
    const ctx = { ...currentCtx };
    const token = viewportCtxToken;
    const { blocks, hits, missing } = await hydrateCachedChapter(ctx);
    if (token !== viewportCtxToken) return;
    if (hits.size > 0 && typeof ctx.onHydrated === 'function') {
      requestAnimationFrame(() => {
        if (token === viewportCtxToken) ctx.onHydrated(hits.size);
      });
    }
    if (!blocks.length || !missing.length) return;

    ctx.blocks = blocks;
    viewportChunks = chunkItemsForBatch(missing);
    viewportDoneSet = new Set();
    viewportQueuedSet = new Set();
    viewportQueue = [];
    viewportPendingSet = new Set(missing.map((m) => m.id));

    // Trigger batch 0 + lookahead batch 1 immediately for the top of chapter
    enqueueViewportBatch(0, ctx, token, blocks.length, hits.size);

    if (typeof IntersectionObserver !== 'function') return;
    const batchOfEl = new WeakMap();
    viewportChunks.forEach((chunk, idx) => {
      chunk.forEach((blk) => { if (blk.el) batchOfEl.set(blk.el, idx); });
    });

    const obsRoot = ctx.isIframe ? null : ctx.root;
    viewportObserver = new IntersectionObserver((entries) => {
      if (token !== viewportCtxToken) return;
      for (const ent of entries) {
        if (!ent.isIntersecting) continue;
        const bIdx = batchOfEl.get(ent.target);
        if (typeof bIdx === 'number') {
          enqueueViewportBatch(bIdx, ctx, token, blocks.length, hits.size);
        }
      }
    }, { root: obsRoot, rootMargin: '240px 0px' });

    viewportChunks.forEach((chunk) => {
      if (chunk[0]?.el) viewportObserver.observe(chunk[0].el);
      if (chunk.length > 1 && chunk[chunk.length - 1]?.el) viewportObserver.observe(chunk[chunk.length - 1].el);
    });
  }

  async function translateCurrentPdfPage({ skipCache = false } = {}) {
    const active = getActiveBook?.();
    if (!active || active.mode !== 'pdf') return;
    const page = active.pageNum;
    const raw = await getPdfPageText?.();
    if (getActiveBook?.() !== active || active.pageNum !== page) return;
    if (!raw || raw.trim().length < 5) {
      if (onToast) onToast('Trang PDF này chưa có văn bản (PDF scan sẽ dùng OCR ở Bước 5)');
      return;
    }
    const groups = splitPdfParagraphs(raw);
    if (!groups.length) return;

    const pdfChapId = normalizeStableChapterId(`pdf:p${active.pageNum || 1}`);
    abortChapter();
    const run = new AbortController();
    activeAbort = run;
    runningChapter = true;
    runningMode = 'full';
    syncSheetUI();
    if (sheetPdfWrap) {
      sheetPdfWrap.hidden = false;
      sheetPdfWrap.replaceChildren();
    }

    const pairEls = groups.map((src, i) => {
      const box = document.createElement('div');
      box.className = 'tr-pdf-pair';
      const pSrc = document.createElement('p');
      pSrc.className = 'tr-pdf-src';
      pSrc.textContent = src;
      const pDst = document.createElement('p');
      pDst.className = 'tr-pdf-dst';
      pDst.textContent = 'Đang dịch…';
      box.append(pSrc, pDst);
      sheetPdfWrap?.append(box);
      return { id: String(i), text: src, dstEl: pDst };
    });

    setProgressUI(0, pairEls.length, 0);
    let pendingAdded = 0;
    try {
      await translateBatch(
        pairEls.map((p) => ({ id: p.id, text: p.text })),
        {
          bookId: active.meta.id,
          chapterId: pdfChapId,
          bookMeta: active.meta,
          seriesMeta: active.seriesMeta || null,
          skipCache,
          signal: run.signal,
          ...await memoryOptions({ bookId: active.meta.id, chapterId: pdfChapId }, pairEls, run.signal, () => {
            pendingAdded += 1;
          }),
          onItemDone: (item, dst) => {
            const target = pairEls[Number(item.id)];
            if (target) target.dstEl.textContent = dst;
          },
          onProgress: (done, total, hits) => setProgressUI(done, total, hits),
          onModelFallback: (info) => {
            if (onToast) onToast(formatFallbackNotice(info), 4000);
          }
        }
      );
      if (!notifyPendingAdded(pendingAdded, `Đã dịch xong trang ${active.pageNum}`) && onToast) {
        onToast(`Đã dịch xong trang ${active.pageNum}`);
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && onToast) {
        onToast(`Lỗi dịch PDF: ${formatTranslateErrorMessage(err)}`, 5200);
      }
    } finally {
      if (run === activeAbort) {
        runningChapter = false;
        runningMode = '';
        activeAbort = null;
        syncSheetUI();
        refreshPendingBadge();
      }
    }
  }

  async function translateCurrentChapter() {
    const active = getActiveBook?.();
    if (!active) {
      if (onToast) onToast('Mở một cuốn sách trước khi dịch');
      return;
    }
    if (active.mode === 'pdf') {
      await translateCurrentPdfPage();
      return;
    }
    if (!currentCtx?.root) {
      if (onToast) onToast('Đang tải nội dung chương, thử lại sau giây lát');
      return;
    }

    const useParallel = mode === 'parallel';
    if (!useParallel) {
      mode = 'interleave';
      saveMode(mode);
    }
    abortChapter();
    const ctx = { ...currentCtx };
    const run = new AbortController();
    activeAbort = run;
    runningChapter = true;
    runningMode = 'full';
    syncSheetUI();
    if (sheetPdfWrap) sheetPdfWrap.hidden = true;

    const { blocks, hits, missing } = await hydrateCachedChapter(ctx);
    if (run.signal.aborted || !isCurrent(ctx)) return;
    if (!blocks.length) {
      runningChapter = false;
      runningMode = '';
      activeAbort = null;
      syncSheetUI();
      if (onToast) onToast('Không tìm thấy đoạn văn nào để dịch');
      return;
    }

    applyParallelLayout(ctx.root, useParallel);

    if (!missing.length) {
      runningChapter = false;
      runningMode = '';
      activeAbort = null;
      syncSheetUI();
      if (onToast) onToast('Chương này đã có đủ bản dịch trong cache (0 lượt gọi API)');
      return;
    }

    const mapById = new Map();
    for (const blk of missing) {
      const dstEl = ensureDstNode(blk.el, blk.id, ctx.doc, useParallel);
      dstEl.classList.remove('is-err');
      dstEl.classList.add('is-loading');
      dstEl.textContent = 'Đang dịch…';
      mapById.set(blk.id, { blk, dstEl });
    }

    setProgressUI(hits.size, blocks.length, hits.size);
    try {
      const { bookMeta, seriesMeta } = getTranslateCtx();
      let pendingAdded = 0;
      await translateBatch(
        blocks.map(({ id, text, srcHash }) => ({ id, text, srcHash })),
        {
          bookId: ctx.bookId,
          chapterId: ctx.chapterId,
          bookMeta,
          seriesMeta,
          signal: run.signal,
          ...await memoryOptions(ctx, blocks, run.signal, () => {
            pendingAdded += 1;
          }),
          onItemDone: (item, dst, fromCache, meta) => {
            const entry = mapById.get(String(item.id));
            if (!entry) return;
            renderDstContent(entry.dstEl, dst, { fromCache, manual: Boolean(meta?.manual), blk: entry.blk, ctx });
          },
          onProgress: setProgressUI,
          onNewTerms: (merged) => {
            if (merged?.stats?.added > 0 || merged?.stats?.mergedAlias > 0) {
              onGlossaryUpdated?.(merged);
            }
            if (merged?.stats?.added && onToast) {
              onToast(`Đã tự học ${merged.stats.added} tên riêng mới`);
            }
          },
          onModelFallback: (info) => {
            if (onToast) onToast(formatFallbackNotice(info), 4000);
          }
        }
      );
      if (!notifyPendingAdded(pendingAdded, 'Đã dịch xong cả chương') && onToast) {
        onToast('Đã dịch xong cả chương (đã lưu từng lô vào cache)');
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        mapById.forEach(({ dstEl }) => {
          if (dstEl.classList.contains('is-loading')) {
            const row = dstEl.parentElement?.classList?.contains('ttv-bi-row') ? dstEl.parentElement : null;
            dstEl.remove();
            if (row) {
              while (row.firstChild) row.before(row.firstChild);
              row.remove();
            }
          }
        });
        if (onToast) onToast('Đã hủy dịch chương (các lô đã xong vẫn được lưu)');
      } else {
        const msg = formatTranslateErrorMessage(err);
        mapById.forEach(({ blk, dstEl }) => {
          if (dstEl.classList.contains('is-loading')) attachRetryOnError(dstEl, blk, ctx, msg);
        });
        if (onToast) onToast(`Lỗi dịch: ${msg}`, 5200);
      }
    } finally {
      if (run === activeAbort) {
        runningChapter = false;
        runningMode = '';
        activeAbort = null;
        syncSheetUI();
        refreshPendingBadge();
      }
    }
  }

  async function executeRetranslate({ keepManual = true } = {}) {
    if (sheetReConfirm) sheetReConfirm.hidden = true;
    const active = getActiveBook?.();
    if (!active) return;
    if (active.mode === 'pdf') {
      await deleteTranslationsByChapter(active.meta.id, `pdf:p${active.pageNum || 1}`, { keepManual }).catch(() => {});
      await translateCurrentPdfPage({ skipCache: !keepManual });
      return;
    }
    if (!currentCtx?.root) return;
    abortChapter();
    const { deleted, keptManual } = await deleteTranslationsByChapter(currentCtx.bookId, currentCtx.chapterId, { keepManual }).catch(() => ({ deleted: 0, keptManual: 0 }));
    clearInjectedTranslations(currentCtx.root);
    if (onToast) {
      onToast(keepManual && keptManual > 0
        ? `Đã xóa ${deleted} đoạn máy, giữ ${keptManual} đoạn sửa tay`
        : `Đã xóa ${deleted} đoạn cũ, bắt đầu dịch lại`);
    }
    await translateCurrentChapter();
  }

  async function requestRetranslateChapter() {
    const active = getActiveBook?.();
    if (!active) {
      if (onToast) onToast('Mở một cuốn sách trước khi dịch lại');
      return;
    }
    const chapId = active.mode === 'pdf'
      ? normalizeStableChapterId(`pdf:p${active.pageNum || 1}`)
      : (currentCtx?.chapterId || 'ch0');
    const recs = await getTranslationsByChapter(active.meta.id, chapId).catch(() => []);
    const manualCount = recs.filter((r) => Boolean(r?.manual)).length;
    if (manualCount > 0 && sheetReConfirm) {
      if (sheetReMsg) {
        sheetReMsg.textContent = `Chương này có ${manualCount} đoạn sửa tay. Bạn muốn giữ lại không?`;
      }
      sheetReConfirm.hidden = false;
      return;
    }
    await executeRetranslate({ keepManual: true });
  }

  function clearChapterTranslations() {
    abortChapter();
    if (currentCtx?.root) clearInjectedTranslations(currentCtx.root);
    if (sheetPdfWrap) {
      sheetPdfWrap.hidden = true;
      sheetPdfWrap.replaceChildren();
    }
    if (sheetProgressWrap) sheetProgressWrap.hidden = true;
    if (onToast) onToast('Đã ẩn bản dịch đang hiển thị (cache vẫn giữ nguyên)');
  }

  function setMode(nextMode) {
    if (!['off', 'tap', 'interleave', 'parallel'].includes(nextMode)) return;
    const prevMode = mode;
    mode = nextMode;
    saveMode(mode);
    if (mode === 'off') {
      hideAllPopups();
      abortChapter();
      if (currentCtx?.root) clearInjectedTranslations(currentCtx.root);
    } else if (mode === 'tap') {
      abortChapter();
      if (currentCtx?.root) clearInjectedTranslations(currentCtx.root);
    } else if (mode === 'interleave') {
      if (currentCtx?.root && prevMode === 'parallel') {
        applyParallelLayout(currentCtx.root, false);
      }
      hydrateAndArmViewport();
    } else if (mode === 'parallel') {
      if (currentCtx?.root) applyParallelLayout(currentCtx.root, true);
      hydrateAndArmViewport();
    }
    syncSheetUI();
  }

  /** Attach selection & double-tap listeners + reapply highlights + instant DB hydration when bilingual is active. */
  function attachDocument(root, { bookId, chapterId = '', isIframe = false, iframe = null, webOrder, onHydrated } = {}) {
    const doc = isIframe ? root : (root?.ownerDocument || document);
    currentCtx = {
      root,
      doc,
      bookId,
      chapterId: normalizeStableChapterId(chapterId),
      webOrder,
      isIframe,
      iframe,
      onHydrated: typeof onHydrated === 'function' ? onHydrated : null
    };
    if (sheetPdfWrap) sheetPdfWrap.hidden = true;
    if (sheetReConfirm) sheetReConfirm.hidden = true;

    // Abort previous chapter translation/observer when navigating to a new chapter
    abortChapter();
    refreshPendingBadge();

    // Reapply saved persistent highlights for this book
    const highlights = getHighlights?.() || [];
    for (const hl of highlights) {
      if (hl.snippet) applyHighlightText(root, hl.snippet, hl.id);
    }

    // Instantly hydrate cached translations when bilingual mode is enabled (0 API calls for cached segments)
    if (mode === 'interleave' || mode === 'parallel') {
      hydrateAndArmViewport();
    }

    if (boundDocs.has(root)) return;
    boundDocs.add(root);

    const scheduleInspect = () => {
      clearTimeout(selDebounce);
      selDebounce = setTimeout(() => {
        if (currentCtx && (currentCtx.root === root)) {
          inspectSelection(doc, currentCtx);
        }
      }, 120);
    };

    root.addEventListener('mouseup', scheduleInspect, { passive: true });
    root.addEventListener('touchend', scheduleInspect, { passive: true });

    // Double-click / double-tap paragraph helper (desktop & mobile) to open #220 without stealing single-tap HUD toggle
    root.addEventListener('dblclick', (e) => {
      if (mode === 'off') return;
      const interactive = e.target?.closest?.('a, button, input, .ttv-bi-dst, .ttv-bi-edit');
      if (interactive) return;
      scheduleInspect();
    }, { passive: true });

    // Dismiss floating popup on scroll or plain pointerdown inside iframe
    const scrollTarget = isIframe ? (doc.defaultView || doc) : root;
    scrollTarget.addEventListener('scroll', () => {
      if (tipEl?.classList.contains('is-on')) hideTip();
    }, { passive: true });
    if (isIframe) {
      doc.addEventListener('pointerdown', () => {
        if (tipEl?.classList.contains('is-on')) hideTip();
      }, { passive: true });
    }
    doc.addEventListener('selectionchange', () => {
      if (currentCtx?.root !== root) return;
      const sel = doc.getSelection?.();
      if (!sel || sel.isCollapsed) hideTip();
    });
  }

  function clear() {
    abortChapter();
    hideAllPopups();
    manualModal?.close();
    currentCtx = null;
    pendingBadgeToken++;
    applyPendingBadge(null);
    document.body.classList.remove('is-bi-parallel');
    if (sheetProgressWrap) sheetProgressWrap.hidden = true;
    if (sheetPdfWrap) {
      sheetPdfWrap.hidden = true;
      sheetPdfWrap.replaceChildren();
    }
  }

  async function lookupSelection() {
    if (!currentSel?.text) return;
    const selSnap = { ...currentSel };
    hideTip();
    cardAbort?.abort();
    cardAbort = new AbortController();
    lastDictResult = null;

    setCardTab('dict');
    if (cardEl) cardEl.classList.add('is-on');
    if (cardBadge) {
      cardBadge.classList.remove('is-err');
      cardBadge.textContent = 'Đang tra…';
    }
    if (cardDictWord) cardDictWord.textContent = selSnap.text.slice(0, MAX_DICT_LEN);
    if (cardDictPhon) cardDictPhon.textContent = '';
    if (cardDictHv) { cardDictHv.hidden = true; cardDictHv.textContent = ''; }
    if (cardDictChars) { cardDictChars.hidden = true; cardDictChars.replaceChildren(); }
    if (cardDictEntries) cardDictEntries.replaceChildren();
    if (cardDictNote) { cardDictNote.hidden = true; cardDictNote.textContent = ''; }
    if (cardDictAiOut) { cardDictAiOut.hidden = true; cardDictAiOut.textContent = ''; }
    if (cardDictAiBtn) {
      const prefs = getTranslatePrefs();
      cardDictAiBtn.hidden = !PROVIDERS[prefs.provider]?.isLLM;
      cardDictAiBtn.disabled = false;
      cardDictAiBtn.textContent = 'Giải thích AI (theo ngữ cảnh)';
    }

    try {
      const res = await lookupTerm(selSnap.text, { signal: cardAbort.signal });
      if (!res) return;
      lastDictResult = res;
      if (cardDictWord) cardDictWord.textContent = res.word;
      if (cardDictPhon) cardDictPhon.textContent = res.phonetic ? `/${res.phonetic.replace(/^\/+|\/+$/g, '')}/` : '';
      if (cardBadge) {
        cardBadge.classList.remove('is-err');
        cardBadge.textContent = res.fromCache ? 'Cache cục bộ' : (res.source || 'Từ điển');
      }
      if (res.hanviet && cardDictHv) {
        cardDictHv.hidden = false;
        cardDictHv.textContent = `Hán-Việt: ${res.hanviet}`;
      }
      if (res.chars?.length && cardDictChars) {
        cardDictChars.hidden = false;
        cardDictChars.replaceChildren();
        for (const c of res.chars.slice(0, 12)) {
          const li = document.createElement('li');
          li.className = 'u220-dict-char';
          const top = document.createElement('div');
          top.className = 'u220-dict-char-top';
          const glyph = document.createElement('strong');
          glyph.textContent = c.ch;
          const hv = document.createElement('span');
          hv.className = 'u220-dict-char-hv';
          hv.textContent = c.hv;
          top.append(glyph, hv);
          if (c.pinyin) {
            const py = document.createElement('span');
            py.className = 'u220-dict-char-py';
            py.textContent = c.pinyin;
            top.append(py);
          }
          li.append(top);
          if (c.gloss) {
            const gl = document.createElement('div');
            gl.className = 'u220-dict-char-gloss';
            gl.textContent = c.gloss;
            li.append(gl);
          }
          cardDictChars.append(li);
        }
      }
      if (res.entries?.length && cardDictEntries) {
        cardDictEntries.replaceChildren();
        for (const entry of res.entries) {
          const sec = document.createElement('div');
          sec.className = 'u220-dict-entry';
          if (entry.pos) {
            const pos = document.createElement('span');
            pos.className = 'u220-dict-pos';
            pos.textContent = entry.pos;
            sec.append(pos);
          }
          for (const d of entry.defs || []) {
            const p = document.createElement('p');
            p.className = 'u220-dict-def';
            p.textContent = d.def;
            sec.append(p);
            if (d.example) {
              const ex = document.createElement('p');
              ex.className = 'u220-dict-ex';
              ex.textContent = `“${d.example}”`;
              sec.append(ex);
            }
          }
          cardDictEntries.append(sec);
        }
      }
      if (res.onlineError && cardDictNote) {
        cardDictNote.hidden = false;
        cardDictNote.textContent = res.onlineError;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (cardBadge) { cardBadge.classList.add('is-err'); cardBadge.textContent = 'Lỗi'; }
      if (cardDictNote) {
        cardDictNote.hidden = false;
        cardDictNote.textContent = err?.message || 'Không tra được từ này.';
      }
    }
  }

  async function runDictAIExplain() {
    const term = lastDictResult?.word || currentSel?.text || '';
    if (!term || !cardDictAiOut || !cardDictAiBtn) return;
    cardDictAiBtn.disabled = true;
    cardDictAiBtn.textContent = 'Đang giải thích…';
    cardDictAiOut.hidden = false;
    cardDictAiOut.classList.remove('is-err');
    cardDictAiOut.textContent = 'Đang gọi AI theo ngữ cảnh…';
    try {
      const { bookMeta, seriesMeta } = getTranslateCtx();
      const out = await explainTermWithAI(term, currentSel?.text || '', {
        bookMeta,
        seriesMeta,
        signal: cardAbort?.signal
      });
      cardDictAiOut.textContent = out.text;
      cardDictAiBtn.textContent = `Đã giải thích (${out.model || out.provider})`;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      cardDictAiOut.classList.add('is-err');
      cardDictAiOut.textContent = formatTranslateErrorMessage(err);
      cardDictAiBtn.disabled = false;
      cardDictAiBtn.textContent = 'Thử lại AI';
    }
  }

  // Bind UI controls once
  tipBtnTr?.addEventListener('click', (e) => { e.stopPropagation(); translateSelection(); });
  tipBtnDict?.addEventListener('click', (e) => { e.stopPropagation(); lookupSelection(); });
  tipBtnHl?.addEventListener('click', (e) => { e.stopPropagation(); highlightSelection(); });
  tipBtnGl?.addEventListener('click', (e) => {
    e.stopPropagation();
    const src = (currentSel?.text || '').slice(0, 120);
    hideTip();
    onOpenGlossary?.({ prefillSrc: src, prefillDst: '' });
  });
  tipBtnCp?.addEventListener('click', (e) => { e.stopPropagation(); copySelection(false); });

  cardTabTr?.addEventListener('click', () => {
    if (cardTab === 'tr') return;
    if (currentSel?.text && !currentSel?.dst) translateSelection();
    else setCardTab('tr');
  });
  cardTabDict?.addEventListener('click', () => {
    if (cardTab === 'dict') return;
    if (currentSel?.text && lastDictResult?.word !== currentSel.text.slice(0, MAX_DICT_LEN)) lookupSelection();
    else setCardTab('dict');
  });
  cardDictAiBtn?.addEventListener('click', runDictAIExplain);

  cardBtnClose?.addEventListener('click', hideCard);
  cardBtnCp?.addEventListener('click', () => {
    if (cardTab === 'dict' && lastDictResult) {
      const txt = [lastDictResult.word, lastDictResult.hanviet ? `Hán-Việt: ${lastDictResult.hanviet}` : '', lastDictResult.phonetic].filter(Boolean).join(' · ');
      copyToClipboard(txt);
      if (onToast) onToast('Đã sao chép mục từ điển');
    } else {
      copySelection(true);
    }
  });
  cardBtnHl?.addEventListener('click', highlightSelection);
  cardBtnGl?.addEventListener('click', () => {
    const src = (cardTab === 'dict' && lastDictResult?.word ? lastDictResult.word : (currentSel?.text || cardSrc?.textContent || '')).trim().slice(0, 120);
    const dst = (cardTab === 'dict' && lastDictResult?.hanviet
      ? lastDictResult.hanviet
      : (currentSel?.dst || (cardDst?.classList.contains('is-loading') || cardDst?.classList.contains('is-err') ? '' : cardDst?.textContent) || '')).trim().slice(0, 200);
    hideCard();
    onOpenGlossary?.({ prefillSrc: src, prefillDst: dst });
  });
  document.getElementById('btn-tr-memory')?.addEventListener('click', () => openMemory());
  document.getElementById('u220-card-memory')?.addEventListener('click', () => {
    hideCard();
    openMemory(currentSel);
  });
  sheetBtnGlossary?.addEventListener('click', () => onOpenGlossary?.({}));
  sheetBtnProfile?.addEventListener('click', () => {
    const active = getActiveBook?.();
    if (!active?.meta?.id) {
      onToast?.('Mở một cuốn sách để cấu hình dịch riêng');
      return;
    }
    onOpenTranslateProfile?.({
      kind: 'book',
      id: active.meta.id,
      bookMeta: active.meta,
      seriesMeta: active.seriesMeta || null
    });
  });

  // Close tip on click outside
  document.addEventListener('pointerdown', (e) => {
    if (!e.target?.closest?.('#u220-tip, #u220-card')) {
      hideTip();
    }
  }, { passive: true });

  // Translate sheet bindings
  sheetModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.biMode));
  });
  sheetSrcLang?.addEventListener('change', () => {
    saveTranslatePrefs({ sourceLang: sheetSrcLang.value });
    if (onToast) onToast('Đã đổi ngôn ngữ nguồn');
  });
  sheetDstLang?.addEventListener('change', () => {
    saveTranslatePrefs({ targetLang: sheetDstLang.value });
    refreshPendingBadge();
    if (onToast) onToast('Đã đổi ngôn ngữ đích');
  });
  sheetBtnRun?.addEventListener('click', () => translateCurrentChapter());
  sheetBtnCancel?.addEventListener('click', () => abortChapter());
  sheetBtnRetranslate?.addEventListener('click', () => requestRetranslateChapter());
  sheetBtnClear?.addEventListener('click', () => clearChapterTranslations());
  sheetReKeep?.addEventListener('click', () => executeRetranslate({ keepManual: true }));
  sheetReAll?.addEventListener('click', () => executeRetranslate({ keepManual: false }));
  sheetReCancel?.addEventListener('click', () => { if (sheetReConfirm) sheetReConfirm.hidden = true; });

  // Keep parallel hint accurate on viewport rotation / resize
  window.addEventListener('resize', () => {
    if (mode === 'parallel' && sheetParallelHint && !sheetParallelHint.hidden) {
      syncSheetUI();
    }
  }, { passive: true });

  syncSheetUI();

  return {
    attachDocument,
    syncSheetUI,
    syncPendingBadge: refreshPendingBadge,
    getActiveChapterRef,
    translateCurrentChapter,
    clearChapterTranslations,
    hideAllPopups,
    clear,
    getMode: () => mode
  };
}
