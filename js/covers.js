/* Tiểu Thư Viện — Lightweight Book Cover Extractor & Spotlight Tilt (#050)
 * Compresses EPUB/MOBI/FB2 cover Blobs or PDF page 1 into tiny JPEG data URLs (<= 320px wide)
 * so IndexedDB stores them cleanly without loading multi-MB book files into 8 GB RAM.
 * Tilt effect adapted from Lucian UX/UI Prompt #050 · MIT License (c) 2026 Seokwoooo.
 */

import { extractDocxCoverBlob } from './docx.js';
import { sortComicEntries } from './comic.js';
import { fetchExternalSourceImage } from './android-bridge.js';

const MAX_WIDTH = 320;
const JPEG_QUALITY = 0.78;

const isReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Compress an image Blob (from foliate book.getCover()) into a small JPEG data URL. */
export async function blobToCoverDataUrl(blob) {
  if (!blob || !blob.size) return null;
  let bitmap = null;
  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, MAX_WIDTH / (bitmap.width || MAX_WIDTH));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FBF6EC';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    }
  } catch (_) {
    // Fallback to <img> decode below
  } finally {
    try { bitmap?.close?.(); } catch (_) {}
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, MAX_WIDTH / (img.naturalWidth || MAX_WIDTH));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FBF6EC';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', JPEG_QUALITY));
      } catch (_) {
        resolve(null);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/** Snapshot PDF page 1 into a tiny JPEG cover thumbnail. */
export async function pdfPageToCoverDataUrl(pdfPage) {
  if (!pdfPage) return null;
  try {
    const baseVp = pdfPage.getViewport({ scale: 1 });
    const scale = Math.min(1.5, MAX_WIDTH / (baseVp.width || MAX_WIDTH));
    const vp = pdfPage.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  } catch (_) {
    return null;
  }
}

/** Extract a cover data URL directly from a foliate-js book object (EPUB/MOBI/AZW3/FB2). */
export async function extractFoliateCover(book) {
  if (!book || typeof book.getCover !== 'function') return null;
  try {
    const res = await book.getCover();
    if (!res) return null;
    if (res instanceof Blob) return await blobToCoverDataUrl(res);
    return null;
  } catch (_) {
    return null;
  }
}

/** Extract a compressed JPEG cover data URL from a `.docx` Blob. */
export async function extractDocxCover(blob) {
  if (!blob || !blob.size) return null;
  try {
    const coverBlob = await extractDocxCoverBlob(blob);
    if (!coverBlob) return null;
    return await blobToCoverDataUrl(coverBlob);
  } catch (_) {
    return null;
  }
}

function guessComicMime(name = '') {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.jxl')) return 'image/jxl';
  return 'image/jpeg';
}

/** Extract page 1 of a `.cbz` archive as a lightweight JPEG cover data URL. */
export async function extractCbzCover(blob) {
  if (!blob || !blob.size) return null;
  let reader = null;
  try {
    const zipMod = await import('../vendor/foliate-js/vendor/zip.js');
    reader = new zipMod.ZipReader(new zipMod.BlobReader(blob), { useWebWorkers: false });
    const entries = await reader.getEntries();
    const byName = new Map();
    for (const e of entries) {
      if (!e.directory) byName.set(e.filename, e);
    }
    const sorted = sortComicEntries(Array.from(byName.keys()));
    if (!sorted.length) return null;
    const first = byName.get(sorted[0]);
    const imgBlob = await first.getData(new zipMod.BlobWriter(guessComicMime(sorted[0])));
    return await blobToCoverDataUrl(imgBlob);
  } catch (_) {
    return null;
  } finally {
    if (reader) await reader.close().catch(() => {});
  }
}

/** Fetch & compress a Web book cover URL safely via zero-log HTTPS-only local proxy. */
export async function extractWebCover(coverUrl) {
  if (!coverUrl || !/^https:\/\//i.test(String(coverUrl).trim())) return null;
  try {
    const imgBlob = await fetchExternalSourceImage({ url: String(coverUrl).trim() });
    if (!imgBlob) return null;
    return await blobToCoverDataUrl(imgBlob);
  } catch (_) {
    return null;
  }
}

async function extractFoliateCoverFromBlob(blob, fileName = 'book.epub') {
  if (!blob || !blob.size) return null;
  let book = null;
  try {
    const { makeBook } = await import('../vendor/foliate-js/view.js');
    const file = blob instanceof File ? blob : new File([blob], fileName || 'book.epub', { type: blob.type || '' });
    book = await makeBook(file);
    return await extractFoliateCover(book);
  } catch (_) {
    return null;
  } finally {
    try { book?.destroy?.(); } catch (_) {}
  }
}

async function extractPdfCoverFromBlob(blob) {
  if (!blob || !blob.size) return null;
  let loadingTask = null;
  let pdfDoc = null;
  try {
    if (typeof Promise.withResolvers !== 'function') {
      Promise.withResolvers = function () {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      };
    }
    if (!globalThis.pdfjsLib) {
      const modUrl = new URL('../vendor/foliate-js/vendor/pdfjs/pdf.mjs', import.meta.url).toString();
      const workerUrl = new URL('../vendor/foliate-js/vendor/pdfjs/pdf.worker.mjs', import.meta.url).toString();
      await import(modUrl);
      if (globalThis.pdfjsLib) globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    }
    const lib = globalThis.pdfjsLib;
    if (!lib) return null;
    const data = new Uint8Array(await blob.arrayBuffer());
    loadingTask = lib.getDocument({ data, verbosity: 0 });
    pdfDoc = await loadingTask.promise;
    const firstPage = await pdfDoc.getPage(1);
    return await pdfPageToCoverDataUrl(firstPage);
  } catch (_) {
    return null;
  } finally {
    try { await pdfDoc?.destroy?.(); } catch (_) {}
    try { await loadingTask?.destroy?.(); } catch (_) {}
  }
}

export const COVER_SCAN_FORMATS = new Set([
  'epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'pdf', 'docx', 'cbz', 'web'
]);

/** Unified best-effort cover extractor for import time & "Quét lại bìa". Never throws. */
export async function extractCoverFromBookFile(blob, format = '', meta = null) {
  const fmt = String(format || '').toLowerCase();
  if (fmt === 'web') return await extractWebCover(meta?.webCoverUrl || '');
  if (!blob || !blob.size) return null;
  if (fmt === 'docx') return await extractDocxCover(blob);
  if (fmt === 'cbz') return await extractCbzCover(blob);
  if (fmt === 'pdf') return await extractPdfCoverFromBlob(blob);
  if (['epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz'].includes(fmt)) {
    return await extractFoliateCoverFromBlob(blob, meta?.fileName || `book.${fmt}`);
  }
  return null;
}

/** Determine Warm Folio fallback cover palette class from format. */
export function coverToneClass(format = '') {
  const fmt = String(format).toLowerCase();
  if (fmt === 'pdf') return 'is-ochre';
  if (['mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'cbz'].includes(fmt)) return 'is-navy';
  return 'is-moss';
}

/** Bind subtle #050 spotlight-tilt pointer interaction on the Hero book cover. */
export function bindCoverSpotlightTilt(el) {
  if (!el || el.dataset.tiltBound) return;
  el.dataset.tiltBound = '1';

  el.addEventListener('pointermove', (e) => {
    if (isReducedMotion() || e.pointerType !== 'mouse') return;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / Math.max(1, r.width);
    const py = (e.clientY - r.top) / Math.max(1, r.height);
    const ry = (px - 0.5) * 14;
    const rx = (0.5 - py) * 12;
    el.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
    el.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
    el.style.setProperty('--gx', `${(px * 100).toFixed(1)}%`);
    el.style.setProperty('--gy', `${(py * 100).toFixed(1)}%`);
    el.classList.add('is-tilting');
  });

  const reset = () => {
    el.style.setProperty('--rx', '0deg');
    el.style.setProperty('--ry', '0deg');
    el.classList.remove('is-tilting');
  };
  el.addEventListener('pointerleave', reset);
  el.addEventListener('pointercancel', reset);
}

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;
const MAX_COVER_INPUT_BYTES = 12 * 1024 * 1024;

/** Convert a user-selected image File into a lightweight compressed JPEG cover data URL. */
export async function imageFileToCoverDataUrl(file) {
  if (!file) throw new Error('Chưa chọn tệp ảnh bìa');
  const isImage = (file.type && file.type.startsWith('image/')) || IMAGE_EXT_RE.test(file.name || '');
  if (!isImage) throw new Error('Chỉ hỗ trợ tệp ảnh (JPG, PNG, WebP, GIF)');
  if (file.size > MAX_COVER_INPUT_BYTES) {
    throw new Error('Ảnh bìa quá lớn (tối đa 12 MB)');
  }
  const url = await blobToCoverDataUrl(file);
  if (!url) throw new Error('Không đọc được ảnh bìa này');
  return url;
}
