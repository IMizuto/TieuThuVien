/* Tiểu Thư Viện — Hybrid PDF OCR Engine (Step 5)
 * Local-First & RAM 8 GB friendly:
 *  - Renders ONLY the requested PDF page to a temporary canvas (<= 1600px wide), then releases pixels.
 *  - Checks IndexedDB `ocrCache` first (instant hit on reload).
 *  - Prefers server.py RapidOCR (`POST /api/ocr`) when available (and not Vietnamese-only).
 *  - Gracefully falls back to lazy-loaded Tesseract.js v5 (CDN, supports `vie`, `eng`, `vie+eng`),
 *    terminating the WASM worker cleanly after completion to free RAM.
 */

import { getOcrPage, putOcrPage, countOcrPages, clearAllOcr } from './db.js';

const TESS_CDN_ESM = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js';
const MAX_OCR_WIDTH = 1600;
export const OCR_LOOKAHEAD_KEY = 'ttv.ocrLookahead';

let serverHasRapidOcr = null;
let rapidOcrCheckedAt = 0;
const HEALTH_RETRY_TTL_MS = 30_000;
let tessModulePromise = null;

export function getOcrLookaheadEnabled() {
  try {
    return localStorage.getItem(OCR_LOOKAHEAD_KEY) === '1';
  } catch (_) {
    return false;
  }
}

export function setOcrLookaheadEnabled(enabled) {
  try {
    localStorage.setItem(OCR_LOOKAHEAD_KEY, enabled ? '1' : '0');
  } catch (_) {}
}

export function buildPageRange({ start, end, numPages, maxPages = 200 } = {}) {
  const total = Math.max(0, Math.floor(Number(numPages) || 0));
  if (total === 0) return [];
  const a = Math.max(1, Math.min(total, Math.floor(Number(start) || 1)));
  const b = Math.max(1, Math.min(total, Math.floor(Number(end) || a)));
  const from = Math.min(a, b);
  const cap = Math.max(1, Math.floor(Number(maxPages) || 200));
  const to = Math.min(Math.max(a, b), from + cap - 1);
  const pages = [];
  for (let p = from; p <= to; p++) pages.push(p);
  return pages;
}

export function makeOcrKey(bookId, pageNum, lang = 'vie+eng') {
  return `ocr1|${bookId}|p${pageNum}|${lang}`;
}

async function probeRapidOcr() {
  if (serverHasRapidOcr === true) return true;
  if (serverHasRapidOcr === false && Date.now() - rapidOcrCheckedAt < HEALTH_RETRY_TTL_MS) {
    return false;
  }
  rapidOcrCheckedAt = Date.now();
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (!res.ok) throw new Error('no-api');
    const data = await res.json();
    serverHasRapidOcr = Boolean(data.rapidocr);
  } catch (_) {
    serverHasRapidOcr = false;
  }
  return serverHasRapidOcr;
}

/** Return cached OCR record for `(bookId, pageNum)` matching requested lang or any lang fallback. */
export async function getCachedOcr(bookId, pageNum, preferredLang = 'vie+eng') {
  if (!bookId || !pageNum) return null;
  const exactKey = makeOcrKey(bookId, pageNum, preferredLang);
  try {
    const hit = await getOcrPage(exactKey);
    if (hit && hit.text) return hit;
    for (const lang of ['vie+eng', 'eng', 'vie']) {
      if (lang === preferredLang) continue;
      const alt = await getOcrPage(makeOcrKey(bookId, pageNum, lang));
      if (alt && alt.text) return alt;
    }
  } catch (_) {}
  return null;
}

