/* Tiểu Thư Viện — Fullscreen Immersive Reader Engine (Step 2+)
 * Features:
 *  - Pure fullscreen 100dvh canvas (hides global header & dock while reading).
 *  - Single-tap anywhere in text (incl. inside foliate-js iframes) toggles HUD.
 *  - Continuous vertical scroll default for TXT/MD/HTML, EPUB/MOBI/AZW3/FB2, and PDF.
 *  - #085 Overscroll Pull Chapter Gate (rubber-band touch & accumulated wheel) between chapters.
 *  - #336 Aa Bottom Sheet (theme, font size, line height), #017 Tilting bubble sliders,
 *    #275 Scroll-following TOC & Bookmarks drawer, #058 Ambient hairline progress footer.
 */

import {
  updateBook,
  getSeries,
  listBookmarks,
  addBookmark,
  deleteBookmark,
  getTranslationsByBook,
  listWebChapters,
  normalizeReadAnchor,
  pickNewerReadAnchor
} from './db.js';
import { getTranslatePrefs } from './translate.js';
import { initBackupDownloadButton } from './backup.js';
import {
  buildChapterTitleIndex,
  buildBilingualEpub,
  extractBlocksFromDocument,
  splitPdfExportParagraphs,
  triggerEpubDownload,
  normalizeTocHref,
  flattenTocItems,
  resolveTranslatedTocLabel
} from './epub-export.js';
import { blobToCoverDataUrl, extractCbzCover, extractFoliateCover, pdfPageToCoverDataUrl } from './covers.js';
import { createBilingualController } from './bilingual.js';
import { createGlossaryController } from './glossary.js';
import { createTtsController } from './tts.js';
import {
  getCachedOcr,
  runPageOcr,
  createOcrQueue,
  getOcrLookaheadEnabled,
  setOcrLookaheadEnabled
} from './ocr.js';
import { mountComicReader } from './comic.js';
import { getChapterPages } from './mangadex.js';
import { fetchExternalSourceImage } from './android-bridge.js';
import { openDocxBlob } from './docx.js';
import {
  SUPPORTED_BOOK_EXTS,
  decodeTextBytes,
  splitTextIntoChapters
} from './txt-utils.js';
import { loadOrFetchWebChapter, prefetchWebChapters, makeWebChapterId, checkWebBookUpdates } from './web-reader.js';
import { extractParagraphBlocksFromHtml, resolveSafeHttpsUrl, MAX_WEB_TOC } from './sources.js';

const THEME_PALETTE = {
  light: { bg: '#FBF6EC', ink: '#23251D', muted: '#5E5A52', accent: '#2F5D46' },
  sepia: { bg: '#F2E8D2', ink: '#34281D', muted: '#685644', accent: '#8A4A1D' },
  dark:  { bg: '#211B12', ink: '#F2EDE8', muted: '#C5BCB0', accent: '#8FBF9F' }
};

const FLOW_KEY = 'ttv.readerFlow';
const HINT_KEY = 'ttv.tapHintShown';
const LAST_ANCHOR_KEY = 'ttv.lastReadAnchor';
const ANCHOR_BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const PULL_THRESHOLD = 72;
const TOUCH_PULL_GAIN = 1.35;
const getTouchY = (t) => (Number.isFinite(t?.screenY) ? t.screenY : (t?.clientY ?? 0));

const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

function readLocalAnchorMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_ANCHOR_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (_) {
    return {};
  }
}

function readLocalAnchor(bookId) {
  if (!bookId) return null;
  const entry = readLocalAnchorMap()[bookId];
  return entry && typeof entry === 'object' ? entry : null;
}

function writeLocalAnchor(bookId, snap) {
  if (!bookId || !snap) return;
  try {
    const map = readLocalAnchorMap();
    map[bookId] = {
      location: snap.location ?? null,
      progress: clamp01(Number(snap.progress) || 0),
      lastChapter: String(snap.lastChapter || '').slice(0, 120),
      readAnchor: normalizeReadAnchor(snap.readAnchor),
      savedAt: Number(snap.savedAt) || Date.now()
    };
    const entries = Object.entries(map)
      .sort((a, b) => (Number(b[1]?.savedAt) || 0) - (Number(a[1]?.savedAt) || 0))
      .slice(0, 20);
    localStorage.setItem(LAST_ANCHOR_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch (_) {}
}

function collectAnchorBlocks(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const scope = root.body || root;
  return Array.from(scope.querySelectorAll(ANCHOR_BLOCK_SELECTOR)).filter((el) => {
    if (!el || el.classList?.contains('ttv-bi-dst')) return false;
    if (el.closest?.('.ttv-bi-dst, .docx-chap-nav, .web-chap-nav, .web-chap-meta, .web-loading')) return false;
    return true;
  });
}

function captureScrollBlockAnchor(scrollEl, contentRoot) {
  if (!scrollEl) return { scrollRatio: 0 };
  const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const scrollRatio = max > 0 ? clamp01(scrollEl.scrollTop / max) : 0;
  const out = { scrollRatio };
  const containerRect = scrollEl.getBoundingClientRect();
  const blocks = collectAnchorBlocks(contentRoot || scrollEl);
  for (let i = 0; i < blocks.length; i++) {
    const r = blocks[i].getBoundingClientRect();
    if (r.height <= 0) continue;
    if (r.bottom > containerRect.top + 8) {
      out.blockIndex = i;
      out.blockOffset = clamp01((containerRect.top - r.top) / r.height);
      break;
    }
  }
  return out;
}

function restoreScrollBlockAnchor(scrollEl, contentRoot, anchor) {
  if (!scrollEl || !anchor) return false;
  const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (Number.isSafeInteger(anchor.blockIndex) && anchor.blockIndex >= 0) {
    const blocks = collectAnchorBlocks(contentRoot || scrollEl);
    const target = blocks[anchor.blockIndex];
    if (target) {
      const containerRect = scrollEl.getBoundingClientRect();
      const elRect = target.getBoundingClientRect();
      const offset = (Number(anchor.blockOffset) || 0) * elRect.height;
      const nextTop = scrollEl.scrollTop + (elRect.top - containerRect.top) + offset;
      scrollEl.scrollTop = Math.max(0, Math.min(max, Math.round(nextTop)));
      return true;
    }
  }
  if (typeof anchor.scrollRatio === 'number' && Number.isFinite(anchor.scrollRatio) && max > 0) {
    scrollEl.scrollTop = Math.round(clamp01(anchor.scrollRatio) * max);
    return true;
  }
  return false;
}

const isReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const getSavedFlow = () => {
  try { return localStorage.getItem(FLOW_KEY) === 'paginated' ? 'paginated' : 'scrolled'; }
  catch (_) { return 'scrolled'; }
};
const saveFlow = (flow) => {
  try { localStorage.setItem(FLOW_KEY, flow); } catch (_) {}
};

let foliateLoaded = false;
let pdfjsLibCache = null;

async function ensureFoliate() {
  if (!foliateLoaded) {
    await import('../vendor/foliate-js/view.js');
    foliateLoaded = true;
  }
}

function installPdfjsPolyfills() {
  // Feature-detected polyfills for pdf.js 5.5.207 on older mobile WebViews / browsers
  if (typeof Promise.withResolvers !== 'function') {
    Promise.withResolvers = function () {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
  }
  if (typeof Promise.try !== 'function') {
    Promise.try = function (fn, ...args) {
      return new Promise((resolve) => resolve(fn(...args)));
    };
  }
  if (typeof Map.prototype.getOrInsertComputed !== 'function') {
    Object.defineProperty(Map.prototype, 'getOrInsertComputed', {
      configurable: true,
      writable: true,
      value: function (key, callback) {
        if (this.has(key)) return this.get(key);
        const val = callback(key);
        this.set(key, val);
        return val;
      }
    });
  }
  if (typeof URL.parse !== 'function') {
    URL.parse = function (url, base) {
      try { return new URL(url, base); } catch (_) { return null; }
    };
  }
}

async function ensurePdfjs() {
  if (!pdfjsLibCache) {
    installPdfjsPolyfills();
    const modUrl = new URL('../vendor/foliate-js/vendor/pdfjs/pdf.mjs', import.meta.url).toString();
    const workerUrl = new URL('../vendor/foliate-js/vendor/pdfjs/pdf.worker.mjs', import.meta.url).toString();
    await import(modUrl);
    const lib = globalThis.pdfjsLib;
    if (!lib) throw new Error('Không khởi tạo được pdf.js cục bộ');
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    pdfjsLibCache = lib;
  }
  return pdfjsLibCache;
}

function getExt(name = '') {
  const lower = name.toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fbz';
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot + 1) : 'txt';
}

function splitParagraphsFromText(text) {
  return text.replace(/\r\n/g, '\n').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
}

function extractBlocksFromHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const blocks = [];
  const els = doc.body ? doc.body.querySelectorAll('h1,h2,h3,h4,p,blockquote,li') : [];
  if (els.length) {
    els.forEach((el) => {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) blocks.push({ tag: el.tagName.toLowerCase(), text: txt });
    });
  }
  if (!blocks.length) {
    splitParagraphsFromText((doc.body?.textContent || html || '').trim())
      .forEach((t) => blocks.push({ tag: 'p', text: t }));
  }
  return blocks;
}

