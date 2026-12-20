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
  translateText,
  translateBatch
} from './translate.js';

const MODE_KEY = 'ttv.bilingualMode';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const MAX_SELECT_LEN = 1500;

function loadMode() {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v === 'off' || v === 'tap' || v === 'interleave') return v;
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
  onToast,
  onTranslateActiveChange
}) {
  // #220 Popup refs
  const tipEl = document.getElementById('u220-tip');
  const tipBtnTr = document.getElementById('u220-btn-tr');
  const tipBtnHl = document.getElementById('u220-btn-hl');
  const tipBtnCp = document.getElementById('u220-btn-cp');

  // Result card refs
  const cardEl = document.getElementById('u220-card');
  const cardBadge = document.getElementById('u220-badge');
  const cardSrc = document.getElementById('u220-src');
  const cardDst = document.getElementById('u220-dst');
  const cardBtnCp = document.getElementById('u220-card-cp');
  const cardBtnHl = document.getElementById('u220-card-hl');
  const cardBtnClose = document.getElementById('u220-card-close');

  // Translate sheet refs
  const sheetModeBtns = Array.from(document.querySelectorAll('[data-bi-mode]'));
  const sheetSrcLang = document.getElementById('tr-sheet-src');
  const sheetDstLang = document.getElementById('tr-sheet-dst');
  const sheetBtnRun = document.getElementById('btn-tr-run-chapter');
  const sheetBtnCancel = document.getElementById('btn-tr-cancel');
  const sheetBtnClear = document.getElementById('btn-tr-clear');
  const sheetProgressWrap = document.getElementById('tr-sheet-progress');
  const sheetProgressFill = document.getElementById('tr-progress-fill');
  const sheetProgressLabel = document.getElementById('tr-progress-label');
  const sheetProgressCache = document.getElementById('tr-progress-cache');
  const sheetPdfWrap = document.getElementById('tr-pdf-result');
  const sheetProviderNote = document.getElementById('tr-sheet-provider');

  let mode = loadMode();
  let currentCtx = null; // { root, doc, bookId, isIframe, iframe }
  let boundDocs = new WeakSet();
  let activeAbort = null;
  let cardAbort = null;
  let currentSel = null; // { text, range, doc, isIframe, iframe, dst }
  let cpTimer = null;
  let selDebounce = null;
  let runningChapter = false;

  function syncSheetUI() {
    const prefs = getTranslatePrefs();
    sheetModeBtns.forEach((b) => b.classList.toggle('is-on', b.dataset.biMode === mode));
    if (sheetSrcLang) sheetSrcLang.value = prefs.sourceLang;
    if (sheetDstLang) sheetDstLang.value = prefs.targetLang;
    if (sheetProviderNote) {
      const info = PROVIDERS[prefs.provider] || PROVIDERS.free;
      const modelTxt = info.isLLM ? ` · ${prefs.models?.[prefs.provider] || info.defaultModel}` : '';
      sheetProviderNote.textContent = `Nguồn: ${info.label}${modelTxt}`;
    }
    const active = getActiveBook?.();
    if (sheetBtnRun) {
      sheetBtnRun.textContent = active?.mode === 'pdf' ? 'Dịch trang PDF này' : 'Dịch xen kẽ chương';
      sheetBtnRun.disabled = runningChapter || !active;
    }
    if (sheetBtnCancel) sheetBtnCancel.hidden = !runningChapter;
    if (onTranslateActiveChange) onTranslateActiveChange(mode === 'interleave' || runningChapter);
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
    const clampedX = Math.max(122, Math.min(vw - 122, midX));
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
    positionTip(rect);
  }

  async function translateSelection() {
    if (!currentSel?.text) return;
    const selSnap = { ...currentSel };
    hideTip();
    cardAbort?.abort();
    cardAbort = new AbortController();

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
      const out = await translateText(selSnap.text, {
        bookId: active?.meta?.id || '_global',
        signal: cardAbort.signal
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
        cardDst.textContent = err?.message || 'Không dịch được đoạn này.';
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

  /* ---- Interleaved chapter translation ---- */

  function collectReadableBlocks(root) {
    if (!root) return [];
    const scope = root.body || root;
    const candidates = Array.from(scope.querySelectorAll(BLOCK_SELECTOR));
    const blocks = [];
    let idx = 0;
    for (const el of candidates) {
      if (el.classList.contains('ttv-bi-dst') || el.closest('.ttv-bi-dst')) continue;
      // Avoid duplicating parent block that wraps inner <p>/<li>
      if (el.tagName === 'LI' && el.querySelector('p')) continue;
      if (el.tagName === 'BLOCKQUOTE' && el.querySelector('p')) continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length < 2) continue;
      el.dataset.ttvIdx = String(idx);
      blocks.push({ id: String(idx), el, text });
      idx++;
    }
    return blocks;
  }

  function clearInjectedTranslations(root) {
    if (!root) return;
    const scope = root.body || root;
    scope.querySelectorAll('.ttv-bi-dst').forEach((n) => n.remove());
  }

  function ensureDstNode(el, id, doc) {
    const existing = el.nextElementSibling;
    if (existing?.classList?.contains('ttv-bi-dst') && existing.dataset.ttvFor === id) {
      return existing;
    }
    const div = doc.createElement('div');
    div.className = 'ttv-bi-dst is-loading';
    div.dataset.ttvFor = id;
    div.textContent = 'Đang dịch…';
    el.insertAdjacentElement('afterend', div);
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

  function abortChapter() {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    runningChapter = false;
    syncSheetUI();
  }

  async function translateCurrentPdfPage() {
    const active = getActiveBook?.();
    if (!active || active.mode !== 'pdf') return;
    const raw = await getPdfPageText?.();
    if (!raw || raw.trim().length < 5) {
      if (onToast) onToast('Trang PDF này chưa có văn bản (PDF scan sẽ dùng OCR ở Bước 5)');
      return;
    }
    const groups = splitPdfParagraphs(raw);
    if (!groups.length) return;

    abortChapter();
    activeAbort = new AbortController();
    runningChapter = true;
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
    try {
      await translateBatch(
        pairEls.map((p) => ({ id: p.id, text: p.text })),
        {
          bookId: active.meta.id,
          signal: activeAbort.signal,
          onItemDone: (item, dst) => {
            const target = pairEls[Number(item.id)];
            if (target) target.dstEl.textContent = dst;
          },
          onProgress: (done, total, hits) => setProgressUI(done, total, hits)
        }
      );
      if (onToast) onToast(`Đã dịch xong trang ${active.pageNum}`);
    } catch (err) {
      if (err?.name !== 'AbortError' && onToast) onToast(`Lỗi dịch PDF: ${err?.message || err}`);
    } finally {
      runningChapter = false;
      activeAbort = null;
      syncSheetUI();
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

    const doc = currentCtx.doc;
    const blocks = collectReadableBlocks(currentCtx.root);
    if (!blocks.length) {
      if (onToast) onToast('Không tìm thấy đoạn văn nào để dịch');
      return;
    }

    mode = 'interleave';
    saveMode(mode);
    abortChapter();
    activeAbort = new AbortController();
    runningChapter = true;
    syncSheetUI();
    if (sheetPdfWrap) sheetPdfWrap.hidden = true;

    const mapById = new Map();
    const pendingItems = [];
    for (const blk of blocks) {
      const existing = blk.el.nextElementSibling;
      if (existing?.classList?.contains('ttv-bi-dst') && !existing.classList.contains('is-err') && !existing.classList.contains('is-loading')) {
        continue;
      }
      const dstEl = ensureDstNode(blk.el, blk.id, doc);
      dstEl.classList.remove('is-err');
      dstEl.classList.add('is-loading');
      dstEl.textContent = 'Đang dịch…';
      mapById.set(blk.id, { blk, dstEl });
      pendingItems.push({ id: blk.id, text: blk.text });
    }

    if (!pendingItems.length) {
      runningChapter = false;
      activeAbort = null;
      syncSheetUI();
      if (onToast) onToast('Chương này đã được dịch xen kẽ đầy đủ');
      return;
    }

    setProgressUI(0, pendingItems.length, 0);
    try {
      await translateBatch(pendingItems, {
        bookId: active.meta.id,
        signal: activeAbort.signal,
        onItemDone: (item, dst, fromCache) => {
          const entry = mapById.get(item.id);
          if (!entry) return;
          entry.dstEl.classList.remove('is-loading', 'is-err');
          entry.dstEl.classList.toggle('is-cache', Boolean(fromCache));
          entry.dstEl.textContent = dst;
        },
        onProgress: (done, total, hits) => setProgressUI(done, total, hits)
      });
      if (onToast) onToast('Đã dịch xong chương hiện tại (đã lưu cache)');
    } catch (err) {
      if (err?.name === 'AbortError') {
        mapById.forEach(({ dstEl }) => {
          if (dstEl.classList.contains('is-loading')) dstEl.remove();
        });
        if (onToast) onToast('Đã hủy dịch chương');
      } else {
        const msg = err?.message || 'Lỗi dịch';
        mapById.forEach(({ blk, dstEl }) => {
          if (dstEl.classList.contains('is-loading')) {
            dstEl.classList.remove('is-loading');
            dstEl.classList.add('is-err');
            dstEl.textContent = `Lỗi dịch — chạm để thử lại (${msg})`;
            dstEl.onclick = async () => {
              dstEl.classList.remove('is-err');
              dstEl.classList.add('is-loading');
              dstEl.textContent = 'Đang thử lại…';
              try {
                const out = await translateText(blk.text, { bookId: active.meta.id });
                dstEl.classList.remove('is-loading');
                dstEl.classList.toggle('is-cache', out.fromCache);
                dstEl.textContent = out.dst;
              } catch (e2) {
                dstEl.classList.remove('is-loading');
                dstEl.classList.add('is-err');
                dstEl.textContent = `Lỗi: ${e2?.message || e2} — chạm để thử lại`;
              }
            };
          }
        });
        if (onToast) onToast(`Lỗi dịch: ${msg}`);
      }
    } finally {
      runningChapter = false;
      activeAbort = null;
      syncSheetUI();
    }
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
    if (!['off', 'tap', 'interleave'].includes(nextMode)) return;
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
      // Explicit user click inside sheet triggers chapter translation
      translateCurrentChapter();
    }
    syncSheetUI();
  }

  /** Attach selection & double-tap listeners + reapply saved highlights to a document/container. */
  function attachDocument(root, { bookId, isIframe = false, iframe = null } = {}) {
    const doc = isIframe ? root : (root?.ownerDocument || document);
    currentCtx = { root, doc, bookId, isIframe, iframe };
    if (sheetPdfWrap) sheetPdfWrap.hidden = true;

    // Abort previous in-flight chapter translation when navigating to a new chapter
    if (runningChapter) abortChapter();

    // Reapply saved persistent highlights for this book
    const highlights = getHighlights?.() || [];
    for (const hl of highlights) {
      if (hl.snippet) applyHighlightText(root, hl.snippet, hl.id);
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
      const interactive = e.target?.closest?.('a, button, input, .ttv-bi-dst');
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
    currentCtx = null;
    if (sheetProgressWrap) sheetProgressWrap.hidden = true;
    if (sheetPdfWrap) {
      sheetPdfWrap.hidden = true;
      sheetPdfWrap.replaceChildren();
    }
  }

  // Bind UI controls once
  tipBtnTr?.addEventListener('click', (e) => { e.stopPropagation(); translateSelection(); });
  tipBtnHl?.addEventListener('click', (e) => { e.stopPropagation(); highlightSelection(); });
  tipBtnCp?.addEventListener('click', (e) => { e.stopPropagation(); copySelection(false); });

  cardBtnClose?.addEventListener('click', hideCard);
  cardBtnCp?.addEventListener('click', () => copySelection(true));
  cardBtnHl?.addEventListener('click', highlightSelection);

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
    if (onToast) onToast('Đã đổi ngôn ngữ đích');
  });
  sheetBtnRun?.addEventListener('click', () => translateCurrentChapter());
  sheetBtnCancel?.addEventListener('click', () => abortChapter());
  sheetBtnClear?.addEventListener('click', () => clearChapterTranslations());

  syncSheetUI();

  return {
    attachDocument,
    syncSheetUI,
    translateCurrentChapter,
    clearChapterTranslations,
    hideAllPopups,
    clear,
    getMode: () => mode
  };
}