async function renderPdfPageToCanvas(pdfDoc, pageNum) {
  const page = await pdfDoc.getPage(pageNum);
  const baseVp = page.getViewport({ scale: 1 });
  const targetScale = Math.min(2.2, MAX_OCR_WIDTH / Math.max(1, baseVp.width));
  const vp = page.getViewport({ scale: Math.max(1.2, targetScale) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return canvas;
}

function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

async function runRapidOcrApi(canvas, signal) {
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const res = await fetch('./api/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ imageBase64: dataUrl })
  });
  if (!res.ok) throw new Error(`RapidOCR HTTP ${res.status}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'RapidOCR thất bại');
  return String(data.text || '').trim();
}

async function loadTesseract() {
  if (!tessModulePromise) {
    tessModulePromise = import(TESS_CDN_ESM).then((m) => m.default || m);
  }
  return tessModulePromise;
}

function createSharedTessSession() {
  const session = {
    worker: null,
    lang: '',
    onProgress: null,
    async getWorker(lang) {
      if (session.worker && session.lang === lang) return session.worker;
      if (session.worker) {
        await session.worker.terminate().catch(() => {});
        session.worker = null;
        session.lang = '';
      }
      session.onProgress?.(5, 'Đang tải engine OCR…');
      const Tesseract = await loadTesseract();
      session.worker = await Tesseract.createWorker(lang, 1, {
        logger: (msg) => {
          if (!msg || !session.onProgress) return;
          const pct = typeof msg.progress === 'number' ? Math.round(msg.progress * 100) : 0;
          if (msg.status === 'recognizing text') {
            session.onProgress(Math.max(15, pct), `Đang nhận diện chữ (${pct}%)…`);
          } else if (msg.status) {
            session.onProgress(Math.max(5, Math.min(20, pct)), 'Đang nạp dữ liệu ngôn ngữ OCR…');
          }
        }
      });
      session.lang = lang;
      return session.worker;
    },
    async terminate() {
      const w = session.worker;
      session.worker = null;
      session.lang = '';
      session.onProgress = null;
      if (w) await w.terminate().catch(() => {});
    }
  };
  return session;
}

async function runTesseractCanvas(canvas, lang, onProgress, sharedSession = null) {
  if (sharedSession) {
    sharedSession.onProgress = onProgress;
    const worker = await sharedSession.getWorker(lang);
    const res = await worker.recognize(canvas);
    return String(res?.data?.text || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  }

  onProgress?.(5, 'Đang tải engine OCR…');
  const Tesseract = await loadTesseract();
  const worker = await Tesseract.createWorker(lang, 1, {
    logger: (msg) => {
      if (!msg) return;
      const pct = typeof msg.progress === 'number' ? Math.round(msg.progress * 100) : 0;
      if (msg.status === 'recognizing text') {
        onProgress?.(Math.max(15, pct), `Đang nhận diện chữ (${pct}%)…`);
      } else if (msg.status) {
        onProgress?.(Math.max(5, Math.min(20, pct)), 'Đang nạp dữ liệu ngôn ngữ OCR…');
      }
    }
  });
  try {
    const res = await worker.recognize(canvas);
    const text = String(res?.data?.text || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
    return text;
  } finally {
    // Always terminate WASM worker after each standalone page run to free memory on 8 GB RAM machines
    await worker.terminate().catch(() => {});
  }
}

/**
 * Run Hybrid OCR for a single PDF page, saving result to IndexedDB `ocrCache`.
 * Returns `{ text, engine, lang, fromCache, key }`.
 */
export async function runPageOcr({
  bookId,
  pageNum,
  pdfDoc,
  lang = 'vie+eng',
  force = false,
  onProgress,
  signal,
  sharedSession = null
}) {
  if (!bookId || !pageNum || !pdfDoc) {
    throw new Error('Thiếu thông tin trang PDF để OCR');
  }
  const key = makeOcrKey(bookId, pageNum, lang);
  if (!force) {
    const hit = await getOcrPage(key).catch(() => null);
    if (hit && hit.text) {
      onProgress?.(100, 'Đã lấy từ cache OCR');
      return { text: hit.text, engine: hit.engine || 'cache', lang: hit.lang || lang, fromCache: true, key };
    }
  }

  onProgress?.(2, `Đang dựng ảnh trang ${pageNum}…`);
  let canvas = null;
  try {
    canvas = await renderPdfPageToCanvas(pdfDoc, pageNum);
    if (signal?.aborted) throw new DOMException('Đã hủy OCR', 'AbortError');

    let text = '';
    let engine = 'tesseract.js';
    const hasRapid = await probeRapidOcr();
    if (hasRapid && lang !== 'vie') {
      try {
        onProgress?.(25, 'Đang nhận diện bằng RapidOCR (ONNX)…');
        text = await runRapidOcrApi(canvas, signal);
        engine = 'rapidocr';
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // Seamless fallback to Tesseract.js
        serverHasRapidOcr = false;
        rapidOcrCheckedAt = Date.now();
      }
    }

    if (!text) {
      if (signal?.aborted) throw new DOMException('Đã hủy OCR', 'AbortError');
      text = await runTesseractCanvas(canvas, lang, onProgress, sharedSession);
      engine = 'tesseract.js';
    }

    if (text) {
      await putOcrPage({
        key,
        bookId,
        pageNum,
        lang,
        engine,
        text,
        createdAt: Date.now()
      }).catch(() => {});
    }
    onProgress?.(100, text ? `Xong (${engine})` : 'Không phát hiện thấy chữ trên trang này');
    return { text, engine, lang, fromCache: false, key };
  } finally {
    releaseCanvas(canvas);
  }
}

/**
 * Sequential multi-page OCR queue reusing a single Tesseract WASM worker per run
 * (or calling RapidOCR sequentially), releasing RAM immediately on pause/cancel/done.
 */
export function createOcrQueue({
  bookId,
  pdfDoc,
  numPages = 0,
  hasNativeText = async () => false,
  getCachedFn = getCachedOcr,
  ocrPageFn = runPageOcr,
  createSessionFn = createSharedTessSession,
  onPageDone,
  onStateChange
} = {}) {
  let status = 'idle';
  let mode = 'batch';
  let pending = [];
  let lang = 'vie+eng';
  let force = false;
  let currentPage = 0;
  let activeInFlightPage = 0;
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  let total = 0;
  let pagePct = 0;
  let message = '';
  let engine = '';
  let abortCtrl = null;
  let session = null;
  let destroyed = false;
  let runToken = 0;

  function getState() {
    return {
      status,
      mode,
      pendingCount: pending.length,
      pending: [...pending],
      lang,
      force,
      currentPage,
      completed,
      skipped,
      failed,
      total,
      pagePct,
      message,
      engine
    };
  }

  function emit() {
    if (destroyed) return;
    onStateChange?.(getState());
  }

  async function releaseSession() {
    const s = session;
    session = null;
    if (s && typeof s.terminate === 'function') {
      await s.terminate().catch(() => {});
    }
  }

  async function runLoop(token) {
    try {
      while (token === runToken && !destroyed && status === 'running' && pending.length > 0) {
        const pageNum = pending.shift();
        activeInFlightPage = pageNum;
        currentPage = pageNum;
        pagePct = 2;
        message = `Đang kiểm tra trang ${pageNum}…`;
        emit();

        if (!force) {
          let native = false;
          try {
            native = Boolean(await hasNativeText(pageNum));
          } catch (_) {}
          if (token !== runToken || destroyed || status !== 'running') return;
          if (native) {
            activeInFlightPage = 0;
            skipped++;
            pagePct = 100;
            message = `Bỏ qua trang ${pageNum} (đã có chữ gốc)`;
            emit();
            continue;
          }

          let cached = null;
          try {
            cached = await getCachedFn(bookId, pageNum, lang);
          } catch (_) {}
          if (token !== runToken || destroyed || status !== 'running') return;
          if (cached && cached.text) {
            activeInFlightPage = 0;
            skipped++;
            pagePct = 100;
            engine = cached.engine || engine;
            message = `Bỏ qua trang ${pageNum} (đã cache)`;
            await onPageDone?.(pageNum, { ...cached, fromCache: true });
            emit();
            continue;
          }
        }

        abortCtrl = new AbortController();
        if (!session) session = createSessionFn();
        try {
          const rec = await ocrPageFn({
            bookId,
            pageNum,
            pdfDoc,
            lang,
            force,
            signal: abortCtrl.signal,
            sharedSession: session,
            onProgress: (pct, msg) => {
              if (token !== runToken || destroyed || status !== 'running') return;
              pagePct = Math.max(0, Math.min(100, Number(pct) || 0));
              if (msg) message = `Trang ${pageNum}: ${msg}`;
              emit();
            }
          });
          if (token !== runToken || destroyed || status !== 'running') return;
          activeInFlightPage = 0;
          completed++;
          pagePct = 100;
          if (rec?.engine) engine = rec.engine;
          message = rec?.text
            ? `Đã OCR trang ${pageNum} (${rec.engine || 'ocr'})`
            : `Không thấy chữ ở trang ${pageNum}`;
          if (rec?.text) {
            await onPageDone?.(pageNum, rec);
          }
          emit();
        } catch (err) {
          if (token !== runToken || destroyed || status !== 'running') return;
          activeInFlightPage = 0;
          if (err?.name === 'AbortError') return;
          failed++;
          message = `Lỗi OCR trang ${pageNum}: ${err?.message || err}`;
          emit();
        } finally {
          if (token === runToken) abortCtrl = null;
        }

        if (token === runToken && !destroyed && status === 'running' && pending.length > 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    } finally {
      if (token === runToken) {
        activeInFlightPage = 0;
        abortCtrl = null;
        await releaseSession();
        if (!destroyed && status === 'running') {
          status = 'done';
          currentPage = 0;
          pagePct = 100;
          emit();
        }
      }
    }
  }

  function startRange({ start, end, lang: nextLang = 'vie+eng', force: nextForce = false, mode: nextMode = 'batch' } = {}) {
    if (destroyed) return getState();
    const pages = buildPageRange({ start, end, numPages });
    if (!pages.length) return getState();

    // Cleanly cancel any previous active run before starting new range
    runToken++;
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (_) {}
      abortCtrl = null;
    }
    releaseSession();

    mode = nextMode;
    lang = nextLang || 'vie+eng';
    force = Boolean(nextForce);
    pending = pages;
    total = pages.length;
    completed = 0;
    skipped = 0;
    failed = 0;
    currentPage = pages[0];
    activeInFlightPage = 0;
    pagePct = 0;
    message = `Chuẩn bị quét ${pages.length} trang…`;
    status = 'running';
    emit();

    const myToken = runToken;
    runLoop(myToken);
    return getState();
  }

  function enqueueLookahead(pageNum, { count = 2, lang: nextLang = 'vie+eng' } = {}) {
    if (destroyed || status === 'running' || status === 'paused') return false;
    const cur = Math.floor(Number(pageNum) || 0);
    if (cur < 1 || cur >= numPages) return false;
    startRange({
      start: cur + 1,
      end: Math.min(numPages, cur + Math.max(1, Math.floor(Number(count) || 2))),
      lang: nextLang,
      force: false,
      mode: 'lookahead'
    });
    return true;
  }

  function pause() {
    if (status !== 'running') return getState();
    runToken++;
    if (activeInFlightPage > 0) {
      if (!pending.includes(activeInFlightPage)) pending.unshift(activeInFlightPage);
      activeInFlightPage = 0;
    }
    status = 'paused';
    message = `Đã tạm dừng hàng đợi OCR (${completed + skipped}/${total})`;
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (_) {}
      abortCtrl = null;
    }
    releaseSession();
    emit();
    return getState();
  }

  function resume() {
    if (destroyed || status !== 'paused' || pending.length === 0) return getState();
    runToken++;
    status = 'running';
    message = `Tiếp tục quét từ trang ${pending[0]}…`;
    emit();
    const myToken = runToken;
    runLoop(myToken);
    return getState();
  }

  function cancel({ silent = false } = {}) {
    runToken++;
    activeInFlightPage = 0;
    pending = [];
    currentPage = 0;
    pagePct = 0;
    status = 'cancelled';
    message = 'Đã hủy hàng đợi OCR';
    if (abortCtrl) {
      try { abortCtrl.abort(); } catch (_) {}
      abortCtrl = null;
    }
    releaseSession();
    if (!silent) emit();
    return getState();
  }

  function destroy() {
    destroyed = true;
    cancel({ silent: true });
  }

  return {
    startRange,
    enqueueLookahead,
    pause,
    resume,
    cancel,
    destroy,
    getState
  };
}

export async function getOcrCacheCount() {
  try { return await countOcrPages(); } catch (_) { return 0; }
}

export async function clearOcrCache() {
  await clearAllOcr();
}
