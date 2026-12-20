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

let serverHasRapidOcr = null;
let tessModulePromise = null;

export function makeOcrKey(bookId, pageNum, lang = 'vie+eng') {
  return `ocr1|${bookId}|p${pageNum}|${lang}`;
}

async function probeRapidOcr() {
  if (serverHasRapidOcr !== null) return serverHasRapidOcr;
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

async function runTesseractCanvas(canvas, lang, onProgress) {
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
    // Always terminate WASM worker after each page run to free memory on 8 GB RAM machines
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
  signal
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
      }
    }

    if (!text) {
      if (signal?.aborted) throw new DOMException('Đã hủy OCR', 'AbortError');
      text = await runTesseractCanvas(canvas, lang, onProgress);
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

export async function getOcrCacheCount() {
  try { return await countOcrPages(); } catch (_) { return 0; }
}

export async function clearOcrCache() {
  await clearAllOcr();
}
