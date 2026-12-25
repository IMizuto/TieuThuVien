/* Tiểu Thư Viện — Explore Tab & Web Book Controller (Phase 7 · Step 7.3)
 *
 * Features:
 *  - Declarative JSON/CSS source browser (built-in JA/ZH/EN presets + custom import/export/editor).
 *  - Paste any HTTPS URL to read immediately, scan TOC, or save as `format: 'web'` in the Library.
 *  - Offline chapter caching in IndexedDB (`webChapters`) + polite batch prefetch (1.2s gap, stops on block).
 *  - Passive anti-bot warning with "Open in browser" link — NEVER bypasses Cloudflare/CAPTCHA/auth.
 */

import {
  saveBook,
  listBooks,
  updateBook,
  putWebChapter,
  getWebChapter,
  listWebChapters,
  uid
} from './db.js';
import { fetchExternalSource } from './android-bridge.js';
import { extractWebCover } from './covers.js';
import {
  MAX_WEB_TOC,
  MAX_TOC_PAGES,
  getAllSources,
  matchSourceByUrl,
  mergeWebTocChapters,
  extractReadableFromHtml,
  extractTocFromHtml,
  extractParagraphBlocksFromHtml,
  resolveSafeHttpsUrl
} from './sources.js';
import { createMangaDexExploreController } from './mangadex-ui.js';

export const POLITE_PREFETCH_DELAY_MS = 1200;


function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function makeWebChapterId(url) {
  const clean = String(url || '').trim();
  // Compact deterministic hash for chapterId so IndexedDB keys stay short & stable
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `u_${(h >>> 0).toString(36)}`;
}

/**
 * Load a web chapter from IndexedDB offline cache, or fetch & extract via safe HTTPS bridge.
 * Returns `{ chapter, fromCache, blocked, blockedKind, blockedMessage, finalUrl }`.
 */
export async function loadOrFetchWebChapter(meta, chapterUrl, {
  index = 0,
  sourceDef = null,
  charset = 'auto',
  forceRefresh = false
} = {}) {
  const safeUrl = resolveSafeHttpsUrl(chapterUrl);
  if (!safeUrl) throw new Error('URL chương phải bắt đầu bằng https://');

  const chId = makeWebChapterId(safeUrl);
  if (!forceRefresh) {
    const cached = await getWebChapter(meta.id, chId).catch(() => null);
    if (cached && cached.html) {
      return { chapter: cached, fromCache: true, blocked: false };
    }
  }

  const allSources = sourceDef ? [sourceDef] : await getAllSources().catch(() => []);
  const matched = sourceDef || matchSourceByUrl(safeUrl, allSources);
  const chosenCharset = charset && charset !== 'auto'
    ? charset
    : (matched?.charset || meta.webCharset || 'auto');

  const resp = await fetchExternalSource({ url: safeUrl, charset: chosenCharset });
  if (resp.blocked) {
    return {
      chapter: null,
      fromCache: false,
      blocked: true,
      blockedKind: resp.blockedKind || 'forbidden',
      blockedMessage: resp.blockedMessage || 'Trang nguồn chặn truy cập tự động. Hãy mở trong trình duyệt.',
      finalUrl: resp.finalUrl || safeUrl
    };
  }

  const extracted = extractReadableFromHtml(resp.body, resp.finalUrl || safeUrl, matched);
  if (!extracted.cleanText || extracted.cleanText.length < 10) {
    throw new Error('Không tách được nội dung văn bản từ trang này. Hãy thử chọn đúng nguồn CSS hoặc mở bằng trình duyệt.');
  }

  const record = await putWebChapter({
    bookId: meta.id,
    chapterId: chId,
    url: resp.finalUrl || safeUrl,
    index,
    title: extracted.title || `Chương ${index + 1}`,
    html: extracted.html,
    prevUrl: extracted.prevUrl || '',
    nextUrl: extracted.nextUrl || '',
    charset: resp.charset || chosenCharset || 'utf-8',
    wordCount: extracted.wordCount || 0,
    fetchedAt: Date.now()
  });

  // Update book language if unknown
  if (!meta.webLang && extracted.lang) {
    updateBook(meta.id, { webLang: extracted.lang }).catch(() => {});
  }

  return { chapter: record, fromCache: false, blocked: false, extracted };
}