function buildFoliateCSS({ theme, fontSize, lineHeight, flow = 'scrolled', parallel = false }) {
  const pal = THEME_PALETTE[theme] || THEME_PALETTE.light;
  const fs = Number(fontSize) || 18;
  const lh = Number(lineHeight) || 1.78;
  const measure = parallel ? 'min(1180px, 94vw)' : '68ch';
  const pad = flow === 'scrolled'
    ? `max-width: ${measure} !important; margin: 0 auto !important; padding: 36px 22px 92px !important;`
    : 'padding: 18px 20px !important;';
  return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html, body {
      background: ${pal.bg} !important;
      color: ${pal.ink} !important;
      font-family: "Lora", Georgia, "Times New Roman", serif !important;
      font-size: ${fs}px !important;
      line-height: ${lh} !important;
      overscroll-behavior-y: auto !important;
      touch-action: pan-y pinch-zoom;
      -webkit-font-smoothing: antialiased;
      ${pad}
    }
    p, li, blockquote { color: ${pal.ink} !important; line-height: ${lh} !important; }
    a { color: ${pal.accent} !important; }
    h1, h2, h3, h4 { color: ${pal.ink} !important; font-family: "Lora", Georgia, serif !important; }
    img, svg { max-width: 100% !important; height: auto !important; }
    .ttv-bi-dst {
      position: relative !important;
      margin: -0.35em 0 1.15em !important;
      padding: 6px 28px 6px 14px !important;
      border-left: 2.5px solid ${pal.accent} !important;
      font-size: 0.92em !important;
      line-height: ${Math.max(1.5, lh - 0.1).toFixed(2)} !important;
      color: ${pal.muted} !important;
      white-space: pre-wrap !important;
      overflow-wrap: break-word !important;
    }
    .ttv-bi-dst.is-manual { border-left-color: #B85A3A !important; }
    .ttv-bi-text { display: inline !important; }
    .ttv-bi-edit {
      position: absolute !important;
      top: 4px !important;
      right: 2px !important;
      width: 24px !important;
      height: 24px !important;
      padding: 0 !important;
      border: 0 !important;
      border-radius: 6px !important;
      background: transparent !important;
      color: ${pal.muted} !important;
      font-size: 13px !important;
      line-height: 24px !important;
      opacity: 0.42 !important;
      cursor: pointer !important;
    }
    .ttv-bi-dst:hover .ttv-bi-edit,
    .ttv-bi-edit:hover,
    .ttv-bi-edit:focus-visible { opacity: 1 !important; color: ${pal.accent} !important; }
    .ttv-bi-dst.is-loading .ttv-bi-edit,
    .ttv-bi-dst.is-err .ttv-bi-edit { display: none !important; }
    .ttv-bi-dst.is-loading { opacity: 0.65 !important; font-style: italic !important; }
    .ttv-bi-dst.is-err { color: #E5484D !important; border-left-color: #E5484D !important; font-family: -apple-system, sans-serif !important; font-size: 0.8em !important; cursor: pointer !important; padding-right: 6px !important; }
    .ttv-bi-row { display: block; }
    @media (min-width: 768px) {
      .ttv-bi-row {
        display: grid !important;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) !important;
        gap: clamp(16px, 2.5vw, 32px) !important;
        align-items: start !important;
        margin: 0 0 1.15em !important;
      }
      .ttv-bi-row > :first-child { margin: 0 !important; }
      .ttv-bi-row > .ttv-bi-dst { margin: 0 !important; padding: 2px 28px 2px 14px !important; }
    }
    mark.ttv-hl {
      background-color: ${theme === 'dark' ? 'rgba(143, 191, 159, 0.28)' : theme === 'sepia' ? 'rgba(220, 124, 41, 0.24)' : '#D7E3D2'} !important;
      color: ${pal.ink} !important;
      border-radius: 4px !important;
      padding: 1px 2px !important;
    }
    .ttv-tts-active {
      background-color: ${theme === 'dark' ? 'rgba(143, 191, 159, 0.16)' : theme === 'sepia' ? 'rgba(220, 124, 41, 0.14)' : '#D7E3D2'} !important;
      border-radius: 8px !important;
      box-shadow: -8px 0 0 ${theme === 'dark' ? 'rgba(143, 191, 159, 0.16)' : theme === 'sepia' ? 'rgba(220, 124, 41, 0.14)' : '#D7E3D2'}, 8px 0 0 ${theme === 'dark' ? 'rgba(143, 191, 159, 0.16)' : theme === 'sepia' ? 'rgba(220, 124, 41, 0.14)' : '#D7E3D2'}, -11px 0 0 ${pal.accent} !important;
    }
  `;
}

/** Rubber-band curve adapted from Lucian #085 */
function rubberPull(rawDelta) {
  return 120 * (1 - Math.exp(-Math.max(0, rawDelta) / 140));
}

export function createReader({
  stageEl,
  titleEl,
  metaEl,
  progressEl,
  tocPanelEl,
  bookmarksPanelEl,
  ocrBannerEl,
  onProgressChange,
  onBookmarkState,
  onThemeChange,
  onFontSizeChange,
  onBack,
  onOpenTranslateProfile,
  onToast
}) {
  // Fullscreen HUD & interactive chrome refs
  const ambientChapEl = document.getElementById('reader-ambient-chap');
  const ambientPctEl = document.getElementById('reader-ambient-pct');
  const ambientFillEl = document.getElementById('reader-ambient-fill');
  const tapHintEl = document.getElementById('reader-tap-hint');
  const gatePrevEl = document.getElementById('reader-gate-prev');
  const gatePrevTxt = document.getElementById('reader-gate-prev-txt');
  const gateNextEl = document.getElementById('reader-gate-next');
  const gateNextTxt = document.getElementById('reader-gate-next-txt');

  const progressSlider = document.getElementById('reader-progress-slider');
  const rangeBox = document.getElementById('reader-range-box');
  const rangeBubble = document.getElementById('reader-range-bubble');
  const sliderLabel = document.getElementById('reader-slider-label');

  const btnFlow = document.getElementById('btn-hud-flow');
  const flowLabel = document.getElementById('hud-flow-label');
  const btnAa = document.getElementById('btn-hud-aa');
  const btnAaClose = document.getElementById('btn-aa-close');
  const btnToc = document.getElementById('btn-reader-toc');
  const btnFs = document.getElementById('btn-reader-fs');
  const btnTranslate = document.getElementById('btn-hud-translate');
  const btnTts = document.getElementById('btn-hud-tts');
  const btnHudFab = document.getElementById('btn-reader-hud-fab');
  const edgeNavEl = document.getElementById('reader-edge-nav');
  const btnEdgePrev = document.getElementById('btn-edge-prev');
  const btnEdgeNext = document.getElementById('btn-edge-next');

  const backdropEl = document.getElementById('reader-backdrop');
  const aaSheetEl = document.getElementById('reader-aa-sheet');
  const trSheetEl = document.getElementById('reader-tr-sheet');
  const btnTrClose = document.getElementById('btn-tr-close');
  const drawerEl = document.getElementById('reader-drawer');
  const ocrMsgEl = document.getElementById('ocr-banner-msg');
  const ocrLangEl = document.getElementById('ocr-lang');
  const btnOcrBatchToggle = document.getElementById('btn-ocr-batch-toggle');
  const btnOcrRun = document.getElementById('btn-ocr-run');
  const ocrProgBar = document.getElementById('ocr-progress-bar');
  const ocrProgFill = document.getElementById('ocr-progress-fill');
  const ocrBatchPanel = document.getElementById('ocr-batch-panel');
  const btnOcrPlus10 = document.getElementById('btn-ocr-plus10');
  const btnOcrPlus20 = document.getElementById('btn-ocr-plus20');
  const ocrRangeFrom = document.getElementById('ocr-range-from');
  const ocrRangeTo = document.getElementById('ocr-range-to');
  const btnOcrRangeRun = document.getElementById('btn-ocr-range-run');
  const ocrQueueStatus = document.getElementById('ocr-queue-status');
  const ocrQueueMsg = document.getElementById('ocr-queue-msg');
  const btnOcrPause = document.getElementById('btn-ocr-pause');
  const btnOcrCancel = document.getElementById('btn-ocr-cancel');
  const ocrLookaheadChk = document.getElementById('ocr-lookahead-chk');
  const ocrResWrap = document.getElementById('ocr-result-wrap');
  const ocrResText = document.getElementById('ocr-result-text');
  const btnOcrToggle = document.getElementById('btn-ocr-toggle-text');
  const btnOcrTranslate = document.getElementById('btn-ocr-translate');
  const btnOcrTts = document.getElementById('btn-ocr-tts');
  if (ocrLookaheadChk) ocrLookaheadChk.checked = getOcrLookaheadEnabled();
  const btnDrawerClose = document.getElementById('btn-drawer-close');
  const drawerTabs = Array.from(document.querySelectorAll('[data-drawer-tab]'));

  const aaFsSlider = document.getElementById('aa-fs-slider');
  const aaFsBox = document.getElementById('aa-fs-box');
  const aaFsBubble = document.getElementById('aa-fs-bubble');
  const aaFsVal = document.getElementById('aa-fs-val');
  const aaThemeBtns = Array.from(document.querySelectorAll('[data-aa-theme]'));
  const aaLhBtns = Array.from(document.querySelectorAll('[data-aa-lh]'));

  let active = null;
  let hudOpen = false;
  let scrubDragging = false;
  let gateReleaseTimer = null;
  let wheelDecayTimer = null;
  let wheelArmTimer = null;
  let wheelPullDir = null; // 'prev' | 'next' | null
  let wheelAccum = 0;
  let sectionSwitchCooldownUntil = 0;
  let wheelArmedDir = null; // ONLY armed by an idle timer after user stops scrolling at edge
  let bilingual = null;
  let glossary = null;
  let tts = null;

  function setHudOpen(open) {
    hudOpen = Boolean(open);
    document.body.classList.toggle('reader-hud-open', hudOpen);
    if (!hudOpen) closeOverlays();
  }

  function closeOverlays() {
    aaSheetEl?.classList.remove('is-open');
    trSheetEl?.classList.remove('is-open');
    document.getElementById('reader-glossary-sheet')?.classList.remove('is-open');
    drawerEl?.classList.remove('is-open');
    backdropEl?.classList.remove('is-open');
  }

  function openAaSheet() {
    syncAaSheetUI();
    trSheetEl?.classList.remove('is-open');
    document.getElementById('reader-glossary-sheet')?.classList.remove('is-open');
    drawerEl?.classList.remove('is-open');
    aaSheetEl?.classList.add('is-open');
    backdropEl?.classList.add('is-open');
  }

  function openTrSheet() {
    bilingual?.hideAllPopups();
    glossary?.refreshCount?.();
    bilingual?.syncSheetUI();
    aaSheetEl?.classList.remove('is-open');
    document.getElementById('reader-glossary-sheet')?.classList.remove('is-open');
    drawerEl?.classList.remove('is-open');
    trSheetEl?.classList.add('is-open');
    backdropEl?.classList.add('is-open');
  }

  function openDrawer(tab = 'toc') {
    aaSheetEl?.classList.remove('is-open');
    trSheetEl?.classList.remove('is-open');
    document.getElementById('reader-glossary-sheet')?.classList.remove('is-open');
    switchDrawerTab(tab);
    drawerEl?.classList.add('is-open');
    backdropEl?.classList.add('is-open');
  }

  function switchDrawerTab(tab) {
    drawerTabs.forEach((t) => t.classList.toggle('is-on', t.dataset.drawerTab === tab));
    if (tocPanelEl) tocPanelEl.hidden = tab !== 'toc';
    if (bookmarksPanelEl) bookmarksPanelEl.hidden = tab !== 'bm';
    if (tab === 'bm') renderBookmarksPanel();
    else {
      renderTocPanel({ skipRefresh: true });
      refreshTocTitleIndex();
    }
  }

  function syncAaSheetUI() {
    const theme = active?.prefs.theme || document.documentElement.getAttribute('data-theme') || 'light';
    const fs = Number(active?.prefs.fontSize) || 18;
    const lh = String(active?.prefs.lineHeight || '1.78');
    aaThemeBtns.forEach((b) => b.classList.toggle('is-on', b.dataset.aaTheme === theme));
    aaLhBtns.forEach((b) => b.classList.toggle('is-on', b.dataset.aaLh === lh));
    if (aaFsSlider) {
      aaFsSlider.value = String(fs);
      const pct = ((fs - 14) / (28 - 14)) * 100;
      aaFsBox?.style.setProperty('--pct', `${pct}%`);
      if (aaFsBubble) aaFsBubble.textContent = `${fs}px`;
      if (aaFsVal) aaFsVal.textContent = String(fs);
    }
  }

  function updateProgressUI(frac, chapterText = '') {
    const clamped = Math.max(0, Math.min(1, Number(frac) || 0));
    const pct = Math.round(clamped * 100);
    if (progressEl) progressEl.textContent = `${pct}%`;
    if (ambientPctEl) ambientPctEl.textContent = `${pct}%`;
    if (ambientFillEl) ambientFillEl.style.setProperty('--read-p', clamped.toFixed(4));
    if (chapterText && ambientChapEl) ambientChapEl.textContent = chapterText;
    if (!scrubDragging && progressSlider) {
      progressSlider.value = String((clamped * 100).toFixed(1));
      rangeBox?.style.setProperty('--pct', `${(clamped * 100).toFixed(1)}%`);
      if (rangeBubble) rangeBubble.textContent = `${pct}%`;
      if (sliderLabel) sliderLabel.textContent = `${pct}%`;
    }
    if (onProgressChange) onProgressChange(clamped);
  }

  /** #085 Gate visual controller */
  function setGate(dir, pull, canGo = true) {
    const el = dir === 'prev' ? gatePrevEl : gateNextEl;
    const txt = dir === 'prev' ? gatePrevTxt : gateNextTxt;
    const other = dir === 'prev' ? gateNextEl : gatePrevEl;
    if (!el || !txt) return;
    if (other && pull > 0) {
      other.classList.remove('is-active', 'is-ready');
      other.style.setProperty('--pull', '0');
    }
    el.classList.remove('is-rel');
    el.style.setProperty('--pull', pull.toFixed(1));
    const isActive = pull > 8;
    const isReady = canGo && pull >= PULL_THRESHOLD;
    el.classList.toggle('is-active', isActive);
    el.classList.toggle('is-ready', isReady);
    if (!canGo) {
      txt.textContent = dir === 'prev' ? 'Đang ở đầu sách' : 'Đã đến cuối sách';
    } else if (isReady) {
      txt.textContent = dir === 'prev' ? 'Thả để về chương trước ✓' : 'Thả để sang chương sau ✓';
    } else {
      txt.textContent = dir === 'prev' ? 'Kéo thêm về chương trước' : 'Kéo thêm sang chương sau';
    }
  }

  function resetGate(dir) {
    const targets = dir ? [dir === 'prev' ? gatePrevEl : gateNextEl] : [gatePrevEl, gateNextEl];
    targets.forEach((el) => {
      if (!el) return;
      el.classList.add('is-rel');
      el.style.setProperty('--pull', '0');
      el.classList.remove('is-active', 'is-ready');
    });
  }

  function updateEdgeNav() {
    if (!edgeNavEl) return;
    if (!active) {
      edgeNavEl.hidden = true;
      return;
    }
    let atTop = false;
    let atBottom = false;
    if (active.mode === 'foliate' && active.prefs.flow === 'scrolled') {
      const r = active.view?.renderer;
      if (!r || typeof r.start !== 'number' || typeof r.viewSize !== 'number') {
        edgeNavEl.hidden = true;
        return;
      }
      atTop = r.start <= 12;
      atBottom = r.viewSize <= r.size + 4 || r.end >= r.viewSize - 28;
    } else if ((active.mode === 'docx' || active.mode === 'web' || (active.mode === 'text' && active.renderTextChapter)) && stageEl) {
      const max = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
      atTop = stageEl.scrollTop <= 12;
      atBottom = max <= 4 || stageEl.scrollTop >= max - 28;
    } else {
      edgeNavEl.hidden = true;
      return;
    }
    const canPrev = canMoveSection('prev');
    const canNext = canMoveSection('next');
    const show = (atTop && canPrev) || (atBottom && canNext);
    edgeNavEl.hidden = !show;
    if (btnEdgePrev) {
      btnEdgePrev.hidden = !(atTop && canPrev);
      btnEdgePrev.disabled = !canPrev;
    }
    if (btnEdgeNext) {
      btnEdgeNext.hidden = !(atBottom && canNext);
      btnEdgeNext.disabled = !canNext;
    }
  }

  function getAdjacentSectionIndex(dir) {
    const v = active?.view;
    if (!v?.book?.sections) return null;
    const curIdx = active.sectionIndex ?? 0;
    const step = dir === 'next' ? 1 : -1;
    for (let i = curIdx + step; i >= 0 && i < v.book.sections.length; i += step) {
      if (v.book.sections[i]?.linear !== 'no') return i;
    }
    return null;
  }

  /**
   * Switch chapter cleanly:
   * - via scroll/pull UP (`toEnd: true`) -> lands at the END of the previous chapter (anchor: 1)
   * - via scroll/pull DOWN, TOC drawer, or buttons -> lands at the TOP of the chapter (anchor: 0)
   */
  async function triggerSectionMove(dir, { toEnd = false } = {}) {
    if (!active) return;
    const resetMoveState = () => {
      sectionSwitchCooldownUntil = Date.now() + 800;
      clearTimeout(wheelArmTimer);
      clearTimeout(wheelDecayTimer);
      wheelPullDir = null;
      wheelArmedDir = null;
      wheelAccum = 0;
      resetGate();
      try { navigator.vibrate?.(12); } catch (_) {}
    };
    if (active.mode === 'foliate' && active.view?.renderer) {
      const targetIdx = getAdjacentSectionIndex(dir);
      if (targetIdx == null) {
        if (onToast) onToast(dir === 'prev' ? 'Đang ở chương đầu tiên' : 'Đã đến cuối sách');
        return;
      }
      resetMoveState();
      await active.view.renderer.goTo({ index: targetIdx, anchor: dir === 'prev' && toEnd ? 1 : 0 });
    } else if (active.mode === 'docx' && active.renderDocxChapter) {
      if (!canMoveSection(dir)) {
        if (onToast) onToast(dir === 'prev' ? 'Đang ở chương đầu tiên' : 'Đã đến cuối sách');
        return;
      }
      resetMoveState();
      active.renderDocxChapter(active.sectionIndex + (dir === 'next' ? 1 : -1), { toEnd: dir === 'prev' && toEnd });
    } else if (active.mode === 'text' && active.renderTextChapter) {
      if (!canMoveSection(dir)) {
        if (onToast) onToast(dir === 'prev' ? 'Đang ở chương đầu tiên' : 'Đã đến cuối sách');
        return;
      }
      resetMoveState();
      active.renderTextChapter(active.sectionIndex + (dir === 'next' ? 1 : -1), { toEnd: dir === 'prev' && toEnd });
    } else if (active.mode === 'web' && active.renderWebChapter) {
      const targetUrl = dir === 'next' ? active.webNextUrl : active.webPrevUrl;
      if (!targetUrl) {
        if (onToast) onToast(dir === 'prev' ? 'Đang ở chương đầu tiên' : 'Đã đến cuối sách');
        return;
      }
      resetMoveState();
      await active.renderWebChapter(targetUrl, { toEnd: dir === 'prev' && toEnd });
    } else {
      return;
    }
    setHudOpen(false);
    updateEdgeNav();
  }

  function canMoveSection(dir) {
    if (!active) return false;
    if (active.mode === 'foliate') return getAdjacentSectionIndex(dir) != null;
    if (active.mode === 'docx') {
      const total = active.docxData?.chapters?.length || 0;
      const cur = active.sectionIndex ?? 0;
      return dir === 'next' ? cur < total - 1 : cur > 0;
    }
    if (active.mode === 'text' && active.textData?.chapters?.length > 1) {
      const total = active.textData.chapters.length;
      const cur = active.sectionIndex ?? 0;
      return dir === 'next' ? cur < total - 1 : cur > 0;
    }
    if (active.mode === 'web') {
      return Boolean(dir === 'next' ? active.webNextUrl : active.webPrevUrl);
    }
    return false;
  }

  async function advanceChapterForTts() {
    if (!active) return false;
    if (active.mode === 'pdf') {
      if ((active.pageNum || 1) < (active.numPages || 1)) {
        await active.renderPdfPage?.((active.pageNum || 1) + 1);
        return true;
      }
      return false;
    }
    if (!canMoveSection('next')) return false;
    await triggerSectionMove('next');
    return true;
  }

  /** Detect clean single-tap (no selection, no link/button, no drag) to toggle HUD */
  function attachTapToggle(targetDoc) {
    let downX = 0;
    let downY = 0;
    let downTime = 0;
    targetDoc.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      downX = e.clientX;
      downY = e.clientY;
      downTime = Date.now();
    }, { passive: true });
    targetDoc.addEventListener('pointerup', (e) => {
      if (Date.now() - downTime > 320) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 10) return;
      const interactive = e.target?.closest?.('a, button, input, textarea, select, summary, .ttv-bi-edit, .ttv-bi-dst.is-err, .u012, .u336-sheet, .u275-drawer, .u220-tip, .u220-card, .tts-player, .reader-ocr-banner, .reader-hud-top, .reader-hud-bottom');
      if (interactive) return;
      const sel = targetDoc.getSelection?.() || window.getSelection?.();
      if (sel && sel.toString().trim().length > 0) return;
      setHudOpen(!hudOpen);
    }, { passive: true });
  }

  /** Attach #085 Overscroll Gate inside a foliate chapter iframe/document
   *  Uses foliate-paginator PUBLIC getters (start/end/viewSize) — shadowRoot is closed!
   */
  function attachFoliateGate(doc) {
    if (!active || active.mode !== 'foliate') return;
    const getRenderer = () => active?.view?.renderer || null;
    const isAtEdge = (dir) => {
      const r = getRenderer();
      if (!r || typeof r.start !== 'number' || typeof r.viewSize !== 'number') return false;
      if (dir === 'prev') return r.start <= 12;
      return r.viewSize <= r.size + 4 || r.end >= r.viewSize - 28;
    };

    // Touch drag (Android / iOS / Touch screen)
    // STRICT STOP-AT-EDGE: a touch gesture must START already at the boundary to pull across.
    let touchStartY = null;
    let touchStartEdge = null; // 'prev' | 'next' | 'both' | null
    let activeDir = null;
    let currentPull = 0;
    doc.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1 || active?.prefs.flow !== 'scrolled') return;
      if (Date.now() < sectionSwitchCooldownUntil) {
        touchStartY = null;
        return;
      }
      touchStartY = getTouchY(e.touches[0]);
      const atPrev = isAtEdge('prev');
      const atNext = isAtEdge('next');
      touchStartEdge = atPrev && atNext ? 'both' : atPrev ? 'prev' : atNext ? 'next' : null;
      activeDir = null;
      currentPull = 0;
    }, { passive: true });
    doc.addEventListener('touchmove', (e) => {
      if (touchStartY == null || e.touches.length !== 1 || active?.prefs.flow !== 'scrolled') return;
      const dy = getTouchY(e.touches[0]) - touchStartY;
      const allowPrev = touchStartEdge === 'prev' || touchStartEdge === 'both';
      const allowNext = touchStartEdge === 'next' || touchStartEdge === 'both';
      if (dy > 10 && allowPrev && isAtEdge('prev')) {
        activeDir = 'prev';
        currentPull = rubberPull(dy * TOUCH_PULL_GAIN);
        setGate('prev', currentPull, canMoveSection('prev'));
      } else if (dy < -10 && allowNext && isAtEdge('next')) {
        activeDir = 'next';
        currentPull = rubberPull(-dy * TOUCH_PULL_GAIN);
        setGate('next', currentPull, canMoveSection('next'));
      } else if (activeDir) {
        resetGate(activeDir);
        activeDir = null;
        currentPull = 0;
      }
    }, { passive: true });
    const resetTouch = () => {
      resetGate(activeDir);
      touchStartY = null;
      touchStartEdge = null;
      activeDir = null;
      currentPull = 0;
    };
    const finishTouch = () => {
      if (activeDir && currentPull >= PULL_THRESHOLD && canMoveSection(activeDir)) {
        const dir = activeDir;
        resetTouch();
        // Pulling UP into previous chapter lands at the END of that chapter
        triggerSectionMove(dir, { toEnd: dir === 'prev' });
      } else {
        resetTouch();
      }
    };
    doc.addEventListener('touchend', finishTouch, { passive: true });
    doc.addEventListener('touchcancel', resetTouch, { passive: true });

    // Mouse / Trackpad wheel overscroll (PC) — mathematically GUARANTEED stop-at-edge:
    // 1. onWheel NEVER arms itself. Only wheelArmTimer (420ms of silence AFTER stopping at edge) arms it.
    // 2. Each single wheel event adds at most 55 units (~39% ring), so 1 huge fast flick NEVER skips a chapter.
    const scheduleArm = (dir) => {
      clearTimeout(wheelArmTimer);
      wheelArmTimer = setTimeout(() => {
        if (!active || active.mode !== 'foliate' || active.prefs.flow !== 'scrolled') return;
        if (isAtEdge(dir) && canMoveSection(dir)) {
          wheelArmedDir = dir;
        }
      }, 420);
    };

    const onWheel = (e) => {
      if (active?.prefs.flow !== 'scrolled') return;
      if (Math.abs(e.deltaY) < 4) return;
      const now = Date.now();
      if (now < sectionSwitchCooldownUntil) return;

      const dir = e.deltaY > 0 ? 'next' : 'prev';
      if (!isAtEdge(dir)) {
        clearTimeout(wheelArmTimer);
        clearTimeout(wheelDecayTimer);
        wheelPullDir = null;
        wheelArmedDir = null;
        wheelAccum = 0;
        resetGate();
        return;
      }

      // Not yet armed -> this scroll gesture is arriving at / bouncing on the edge: STOP here.
      if (wheelArmedDir !== dir) {
        updateEdgeNav();
        scheduleArm(dir);
        return;
      }

      // Armed after a true pause at the edge -> fill ring across deliberate ticks (cap per tick!).
      if (wheelPullDir !== dir) { wheelPullDir = dir; wheelAccum = 0; }
      const step = Math.min(55, Math.abs(e.deltaY) * 0.6);
      wheelAccum = Math.min(280, wheelAccum + step);
      const pull = rubberPull(wheelAccum);
      const canGo = canMoveSection(dir);
      setGate(dir, pull, canGo);
      clearTimeout(wheelDecayTimer);
      if (pull >= PULL_THRESHOLD && canGo) {
        const moveDir = dir;
        wheelPullDir = null;
        wheelArmedDir = null;
        wheelAccum = 0;
        setTimeout(() => {
          resetGate(moveDir);
          // Scrolling UP into previous chapter lands at the END; DOWN lands at the TOP
          triggerSectionMove(moveDir, { toEnd: moveDir === 'prev' });
        }, 120);
        return;
      }
      wheelDecayTimer = setTimeout(() => {
        wheelPullDir = null;
        wheelAccum = 0;
        resetGate();
        scheduleArm(dir);
      }, 950);
    };
    doc.addEventListener('wheel', onWheel, { passive: true });

    // Keyboard shortcuts inside iframe too
    doc.addEventListener('keydown', handleReaderKeydown);

    // Bind public scroll listener once on renderer
    const r = getRenderer();
    if (r && !r.dataset.ttvScrollBound) {
      r.dataset.ttvScrollBound = '1';
      let lastStart = r.start || 0;
      r.addEventListener('scroll', () => {
        const cur = r.start || 0;
        if (Math.abs(cur - lastStart) > 2) {
          // Real scroll movement disarms edge gate so inertia always stops at boundary
          if (wheelArmedDir) {
            wheelArmedDir = null;
            wheelPullDir = null;
            wheelAccum = 0;
            resetGate();
          }
          if (isAtEdge('next')) scheduleArm('next');
          else if (isAtEdge('prev')) scheduleArm('prev');
        }
        if (hudOpen && Math.abs(cur - lastStart) > 28) setHudOpen(false);
        lastStart = cur;
        updateEdgeNav();
        if (active?.mode === 'foliate' && Math.abs(cur) >= 0) {
          scheduleSave(active.currentLocation, active.currentFraction);
        }
      });
    }
  }

  function handleReaderKeydown(e) {
    if (!document.body.classList.contains('is-reading')) return;
    const tag = e.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.key === 'h' || e.key === 'H' || e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      setHudOpen(!hudOpen);
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      openDrawer('toc');
    } else if (e.key === 'b' || e.key === 'B') {
      e.preventDefault();
      toggleBookmark();
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      btnFs?.click();
    } else if (e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      openTrSheet();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      if (tts?.isOpen()) tts.togglePlayPause();
      else tts?.openAndStart({ autoPlay: true });
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      if (active?.mode === 'foliate') {
        e.preventDefault();
        if (active.prefs.flow === 'scrolled') triggerSectionMove('next');
        else active.view?.next();
      } else if (active?.mode === 'pdf') {
        e.preventDefault();
        active.renderPdfPage?.(active.pageNum + 1);
      } else if (active?.mode === 'comic' && active.comicCtrl) {
        e.preventDefault();
        if (active.comicCtrl.getDir() === 'rtl') active.comicCtrl.prevPage();
        else active.comicCtrl.nextPage();
      } else if (active?.mode === 'docx' && active.renderDocxChapter) {
        e.preventDefault();
        active.renderDocxChapter(active.sectionIndex + 1);
      } else if (active?.mode === 'text' && active.renderTextChapter) {
        e.preventDefault();
        active.renderTextChapter(active.sectionIndex + 1);
      } else if (active?.mode === 'web') {
        e.preventDefault();
        triggerSectionMove('next');
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      if (active?.mode === 'foliate') {
        e.preventDefault();
        if (active.prefs.flow === 'scrolled') triggerSectionMove('prev');
        else active.view?.prev();
      } else if (active?.mode === 'pdf') {
        e.preventDefault();
        active.renderPdfPage?.(active.pageNum - 1);
      } else if (active?.mode === 'comic' && active.comicCtrl) {
        e.preventDefault();
        if (active.comicCtrl.getDir() === 'rtl') active.comicCtrl.nextPage();
        else active.comicCtrl.prevPage();
      } else if (active?.mode === 'docx' && active.renderDocxChapter) {
        e.preventDefault();
        active.renderDocxChapter(active.sectionIndex - 1);
      } else if (active?.mode === 'text' && active.renderTextChapter) {
        e.preventDefault();
        active.renderTextChapter(active.sectionIndex - 1);
      } else if (active?.mode === 'web') {
        e.preventDefault();
        triggerSectionMove('prev');
      }
    }
  }

  /** Attach #085 Overscroll Gate on `stageEl` for DOCX and Web chapters (bound once). */
  function attachStageOverscrollGate(el) {
    if (!el || el.dataset.ttvStageGateBound) return;
    el.dataset.ttvStageGateBound = '1';
    const isStageChapMode = () => active && (
      active.mode === 'docx' ||
      active.mode === 'web' ||
      (active.mode === 'text' && Boolean(active.renderTextChapter))
    );
    const isAtEdge = (dir) => {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      if (dir === 'prev') return el.scrollTop <= 12;
      return max <= 4 || el.scrollTop >= max - 28;
    };

    let touchStartY = null;
    let touchStartEdge = null;
    let activeDir = null;
    let currentPull = 0;

    el.addEventListener('touchstart', (e) => {
      if (!isStageChapMode() || e.touches.length !== 1) return;
      if (Date.now() < sectionSwitchCooldownUntil) {
        touchStartY = null;
        return;
      }
      touchStartY = getTouchY(e.touches[0]);
      const atPrev = isAtEdge('prev');
      const atNext = isAtEdge('next');
      touchStartEdge = atPrev && atNext ? 'both' : atPrev ? 'prev' : atNext ? 'next' : null;
      activeDir = null;
      currentPull = 0;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (!isStageChapMode() || touchStartY == null || e.touches.length !== 1) return;
      const dy = getTouchY(e.touches[0]) - touchStartY;
      const allowPrev = touchStartEdge === 'prev' || touchStartEdge === 'both';
      const allowNext = touchStartEdge === 'next' || touchStartEdge === 'both';
      if (dy > 10 && allowPrev && isAtEdge('prev')) {
        activeDir = 'prev';
        currentPull = rubberPull(dy * TOUCH_PULL_GAIN);
        setGate('prev', currentPull, canMoveSection('prev'));
      } else if (dy < -10 && allowNext && isAtEdge('next')) {
        activeDir = 'next';
        currentPull = rubberPull(-dy * TOUCH_PULL_GAIN);
        setGate('next', currentPull, canMoveSection('next'));
      } else if (activeDir) {
        resetGate(activeDir);
        activeDir = null;
        currentPull = 0;
      }
    }, { passive: true });
    const resetTouch = () => {
      resetGate(activeDir);
      touchStartY = null;
      touchStartEdge = null;
      activeDir = null;
      currentPull = 0;
    };
    const finishTouch = () => {
      if (isStageChapMode() && activeDir && currentPull >= PULL_THRESHOLD && canMoveSection(activeDir)) {
        const dir = activeDir;
        resetTouch();
        triggerSectionMove(dir, { toEnd: dir === 'prev' });
      } else {
        resetTouch();
      }
    };
    el.addEventListener('touchend', finishTouch, { passive: true });
    el.addEventListener('touchcancel', resetTouch, { passive: true });

    const scheduleArm = (dir) => {
      clearTimeout(wheelArmTimer);
      wheelArmTimer = setTimeout(() => {
        if (!isStageChapMode()) return;
        if (isAtEdge(dir) && canMoveSection(dir)) {
          wheelArmedDir = dir;
        }
      }, 420);
    };
    el.addEventListener('wheel', (e) => {
      if (!isStageChapMode() || Math.abs(e.deltaY) < 4) return;
      if (Date.now() < sectionSwitchCooldownUntil) return;
      const dir = e.deltaY > 0 ? 'next' : 'prev';
      if (!isAtEdge(dir)) {
        clearTimeout(wheelArmTimer);
        clearTimeout(wheelDecayTimer);
        wheelPullDir = null;
        wheelArmedDir = null;
        wheelAccum = 0;
        resetGate();
        return;
      }
      if (wheelArmedDir !== dir) {
        updateEdgeNav();
        scheduleArm(dir);
        return;
      }
      if (wheelPullDir !== dir) { wheelPullDir = dir; wheelAccum = 0; }
      const step = Math.min(55, Math.abs(e.deltaY) * 0.6);
      wheelAccum = Math.min(280, wheelAccum + step);
      const pull = rubberPull(wheelAccum);
      const canGo = canMoveSection(dir);
      setGate(dir, pull, canGo);
      clearTimeout(wheelDecayTimer);
      if (pull >= PULL_THRESHOLD && canGo) {
        const moveDir = dir;
        wheelPullDir = null;
        wheelArmedDir = null;
        wheelAccum = 0;
        setTimeout(() => {
          resetGate(moveDir);
          triggerSectionMove(moveDir, { toEnd: moveDir === 'prev' });
        }, 120);
        return;
      }
      wheelDecayTimer = setTimeout(() => {
        wheelPullDir = null;
        wheelAccum = 0;
        resetGate();
        scheduleArm(dir);
      }, 950);
    }, { passive: true });

    let lastTop = el.scrollTop || 0;
    el.addEventListener('scroll', () => {
      if (!isStageChapMode()) return;
      const cur = el.scrollTop || 0;
      if (Math.abs(cur - lastTop) > 2) {
        if (wheelArmedDir) {
          wheelArmedDir = null;
          wheelPullDir = null;
          wheelAccum = 0;
          resetGate();
        }
        if (isAtEdge('next')) scheduleArm('next');
        else if (isAtEdge('prev')) scheduleArm('prev');
      }
      lastTop = cur;
      updateEdgeNav();
    }, { passive: true });
  }

  function showFirstTimeHint() {
    if (!tapHintEl) return;
    try {
      if (localStorage.getItem(HINT_KEY) === '1') return;
      localStorage.setItem(HINT_KEY, '1');
    } catch (_) {}
    tapHintEl.classList.add('is-show');
    setTimeout(() => tapHintEl.classList.remove('is-show'), 2400);
  }

  function enterFullscreenChrome() {
    document.body.classList.add('is-reading');
    setHudOpen(false);
    showFirstTimeHint();
  }

  function exitFullscreenChrome() {
    flushSave();
    document.body.classList.remove('is-reading', 'reader-hud-open');
    if (edgeNavEl) edgeNavEl.hidden = true;
    bilingual?.hideAllPopups();
    tts?.close();
    closeOverlays();
    resetGate();
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  function clearStage() {
    if (active && stageEl && stageEl.clientHeight > 0) flushSave();
    bilingual?.clear();
    tts?.clear();
    if (!active) return;
    clearTimeout(active.saveTimer);
    clearTimeout(gateReleaseTimer);
    clearTimeout(wheelDecayTimer);
    clearTimeout(wheelArmTimer);
    wheelPullDir = null;
    wheelArmedDir = null;
    wheelAccum = 0;
    if (active.scrollHandler && stageEl) stageEl.removeEventListener('scroll', active.scrollHandler);
    if (active.pdfObserver) {
      try { active.pdfObserver.disconnect(); } catch (_) {}
    }
    if (active.view) {
      try { active.view.close(); } catch (_) {}
      active.view.remove();
    }
    if (active.pdfDoc) {
      try { active.pdfDoc.destroy(); } catch (_) {}
    }
    if (active.comicCtrl) {
      try { active.comicCtrl.destroy(); } catch (_) {}
    }
    if (active.docxData) {
      try { active.docxData.destroy(); } catch (_) {}
    }
    if (active.ocrLookaheadTimer) {
      clearTimeout(active.ocrLookaheadTimer);
      active.ocrLookaheadTimer = null;
    }
    if (active.ocrQueue) {
      try { active.ocrQueue.destroy(); } catch (_) {}
      active.ocrQueue = null;
    }
    if (active.ocrAbort) {
      try { active.ocrAbort.abort(); } catch (_) {}
    }
    if (active.webPrefetchAbort) {
      try { active.webPrefetchAbort.abort(); } catch (_) {}
      active.webPrefetchAbort = null;
    }
    if (stageEl) {
      stageEl.replaceChildren();
      stageEl.classList.remove('is-foliate', 'is-comic');
    }
    if (ocrBannerEl) ocrBannerEl.hidden = true;
    if (ocrProgBar) ocrProgBar.hidden = true;
    if (ocrBatchPanel) ocrBatchPanel.hidden = true;
    if (ocrQueueStatus) ocrQueueStatus.hidden = true;
    btnOcrBatchToggle?.setAttribute('aria-expanded', 'false');
    if (ocrResWrap) ocrResWrap.hidden = true;
    active = null;
  }

  function captureReadAnchor() {
    if (!active) return null;
    const savedAt = Date.now();
    if (active.mode === 'text') {
      const rawAnchor = {
        mode: 'text',
        ...captureScrollBlockAnchor(stageEl, stageEl),
        savedAt
      };
      if (active.renderTextChapter) rawAnchor.chapterIdx = active.sectionIndex ?? 0;
      return normalizeReadAnchor(rawAnchor);
    }
    if (active.mode === 'docx') {
      return normalizeReadAnchor({
        mode: 'docx',
        chapterIdx: active.sectionIndex ?? 0,
        ...captureScrollBlockAnchor(stageEl, stageEl),
        savedAt
      });
    }
    if (active.mode === 'web') {
      const bodyRoot = stageEl?.querySelector('.web-chap-body') || stageEl;
      return normalizeReadAnchor({
        mode: 'web',
        url: typeof active.currentLocation === 'string' ? active.currentLocation : '',
        ...captureScrollBlockAnchor(stageEl, bodyRoot),
        savedAt
      });
    }
    if (active.mode === 'foliate') {
      const raw = {
        mode: 'foliate',
        cfi: typeof active.currentLocation === 'string' ? active.currentLocation : '',
        sectionIndex: active.sectionIndex ?? 0,
        savedAt
      };
      const r = active.view?.renderer;
      if (active.prefs.flow === 'scrolled' && r && typeof r.start === 'number' && typeof r.viewSize === 'number') {
        const max = Math.max(0, r.viewSize - (r.size || 0));
        raw.scrollRatio = max > 0 ? clamp01(r.start / max) : 0;
        const doc = active.currentDocCtx?.root;
        const blocks = collectAnchorBlocks(doc);
        for (let i = 0; i < blocks.length; i++) {
          const rect = blocks[i].getBoundingClientRect();
          if (rect.height <= 0) continue;
          if (rect.bottom > r.start + 8) {
            raw.blockIndex = i;
            raw.blockOffset = clamp01((r.start - rect.top) / rect.height);
            break;
          }
        }
      }
      return normalizeReadAnchor(raw);
    }
    if (active.mode === 'pdf') {
      const max = stageEl ? Math.max(0, stageEl.scrollHeight - stageEl.clientHeight) : 0;
      return normalizeReadAnchor({
        mode: 'pdf',
        pageNum: active.pageNum || 1,
        scrollRatio: (active.prefs.flow === 'scrolled' && max > 0) ? clamp01(stageEl.scrollTop / max) : 0,
        savedAt
      });
    }
    if (active.mode === 'comic') {
      return normalizeReadAnchor({
        mode: 'comic',
        pageNum: active.pageNum || 1,
        savedAt
      });
    }
    return null;
  }

  function persistReadState(extra = {}) {
    if (!active) return Promise.resolve();
    const now = Date.now();
    const id = active.meta.id;
    const location = active.currentLocation ?? null;
    const progress = active.currentFraction ?? 0;
    const lastChapter = active.currentChapter || '';
    const readAnchor = active.currentReadAnchor || null;
    active.meta.location = location;
    active.meta.progress = progress;
    active.meta.lastChapter = lastChapter;
    active.meta.readAnchor = readAnchor;
    active.meta.lastOpenedAt = now;
    writeLocalAnchor(id, { location, progress, lastChapter, readAnchor, savedAt: now });
    return updateBook(id, {
      location,
      progress,
      lastChapter,
      readAnchor,
      lastOpenedAt: now,
      ...extra
    }).catch(() => {});
  }

  function scheduleSave(location, fraction, extra = {}) {
    if (!active) return;
    active.currentLocation = location;
    active.currentFraction = Math.max(0, Math.min(1, Number(fraction) || 0));
    const anchor = captureReadAnchor();
    if (anchor) active.currentReadAnchor = anchor;
    updateProgressUI(active.currentFraction, active.currentChapter || '');

    const now = Date.now();
    active.meta.location = active.currentLocation ?? null;
    active.meta.progress = active.currentFraction;
    active.meta.lastChapter = active.currentChapter || '';
    active.meta.readAnchor = active.currentReadAnchor || null;
    active.meta.lastOpenedAt = now;
    writeLocalAnchor(active.meta.id, {
      location: active.meta.location,
      progress: active.meta.progress,
      lastChapter: active.meta.lastChapter,
      readAnchor: active.meta.readAnchor,
      savedAt: now
    });

    clearTimeout(active.saveTimer);
    active.saveTimer = setTimeout(() => {
      if (active) active.saveTimer = null;
      persistReadState(extra);
    }, 300);
  }

  function flushSave() {
    if (!active) return Promise.resolve();
    clearTimeout(active.saveTimer);
    active.saveTimer = null;
    if (stageEl && stageEl.clientHeight > 0 && document.body.classList.contains('is-reading')) {
      const anchor = captureReadAnchor();
      if (anchor) active.currentReadAnchor = anchor;
    }
    return persistReadState();
  }

  function isCurrentBookmarked() {
    if (!active) return false;
    const locKey = String(active.currentLocation ?? '');
    return active.bookmarks.some((b) => b.kind !== 'highlight' && String(b.location ?? '') === locKey);
  }

  function emitBookmarkUI() {
    if (active && onBookmarkState) onBookmarkState(isCurrentBookmarked(), active.bookmarks.length);
  }

  function resolveTocItemChapterInfo(item) {
    if (!active || !item) return { chapterId: '', blocks: [] };
    if (active.mode === 'text') {
      const idx = Number(item.href);
      return {
        chapterId: Number.isInteger(idx) ? `txt:${idx}` : '',
        blocks: Number.isInteger(idx) ? (active.textChapters?.[idx]?.blocks || []) : []
      };
    }
    if (active.mode === 'docx') {
      const idx = Number(item.href);
      return { chapterId: Number.isInteger(idx) ? `docx:${idx}` : '', blocks: [] };
    }
    if (active.mode === 'web') {
      return { chapterId: item.href ? `web:${makeWebChapterId(item.href)}` : '', blocks: [] };
    }
    if (active.mode === 'foliate' && active.view?.book?.resolveHref && item.href) {
      const raw = String(item.href).trim();
      const cands = [raw];
      try {
        const dec = decodeURIComponent(raw);
        if (dec && !cands.includes(dec)) cands.push(dec);
      } catch (_) {}
      const stripped = raw.replace(/^(?:\.\/)+/, '');
      if (stripped && !cands.includes(stripped)) cands.push(stripped);
      for (const c of cands) {
        try {
          const hit = active.view.book.resolveHref(c);
          if (hit && Number.isInteger(hit.index)) {
            return { chapterId: `sec:${hit.index}`, blocks: [] };
          }
        } catch (_) {}
      }
    }
    return { chapterId: '', blocks: [] };
  }

  let tocRefreshInFlight = false;
  async function refreshTocTitleIndex() {
    const cur = active;
    if (!cur?.meta?.id || cur.mode === 'comic' || tocRefreshInFlight) return;
    tocRefreshInFlight = true;
    try {
      const records = await getTranslationsByBook(cur.meta.id).catch(() => []);
      if (active !== cur) return;
      cur.tocTitleIndex = buildChapterTitleIndex(records, {
        preferredTargetLang: getTranslatePrefs().targetLang || 'vi'
      });
      renderTocPanel({ skipRefresh: true });
    } finally {
      tocRefreshInFlight = false;
    }
  }

  function renderTocPanel({ skipRefresh = false } = {}) {
    if (!tocPanelEl || !active) return;
    tocPanelEl.replaceChildren();
    const toc = active.view?.book?.toc || active.toc || [];
    if (!toc.length) {
      const p = document.createElement('p');
      p.className = 'status-note';
      p.textContent = active.mode === 'pdf'
        ? `Tài liệu PDF gồm ${active.numPages} trang — dùng thanh kéo bên dưới để nhảy nhanh.`
        : 'Sách này không có mục lục chương nhúng.';
      tocPanelEl.append(p);
      return;
    }
    if (!skipRefresh && !active.tocTitleIndex && active.mode !== 'comic') {
      refreshTocTitleIndex();
    }
    const flatToc = flattenTocItems(toc);
    const curHrefNorm = normalizeTocHref(active.currentTocHref);
    const curHrefBase = curHrefNorm.split('#', 1)[0];
    const jumpFoliateToc = async (href) => {
      if (!active?.view) return;
      const raw = String(href || '').trim();
      const candidates = [raw];
      try {
        const dec = decodeURIComponent(raw);
        if (dec && !candidates.includes(dec)) candidates.push(dec);
      } catch (_) {}
      const stripped = raw.replace(/^(?:\.\/)+/, '');
      if (stripped && !candidates.includes(stripped)) candidates.push(stripped);
      const book = active.view.book;
      if (typeof book?.resolveHref === 'function') {
        for (const c of candidates) {
          try {
            const resolved = book.resolveHref(c);
            if (resolved) {
              await active.view.goTo(c);
              return;
            }
          } catch (_) {}
        }
      }
      for (const c of candidates) {
        try {
          await active.view.goTo(c);
          return;
        } catch (_) {}
      }
      onToast?.('Không tìm thấy vị trí chương này trong sách');
    };
    const ul = document.createElement('ul');
    ul.className = 'drawer-list';
    flatToc.forEach((item) => {
      const li = document.createElement('li');
      li.className = 'drawer-item u275-item';
      if (item.depth > 0) li.dataset.depth = String(Math.min(6, item.depth));
      const itemNorm = normalizeTocHref(item.href);
      const itemBase = itemNorm.split('#', 1)[0];
      const isCur = active.currentTocHref !== null && active.currentTocHref !== undefined && (
        item.href === active.currentTocHref ||
        (curHrefNorm && itemNorm === curHrefNorm) ||
        (active.mode === 'foliate' && curHrefBase && itemBase === curHrefBase && !itemNorm.includes('#'))
      );
      if (isCur) {
        li.classList.add('is-current');
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'drawer-jump';
      const rawLabel = item.label || 'Chương';
      const { chapterId, blocks } = resolveTocItemChapterInfo(item);
      const displayLabel = active.tocTitleIndex
        ? resolveTranslatedTocLabel(rawLabel, {
            blocks,
            translationIndex: active.tocTitleIndex.translationIndex,
            chapterFirstDstMap: active.tocTitleIndex.chapterFirstDstMap,
            chapterId
          })
        : rawLabel;
      btn.textContent = displayLabel;
      if (displayLabel !== rawLabel) btn.title = rawLabel;
      btn.addEventListener('click', () => {
        if (active.mode === 'docx' && active.renderDocxChapter) {
          active.renderDocxChapter(item.href);
        } else if (active.mode === 'text' && active.renderTextChapter) {
          active.renderTextChapter(item.href);
        } else if (active.mode === 'web' && active.renderWebChapter) {
          active.renderWebChapter(item.href);
        } else if (active.mode === 'comic' && active.openMangaDexChapter) {
          const curActive = active;
          active.openMangaDexChapter(item.href).catch((err) => {
            if (active === curActive) onToast?.(err?.message || 'Không tải được chương MangaDex');
          });
        } else if (active.mode === 'comic' && active.comicCtrl) {
          active.comicCtrl.goToPage(item.href);
        } else {
          jumpFoliateToc(item.href);
        }
        closeOverlays();
        setHudOpen(false);
      });
      li.append(btn);
      ul.append(li);
    });
    tocPanelEl.append(ul);
  }

  function renderBookmarksPanel() {
    if (!bookmarksPanelEl || !active) return;
    bookmarksPanelEl.replaceChildren();
    if (!active.bookmarks.length) {
      const empty = document.createElement('p');
      empty.className = 'status-note';
      empty.textContent = 'Chưa có dấu trang nào. Chạm giữa màn hình → bấm biểu tượng ruy băng để lưu vị trí.';
      bookmarksPanelEl.append(empty);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'drawer-list';
    active.bookmarks.forEach((bm) => {
      const li = document.createElement('li');
      li.className = 'drawer-item';
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'drawer-jump';
      const t = document.createElement('span');
      if (bm.kind === 'highlight') {
        const tag = document.createElement('em');
        tag.className = 'drawer-hl-tag';
        tag.textContent = 'Tô sáng';
        t.append(tag, document.createTextNode(bm.label || 'Đoạn đã tô sáng'));
      } else {
        t.textContent = bm.label || 'Vị trí đã lưu';
      }
      const s = document.createElement('small');
      s.textContent = bm.note
        ? `${bm.snippet ? bm.snippet.slice(0, 72) + ' → ' : ''}${bm.note}`
        : (bm.snippet || `${Math.round((bm.fraction || 0) * 100)}%`);
      jump.append(t, s);
      jump.addEventListener('click', () => {
        jumpToLocation(bm.location);
        closeOverlays();
        setHudOpen(false);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-mini';
      del.textContent = 'Gỡ';
      del.addEventListener('click', async () => {
        await deleteBookmark(bm.id);
        active.bookmarks = active.bookmarks.filter((x) => x.id !== bm.id);
        renderBookmarksPanel();
        emitBookmarkUI();
      });
      li.append(jump, del);
      list.append(li);
    });
    bookmarksPanelEl.append(list);
  }

  async function toggleBookmark() {
    if (!active) return null;
    const locKey = String(active.currentLocation ?? '');
    const existing = active.bookmarks.find((b) => b.kind !== 'highlight' && String(b.location ?? '') === locKey);
    if (existing) {
      await deleteBookmark(existing.id);
      active.bookmarks = active.bookmarks.filter((b) => b.id !== existing.id);
      if (onToast) onToast('Đã gỡ dấu trang');
    } else {
      const pct = Math.round((active.currentFraction || 0) * 100);
      const label = active.mode === 'pdf'
        ? `Trang ${active.pageNum}/${active.numPages}`
        : `${active.currentChapter || active.meta.title} (${pct}%)`;
      const record = await addBookmark({
        bookId: active.meta.id,
        location: active.currentLocation,
        fraction: active.currentFraction || 0,
        label,
        snippet: active.currentSnippet || ''
      });
      active.bookmarks = [record, ...active.bookmarks];
      if (onToast) onToast(`Đã lưu dấu trang: ${label}`);
    }
    await updateBook(active.meta.id, { bookmarkCount: active.bookmarks.length }).catch(() => {});
    const state = { active: isCurrentBookmarked(), count: active.bookmarks.length };
    emitBookmarkUI();
    return state;
  }

  async function jumpToLocation(location) {
    if (!active || location == null) return;
    if (active.mode === 'text') {
      if (active.renderTextChapter) {
        const total = active.textData?.chapters?.length || 1;
        active.renderTextChapter(Math.max(0, Math.min(total - 1, Number(location) || 0)));
      } else {
        const ratio = Number(location) || 0;
        const max = Math.max(1, stageEl.scrollHeight - stageEl.clientHeight);
        stageEl.scrollTo({ top: Math.round(ratio * max), behavior: isReducedMotion() ? 'auto' : 'smooth' });
      }
    } else if (active.mode === 'foliate' && active.view) {
      await active.view.goTo(location);
    } else if (active.mode === 'pdf') {
      await active.renderPdfPage?.(Math.max(1, Math.min(active.numPages, Number(location) || 1)));
    } else if (active.mode === 'comic' && active.comicCtrl) {
      active.comicCtrl.goToPage(Math.max(1, Math.min(active.numPages, Number(location) || 1)));
    } else if (active.mode === 'docx' && active.renderDocxChapter) {
      active.renderDocxChapter(Math.max(0, Math.min((active.docxData?.chapters?.length || 1) - 1, Number(location) || 0)));
    } else if (active.mode === 'web' && active.renderWebChapter) {
      await active.renderWebChapter(String(location));
    }
  }

  async function scrubToFraction(frac) {
    if (!active) return;
    const clamped = Math.max(0, Math.min(1, Number(frac) || 0));
    if (active.mode === 'text') {
      if (active.renderTextChapter) {
        const total = active.textData?.chapters?.length || 1;
        const target = Math.max(0, Math.min(total - 1, Math.round(clamped * (total - 1))));
        active.renderTextChapter(target);
      } else {
        const max = Math.max(1, stageEl.scrollHeight - stageEl.clientHeight);
        stageEl.scrollTop = Math.round(clamped * max);
      }
    } else if (active.mode === 'foliate' && active.view) {
      await active.view.goToFraction(clamped);
    } else if (active.mode === 'pdf') {
      const target = Math.max(1, Math.min(active.numPages, Math.round(clamped * (active.numPages - 1)) + 1));
      await active.renderPdfPage?.(target);
    } else if (active.mode === 'comic' && active.comicCtrl) {
      const target = Math.max(1, Math.min(active.numPages, Math.round(clamped * (active.numPages - 1)) + 1));
      active.comicCtrl.goToPage(target);
    } else if (active.mode === 'docx' && active.renderDocxChapter) {
      const total = active.docxData?.chapters?.length || 1;
      const target = Math.max(0, Math.min(total - 1, Math.round(clamped * (total - 1))));
      active.renderDocxChapter(target);
    }
  }

  function updateFlowButtonUI(flow) {
    if (flowLabel) flowLabel.textContent = flow === 'scrolled' ? 'Cuộn dọc' : 'Lật trang';
    btnFlow?.classList.toggle('is-active', flow === 'scrolled');
  }

  async function openTextBook(meta, blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const raw = decodeTextBytes(bytes);
    const fmt = String(meta.format || '').toLowerCase();
    const ext = SUPPORTED_BOOK_EXTS.has(fmt) ? fmt : getExt(meta.fileName || fmt);

    let chapters = [];
    if (ext === 'html' || ext === 'htm') {
      const blocks = extractBlocksFromHtml(raw);
      if (!blocks.length) blocks.push({ tag: 'p', text: 'Tệp này không có nội dung văn bản.' });
      const hasHeadings = blocks.some((b) => b.tag === 'h1' || b.tag === 'h2');
      if (hasHeadings) {
        let current = null;
        for (const blk of blocks) {
          if ((blk.tag === 'h1' || blk.tag === 'h2') && (!current || current.blocks.length > 0)) {
            current = { title: blk.text.slice(0, 120), blocks: [blk] };
            chapters.push(current);
          } else {
            if (!current) {
              current = { title: meta.title || 'Mở đầu', blocks: [] };
              chapters.push(current);
            }
            current.blocks.push(blk);
          }
        }
        if (chapters.filter((c) => c.blocks.length > 0).length < 2) {
          chapters = [{ title: meta.title, blocks }];
        }
      } else {
        chapters = [{ title: meta.title, blocks }];
      }
    } else {
      chapters = splitTextIntoChapters(raw, { format: ext, fallbackTitle: meta.title });
    }
    if (!chapters.length) {
      chapters = [{ title: meta.title, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
    }

    active.textData = { chapters };
    active.textChapters = chapters;
    active.toc = chapters.length > 1
      ? chapters.map((ch, idx) => ({ label: ch.title || `Phần ${idx + 1}`, href: idx }))
      : [];
    active.extractChaptersForExport = async (onProgress) => {
      const out = chapters.map((ch, i) => ({
        chapterId: `txt:${i}`,
        title: ch.title || `Phần ${i + 1}`,
        blocks: ch.blocks
      }));
      onProgress?.(1);
      return out;
    };

    const appendBlocksToArticle = (article, blocks) => {
      blocks.forEach((blk, idx) => {
        const el = document.createElement(blk.tag === 'li' ? 'p' : blk.tag);
        el.textContent = blk.text;
        el.dataset.para = String(idx);
        article.append(el);
      });
    };

    const total = chapters.length;
    if (total === 1) {
      const blocks = chapters[0].blocks;
      const article = document.createElement('article');
      article.className = 'reader-prose';
      article.style.fontSize = `${Number(active.prefs.fontSize) || 18}px`;
      article.style.setProperty('--reader-lh', String(active.prefs.lineHeight || 1.78));
      appendBlocksToArticle(article, blocks);

      stageEl.append(article);
      active.currentChapter = meta.title;
      active.currentSnippet = (blocks[0]?.text || '').slice(0, 90);
      renderTocPanel();
      updateFlowButtonUI('scrolled');
      active.currentDocCtx = { root: stageEl, isIframe: false };
      const initAnchor = active.initialAnchor?.mode === 'text' ? active.initialAnchor : null;
      const savedRatio = Number(meta.location ?? meta.progress ?? 0) || 0;
      let userScrolled = false;
      let restoringPos = false;
      const markUserScrolled = () => { userScrolled = true; };
      const restorePos = () => {
        if (!active || active.mode !== 'text' || !stageEl) return;
        restoringPos = true;
        if (initAnchor) {
          restoreScrollBlockAnchor(stageEl, stageEl, initAnchor);
        } else if (savedRatio > 0) {
          const max = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
          if (max > 0) stageEl.scrollTop = Math.round(savedRatio * max);
        }
        requestAnimationFrame(() => { restoringPos = false; });
      };
      stageEl.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
      stageEl.addEventListener('touchstart', markUserScrolled, { passive: true, once: true });
      bilingual?.attachDocument(stageEl, {
        bookId: meta.id,
        chapterId: 'txt:0',
        isIframe: false,
        onHydrated: () => { if (!userScrolled) restorePos(); }
      });

      requestAnimationFrame(() => {
        restorePos();
        emitBookmarkUI();
      });
      setTimeout(() => { userScrolled = true; }, 1600);

      let lastY = 0;
      active.scrollHandler = () => {
        if (!active || active.mode !== 'text') return;
        if (restoringPos) return;
        const max = Math.max(1, stageEl.scrollHeight - stageEl.clientHeight);
        const ratio = Math.max(0, Math.min(1, stageEl.scrollTop / max));
        if (hudOpen && Math.abs(stageEl.scrollTop - lastY) > 28) setHudOpen(false);
        lastY = stageEl.scrollTop;
        scheduleSave(Number(ratio.toFixed(4)), ratio);
        emitBookmarkUI();
      };
      stageEl.addEventListener('scroll', active.scrollHandler, { passive: true });
      return;
    }

    const renderTextChapter = (idx, { toEnd = false, restoreAnchor = null } = {}) => {
      if (!active || active.mode !== 'text') return;
      const clamped = Math.max(0, Math.min(total - 1, Number(idx) || 0));
      active.sectionIndex = clamped;
      active.currentLocation = clamped;
      active.currentTocHref = clamped;
      const ch = chapters[clamped];
      active.currentChapter = ch.title || `Phần ${clamped + 1}`;
      active.currentFraction = total > 1 ? clamped / (total - 1) : 1;

      const article = document.createElement('article');
      article.className = 'reader-prose';
      article.style.fontSize = `${Number(active.prefs.fontSize) || 18}px`;
      article.style.setProperty('--reader-lh', String(active.prefs.lineHeight || 1.78));
      appendBlocksToArticle(article, ch.blocks);

      const nav = document.createElement('nav');
      nav.className = 'docx-chap-nav';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn-mini';
      prevBtn.textContent = '← Chương trước';
      prevBtn.disabled = clamped <= 0;
      prevBtn.addEventListener('click', () => renderTextChapter(clamped - 1));
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn-mini btn-mini--active';
      nextBtn.textContent = 'Chương sau →';
      nextBtn.disabled = clamped >= total - 1;
      nextBtn.addEventListener('click', () => renderTextChapter(clamped + 1));
      nav.append(prevBtn, nextBtn);
      article.append(nav);

      stageEl.replaceChildren(article);
      active.userScrolledInChap = false;
      active.restoringInChap = Boolean(restoreAnchor);
      if (restoreAnchor) {
        requestAnimationFrame(() => {
          if (stageEl && active?.mode === 'text' && active.sectionIndex === clamped) {
            restoreScrollBlockAnchor(stageEl, stageEl, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
            updateEdgeNav();
          }
        });
      } else if (toEnd) {
        requestAnimationFrame(() => {
          if (stageEl) {
            stageEl.scrollTop = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
            updateEdgeNav();
          }
        });
      } else {
        stageEl.scrollTop = 0;
      }
      active.currentSnippet = (ch.blocks[0]?.text || '').slice(0, 90);
      active.currentDocCtx = { root: stageEl, isIframe: false };
      updateFlowButtonUI('scrolled');
      updateProgressUI(active.currentFraction, active.currentChapter);
      renderTocPanel();
      bilingual?.attachDocument(stageEl, {
        bookId: meta.id,
        chapterId: `txt:${clamped}`,
        isIframe: false,
        onHydrated: restoreAnchor ? () => {
          if (active?.mode === 'text' && active.sectionIndex === clamped && !active.userScrolledInChap) {
            active.restoringInChap = true;
            restoreScrollBlockAnchor(stageEl, stageEl, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
          }
        } : null
      });
      tts?.onChapterChanged();
      if (!restoreAnchor) {
        scheduleSave(clamped, active.currentFraction);
      } else {
        active.currentReadAnchor = restoreAnchor;
      }
      updateEdgeNav();
      emitBookmarkUI();
    };

    active.renderTextChapter = renderTextChapter;
    const initAnchor = active.initialAnchor?.mode === 'text' ? active.initialAnchor : null;
    let startIdx = 0;
    if (Number.isSafeInteger(initAnchor?.chapterIdx) && initAnchor.chapterIdx >= 0) {
      startIdx = Math.min(total - 1, initAnchor.chapterIdx);
    } else {
      const savedLoc = Number(meta.location);
      if (Number.isFinite(savedLoc) && savedLoc > 0) {
        if (savedLoc < 1 && !Number.isInteger(savedLoc)) {
          startIdx = Math.round(savedLoc * (total - 1));
        } else {
          startIdx = Math.floor(savedLoc);
        }
      } else if ((Number(meta.progress) || 0) > 0 && (Number(meta.progress) || 0) <= 1) {
        startIdx = Math.round(Number(meta.progress) * (total - 1));
      }
      startIdx = Math.max(0, Math.min(total - 1, startIdx));
    }

    renderTextChapter(startIdx, {
      restoreAnchor: initAnchor && initAnchor.chapterIdx === startIdx ? initAnchor : null
    });

    let lastY = 0;
    active.scrollHandler = () => {
      if (!active || active.mode !== 'text') return;
      if (hudOpen && Math.abs(stageEl.scrollTop - lastY) > 28) setHudOpen(false);
      lastY = stageEl.scrollTop;
      if (!active.restoringInChap) {
        active.userScrolledInChap = true;
        scheduleSave(active.sectionIndex ?? 0, active.currentFraction);
      }
      updateEdgeNav();
      emitBookmarkUI();
    };
    stageEl.addEventListener('scroll', active.scrollHandler, { passive: true });
  }

  async function openFoliateBook(meta, blob) {
    await ensureFoliate();
    stageEl.classList.add('is-foliate');
    let flow = active.prefs.flow || getSavedFlow();
    const wrap = document.createElement('div');
    wrap.className = `foliate-host${flow === 'scrolled' ? ' is-scrolled' : ''}`;
    const view = document.createElement('foliate-view');
    view.className = 'foliate-view';
    wrap.append(view);
    stageEl.append(wrap);
    active.view = view;

    const initAnchor = active.initialAnchor?.mode === 'foliate' ? active.initialAnchor : null;
    const initialLoc = initAnchor?.cfi || (typeof meta.location === 'string' && meta.location ? meta.location : null);

    view.addEventListener('load', ({ detail }) => {
      const secIdx = typeof detail?.index === 'number' ? detail.index : (active.sectionIndex ?? 0);
      active.sectionIndex = secIdx;
      if (detail?.doc) {
        attachTapToggle(detail.doc);
        attachFoliateGate(detail.doc);
        let iframeEl = null;
        try { iframeEl = detail.doc.defaultView?.frameElement || null; } catch (_) {}
        active.currentDocCtx = { root: detail.doc, isIframe: true, iframe: iframeEl };
        const shouldRealign = Boolean(
          initAnchor && !active.foliateHydrateConsumed
          && (initAnchor.sectionIndex == null || initAnchor.sectionIndex === secIdx)
        );
        let userTouched = false;
        if (shouldRealign) {
          detail.doc.addEventListener('wheel', () => { userTouched = true; }, { passive: true, once: true });
          detail.doc.addEventListener('touchstart', () => { userTouched = true; }, { passive: true, once: true });
        }
        bilingual?.attachDocument(detail.doc, {
          bookId: meta.id,
          chapterId: `sec:${secIdx}`,
          isIframe: true,
          iframe: iframeEl,
          onHydrated: shouldRealign ? () => {
            if (!active || active.mode !== 'foliate' || active.foliateHydrateConsumed || userTouched) return;
            active.foliateHydrateConsumed = true;
            try {
              if (Number.isSafeInteger(initAnchor.blockIndex)) {
                const blk = collectAnchorBlocks(detail.doc)[initAnchor.blockIndex];
                if (blk && active.view?.renderer?.scrollToAnchor) {
                  active.view.renderer.scrollToAnchor(blk);
                  return;
                }
              }
              if (initAnchor.cfi) active.view?.goTo?.(initAnchor.cfi);
            } catch (_) {}
          } : null
        });
        tts?.onChapterChanged();
      }
    });

    view.addEventListener('relocate', (e) => {
      const d = e.detail || {};
      const frac = Number(d.fraction) || 0;
      const loc = d.cfi || meta.location || null;
      if (typeof d.index === 'number') active.sectionIndex = d.index;
      if (d.tocItem?.href) active.currentTocHref = d.tocItem.href;
      active.currentChapter = d.tocItem?.label || meta.title;
      active.currentSnippet = d.tocItem?.label || `${Math.round(frac * 100)}%`;
      scheduleSave(loc, frac);
      updateEdgeNav();
      emitBookmarkUI();
    });

    const file = new File([blob], meta.fileName || `${meta.title}.${meta.format}`, {
      type: blob.type || undefined
    });
    await view.open(file);

    function applyFoliateFlow(nextFlow) {
      flow = nextFlow;
      active.prefs.flow = nextFlow;
      saveFlow(nextFlow);
      wrap.classList.toggle('is-scrolled', nextFlow === 'scrolled');
      updateFlowButtonUI(nextFlow);
      if (view.renderer?.setAttribute) {
        view.renderer.setAttribute('flow', nextFlow);
        view.renderer.setAttribute('max-inline-size', nextFlow === 'scrolled' ? '760px' : '720px');
        view.renderer.setAttribute('margin', '12px');
      }
      if (view.renderer?.setStyles) {
        view.renderer.setStyles(buildFoliateCSS({ ...active.prefs, flow: nextFlow, parallel: bilingual?.getMode?.() === 'parallel' }));
      }
    }
    active.toggleFlow = () => {
      const next = flow === 'scrolled' ? 'paginated' : 'scrolled';
      applyFoliateFlow(next);
      if (onToast) onToast(next === 'scrolled' ? 'Đã bật cuộn dọc (kéo mạnh để qua chương)' : 'Đã bật chế độ lật trang');
    };

    applyFoliateFlow(flow);

    // Sync embedded metadata & extract cover once if missing
    const bookMeta = view.book?.metadata;
    const metaPatch = {};
    if (bookMeta) {
      const newTitle = typeof bookMeta.title === 'string'
        ? bookMeta.title
        : (bookMeta.title?.['vi'] || bookMeta.title?.['en'] || Object.values(bookMeta.title || {})[0]);
      const rawAuthor = Array.isArray(bookMeta.author) ? bookMeta.author[0] : bookMeta.author;
      const newAuthor = typeof rawAuthor === 'string' ? rawAuthor : rawAuthor?.name;
      if (newTitle && titleEl) titleEl.textContent = newTitle;
      if (newTitle && newTitle !== meta.title) { metaPatch.title = newTitle; meta.title = newTitle; }
      if (newAuthor && !meta.author) { metaPatch.author = newAuthor; meta.author = newAuthor; }
    }
    if (!meta.coverDataUrl) {
      extractFoliateCover(view.book).then((coverUrl) => {
        if (coverUrl) {
          meta.coverDataUrl = coverUrl;
          updateBook(meta.id, { ...metaPatch, coverDataUrl: coverUrl }).catch(() => {});
        } else if (Object.keys(metaPatch).length) {
          updateBook(meta.id, metaPatch).catch(() => {});
        }
      });
    } else if (Object.keys(metaPatch).length) {
      updateBook(meta.id, metaPatch).catch(() => {});
    }

    const secFallback = !initialLoc
      && Number.isSafeInteger(initAnchor?.sectionIndex)
      && initAnchor.sectionIndex >= 0
      && initAnchor.sectionIndex < (view.book?.sections?.length || 0)
      ? { index: initAnchor.sectionIndex }
      : null;
    await view.init({
      lastLocation: initialLoc || secFallback || null,
      showTextStart: !(initialLoc || secFallback)
    });
    active.extractChaptersForExport = async (onProgress) => {
      const book = view.book;
      const sections = Array.isArray(book?.sections) ? book.sections : [];
      if (!sections.length) return [];
      const titleBySec = new Map();
      const resolveTocHref = (href) => {
        if (!href || !book.resolveHref) return null;
        const cands = [String(href).trim()];
        try {
          const dec = decodeURIComponent(cands[0]);
          if (dec && !cands.includes(dec)) cands.push(dec);
        } catch (_) {}
        const stripped = cands[0].replace(/^(?:\.\/)+/, '');
        if (stripped && !cands.includes(stripped)) cands.push(stripped);
        for (const c of cands) {
          try {
            const hit = book.resolveHref(c);
            if (hit) return hit;
          } catch (_) {}
        }
        return null;
      };
      const walkToc = (items) => {
        for (const it of Array.isArray(items) ? items : []) {
          const resolved = resolveTocHref(it?.href);
          if (resolved && typeof resolved.index === 'number' && !titleBySec.has(resolved.index) && it.label) {
            titleBySec.set(resolved.index, String(it.label).trim());
          }
          if (it?.subitems?.length) walkToc(it.subitems);
        }
      };
      walkToc(book?.toc);
      const chapters = [];
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        if (!sec || typeof sec.createDocument !== 'function') continue;
        try {
          const doc = await sec.createDocument();
          const blocks = extractBlocksFromDocument(doc);
          if (blocks.length) {
            const headingTitle = blocks.find((b) => b.tag.startsWith('h'))?.text || '';
            chapters.push({
              chapterId: `sec:${i}`,
              title: titleBySec.get(i) || headingTitle.slice(0, 100) || `Phần ${chapters.length + 1}`,
              blocks
            });
          }
        } catch (_) {}
        onProgress?.((i + 1) / sections.length);
      }
      return chapters;
    };
    emitBookmarkUI();
  }

  async function openDocxBook(meta, blob) {
    const docxData = await openDocxBlob(blob, meta.title);
    active.docxData = docxData;
    active.toc = docxData.toc;

    // Sync embedded DOCX title / author once
    const metaPatch = {};
    if (docxData.metadata.title && docxData.metadata.title !== meta.title) {
      meta.title = docxData.metadata.title;
      metaPatch.title = docxData.metadata.title;
      if (titleEl) titleEl.textContent = meta.title;
    }
    if (docxData.metadata.author && !meta.author) {
      meta.author = docxData.metadata.author;
      metaPatch.author = docxData.metadata.author;
      if (metaEl) metaEl.textContent = `DOCX · ${meta.author}`;
    }
    if (!meta.coverDataUrl && docxData.coverBlob) {
      blobToCoverDataUrl(docxData.coverBlob).then((coverUrl) => {
        if (coverUrl) {
          meta.coverDataUrl = coverUrl;
          updateBook(meta.id, { ...metaPatch, coverDataUrl: coverUrl }).catch(() => {});
        } else if (Object.keys(metaPatch).length) {
          updateBook(meta.id, metaPatch).catch(() => {});
        }
      }).catch(() => {
        if (Object.keys(metaPatch).length) updateBook(meta.id, metaPatch).catch(() => {});
      });
    } else if (Object.keys(metaPatch).length) {
      updateBook(meta.id, metaPatch).catch(() => {});
    }

    const total = docxData.chapters.length;
    active.extractChaptersForExport = async (onProgress) => {
      const parser = new DOMParser();
      const chapters = [];
      for (let i = 0; i < docxData.chapters.length; i++) {
        const ch = docxData.chapters[i];
        const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${ch.html || ''}</body></html>`, 'text/html');
        const blocks = extractBlocksFromDocument(doc);
        if (blocks.length) {
          chapters.push({ chapterId: `docx:${i}`, title: ch.title || `Phần ${i + 1}`, blocks });
        }
        onProgress?.((i + 1) / Math.max(1, docxData.chapters.length));
      }
      return chapters;
    };
    const renderDocxChapter = (idx, { toEnd = false, restoreAnchor = null } = {}) => {
      if (!active || active.mode !== 'docx') return;
      const clamped = Math.max(0, Math.min(total - 1, Number(idx) || 0));
      active.sectionIndex = clamped;
      active.currentLocation = clamped;
      active.currentTocHref = clamped;
      const ch = docxData.chapters[clamped];
      active.currentChapter = ch.title || `Phần ${clamped + 1}`;
      active.currentFraction = total > 1 ? clamped / (total - 1) : 1;

      const article = document.createElement('article');
      article.className = 'reader-prose docx-prose';
      article.style.fontSize = `${Number(active.prefs.fontSize) || 18}px`;
      article.style.setProperty('--reader-lh', String(active.prefs.lineHeight || 1.78));
      article.innerHTML = ch.html;

      if (total > 1) {
        const nav = document.createElement('nav');
        nav.className = 'docx-chap-nav';
        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'btn-mini';
        prevBtn.textContent = '← Chương trước';
        prevBtn.disabled = clamped <= 0;
        prevBtn.addEventListener('click', () => renderDocxChapter(clamped - 1));
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'btn-mini btn-mini--active';
        nextBtn.textContent = 'Chương sau →';
        nextBtn.disabled = clamped >= total - 1;
        nextBtn.addEventListener('click', () => renderDocxChapter(clamped + 1));
        nav.append(prevBtn, nextBtn);
        article.append(nav);
      }

      stageEl.replaceChildren(article);
      active.userScrolledInChap = false;
      active.restoringInChap = Boolean(restoreAnchor);
      if (restoreAnchor) {
        requestAnimationFrame(() => {
          if (stageEl && active?.mode === 'docx' && active.sectionIndex === clamped) {
            restoreScrollBlockAnchor(stageEl, stageEl, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
            updateEdgeNav();
          }
        });
      } else if (toEnd) {
        requestAnimationFrame(() => {
          if (stageEl) {
            stageEl.scrollTop = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
            updateEdgeNav();
          }
        });
      } else {
        stageEl.scrollTop = 0;
      }
      active.currentSnippet = (article.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      active.currentDocCtx = { root: stageEl, isIframe: false };
      updateFlowButtonUI('scrolled');
      updateProgressUI(active.currentFraction, active.currentChapter);
      bilingual?.attachDocument(stageEl, {
        bookId: meta.id,
        chapterId: `docx:${clamped}`,
        isIframe: false,
        onHydrated: restoreAnchor ? () => {
          if (active?.mode === 'docx' && active.sectionIndex === clamped && !active.userScrolledInChap) {
            active.restoringInChap = true;
            restoreScrollBlockAnchor(stageEl, stageEl, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
          }
        } : null
      });
      tts?.onChapterChanged();
      if (!restoreAnchor) {
        scheduleSave(clamped, active.currentFraction);
      } else {
        active.currentReadAnchor = restoreAnchor;
      }
      updateEdgeNav();
      emitBookmarkUI();
    };

    active.renderDocxChapter = renderDocxChapter;
    renderTocPanel();
    const initAnchor = active.initialAnchor?.mode === 'docx' ? active.initialAnchor : null;
    const startIdx = Math.max(0, Math.min(total - 1, initAnchor?.chapterIdx ?? (Number(meta.location) || 0)));
    renderDocxChapter(startIdx, {
      restoreAnchor: initAnchor && initAnchor.chapterIdx === startIdx ? initAnchor : null
    });

    let lastY = 0;
    active.scrollHandler = () => {
      if (!active || active.mode !== 'docx') return;
      if (hudOpen && Math.abs(stageEl.scrollTop - lastY) > 28) setHudOpen(false);
      lastY = stageEl.scrollTop;
      if (!active.restoringInChap) {
        active.userScrolledInChap = true;
        scheduleSave(active.sectionIndex ?? 0, active.currentFraction);
      }
      updateEdgeNav();
    };
    stageEl.addEventListener('scroll', active.scrollHandler, { passive: true });
  }

  async function openWebBook(meta) {
    const tocRaw = Array.isArray(meta.webToc) ? meta.webToc : [];
    const webToc = tocRaw
      .filter((it) => it && it.url)
      .map((it, i) => ({ index: Number.isFinite(Number(it.index)) ? Number(it.index) : i, title: it.title || `Chương ${i + 1}`, url: it.url }));
    active.webTocList = webToc;
    active.toc = webToc.map((it) => ({ label: it.title, href: it.url }));

    let webRenderSeq = 0;

    active.extractChaptersForExport = async (onProgress) => {
      const cached = await listWebChapters(meta.id).catch(() => []);
      const parser = typeof DOMParser === 'function' ? new DOMParser() : null;
      const chapters = [];
      for (let i = 0; i < cached.length; i++) {
        const ch = cached[i];
        let blocks = [];
        if (parser && ch.html) {
          const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${ch.html}</body></html>`, 'text/html');
          blocks = extractBlocksFromDocument(doc);
        }
        if (!blocks.length) blocks = extractParagraphBlocksFromHtml(ch.html || '');
        if (blocks.length) {
          chapters.push({
            chapterId: ch.url ? `web:${makeWebChapterId(ch.url)}` : '',
            title: ch.title || `Chương ${i + 1}`,
            blocks
          });
        }
        onProgress?.((i + 1) / Math.max(1, cached.length));
      }
      return chapters;
    };

    const ensureTocContains = (url, title) => {
      if (!url) return -1;
      const foundIdx = active.webTocList.findIndex((it) => it.url === url);
      if (foundIdx >= 0) return foundIdx;
      const nextItem = { index: active.webTocList.length, title: title || `Chương ${active.webTocList.length + 1}`, url };
      active.webTocList.push(nextItem);
      active.toc = active.webTocList.map((it) => ({ label: it.title, href: it.url }));
      return nextItem.index;
    };

    const renderWebChapter = async (chapterUrl, { forceRefresh = false, toEnd = false, restoreAnchor = null } = {}) => {
      if (!active || active.mode !== 'web') return;
      const seq = ++webRenderSeq;
      const bookId = meta.id;
      const safeUrl = resolveSafeHttpsUrl(chapterUrl || meta.webCurrentUrl || meta.webOriginUrl);
      if (!safeUrl) throw new Error('Không tìm thấy URL chương hợp lệ');

      const loading = document.createElement('div');
      loading.className = 'web-loading';
      loading.textContent = forceRefresh ? 'Đang tải lại chương mới nhất…' : 'Đang mở chương web…';
      stageEl.replaceChildren(loading);

      const tocIdx = active.webTocList.findIndex((it) => it.url === safeUrl);
      const chIndex = tocIdx >= 0 ? tocIdx : active.webTocList.length;

      let res;
      try {
        res = await loadOrFetchWebChapter(meta, safeUrl, {
          index: chIndex,
          charset: meta.webCharset || 'auto',
          forceRefresh
        });
      } catch (err) {
        if (!active || active.mode !== 'web' || active.meta?.id !== bookId || seq !== webRenderSeq) return;
        const box = document.createElement('div');
        box.className = 'web-notice web-notice--error';
        const p = document.createElement('p');
        p.textContent = err?.message || 'Không tải được chương này.';
        const acts = document.createElement('div');
        acts.className = 'web-notice-actions';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn-mini btn-mini--active';
        retryBtn.textContent = 'Thử lại';
        retryBtn.addEventListener('click', () => renderWebChapter(safeUrl, { forceRefresh: true }));
        const extA = document.createElement('a');
        extA.className = 'btn-mini';
        extA.href = safeUrl;
        extA.target = '_blank';
        extA.rel = 'noopener noreferrer';
        extA.textContent = 'Mở trong trình duyệt';
        acts.append(retryBtn, extA);
        box.append(p, acts);
        stageEl.replaceChildren(box);
        setHudOpen(true);
        return;
      }

      if (!active || active.mode !== 'web' || active.meta?.id !== bookId || seq !== webRenderSeq) return;

      if (res.blocked) {
        const box = document.createElement('div');
        box.className = 'web-notice';
        const h = document.createElement('strong');
        h.textContent = 'Trang nguồn đang bật bảo vệ truy cập';
        const p = document.createElement('p');
        p.textContent = res.blockedMessage;
        const acts = document.createElement('div');
        acts.className = 'web-notice-actions';
        const extA = document.createElement('a');
        extA.className = 'btn-primary btn-primary--sm';
        extA.href = resolveSafeHttpsUrl(res.finalUrl || safeUrl) || safeUrl;
        extA.target = '_blank';
        extA.rel = 'noopener noreferrer';
        extA.textContent = 'Mở bằng trình duyệt';
        acts.append(extA);
        box.append(h, p, acts);
        stageEl.replaceChildren(box);
        setHudOpen(true);
        return;
      }

      const ch = res.chapter;
      const finalIdx = ensureTocContains(ch.url, ch.title);
      if (ch.nextUrl) ensureTocContains(ch.nextUrl, '');
      const prevUrl = ch.prevUrl || (finalIdx > 0 ? active.webTocList[finalIdx - 1]?.url : '');
      const nextUrl = ch.nextUrl || (finalIdx >= 0 && finalIdx + 1 < active.webTocList.length ? active.webTocList[finalIdx + 1]?.url : '');
      active.webPrevUrl = prevUrl || '';
      active.webNextUrl = nextUrl || '';

      const total = Math.max(1, active.webTocList.length);
      active.sectionIndex = Math.max(0, finalIdx);
      active.currentLocation = ch.url;
      active.currentTocHref = ch.url;
      active.currentChapter = ch.title || `Chương ${finalIdx + 1}`;
      active.currentFraction = total > 1 ? Math.max(0, finalIdx) / (total - 1) : 1;

      const article = document.createElement('article');
      article.className = 'reader-prose web-prose';
      article.style.fontSize = `${Number(active.prefs.fontSize) || 18}px`;
      article.style.setProperty('--reader-lh', String(active.prefs.lineHeight || 1.78));

      const topMeta = document.createElement('div');
      topMeta.className = 'web-chap-meta';
      const srcPill = document.createElement('span');
      srcPill.className = 'web-chap-pill';
      srcPill.textContent = res.fromCache ? 'Đã lưu offline' : `Vừa tải · ${(ch.charset || 'utf-8').toUpperCase()}`;
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'btn-mini';
      refreshBtn.textContent = 'Làm mới';
      refreshBtn.addEventListener('click', () => renderWebChapter(ch.url, { forceRefresh: true }));
      const checkUpdatesBtn = document.createElement('button');
      checkUpdatesBtn.type = 'button';
      checkUpdatesBtn.className = 'btn-mini';
      checkUpdatesBtn.textContent = 'Kiểm tra chương mới';
      checkUpdatesBtn.hidden = !meta.webOriginUrl;
      const origA = document.createElement('a');
      origA.className = 'btn-mini';
      origA.href = ch.url;
      origA.target = '_blank';
      origA.rel = 'noopener noreferrer';
      origA.textContent = 'Mở gốc';
      topMeta.append(srcPill, refreshBtn, checkUpdatesBtn, origA);

      const h1 = document.createElement('h1');
      h1.className = 'web-chap-title';
      h1.textContent = ch.title || meta.title;

      const bodyDiv = document.createElement('div');
      bodyDiv.className = 'web-chap-body';
      bodyDiv.innerHTML = ch.html;

      const nav = document.createElement('nav');
      nav.className = 'docx-chap-nav web-chap-nav';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn-mini';
      prevBtn.textContent = '← Chương trước';
      prevBtn.disabled = !prevUrl;
      prevBtn.addEventListener('click', () => prevUrl && renderWebChapter(prevUrl));

      const prefetchBtn = document.createElement('button');
      prefetchBtn.type = 'button';
      prefetchBtn.className = 'btn-mini';
      const upcoming = finalIdx >= 0 ? active.webTocList.slice(finalIdx + 1, finalIdx + 6) : [];
      prefetchBtn.textContent = upcoming.length ? `Lưu trước +${upcoming.length} chương` : 'Hết mục lục';
      prefetchBtn.disabled = !upcoming.length;
      prefetchBtn.addEventListener('click', async () => {
        if (!active || active.mode !== 'web') return;
        if (active.webPrefetchAbort) {
          active.webPrefetchAbort.abort();
          return;
        }
        const ctrl = new AbortController();
        active.webPrefetchAbort = ctrl;
        prefetchBtn.textContent = 'Dừng tải…';
        try {
          const out = await prefetchWebChapters({
            meta,
            items: upcoming,
            charset: meta.webCharset || 'auto',
            signal: ctrl.signal,
            onProgress: ({ done, total: tot }) => {
              prefetchBtn.textContent = `Dừng (${done}/${tot})`;
            }
          });
          if (out.blockedInfo) {
            onToast?.(`Đã dừng tải trước: ${out.blockedInfo.message}`, 4200);
          } else if (!out.aborted) {
            onToast?.(`Đã lưu offline thêm ${out.saved} chương (đã có ${out.skipped})`);
          }
        } finally {
          if (active && active.webPrefetchAbort === ctrl) active.webPrefetchAbort = null;
          prefetchBtn.textContent = upcoming.length ? `Lưu trước +${upcoming.length} chương` : 'Hết mục lục';
        }
      });

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn-mini btn-mini--active';
      nextBtn.textContent = 'Chương sau →';
      nextBtn.disabled = !nextUrl;
      nextBtn.addEventListener('click', () => nextUrl && renderWebChapter(nextUrl));

      checkUpdatesBtn.addEventListener('click', async () => {
        if (!active || active.mode !== 'web' || active.meta?.id !== bookId) return;
        checkUpdatesBtn.disabled = true;
        checkUpdatesBtn.textContent = 'Đang kiểm tra…';
        try {
          const out = await checkWebBookUpdates(meta);
          if (!active || active.mode !== 'web' || active.meta?.id !== bookId) return;
          if (out.blocked && !out.addedCount) {
            onToast?.(out.blockedInfo?.message || 'Trang nguồn đang chặn kiểm tra tự động', 4200);
            return;
          }
          meta.webToc = out.chapters;
          active.webTocList = out.chapters.map((it, i) => ({
            index: Number.isFinite(Number(it.index)) ? Number(it.index) : i,
            title: it.title || `Chương ${i + 1}`,
            url: it.url
          }));
          active.toc = active.webTocList.map((it) => ({ label: it.title, href: it.url }));
          const curIdx = active.webTocList.findIndex((it) => it.url === ch.url);
          const freshNext = ch.nextUrl || (curIdx >= 0 && curIdx + 1 < active.webTocList.length ? active.webTocList[curIdx + 1]?.url : '');
          active.webNextUrl = freshNext || '';
          nextBtn.disabled = !freshNext;
          const freshUpcoming = curIdx >= 0 ? active.webTocList.slice(curIdx + 1, curIdx + 6) : [];
          upcoming.splice(0, upcoming.length, ...freshUpcoming);
          if (!active.webPrefetchAbort) {
            prefetchBtn.textContent = upcoming.length ? `Lưu trước +${upcoming.length} chương` : 'Hết mục lục';
            prefetchBtn.disabled = !upcoming.length;
          }
          renderTocPanel();
          updateEdgeNav();
          if (out.addedCount > 0) {
            onToast?.(`Đã thêm ${out.addedCount} chương mới (tổng ${out.totalCount})`);
          } else {
            onToast?.('Chưa có chương mới');
          }
        } catch (err) {
          onToast?.(err?.message || 'Không kiểm tra được chương mới', 3800);
        } finally {
          checkUpdatesBtn.disabled = false;
          checkUpdatesBtn.textContent = 'Kiểm tra chương mới';
        }
      });

      nav.append(prevBtn, prefetchBtn, nextBtn);
      article.append(topMeta, h1, bodyDiv, nav);

      stageEl.replaceChildren(article);
      const useRestore = Boolean(restoreAnchor && restoreAnchor.url === ch.url);
      active.userScrolledInChap = false;
      active.restoringInChap = useRestore;
      if (useRestore) {
        requestAnimationFrame(() => {
          if (stageEl && active?.mode === 'web' && active.currentLocation === ch.url) {
            restoreScrollBlockAnchor(stageEl, bodyDiv, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
            updateEdgeNav();
          }
        });
      } else if (toEnd) {
        requestAnimationFrame(() => {
          if (stageEl) {
            stageEl.scrollTop = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
            updateEdgeNav();
          }
        });
      } else {
        stageEl.scrollTop = 0;
      }
      active.currentSnippet = (bodyDiv.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      active.currentDocCtx = { root: stageEl, isIframe: false };
      updateFlowButtonUI('scrolled');
      updateProgressUI(active.currentFraction, active.currentChapter);
      renderTocPanel();
      bilingual?.attachDocument(bodyDiv, {
        bookId: meta.id,
        chapterId: `web:${makeWebChapterId(ch.url)}`,
        webOrder: new Map(active.webTocList.map((entry, i) => [`web:${makeWebChapterId(entry.url)}`, i])),
        isIframe: false,
        onHydrated: useRestore ? () => {
          if (active?.mode === 'web' && active.currentLocation === ch.url && !active.userScrolledInChap) {
            active.restoringInChap = true;
            restoreScrollBlockAnchor(stageEl, bodyDiv, restoreAnchor);
            requestAnimationFrame(() => { if (active) active.restoringInChap = false; });
          }
        } : null
      });
      tts?.onChapterChanged();
      const nextAnchor = useRestore ? restoreAnchor : captureReadAnchor();
      if (nextAnchor) active.currentReadAnchor = nextAnchor;
      updateBook(meta.id, {
        webCurrentUrl: ch.url,
        webToc: active.webTocList.slice(0, MAX_WEB_TOC),
        location: ch.url,
        progress: active.currentFraction,
        readAnchor: active.currentReadAnchor || null,
        lastChapter: active.currentChapter,
        lastOpenedAt: Date.now()
      }).catch(() => {});
      updateEdgeNav();
      emitBookmarkUI();
    };

    active.renderWebChapter = renderWebChapter;
    renderTocPanel();
    const initAnchor = active.initialAnchor?.mode === 'web' ? active.initialAnchor : null;
    const startUrl = (initAnchor?.url && initAnchor.url.startsWith('https://'))
      ? initAnchor.url
      : ((typeof meta.location === 'string' && meta.location.startsWith('https://'))
        ? meta.location
        : (meta.webCurrentUrl || webToc[0]?.url || meta.webOriginUrl));
    await renderWebChapter(startUrl, {
      restoreAnchor: initAnchor && initAnchor.url === startUrl ? initAnchor : null
    });

    let lastY = 0;
    active.scrollHandler = () => {
      if (!active || active.mode !== 'web') return;
      if (hudOpen && Math.abs(stageEl.scrollTop - lastY) > 28) setHudOpen(false);
      lastY = stageEl.scrollTop;
      if (!active.restoringInChap) {
        active.userScrolledInChap = true;
        scheduleSave(active.currentLocation, active.currentFraction);
      }
      updateEdgeNav();
    };
    stageEl.addEventListener('scroll', active.scrollHandler, { passive: true });
  }

  async function openPdfBook(meta, blob) {
    stageEl?.classList.remove('is-foliate', 'is-comic');
    const pdfjsLib = await ensurePdfjs();
    const buf = await blob.arrayBuffer();
    let pdfDoc;
    try {
      pdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
    } catch (err) {
      const name = err?.name || '';
      if (name === 'PasswordException') {
        throw new Error('Tệp PDF này có mật khẩu bảo vệ. Hãy gỡ mật khẩu trước khi mở.');
      }
      if (name === 'InvalidPDFException') {
        throw new Error('Tệp PDF bị hỏng hoặc không đúng định dạng PDF chuẩn.');
      }
      throw err;
    }
    active.pdfDoc = pdfDoc;
    active.numPages = pdfDoc.numPages;

    let flow = active.prefs.flow || getSavedFlow();
    updateFlowButtonUI(flow);

    const listWrap = document.createElement('div');
    listWrap.className = 'pdf-scroll-list';
    stageEl.append(listWrap);

    const pageCacheText = new Map();
    const availWidth = Math.max(280, Math.min(780, (stageEl.clientWidth || 340) - 24));
    const firstPage = await pdfDoc.getPage(1);
    const firstVp = firstPage.getViewport({ scale: 1 });
    const estHeight = Math.round((firstVp.height / firstVp.width) * availWidth);

    // Snapshot page 1 into a tiny cover thumbnail once if missing
    if (!meta.coverDataUrl) {
      pdfPageToCoverDataUrl(firstPage).then((coverUrl) => {
        if (coverUrl) {
          meta.coverDataUrl = coverUrl;
          updateBook(meta.id, { coverDataUrl: coverUrl }).catch(() => {});
        }
      });
    }

    const slots = [];
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = String(i);
      slot.style.minHeight = `${estHeight}px`;
      const badge = document.createElement('span');
      badge.className = 'pdf-slot-label';
      badge.textContent = `Trang ${i}`;
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      slot.append(badge, canvas);
      slots.push({ num: i, slot, canvas, rendered: false, rendering: false });
    }

    const ocrTexts = new Map();
    let ocrAbort = null;
    if (ocrRangeFrom) ocrRangeFrom.max = String(pdfDoc.numPages);
    if (ocrRangeTo) ocrRangeTo.max = String(pdfDoc.numPages);

    async function getNativePageText(pageNum) {
      let txt = pageCacheText.get(pageNum);
      if (txt !== undefined) return txt;
      txt = '';
      try {
        const pg = await pdfDoc.getPage(pageNum);
        const tc = await pg.getTextContent();
        txt = tc.items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
        pageCacheText.set(pageNum, txt);
      } catch (_) {}
      return txt;
    }

    const ocrQueue = createOcrQueue({
      bookId: meta.id,
      pdfDoc,
      numPages: pdfDoc.numPages,
      hasNativeText: async (p) => (await getNativePageText(p)).length >= 25,
      onPageDone: (pageNum, rec) => {
        if (!active || active.mode !== 'pdf' || !rec?.text) return;
        ocrTexts.set(pageNum, rec);
        if (pageNum === active.pageNum) {
          active.currentSnippet = rec.text.slice(0, 90);
          syncOcrBannerUI(pageCacheText.get(pageNum) || '', rec);
          tts?.onChapterChanged();
        }
      },
      onStateChange: (st) => {
        if (!active || active.mode !== 'pdf') return;
        const qActive = st.status === 'running' || st.status === 'paused';
        if (qActive) {
          if (ocrBannerEl) ocrBannerEl.hidden = false;
          if (ocrQueueStatus) ocrQueueStatus.hidden = false;
          if (ocrProgBar) ocrProgBar.hidden = false;
          const doneCount = st.completed + st.skipped + st.failed;
          const overallPct = st.total > 0 ? Math.max(4, Math.min(100, Math.round(((doneCount + (st.status === 'running' ? st.pagePct / 100 : 0)) / st.total) * 100))) : 0;
          if (ocrProgFill) ocrProgFill.style.width = `${overallPct}%`;
          if (btnOcrPause) btnOcrPause.textContent = st.status === 'paused' ? 'Tiếp tục' : 'Tạm dừng';
          if (ocrQueueMsg) {
            ocrQueueMsg.textContent = st.status === 'paused'
              ? `Đã tạm dừng (${doneCount}/${st.total} · xong ${st.completed}, bỏ qua ${st.skipped})`
              : `${st.mode === 'lookahead' ? 'Đón đầu · ' : ''}Trang ${st.currentPage} (${doneCount}/${st.total} · bỏ qua ${st.skipped})`;
          }
          return;
        }
        if (ocrQueueStatus) ocrQueueStatus.hidden = true;
        if (st.status === 'done' && st.mode === 'batch') {
          onToast?.(`OCR xong: ${st.completed} trang mới, bỏ qua ${st.skipped} trang đã có${st.failed ? `, lỗi ${st.failed}` : ''}`);
        }
        syncOcrBannerUI(pageCacheText.get(active.pageNum) || '', ocrTexts.get(active.pageNum) || null);
      }
    });
    active.ocrQueue = ocrQueue;

    active.ocrQueueActions = {
      syncDefaultRange() {
        const cur = active?.pageNum || 1;
        if (ocrRangeFrom) {
          ocrRangeFrom.max = String(pdfDoc.numPages);
          ocrRangeFrom.value = String(cur);
        }
        if (ocrRangeTo) {
          ocrRangeTo.max = String(pdfDoc.numPages);
          ocrRangeTo.value = String(Math.min(pdfDoc.numPages, cur + 9));
        }
      },
      runPlus(count) {
        if (!active || active.mode !== 'pdf') return;
        const cur = active.pageNum || 1;
        const end = Math.min(pdfDoc.numPages, cur + count - 1);
        if (ocrRangeFrom) ocrRangeFrom.value = String(cur);
        if (ocrRangeTo) ocrRangeTo.value = String(end);
        ocrQueue.startRange({
          start: cur,
          end,
          lang: ocrLangEl?.value || 'vie+eng',
          force: false,
          mode: 'batch'
        });
      },
      runRange() {
        if (!active || active.mode !== 'pdf') return;
        const start = Number(ocrRangeFrom?.value) || active.pageNum || 1;
        const end = Number(ocrRangeTo?.value) || start;
        ocrQueue.startRange({
          start,
          end,
          lang: ocrLangEl?.value || 'vie+eng',
          force: false,
          mode: 'batch'
        });
      },
      togglePause() {
        const st = ocrQueue.getState();
        if (st.status === 'running') ocrQueue.pause();
        else if (st.status === 'paused') ocrQueue.resume();
      },
      cancel() {
        ocrQueue.cancel();
        onToast?.('Đã hủy hàng đợi OCR');
      },
      onLookaheadToggle(enabled) {
        setOcrLookaheadEnabled(enabled);
        if (enabled && active?.mode === 'pdf') {
          const curTxt = pageCacheText.get(active.pageNum) || '';
          if (curTxt.length < 25) {
            ocrQueue.enqueueLookahead(active.pageNum, { count: 2, lang: ocrLangEl?.value || 'vie+eng' });
          }
        }
      }
    };

    function syncOcrBannerUI(extracted, ocrRec = null) {
      if (!ocrBannerEl) return;
      const isScan = extracted.length < 25;
      const qState = ocrQueue.getState();
      const qActive = qState.status === 'running' || qState.status === 'paused';
      if (!isScan && !ocrRec && !qActive) {
        ocrBannerEl.hidden = true;
        return;
      }
      ocrBannerEl.hidden = false;
      if (!qActive && ocrProgBar) ocrProgBar.hidden = true;
      if (ocrRangeFrom) ocrRangeFrom.max = String(pdfDoc.numPages);
      if (ocrRangeTo) ocrRangeTo.max = String(pdfDoc.numPages);
      if (ocrRec && ocrRec.text) {
        if (ocrMsgEl) ocrMsgEl.textContent = `Đã OCR trang ${active.pageNum} (${ocrRec.engine || 'cache'} · ${ocrRec.lang || 'auto'})`;
        if (btnOcrRun) { btnOcrRun.disabled = false; btnOcrRun.textContent = 'OCR lại'; }
        if (ocrResWrap) ocrResWrap.hidden = false;
        if (ocrResText) { ocrResText.textContent = ocrRec.text; ocrResText.hidden = false; }
        if (btnOcrToggle) btnOcrToggle.textContent = 'Ẩn chữ';
      } else {
        if (ocrMsgEl) ocrMsgEl.textContent = `Trang ${active.pageNum} chưa có lớp chữ (PDF ảnh/scan).`;
        if (btnOcrRun) { btnOcrRun.disabled = false; btnOcrRun.textContent = 'Nhận diện chữ'; }
        if (ocrResWrap) ocrResWrap.hidden = true;
      }
    }

    async function updateCurrentPageMeta(target) {
      active.pageNum = target;
      active.currentChapter = `Trang ${target} / ${pdfDoc.numPages}`;
      const extracted = await getNativePageText(target);
      let ocrRec = ocrTexts.get(target) || null;
      if (extracted.length < 25 && !ocrRec) {
        ocrRec = await getCachedOcr(meta.id, target, ocrLangEl?.value || 'vie+eng').catch(() => null);
        if (ocrRec?.text) ocrTexts.set(target, ocrRec);
      }
      const effectiveText = (extracted.length >= 25 ? extracted : (ocrRec?.text || extracted));
      active.currentSnippet = effectiveText.slice(0, 90) || active.currentChapter;
      syncOcrBannerUI(extracted, ocrRec);
      if (getOcrLookaheadEnabled() && extracted.length < 25) {
        clearTimeout(active.ocrLookaheadTimer);
        active.ocrLookaheadTimer = setTimeout(() => {
          if (!active || active.mode !== 'pdf' || !getOcrLookaheadEnabled()) return;
          ocrQueue.enqueueLookahead(target, { count: 2, lang: ocrLangEl?.value || 'vie+eng' });
        }, 600);
      }
      const frac = pdfDoc.numPages > 1 ? (target - 1) / (pdfDoc.numPages - 1) : 1;
      scheduleSave(target, frac);
      emitBookmarkUI();
    }

    active.runCurrentPageOcr = async () => {
      if (!active || active.mode !== 'pdf') return;
      const qst = ocrQueue.getState();
      if (qst.status === 'running' && qst.mode === 'batch') {
        onToast?.('Hàng đợi OCR nhiều trang đang chạy — hãy tạm dừng trước khi quét lẻ');
        return;
      }
      if (qst.status === 'running' && qst.mode === 'lookahead') {
        ocrQueue.cancel();
      }
      const target = active.pageNum || 1;
      const lang = ocrLangEl?.value || 'vie+eng';
      ocrAbort?.abort();
      ocrAbort = new AbortController();
      active.ocrAbort = ocrAbort;
      if (btnOcrRun) { btnOcrRun.disabled = true; btnOcrRun.textContent = 'Đang OCR…'; }
      if (ocrProgBar) ocrProgBar.hidden = false;
      if (ocrProgFill) ocrProgFill.style.width = '4%';
      try {
        const force = ocrTexts.has(target);
        const rec = await runPageOcr({
          bookId: meta.id,
          pageNum: target,
          pdfDoc,
          lang,
          force,
          signal: ocrAbort.signal,
          onProgress: (pct, msg) => {
            if (ocrProgFill) ocrProgFill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
            if (ocrMsgEl && msg) ocrMsgEl.textContent = msg;
          }
        });
        if (rec.text) {
          ocrTexts.set(target, rec);
          active.currentSnippet = rec.text.slice(0, 90);
          syncOcrBannerUI(pageCacheText.get(target) || '', rec);
          tts?.onChapterChanged();
          onToast?.(rec.fromCache ? `Đã lấy OCR trang ${target} từ cache` : `Đã OCR xong trang ${target} (${rec.engine})`);
        } else {
          syncOcrBannerUI(pageCacheText.get(target) || '', null);
          onToast?.('Không nhận diện thấy chữ trên trang này');
        }
      } catch (err) {
        if (err?.name !== 'AbortError') {
          syncOcrBannerUI(pageCacheText.get(target) || '', ocrTexts.get(target) || null);
          onToast?.(`Lỗi OCR: ${err?.message || err}`);
        }
      }
    };

    async function renderSlot(entry) {
      if (!active || active.mode !== 'pdf' || entry.rendered || entry.rendering) return;
      entry.rendering = true;
      try {
        const page = await pdfDoc.getPage(entry.num);
        const baseVp = page.getViewport({ scale: 1 });
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const scale = (availWidth / baseVp.width) * dpr;
        const vp = page.getViewport({ scale });
        entry.canvas.width = Math.floor(vp.width);
        entry.canvas.height = Math.floor(vp.height);
        entry.canvas.style.width = `${Math.floor(vp.width / dpr)}px`;
        entry.canvas.style.height = `${Math.floor(vp.height / dpr)}px`;
        entry.slot.style.minHeight = `${Math.floor(vp.height / dpr)}px`;
        await page.render({ canvasContext: entry.canvas.getContext('2d'), viewport: vp }).promise;
        entry.rendered = true;
      } catch (_) {}
      entry.rendering = false;
    }

    function releaseSlot(entry) {
      if (!entry.rendered || entry.rendering) return;
      entry.canvas.width = 0;
      entry.canvas.height = 0;
      entry.canvas.style.width = '';
      entry.canvas.style.height = '';
      entry.rendered = false;
    }

    function mountPdfMode(nextFlow) {
      flow = nextFlow;
      active.prefs.flow = nextFlow;
      saveFlow(nextFlow);
      updateFlowButtonUI(nextFlow);
      if (active.pdfObserver) { active.pdfObserver.disconnect(); active.pdfObserver = null; }
      if (active.scrollHandler) { stageEl.removeEventListener('scroll', active.scrollHandler); active.scrollHandler = null; }
      listWrap.replaceChildren();

      if (nextFlow === 'scrolled') {
        slots.forEach((s) => listWrap.append(s.slot));
        active.pdfObserver = new IntersectionObserver((entries) => {
          entries.forEach((io) => {
            const num = Number(io.target.dataset.page);
            const entry = slots[num - 1];
            if (!entry) return;
            if (io.isIntersecting) renderSlot(entry);
            else if (Math.abs(num - active.pageNum) > 3) releaseSlot(entry);
          });
        }, { root: stageEl, rootMargin: '700px 0px' });
        slots.forEach((s) => active.pdfObserver.observe(s.slot));

        let lastY = stageEl.scrollTop;
        active.scrollHandler = () => {
          if (!active || active.mode !== 'pdf' || flow !== 'scrolled') return;
          if (hudOpen && Math.abs(stageEl.scrollTop - lastY) > 28) setHudOpen(false);
          lastY = stageEl.scrollTop;
          const midY = window.innerHeight * 0.45;
          let best = active.pageNum;
          let bestDist = Infinity;
          for (const s of slots) {
            const r = s.slot.getBoundingClientRect();
            const d = Math.abs(r.top + r.height / 2 - midY);
            if (d < bestDist) { bestDist = d; best = s.num; }
          }
          if (best !== active.pageNum) updateCurrentPageMeta(best);
          else scheduleSave(active.pageNum, active.currentFraction);
        };
        stageEl.addEventListener('scroll', active.scrollHandler, { passive: true });
      } else {
        const entry = slots[Math.max(0, active.pageNum - 1)];
        if (entry) { listWrap.append(entry.slot); renderSlot(entry); }
      }
    }

    async function renderPdfPage(num) {
      const target = Math.max(1, Math.min(pdfDoc.numPages, Number(num) || 1));
      if (flow === 'paginated') {
        const entry = slots[target - 1];
        listWrap.replaceChildren(entry.slot);
        await renderSlot(entry);
        stageEl.scrollTop = 0;
      } else {
        slots[target - 1]?.slot.scrollIntoView({ behavior: 'auto', block: 'start' });
        await renderSlot(slots[target - 1]);
      }
      await updateCurrentPageMeta(target);
    }

    active.renderPdfPage = renderPdfPage;
    active.getPdfCurrentText = async () => {
      const target = active?.pageNum || 1;
      const txt = await getNativePageText(target);
      if (txt.length >= 25) return txt;
      const ocrHit = ocrTexts.get(target) || await getCachedOcr(meta.id, target, ocrLangEl?.value || 'vie+eng').catch(() => null);
      if (ocrHit?.text) {
        ocrTexts.set(target, ocrHit);
        return ocrHit.text;
      }
      return txt;
    };
    active.extractChaptersForExport = async (onProgress) => {
      const groupSize = pdfDoc.numPages <= 40 ? 1 : 10;
      const chapters = [];
      let current = null;
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        let txt = await getNativePageText(p);
        if (txt.length < 25) {
          const ocrHit = ocrTexts.get(p) || await getCachedOcr(meta.id, p, ocrLangEl?.value || 'vie+eng').catch(() => null);
          if (ocrHit?.text) {
            ocrTexts.set(p, ocrHit);
            txt = ocrHit.text;
          }
        }
        const paras = splitPdfExportParagraphs(txt);
        if (paras.length) {
          if (groupSize === 1) {
            chapters.push({
              title: `Trang ${p}`,
              blocks: paras.map((t) => ({ tag: 'p', text: t }))
            });
          } else {
            const groupStart = Math.floor((p - 1) / groupSize) * groupSize + 1;
            const groupEnd = Math.min(pdfDoc.numPages, groupStart + groupSize - 1);
            if (!current || current.groupStart !== groupStart) {
              current = { groupStart, title: `Trang ${groupStart}–${groupEnd}`, blocks: [] };
              chapters.push(current);
            }
            current.blocks.push({ tag: 'h2', text: `Trang ${p}` });
            for (const t of paras) current.blocks.push({ tag: 'p', text: t });
          }
        }
        onProgress?.(p / Math.max(1, pdfDoc.numPages));
      }
      return chapters;
    };
    active.toggleFlow = () => {
      const next = flow === 'scrolled' ? 'paginated' : 'scrolled';
      mountPdfMode(next);
      renderPdfPage(active.pageNum);
      if (onToast) onToast(next === 'scrolled' ? 'Đã bật cuộn dọc PDF' : 'Đã bật xem từng trang PDF');
    };

    const initAnchor = active.initialAnchor?.mode === 'pdf' ? active.initialAnchor : null;
    const startPage = Math.max(1, Math.min(pdfDoc.numPages, initAnchor?.pageNum ?? (Number(meta.location) || 1)));
    active.pageNum = startPage;
    mountPdfMode(flow);
    await renderSlot(slots[startPage - 1]);
    await updateCurrentPageMeta(startPage);
    if (flow === 'scrolled') {
      if (initAnchor && initAnchor.pageNum === startPage && typeof initAnchor.scrollRatio === 'number' && initAnchor.scrollRatio > 0) {
        requestAnimationFrame(() => {
          const max = Math.max(0, stageEl.scrollHeight - stageEl.clientHeight);
          if (max > 0) stageEl.scrollTop = Math.round(clamp01(initAnchor.scrollRatio) * max);
        });
      } else if (startPage > 1) {
        requestAnimationFrame(() => slots[startPage - 1]?.slot.scrollIntoView({ block: 'start' }));
      }
    }
  }

  async function open(meta, blob, prefs) {
    clearStage();
    enterFullscreenChrome();

    const localSnap = readLocalAnchor(meta?.id);
    const metaTs = Math.max(meta?.readAnchor?.savedAt || 0, meta?.lastOpenedAt || 0);
    if (localSnap && (Number(localSnap.savedAt) || 0) > metaTs) {
      meta = {
        ...meta,
        location: localSnap.location ?? meta.location,
        progress: localSnap.progress ?? meta.progress,
        lastChapter: localSnap.lastChapter || meta.lastChapter,
        readAnchor: pickNewerReadAnchor(localSnap.readAnchor, meta.readAnchor)
      };
    }

    const fmt = String(meta.format || '').toLowerCase();
    const ext = SUPPORTED_BOOK_EXTS.has(fmt) ? fmt : getExt(meta.fileName || fmt);
    const mode = fmt === 'web'
      ? 'web'
      : fmt === 'mangadex'
        ? 'comic'
        : ['txt', 'md', 'html', 'htm'].includes(ext)
          ? 'text'
          : ext === 'pdf'
            ? 'pdf'
            : ['cbz', 'cbr'].includes(ext)
              ? 'comic'
              : ext === 'docx'
                ? 'docx'
                : 'foliate';

    const bookmarks = await listBookmarks(meta.id).catch(() => []);
    const seriesMeta = meta.seriesId ? await getSeries(meta.seriesId).catch(() => null) : null;
    active = {
      meta,
      seriesMeta,
      mode,
      prefs: {
        theme: prefs.theme || 'light',
        fontSize: Number(prefs.fontSize) || 18,
        lineHeight: Number(prefs.lineHeight) || 1.78,
        flow: prefs.flow || getSavedFlow()
      },
      saveTimer: null,
      scrollHandler: null,
      pdfObserver: null,
      view: null,
      pdfDoc: null,
      pageNum: 1,
      numPages: 1,
      sectionIndex: 0,
      currentTocHref: null,
      currentChapter: meta.title,
      currentLocation: meta.location ?? (mode === 'pdf' ? 1 : 0),
      currentFraction: Number(meta.progress) || 0,
      initialAnchor: normalizeReadAnchor(meta.readAnchor),
      currentReadAnchor: normalizeReadAnchor(meta.readAnchor),
      foliateHydrateConsumed: false,
      currentSnippet: '',
      bookmarks,
      toggleFlow: null
    };

    if (titleEl) titleEl.textContent = meta.title;
    if (metaEl) metaEl.textContent = `${(meta.format || ext).toUpperCase()}${meta.author ? ' · ' + meta.author : ''}`;
    updateProgressUI(active.currentFraction, meta.title);

    try {
      if (mode === 'web') await openWebBook(meta);
      else if (mode === 'text') await openTextBook(meta, blob);
      else if (mode === 'pdf') await openPdfBook(meta, blob);
      else if (mode === 'docx') await openDocxBook(meta, blob);
      else if (mode === 'comic') {
        stageEl?.classList.add('is-comic');
        const isMangaDex = fmt === 'mangadex';
        if (isMangaDex) {
          const chapters = Array.isArray(meta.mangaDexChapters) ? meta.mangaDexChapters : [];
          if (!chapters.length) {
            throw new Error('Truyện MangaDex này chưa có danh sách chương. Hãy tìm lại trong tab Khám phá.');
          }
          const myActive = active;
          let mdOpenSeq = 0;
          const renderMangaDexError = (err, retryFn) => {
            const box = document.createElement('div');
            box.className = 'status-note';
            box.style.padding = '32px';
            box.style.textAlign = 'center';
            const p = document.createElement('p');
            p.textContent = `Không tải được chương MangaDex: ${err?.message || err}`;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-primary btn-primary--sm';
            btn.textContent = 'Thử lại';
            btn.addEventListener('click', () => {
              retryFn().catch((retryErr) => {
                if (active === myActive) renderMangaDexError(retryErr, retryFn);
              });
            });
            box.append(p, btn);
            stageEl.replaceChildren(box);
            setHudOpen(true);
          };
          const openMangaDexChapter = async (nextIdx, startPage = 1, nextQuality = meta.mangaDexQuality || 'data-saver') => {
            if (!active || active !== myActive) return;
            const mySeq = ++mdOpenSeq;
            const chIdx = Math.max(0, Math.min(chapters.length - 1, Number(nextIdx) || 0));
            const ch = chapters[chIdx];
            if (!ch?.id) throw new Error('Mã chương MangaDex không hợp lệ.');
            const quality = nextQuality === 'data' ? 'data' : 'data-saver';
            if (active.comicCtrl) {
              try { active.comicCtrl.destroy(); } catch (_) {}
              active.comicCtrl = null;
            }
            const loadingEl = document.createElement('p');
            loadingEl.className = 'status-note';
            loadingEl.style.padding = '32px';
            loadingEl.textContent = `Đang tải ${ch.label || `chương ${chIdx + 1}`} từ MangaDex…`;
            stageEl.replaceChildren(loadingEl);

            let ctrl;
            try {
              ctrl = await mountComicReader({
                stageEl,
                bookId: meta.id,
                chapterId: ch.id,
                bookMeta: meta,
                seriesMeta,
                ext: 'mangadex',
                blob: null,
                initialPage: Math.max(1, Number(startPage) || 1),
                remoteManga: {
                  chapterId: ch.id,
                  quality,
                  chapters,
                  chapterIndex: chIdx,
                  loadPages: (chapterId, q) => getChapterPages(chapterId, { quality: q }),
                  fetchImage: (url, opts) => fetchExternalSourceImage(url, { ...(opts || {}), throwOnError: true }),
                  onSwitchChapter: async (targetIdx) => {
                    if (active !== myActive || mySeq !== mdOpenSeq) return;
                    await openMangaDexChapter(targetIdx, 1, meta.mangaDexQuality || 'data-saver');
                  },
                  onChangeQuality: async (q) => {
                    if (active !== myActive || mySeq !== mdOpenSeq) return;
                    const curPage = Math.max(1, (active?.comicCtrl?.getCurrentIndex?.() ?? 0) + 1);
                    await openMangaDexChapter(chIdx, curPage, q);
                  }
                },
                onPageChange: ({ pageNum, numPages, fraction }) => {
                  if (!active || active !== myActive || mySeq !== mdOpenSeq) return;
                  active.pageNum = pageNum;
                  active.numPages = numPages;
                  const chapBase = chapters.length > 1 ? chIdx / chapters.length : 0;
                  const chapSpan = chapters.length > 1 ? 1 / chapters.length : 1;
                  const totalFraction = Math.max(0, Math.min(1, chapBase + (Number(fraction) || 0) * chapSpan));
                  active.currentLocation = pageNum;
                  active.currentFraction = totalFraction;
                  active.currentChapter = `${ch.label || `Chương ${chIdx + 1}`} · Tr. ${pageNum}/${numPages}`;
                  updateProgressUI(totalFraction, active.currentChapter);
                  scheduleSave(pageNum, totalFraction, {
                    mangaDexChapterIndex: chIdx,
                    mangaDexQuality: quality
                  });
                },
                onToggleHud: () => setHudOpen(!hudOpen),
                onToast
              });
            } catch (err) {
              if (active === myActive && mySeq === mdOpenSeq) {
                renderMangaDexError(err, () => openMangaDexChapter(chIdx, startPage, quality));
                onToast?.(err?.message || 'Không tải được chương MangaDex');
              }
              throw err;
            }
            if (!active || active !== myActive || mySeq !== mdOpenSeq) {
              try { ctrl.destroy(); } catch (_) {}
              return;
            }
            meta.mangaDexChapterIndex = chIdx;
            meta.mangaDexQuality = quality;
            active.currentTocHref = chIdx;
            active.currentChapter = ch.label || `Chương ${chIdx + 1}`;
            active.comicCtrl = ctrl;
            active.numPages = ctrl.count;
            active.toggleFlow = () => ctrl.toggleFlow();
            active.openMangaDexChapter = (idx) => openMangaDexChapter(idx, 1, meta.mangaDexQuality || 'data-saver');
            active.toc = chapters.map((item, i) => ({
              label: item.label || `Chương ${i + 1}`,
              href: i
            }));
            renderTocPanel();
            await updateBook(meta.id, {
              mangaDexChapterIndex: chIdx,
              mangaDexQuality: quality,
              lastChapter: active.currentChapter
            }).catch(() => {});
          };
          await openMangaDexChapter(
            Math.max(0, Math.min(chapters.length - 1, Number(meta.mangaDexChapterIndex) || 0)),
            Math.max(1, Number(meta.location) || 1),
            meta.mangaDexQuality || 'data-saver'
          );
        } else {
          const ctrl = await mountComicReader({
            stageEl,
            bookId: meta.id,
            chapterId: 'comic',
            bookMeta: meta,
            seriesMeta,
            ext,
            blob,
            initialPage: Math.max(1, Number(meta.location) || 1),
            onPageChange: ({ pageNum, numPages, fraction, label }) => {
              if (!active) return;
              active.pageNum = pageNum;
              active.numPages = numPages;
              active.currentLocation = pageNum;
              active.currentFraction = fraction;
              active.currentChapter = label || `Trang ${pageNum}/${numPages}`;
              updateProgressUI(fraction, `Trang ${pageNum}/${numPages}`);
              scheduleSave();
            },
            onToggleHud: () => setHudOpen(!hudOpen),
            onToast
          });
          active.comicCtrl = ctrl;
          active.numPages = ctrl.count;
          active.toc = ctrl.names.map((name, i) => ({ label: `Trang ${i + 1} · ${name}`, href: i + 1 }));
          active.toggleFlow = () => ctrl.toggleFlow();
          renderTocPanel();
          if (!meta.coverDataUrl && ext === 'cbz') {
            extractCbzCover(blob).then((coverUrl) => {
              if (coverUrl) {
                meta.coverDataUrl = coverUrl;
                updateBook(meta.id, { coverDataUrl: coverUrl }).catch(() => {});
              }
            }).catch(() => {});
          }
        }
      } else await openFoliateBook(meta, blob);
      await updateBook(meta.id, { lastOpenedAt: Date.now() }).catch(() => {});
      glossary?.refreshCount?.();
    } catch (err) {
      const msg = document.createElement('p');
      msg.className = 'status-note';
      msg.style.padding = '32px';
      msg.textContent = `Không mở được tệp này: ${err?.message || err}`;
      stageEl.replaceChildren(msg);
      setHudOpen(true);
      if (onToast) onToast('Không mở được tệp sách');
    }
  }

  function applyAppearance(prefs) {
    if (!active) return;
    active.prefs = { ...active.prefs, ...prefs };
    if (active.mode === 'text' || active.mode === 'docx' || active.mode === 'web') {
      const prose = stageEl.querySelector('.reader-prose');
      if (prose) {
        prose.style.fontSize = `${Number(active.prefs.fontSize) || 18}px`;
        prose.style.setProperty('--reader-lh', String(active.prefs.lineHeight || 1.78));
      }
    } else if (active.mode === 'foliate' && active.view?.renderer?.setStyles) {
      active.view.renderer.setStyles(buildFoliateCSS({ ...active.prefs, parallel: bilingual?.getMode?.() === 'parallel' }));
    }
    syncAaSheetUI();
  }

  // Bind global HUD & overlay controls once
  if (stageEl) {
    attachTapToggle(stageEl);
    attachStageOverscrollGate(stageEl);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSave();
  });
  window.addEventListener('pagehide', () => { flushSave(); });
  window.__ttvFlushReadState = () => { flushSave(); };
  btnHudFab?.addEventListener('click', () => setHudOpen(true));
  btnEdgePrev?.addEventListener('click', () => triggerSectionMove('prev'));
  btnEdgeNext?.addEventListener('click', () => triggerSectionMove('next'));

  btnFlow?.addEventListener('click', () => {
    if (active?.toggleFlow) active.toggleFlow();
    else if (onToast) onToast('Chế độ cuộn dọc đang bật cho tệp văn bản');
  });
  // Two-tier Glossary controller (Phase 2 · Step 1)
  glossary = createGlossaryController({
    getActiveBook: () => active,
    onOpenBackdrop: () => {
      aaSheetEl?.classList.remove('is-open');
      trSheetEl?.classList.remove('is-open');
      drawerEl?.classList.remove('is-open');
      backdropEl?.classList.add('is-open');
    },
    onCloseBackdrop: () => {
      backdropEl?.classList.remove('is-open');
    },
    onToast,
    onGlossaryChange: () => {
      bilingual?.syncSheetUI();
    }
  });

  // Bilingual controller (#220 selection popup + interleaved chapter translation)
  bilingual = createBilingualController({
    getActiveBook: () => active,
    getPdfPageText: () => (active?.getPdfCurrentText ? active.getPdfCurrentText() : Promise.resolve('')),
    getHighlights: () => (active?.bookmarks || []).filter((b) => b.kind === 'highlight'),
    onOpenGlossary: (opts) => {
      glossary?.open(opts || {});
    },
    onOpenTranslateProfile: (opts) => {
      onOpenTranslateProfile?.(opts || {});
    },
    getGlossaryCount: () => glossary?.getActiveCount?.() || 0,
    onGlossaryUpdated: () => {
      glossary?.refreshCount?.();
    },
    onSaveHighlight: async ({ text, note }) => {
      if (!active) return;
      const pct = Math.round((active.currentFraction || 0) * 100);
      const label = active.mode === 'pdf'
        ? `Trang ${active.pageNum}/${active.numPages}`
        : `${active.currentChapter || active.meta.title} (${pct}%)`;
      const record = await addBookmark({
        bookId: active.meta.id,
        kind: 'highlight',
        location: active.currentLocation,
        fraction: active.currentFraction || 0,
        label,
        snippet: String(text || '').slice(0, 180),
        note: String(note || '').slice(0, 420)
      });
      active.bookmarks = [record, ...active.bookmarks];
      await updateBook(active.meta.id, { bookmarkCount: active.bookmarks.length }).catch(() => {});
      emitBookmarkUI();
      if (onToast) onToast('Đã tô sáng & lưu vào Dấu trang');
    },
    onToast,
    onTranslateActiveChange: (isActive, isParallel = false) => {
      btnTranslate?.classList.toggle('is-active', Boolean(isActive));
      if (active?.view?.renderer?.setStyles) {
        try {
          active.view.renderer.setStyles(buildFoliateCSS({ ...active.prefs, parallel: Boolean(isParallel) }));
        } catch (_) {}
      }
    }
  });

  // Hybrid TTS controller (#218 mini player + #007 morph + #474 glass glow + #416 tabs + #018 stepper + #013 switch)
  tts = createTtsController({
    getActiveBook: () => active,
    getCurrentDocContext: () => active?.currentDocCtx || null,
    getChapterRef: () => bilingual?.getActiveChapterRef?.() || null,
    getPdfPageText: () => (active?.getPdfCurrentText ? active.getPdfCurrentText() : Promise.resolve('')),
    goNextChapter: advanceChapterForTts,
    onActiveChange: (isActive) => {
      btnTts?.classList.toggle('is-active', Boolean(isActive));
    },
    onToast
  });

  btnAa?.addEventListener('click', openAaSheet);
  btnAaClose?.addEventListener('click', closeOverlays);
  btnTrClose?.addEventListener('click', closeOverlays);
  btnToc?.addEventListener('click', () => openDrawer('toc'));
  btnDrawerClose?.addEventListener('click', closeOverlays);
  backdropEl?.addEventListener('click', closeOverlays);
  drawerTabs.forEach((tab) => tab.addEventListener('click', () => switchDrawerTab(tab.dataset.drawerTab)));

  btnFs?.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {
      if (onToast) onToast('Trình duyệt không hỗ trợ phóng toàn màn hình');
    });
  });
  btnTranslate?.addEventListener('click', () => {
    openTrSheet();
  });

  // Bilingual EPUB 3 export controls (Phase 3 · Step 3)
  let epubExportLayout = 'interleave';
  const epubLayoutBtns = Array.from(document.querySelectorAll('[data-epub-layout]'));
  epubLayoutBtns.forEach((btn) => btn.addEventListener('click', () => {
    epubExportLayout = btn.dataset.epubLayout === 'translated-only' ? 'translated-only' : 'interleave';
    epubLayoutBtns.forEach((b) => {
      const on = b === btn;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }));
  initBackupDownloadButton(document.getElementById('btn-export-epub-wrap'), async (setProgress) => {
    if (!active) {
      onToast?.('Hãy mở một cuốn sách trước khi xuất EPUB');
      throw new Error('no-active-book');
    }
    if (active.mode === 'comic' || typeof active.extractChaptersForExport !== 'function') {
      onToast?.('Truyện tranh ảnh (CBZ/CBR) không hỗ trợ xuất EPUB văn bản song ngữ');
      throw new Error('unsupported-format');
    }
    setProgress(0.08);
    const prefs = getTranslatePrefs();
    const records = await getTranslationsByBook(active.meta.id).catch(() => []);
    const { translationIndex, chapterFirstDstMap } = buildChapterTitleIndex(records, { preferredTargetLang: prefs.targetLang });
    setProgress(0.15);
    const chapters = await active.extractChaptersForExport((p) => setProgress(0.15 + p * 0.5));
    if (!chapters.length) {
      onToast?.('Không trích xuất được văn bản từ sách này (nếu là PDF scan hãy chạy OCR trước)');
      throw new Error('empty-content');
    }
    setProgress(0.68);
    const { bytes, stats } = await buildBilingualEpub({
      title: active.meta.title,
      author: active.meta.author || '',
      language: 'vi',
      targetLang: prefs.targetLang || 'vi',
      layout: epubExportLayout,
      coverDataUrl: active.meta.coverDataUrl || '',
      chapters,
      translationIndex,
      chapterFirstDstMap,
      onProgress: (p) => setProgress(0.7 + p * 0.25)
    });
    const info = await triggerEpubDownload(bytes, active.meta.title, epubExportLayout);
    if (info.cancelled) {
      onToast?.('Đã hủy lưu tệp EPUB');
    } else {
      const tocNote = stats.translatedTitlesCount ? ` · ${stats.translatedTitlesCount} tiêu đề dịch` : '';
      onToast?.(`Đã xuất ${info.fileName} (${stats.translatedBlocks}/${stats.totalBlocks} đoạn đã dịch · ${stats.chapters} chương${tocNote})`, 4200);
    }
  });
  btnTts?.addEventListener('click', () => {
    setHudOpen(false);
    tts?.openAndStart({ autoPlay: true });
  });

  // OCR Banner controls (Step 5 & Phase 3 Step 2 multi-page queue)
  btnOcrRun?.addEventListener('click', () => active?.runCurrentPageOcr?.());
  btnOcrBatchToggle?.addEventListener('click', () => {
    if (!ocrBatchPanel) return;
    const willOpen = ocrBatchPanel.hidden;
    ocrBatchPanel.hidden = !willOpen;
    btnOcrBatchToggle.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) active?.ocrQueueActions?.syncDefaultRange();
  });
  btnOcrPlus10?.addEventListener('click', () => active?.ocrQueueActions?.runPlus(10));
  btnOcrPlus20?.addEventListener('click', () => active?.ocrQueueActions?.runPlus(20));
  btnOcrRangeRun?.addEventListener('click', () => active?.ocrQueueActions?.runRange());
  btnOcrPause?.addEventListener('click', () => active?.ocrQueueActions?.togglePause());
  btnOcrCancel?.addEventListener('click', () => active?.ocrQueueActions?.cancel());
  ocrLookaheadChk?.addEventListener('change', () => {
    active?.ocrQueueActions?.onLookaheadToggle(Boolean(ocrLookaheadChk.checked));
  });
  btnOcrToggle?.addEventListener('click', () => {
    if (!ocrResText || !btnOcrToggle) return;
    const hide = !ocrResText.hidden;
    ocrResText.hidden = hide;
    btnOcrToggle.textContent = hide ? 'Xem chữ' : 'Ẩn chữ';
  });
  btnOcrTranslate?.addEventListener('click', () => {
    openTrSheet();
    bilingual?.translateCurrentChapter();
  });
  btnOcrTts?.addEventListener('click', () => {
    setHudOpen(false);
    tts?.openAndStart({ autoPlay: true });
  });

  // #017 Tilting bubble progress scrubber
  if (progressSlider) {
    let lastVal = 0;
    const syncBubble = (val) => {
      const pct = Number(val) || 0;
      const tilt = Math.max(-14, Math.min(14, (lastVal - pct) * 2.2));
      lastVal = pct;
      rangeBox?.style.setProperty('--pct', `${pct}%`);
      rangeBox?.style.setProperty('--tilt', `${tilt.toFixed(1)}deg`);
      if (rangeBubble) rangeBubble.textContent = `${Math.round(pct)}%`;
      if (sliderLabel) sliderLabel.textContent = `${Math.round(pct)}%`;
    };
    progressSlider.addEventListener('pointerdown', () => { scrubDragging = true; rangeBox?.classList.add('is-drag'); });
    progressSlider.addEventListener('input', () => syncBubble(progressSlider.value));
    const endScrub = () => {
      if (!scrubDragging) return;
      scrubDragging = false;
      rangeBox?.classList.remove('is-drag');
      rangeBox?.style.setProperty('--tilt', '0deg');
      scrubToFraction(Number(progressSlider.value) / 100);
    };
    progressSlider.addEventListener('pointerup', endScrub);
    progressSlider.addEventListener('change', endScrub);
  }

  // #336 Aa sheet controls
  aaThemeBtns.forEach((btn) => btn.addEventListener('click', () => {
    const t = btn.dataset.aaTheme;
    if (onThemeChange) onThemeChange(t);
    syncAaSheetUI();
  }));
  aaLhBtns.forEach((btn) => btn.addEventListener('click', () => {
    const lh = Number(btn.dataset.aaLh);
    applyAppearance({ lineHeight: lh });
  }));
  if (aaFsSlider) {
    aaFsSlider.addEventListener('pointerdown', () => aaFsBox?.classList.add('is-drag'));
    aaFsSlider.addEventListener('pointerup', () => aaFsBox?.classList.remove('is-drag'));
    aaFsSlider.addEventListener('input', () => {
      const fs = Number(aaFsSlider.value);
      const pct = ((fs - 14) / (28 - 14)) * 100;
      aaFsBox?.style.setProperty('--pct', `${pct}%`);
      if (aaFsBubble) aaFsBubble.textContent = `${fs}px`;
      if (aaFsVal) aaFsVal.textContent = String(fs);
      applyAppearance({ fontSize: fs });
      if (onFontSizeChange) onFontSizeChange(fs);
    });
  }

  // Escape closes overlay or exits HUD + desktop reading hotkeys
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && glossary?.isOpen?.()) {
      closeOverlays();
      return;
    }
    if (!document.body.classList.contains('is-reading')) return;
    if (e.key === 'Escape') {
      if (aaSheetEl?.classList.contains('is-open') || trSheetEl?.classList.contains('is-open') || drawerEl?.classList.contains('is-open') || glossary?.isOpen?.()) closeOverlays();
      else if (document.getElementById('u220-card')?.classList.contains('is-on')) bilingual?.hideAllPopups();
      else if (hudOpen) setHudOpen(false);
      return;
    }
    handleReaderKeydown(e);
  });

  return {
    open,
    clearStage,
    flushSave,
    resumeFullscreen: () => {
      if (!active) return false;
      document.body.classList.add('is-reading');
      setHudOpen(false);
      return true;
    },
    exitFullscreen: exitFullscreenChrome,
    setHudOpen,
    toggleBookmark,
    applyAppearance,
    openGlossary: (opts) => glossary?.open(opts || {}),
    syncTranslateContext: ({ kind, id, record } = {}) => {
      if (!active || !record) return;
      if (kind === 'book' && active.meta?.id === id) {
        active.meta = { ...active.meta, translatePrefs: record.translatePrefs ?? null };
        bilingual?.syncSheetUI?.();
      } else if (kind === 'series' && active.meta?.seriesId === id) {
        active.seriesMeta = record;
        bilingual?.syncSheetUI?.();
      }
    },
    getActive: () => active,
    handleBack: () => {
      if (aaSheetEl?.classList.contains('is-open') || trSheetEl?.classList.contains('is-open') || drawerEl?.classList.contains('is-open') || glossary?.isOpen?.()) {
        closeOverlays();
        return true;
      }
      if (document.getElementById('u220-card')?.classList.contains('is-on')) {
        bilingual?.hideAllPopups();
        return true;
      }
      if (hudOpen) {
        setHudOpen(false);
        return true;
      }
      if (active) {
        exitFullscreenChrome();
        if (onBack) onBack();
        return true;
      }
      return false;
    },
    goBack: () => {
      exitFullscreenChrome();
      if (onBack) onBack();
    }
  };
}