/**
 * Politely prefetch multiple chapters for offline reading.
 * Stops immediately if aborted or if a source reports Cloudflare/CAPTCHA/429 block.
 */
export async function prefetchWebChapters({
  meta,
  items = [],
  sourceDef = null,
  charset = 'auto',
  delayMs = POLITE_PREFETCH_DELAY_MS,
  signal,
  onProgress
} = {}) {
  const list = Array.isArray(items) ? items : [];
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let blockedInfo = null;

  for (let i = 0; i < list.length; i++) {
    if (signal?.aborted) break;
    const item = list[i];
    const url = typeof item === 'string' ? item : item?.url;
    const index = typeof item === 'object' && Number.isFinite(Number(item?.index)) ? Number(item.index) : i;
    if (!url) continue;

    onProgress?.({ done: i, total: list.length, saved, skipped, failed, currentTitle: item?.title || '' });
    try {
      const res = await loadOrFetchWebChapter(meta, url, { index, sourceDef, charset });
      if (res.blocked) {
        blockedInfo = { kind: res.blockedKind, message: res.blockedMessage, url: res.finalUrl || url };
        break;
      }
      if (res.fromCache) skipped++;
      else {
        saved++;
        if (i < list.length - 1 && delayMs > 0) {
          await sleep(delayMs, signal);
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') break;
      failed++;
      if (i < list.length - 1 && delayMs > 0) {
        await sleep(Math.min(delayMs, 800), signal).catch(() => {});
      }
    }
  }

  onProgress?.({ done: saved + skipped + failed, total: list.length, saved, skipped, failed, blockedInfo });
  return { saved, skipped, failed, blockedInfo, aborted: Boolean(signal?.aborted) };
}

/**
 * Politely scan single- or multi-page TOCs following `sourceDef.selectors.tocNext`.
 * Stops immediately on block (Cloudflare/CAPTCHA/429), abort, URL loop, or cap.
 */
export async function scanMultiPageToc({
  startUrl,
  sourceDef = null,
  charset = 'auto',
  maxPages = MAX_TOC_PAGES,
  maxChapters = MAX_WEB_TOC,
  delayMs = POLITE_PREFETCH_DELAY_MS,
  signal,
  onPage,
  fetchPage,
  extractPage
} = {}) {
  const safeStart = resolveSafeHttpsUrl(startUrl);
  if (!safeStart) throw new Error('URL mục lục phải bắt đầu bằng https://');

  const pageCap = Math.max(1, Math.min(Number(maxPages) || MAX_TOC_PAGES, MAX_TOC_PAGES));
  const chapterCap = Math.max(1, Math.min(Number(maxChapters) || MAX_WEB_TOC, MAX_WEB_TOC));
  const doFetch = fetchPage || ((u, cs) => fetchExternalSource({ url: u, charset: cs }));
  const doExtract = extractPage || ((body, url, src) => extractTocFromHtml(body, url, src));

  const visited = new Set();
  const seenUrls = new Set();
  const chapters = [];
  let title = '';
  let author = '';
  let description = '';
  let coverUrl = '';
  let firstFinalUrl = safeStart;
  let detectedCharset = charset || 'auto';
  let blockedInfo = null;
  let aborted = false;
  let pagesScanned = 0;
  let currentUrl = safeStart;

  for (let page = 0; page < pageCap; page++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    if (visited.has(currentUrl)) break;
    if (page > 0 && delayMs > 0) {
      try {
        await sleep(delayMs, signal);
      } catch (err) {
        if (err?.name === 'AbortError') {
          aborted = true;
          break;
        }
      }
    }
    visited.add(currentUrl);

    const resp = await doFetch(currentUrl, charset);
    const finalUrl = resolveSafeHttpsUrl(resp?.finalUrl || currentUrl) || currentUrl;
    visited.add(finalUrl);
    if (page === 0) {
      firstFinalUrl = finalUrl;
      if (resp?.charset) detectedCharset = resp.charset;
    }

    if (resp?.blocked) {
      blockedInfo = {
        kind: resp.blockedKind || 'forbidden',
        message: resp.blockedMessage || 'Trang nguồn chặn truy cập tự động. Hãy mở bằng trình duyệt.',
        url: finalUrl
      };
      break;
    }

    pagesScanned++;
    const pageData = doExtract(resp?.body || '', finalUrl, sourceDef) || {};
    if (!title && pageData.title) title = pageData.title;
    if (!author && pageData.author) author = pageData.author;
    if (!description && pageData.description) description = pageData.description;
    if (!coverUrl && pageData.coverUrl) coverUrl = pageData.coverUrl;

    for (const ch of Array.isArray(pageData.chapters) ? pageData.chapters : []) {
      const chUrl = resolveSafeHttpsUrl(ch?.url || '', finalUrl);
      if (!chUrl || seenUrls.has(chUrl)) continue;
      seenUrls.add(chUrl);
      chapters.push({
        index: chapters.length,
        title: String(ch?.title || '').replace(/\s+/g, ' ').trim() || `Chương ${chapters.length + 1}`,
        url: chUrl
      });
      if (chapters.length >= chapterCap) break;
    }

    const nextPageUrl = resolveSafeHttpsUrl(pageData.nextPageUrl || '', finalUrl);
    onPage?.({ page: pagesScanned, chaptersCount: chapters.length, nextPageUrl });

    if (!nextPageUrl || visited.has(nextPageUrl) || chapters.length >= chapterCap) break;
    currentUrl = nextPageUrl;
  }

  return {
    title: title || 'Truyện web',
    author,
    description,
    coverUrl,
    chapters,
    pagesScanned,
    charset: detectedCharset,
    finalUrl: firstFinalUrl,
    blockedInfo,
    aborted
  };
}

/**
 * Check a saved `format: 'web'` book for newly published chapters.
 * Appends new URLs without touching cached `webChapters` or reading progress.
 */
export async function checkWebBookUpdates(meta, { signal, onProgress, onLibraryChanged } = {}) {
  if (!meta?.id) throw new Error('Thiếu thông tin sách để kiểm tra chương mới');
  const originUrl = resolveSafeHttpsUrl(meta.webOriginUrl || '');
  if (!originUrl) {
    throw new Error('Sách web này chưa lưu URL mục lục gốc để kiểm tra chương mới');
  }

  const allSources = await getAllSources().catch(() => []);
  const sourceDef = (meta.webSourceId ? allSources.find((s) => s.id === meta.webSourceId) : null)
    || matchSourceByUrl(originUrl, allSources);

  const scan = await scanMultiPageToc({
    startUrl: originUrl,
    sourceDef,
    charset: meta.webCharset || 'auto',
    signal,
    onPage: onProgress
  });

  if (scan.blockedInfo && !scan.chapters.length) {
    const existing = Array.isArray(meta.webToc) ? meta.webToc : [];
    return {
      blocked: true,
      blockedInfo: scan.blockedInfo,
      addedCount: 0,
      totalCount: existing.length,
      chapters: existing,
      pagesScanned: scan.pagesScanned
    };
  }

  const merged = mergeWebTocChapters(meta.webToc || [], scan.chapters, MAX_WEB_TOC);
  const patch = {
    webToc: merged.chapters,
    ...(scan.coverUrl && !meta.webCoverUrl ? { webCoverUrl: scan.coverUrl } : {})
  };
  await updateBook(meta.id, patch);

  if (!meta.coverDataUrl && (scan.coverUrl || meta.webCoverUrl)) {
    hydrateWebBookCoverAsync(meta, scan.coverUrl || meta.webCoverUrl, onLibraryChanged);
  }

  return {
    blocked: Boolean(scan.blockedInfo),
    blockedInfo: scan.blockedInfo,
    addedCount: merged.addedCount,
    totalCount: merged.totalCount,
    chapters: merged.chapters,
    pagesScanned: scan.pagesScanned
  };
}

/**
 * Find an existing `format: 'web'` book matching the given URL or origin TOC URL, or create a new one.
 */
async function ensureWebBookRecord({ title, author, lang, charset, sourceId, originUrl, currentUrl, toc = [], description = '', coverUrl = '' }) {
  const existing = await listBooks().catch(() => []);
  const normOrigin = resolveSafeHttpsUrl(originUrl || currentUrl);
  const safeCover = resolveSafeHttpsUrl(coverUrl || '');
  const cappedToc = Array.isArray(toc) ? toc.slice(0, MAX_WEB_TOC) : [];
  const hit = existing.find((b) =>
    String(b.format || '').toLowerCase() === 'web' &&
    (b.webOriginUrl === normOrigin || (normOrigin && b.webCurrentUrl === normOrigin))
  );
  if (hit) {
    const patch = {
      ...(cappedToc.length ? { webToc: cappedToc } : {}),
      ...(currentUrl ? { webCurrentUrl: currentUrl } : {}),
      ...(sourceId ? { webSourceId: sourceId } : {}),
      ...(charset && charset !== 'auto' ? { webCharset: charset } : {}),
      ...(lang ? { webLang: lang } : {}),
      ...(safeCover && !hit.webCoverUrl ? { webCoverUrl: safeCover } : {}),
      lastOpenedAt: Date.now()
    };
    return (await updateBook(hit.id, patch)) || { ...hit, ...patch };
  }

  const meta = {
    id: uid('web'),
    title: String(title || 'Truyện web').trim().slice(0, 140),
    author: String(author || '').trim().slice(0, 80),
    description: String(description || '').trim().slice(0, 600),
    format: 'web',
    fileName: `${String(title || 'truyen-web').slice(0, 40)}.web`,
    size: 0,
    mime: 'text/html',
    addedAt: Date.now(),
    lastOpenedAt: Date.now(),
    progress: 0,
    location: currentUrl || normOrigin,
    lastChapter: cappedToc[0]?.title || title || '',
    bookmarkCount: 0,
    status: 'unread',
    webOriginUrl: normOrigin,
    webCurrentUrl: currentUrl || normOrigin,
    webSourceId: sourceId || '',
    webCharset: charset || 'auto',
    webLang: lang || '',
    webCoverUrl: safeCover || '',
    webToc: cappedToc
  };
  await saveBook(meta, null);
  return meta;
}

function hydrateWebBookCoverAsync(meta, coverUrl, onLibraryChanged) {
  const safe = resolveSafeHttpsUrl(coverUrl || meta?.webCoverUrl || '');
  if (!meta?.id || meta.coverDataUrl || !safe) return;
  extractWebCover(safe).then((dataUrl) => {
    if (!dataUrl) return;
    meta.coverDataUrl = dataUrl;
    updateBook(meta.id, { coverDataUrl: dataUrl, webCoverUrl: safe })
      .then(() => onLibraryChanged?.())
      .catch(() => {});
  }).catch(() => {});
}

export function createExploreController({ onOpenBook, onLibraryChanged, onToast }) {
  // Phase 17.5: Text web-source UI removed from Explore tab; keep web-book reader helpers above intact for existing DB books.
  const mangaDexExplore = createMangaDexExploreController({ onOpenBook, onLibraryChanged, onToast });
  return {
    refreshSources: async () => {},
    handleBack: () => Boolean(mangaDexExplore?.handleBack?.())
  };
}
