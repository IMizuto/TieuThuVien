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
import { fetchExternalSource, saveTextFile } from './android-bridge.js';
import { extractWebCover } from './covers.js';
import {
  MAX_WEB_TOC,
  MAX_TOC_PAGES,
  getAllSources,
  saveCustomSource,
  removeCustomSource,
  validateSourceDef,
  matchSourceByUrl,
  buildSourceSearchUrl,
  extractSearchResultsFromHtml,
  mergeWebTocChapters,
  extractReadableFromHtml,
  extractTocFromHtml,
  extractParagraphBlocksFromHtml,
  exportSourcesJson,
  importSourcesFromJson,
  resolveSafeHttpsUrl
} from './sources.js';
import { createMangaDexExploreController } from './mangadex-ui.js';

export const POLITE_PREFETCH_DELAY_MS = 1200;

const LANG_BADGE = {
  ja: 'Nhật',
  zh: 'Trung',
  en: 'Anh',
  vi: 'Việt',
  ko: 'Hàn',
  auto: 'Tự động'
};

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

function makeSourceTemplateJson() {
  return JSON.stringify({
    id: 'custom-source-example',
    name: 'Nguồn tùy chỉnh mới',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://example.com/',
    hostPatterns: ['example.com'],
    notes: 'Sửa tên miền và CSS selector cho phù hợp (chỉ JSON thuần, không chạy mã JS).',
    selectors: {
      title: 'h1',
      author: '.author',
      description: '.summary',
      cover: 'meta[property="og:image"], .book-cover img',
      content: 'article, .chapter-content',
      toc: '.chapter-list a',
      tocTitle: 'h1',
      tocNext: '.pagination a[rel="next"]',
      prev: 'a[rel="prev"]',
      next: 'a[rel="next"]',
      remove: ['.ads', '.comments']
    },
    search: {
      urlTemplate: 'https://example.com/search?q={query}',
      items: '.search-result',
      title: 'h3 a',
      url: 'h3 a',
      author: '.author',
      cover: 'img',
      desc: '.desc'
    }
  }, null, 2);
}

export function createExploreController({ onOpenBook, onLibraryChanged, onToast }) {
  const urlInput = document.getElementById('explore-url-input');
  const sourceSelect = document.getElementById('explore-source-select');
  const charsetSelect = document.getElementById('explore-charset-select');
  const btnReadNow = document.getElementById('btn-explore-read');
  const btnScanToc = document.getElementById('btn-explore-scan');
  const statusEl = document.getElementById('explore-status');
  const blockedCard = document.getElementById('explore-blocked');
  const blockedMsg = document.getElementById('explore-blocked-msg');
  const blockedLink = document.getElementById('explore-blocked-link');
  const previewCard = document.getElementById('explore-preview');
  const previewTitle = document.getElementById('explore-preview-title');
  const previewMeta = document.getElementById('explore-preview-meta');
  const previewDesc = document.getElementById('explore-preview-desc');
  const previewToc = document.getElementById('explore-preview-toc');
  const btnSaveRead = document.getElementById('btn-explore-save-read');
  const prefetchCountSelect = document.getElementById('explore-prefetch-count');
  const btnPrefetch = document.getElementById('btn-explore-prefetch');
  const btnStopPrefetch = document.getElementById('btn-explore-stop');
  const prefetchBar = document.getElementById('explore-prefetch-bar');
  const prefetchFill = document.getElementById('explore-prefetch-fill');
  const prefetchLabel = document.getElementById('explore-prefetch-label');

  // Search-in-source controls
  const searchInput = document.getElementById('explore-search-input');
  const btnSearch = document.getElementById('btn-explore-search');
  const searchHint = document.getElementById('explore-search-hint');
  const searchResultsEl = document.getElementById('explore-search-results');

  const sourceListEl = document.getElementById('explore-source-list');
  const btnNewSource = document.getElementById('btn-src-new');
  const btnImportSource = document.getElementById('btn-src-import');
  const btnImportUrl = document.getElementById('btn-src-import-url');
  const btnExportSource = document.getElementById('btn-src-export');
  const importFileInput = document.getElementById('src-import-file');
  const importUrlBar = document.getElementById('src-url-import-bar');
  const importUrlInput = document.getElementById('src-url-import-input');
  const btnImportUrlGo = document.getElementById('btn-src-import-url-go');
  const btnImportUrlCancel = document.getElementById('btn-src-import-url-cancel');

  // Source JSON editor modal
  const editorModal = document.getElementById('source-editor-modal');
  const editorTextarea = document.getElementById('source-editor-json');
  const editorTestUrl = document.getElementById('source-editor-test-url');
  const btnEditorTest = document.getElementById('btn-src-editor-test');
  const editorTestOut = document.getElementById('source-editor-test-out');
  const editorError = document.getElementById('source-editor-error');
  const btnEditorCancel = document.getElementById('btn-src-editor-cancel');
  const btnEditorSave = document.getElementById('btn-src-editor-save');

  let cachedSources = [];
  let pendingToc = null; // { metaDraft, sourceDef, charset }
  let prefetchAbort = null;
  let busy = false;

  function setStatus(msg, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('is-error', Boolean(isError));
    statusEl.hidden = !msg;
  }

  function hideBlocked() {
    if (blockedCard) blockedCard.hidden = true;
  }

  function showBlocked(message, url) {
    if (!blockedCard) return;
    blockedCard.hidden = false;
    if (blockedMsg) blockedMsg.textContent = message || 'Trang nguồn chặn truy cập tự động.';
    if (blockedLink) {
      const safe = resolveSafeHttpsUrl(url || '');
      blockedLink.hidden = !safe;
      if (safe) blockedLink.href = safe;
    }
  }

  function setBusy(on) {
    busy = on;
    if (btnReadNow) btnReadNow.disabled = on;
    if (btnScanToc) btnScanToc.disabled = on;
    if (btnSaveRead) btnSaveRead.disabled = on;
    if (btnSearch) btnSearch.disabled = on;
  }

  function getSelectedPrefetchCount() {
    const raw = Number(prefetchCountSelect?.value);
    if (!Number.isFinite(raw) || raw < 1) return 10;
    return Math.min(50, Math.round(raw));
  }

  function syncPrefetchButtonLabel() {
    if (!btnPrefetch || !pendingToc) return;
    const count = Math.min(getSelectedPrefetchCount(), pendingToc.tocData.chapters.length);
    btnPrefetch.textContent = `Tải trước ${count} chương đầu`;
  }

  function getSearchSource() {
    const val = sourceSelect?.value || 'auto';
    if (val && val !== 'auto') {
      const hit = cachedSources.find((s) => s.id === val) || null;
      return hit?.search?.urlTemplate ? hit : null;
    }
    return cachedSources.find((s) => s.search?.urlTemplate) || null;
  }

  function updateSearchHint() {
    if (!searchHint) return;
    const src = getSearchSource();
    const selVal = sourceSelect?.value || 'auto';
    if (src) {
      searchHint.textContent = selVal === 'auto'
        ? `Đang tìm mặc định qua "${src.name}". Chọn nguồn khác ở ô Nguồn CSS để đổi.`
        : `Tìm trực tiếp trên "${src.name}" (HTTPS-only, zero-log).`;
    } else {
      searchHint.textContent = 'Nguồn đang chọn chưa khai báo tìm kiếm (search). Hãy chọn Qidian, Syosetu, Wikisource, Royal Road…';
    }
  }

  function getSelectedSource(url = '') {
    const val = sourceSelect?.value || 'auto';
    if (val && val !== 'auto') {
      return cachedSources.find((s) => s.id === val) || null;
    }
    return url ? matchSourceByUrl(url, cachedSources) : null;
  }

  async function refreshSources() {
    cachedSources = await getAllSources();
    if (sourceSelect) {
      const prev = sourceSelect.value || 'auto';
      sourceSelect.replaceChildren();
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = 'Tự nhận diện theo tên miền';
      sourceSelect.append(autoOpt);
      for (const s of cachedSources) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = `${s.name} · ${LANG_BADGE[s.lang] || s.lang}`;
        sourceSelect.append(opt);
      }
      sourceSelect.value = cachedSources.some((s) => s.id === prev) ? prev : 'auto';
    }
    updateSearchHint();
    renderSourceCards();
  }

  function renderSourceCards() {
    if (!sourceListEl) return;
    sourceListEl.replaceChildren();
    for (const s of cachedSources) {
      const li = document.createElement('li');
      li.className = 'src-card';

      const head = document.createElement('div');
      head.className = 'src-card-head';
      const title = document.createElement('strong');
      title.className = 'src-card-title';
      title.textContent = s.name;
      const badge = document.createElement('span');
      badge.className = 'src-badge';
      badge.textContent = `${LANG_BADGE[s.lang] || s.lang} · ${s.charset.toUpperCase()}${s.search?.urlTemplate ? ' · Tìm kiếm' : ''}${s.builtin ? '' : ' · Tùy chỉnh'}`;
      head.append(title, badge);

      const note = document.createElement('p');
      note.className = 'src-card-note';
      note.textContent = s.notes || (s.hostPatterns?.length ? `Tên miền: ${s.hostPatterns.join(', ')}` : 'Nguồn khai báo JSON');

      const actions = document.createElement('div');
      actions.className = 'src-card-actions';

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn-mini btn-mini--active';
      useBtn.textContent = 'Chọn nguồn';
      useBtn.addEventListener('click', () => {
        if (sourceSelect) sourceSelect.value = s.id;
        if (charsetSelect && s.charset) charsetSelect.value = s.charset;
        updateSearchHint();
        if (urlInput && s.sampleUrl) {
          urlInput.value = s.sampleUrl;
          urlInput.focus();
        }
        onToast?.(`Đã chọn nguồn: ${s.name}`);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-mini';
      editBtn.textContent = s.builtin ? 'Nhân bản JSON' : 'Sửa JSON';
      editBtn.addEventListener('click', () => {
        const clone = s.builtin
          ? { ...s, id: `${s.id}-custom`, builtin: false, name: `${s.name} (bản sao)` }
          : { ...s };
        openEditor(JSON.stringify(clone, null, 2));
      });

      actions.append(useBtn, editBtn);

      if (!s.builtin) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-mini';
        delBtn.textContent = 'Xóa';
        delBtn.addEventListener('click', async () => {
          try {
            await removeCustomSource(s.id);
            await refreshSources();
            onToast?.(`Đã xóa nguồn "${s.name}"`);
          } catch (err) {
            onToast?.(err?.message || 'Không xóa được nguồn');
          }
        });
        actions.append(delBtn);
      }

      li.append(head, note, actions);
      sourceListEl.append(li);
    }
  }

  function openEditor(initialJson) {
    if (!editorModal || !editorTextarea) return;
    editorTextarea.value = initialJson || makeSourceTemplateJson();
    if (editorError) {
      editorError.hidden = true;
      editorError.textContent = '';
    }
    if (editorTestOut) {
      editorTestOut.hidden = true;
      editorTestOut.replaceChildren();
    }
    if (editorTestUrl) editorTestUrl.value = '';
    editorModal.hidden = false;
    editorTextarea.focus();
  }

  function closeEditor() {
    if (editorModal) editorModal.hidden = true;
    if (editorTestOut) {
      editorTestOut.hidden = true;
      editorTestOut.replaceChildren();
    }
  }

  function renderSearchResults(items, sourceDef) {
    if (!searchResultsEl) return;
    searchResultsEl.replaceChildren();
    if (!items.length) {
      searchResultsEl.hidden = true;
      return;
    }
    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'explore-search-item';

      const title = document.createElement('strong');
      title.className = 'explore-search-item-title';
      title.textContent = item.title;
      li.append(title);

      if (item.author) {
        const meta = document.createElement('span');
        meta.className = 'explore-search-item-meta';
        meta.textContent = item.author;
        li.append(meta);
      }

      if (item.desc) {
        const desc = document.createElement('p');
        desc.className = 'explore-search-item-desc';
        desc.textContent = item.desc;
        li.append(desc);
      }

      const row = document.createElement('div');
      row.className = 'explore-search-item-actions';

      const scanBtn = document.createElement('button');
      scanBtn.type = 'button';
      scanBtn.className = 'btn-mini btn-mini--active';
      scanBtn.textContent = 'Quét mục lục';
      scanBtn.addEventListener('click', () => {
        if (urlInput) urlInput.value = item.url;
        if (sourceSelect && sourceDef?.id) sourceSelect.value = sourceDef.id;
        updateSearchHint();
        handleScanToc();
      });

      const readBtn = document.createElement('button');
      readBtn.type = 'button';
      readBtn.className = 'btn-mini';
      readBtn.textContent = 'Mở đọc ngay';
      readBtn.addEventListener('click', () => {
        if (urlInput) urlInput.value = item.url;
        if (sourceSelect && sourceDef?.id) sourceSelect.value = sourceDef.id;
        updateSearchHint();
        handleReadNow();
      });

      row.append(scanBtn, readBtn);
      li.append(row);
      searchResultsEl.append(li);
    }
    searchResultsEl.hidden = false;
  }

  async function handleSearchInSource() {
    if (busy) return;
    hideBlocked();
    const query = String(searchInput?.value || '').trim();
    if (!query) {
      setStatus('Hãy nhập từ khóa tên truyện hoặc tác giả để tìm trong nguồn.', true);
      searchInput?.focus();
      return;
    }
    const sourceDef = getSearchSource();
    if (!sourceDef) {
      setStatus('Nguồn đang chọn chưa hỗ trợ tìm kiếm. Hãy chọn Qidian, Syosetu, Wikisource, Royal Road hoặc thêm mục "search" vào JSON.', true);
      return;
    }
    const searchUrl = buildSourceSearchUrl(sourceDef, query);
    if (!searchUrl) {
      setStatus('Không tạo được URL tìm kiếm HTTPS hợp lệ cho nguồn này.', true);
      return;
    }

    setBusy(true);
    if (searchResultsEl) searchResultsEl.hidden = true;
    setStatus(`Đang tìm "${query}" trên ${sourceDef.name}…`);
    try {
      const resp = await fetchExternalSource({ url: searchUrl, charset: sourceDef.charset || 'auto' });
      if (resp.blocked) {
        setStatus('');
        showBlocked(resp.blockedMessage, resp.finalUrl || searchUrl);
        return;
      }
      const items = extractSearchResultsFromHtml(resp.body, resp.finalUrl || searchUrl, sourceDef);
      if (!items.length) {
        renderSearchResults([], sourceDef);
        setStatus(`Không tìm thấy kết quả phù hợp trên ${sourceDef.name} (hoặc trang đổi cấu trúc HTML).`, true);
        return;
      }
      renderSearchResults(items, sourceDef);
      setStatus(`Tìm thấy ${items.length} kết quả trên ${sourceDef.name}.`);
    } catch (err) {
      setStatus(err?.message || 'Không thể tìm kiếm trên nguồn này.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleReadNow() {
    if (busy) return;
    hideBlocked();
    if (previewCard) previewCard.hidden = true;
    const rawUrl = String(urlInput?.value || '').trim();
    const safeUrl = resolveSafeHttpsUrl(rawUrl);
    if (!safeUrl) {
      setStatus('Vui lòng nhập URL hợp lệ bắt đầu bằng https://', true);
      return;
    }

    const sourceDef = getSelectedSource(safeUrl);
    const charset = charsetSelect?.value || sourceDef?.charset || 'auto';

    setBusy(true);
    setStatus('Đang tải và tách nội dung an toàn qua HTTPS…');
    try {
      const resp = await fetchExternalSource({ url: safeUrl, charset });
      if (resp.blocked) {
        setStatus('');
        showBlocked(resp.blockedMessage, resp.finalUrl || safeUrl);
        return;
      }
      const extracted = extractReadableFromHtml(resp.body, resp.finalUrl || safeUrl, sourceDef);
      if (!extracted.cleanText || extracted.cleanText.length < 20) {
        setStatus('Không tách được đủ chữ đọc từ trang này. Hãy thử nút "Quét mục lục" nếu đây là trang giới thiệu truyện.', true);
        return;
      }

      const meta = await ensureWebBookRecord({
        title: extracted.title,
        author: extracted.author,
        coverUrl: extracted.coverUrl || '',
        lang: extracted.lang,
        charset,
        sourceId: sourceDef?.id || '',
        originUrl: resp.finalUrl || safeUrl,
        currentUrl: resp.finalUrl || safeUrl,
        toc: [{ index: 0, title: extracted.title || 'Chương 1', url: resp.finalUrl || safeUrl }]
      });
      hydrateWebBookCoverAsync(meta, extracted.coverUrl, onLibraryChanged);

      const chId = makeWebChapterId(resp.finalUrl || safeUrl);
      await putWebChapter({
        bookId: meta.id,
        chapterId: chId,
        url: resp.finalUrl || safeUrl,
        index: 0,
        title: extracted.title || 'Chương 1',
        html: extracted.html,
        prevUrl: extracted.prevUrl || '',
        nextUrl: extracted.nextUrl || '',
        charset: resp.charset || charset,
        wordCount: extracted.wordCount || 0,
        fetchedAt: Date.now()
      });

      setStatus('');
      onLibraryChanged?.();
      onOpenBook?.(meta, null);
    } catch (err) {
      setStatus(err?.message || 'Không tải được nội dung từ URL này.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleScanToc() {
    if (busy) return;
    hideBlocked();
    if (previewCard) previewCard.hidden = true;
    const rawUrl = String(urlInput?.value || '').trim();
    const safeUrl = resolveSafeHttpsUrl(rawUrl);
    if (!safeUrl) {
      setStatus('Vui lòng nhập URL mục lục hợp lệ bắt đầu bằng https://', true);
      return;
    }

    const sourceDef = getSelectedSource(safeUrl);
    const charset = charsetSelect?.value || sourceDef?.charset || 'auto';

    setBusy(true);
    setStatus('Đang quét thông tin & mục lục…');
    try {
      const scan = await scanMultiPageToc({
        startUrl: safeUrl,
        sourceDef,
        charset,
        onPage: ({ page, chaptersCount }) => {
          setStatus(`Đang quét mục lục trang ${page} (${chaptersCount} chương)…`);
        }
      });
      if (scan.blockedInfo && !scan.chapters.length) {
        setStatus('');
        showBlocked(scan.blockedInfo.message, scan.blockedInfo.url || safeUrl);
        return;
      }
      if (!scan.chapters.length) {
        setStatus('Không tìm thấy danh sách chương theo selector nguồn này. Nếu đây là 1 chương lẻ, hãy bấm "Mở đọc ngay".', true);
        return;
      }

      const tocData = {
        title: scan.title,
        author: scan.author,
        description: scan.description,
        coverUrl: scan.coverUrl,
        chapters: scan.chapters
      };
      pendingToc = {
        tocData,
        originUrl: scan.finalUrl || safeUrl,
        sourceDef,
        charset: scan.charset || charset
      };

      if (previewTitle) previewTitle.textContent = tocData.title;
      if (previewMeta) {
        const pageNote = scan.pagesScanned > 1 ? ` · ${scan.pagesScanned} trang` : '';
        previewMeta.textContent = `${tocData.author ? tocData.author + ' · ' : ''}${tocData.chapters.length} chương${pageNote} · ${sourceDef?.name || 'Tự nhận diện'}`;
      }
      if (previewDesc) {
        previewDesc.textContent = tocData.description || '';
        previewDesc.hidden = !tocData.description;
      }
      if (previewToc) {
        previewToc.replaceChildren();
        tocData.chapters.slice(0, 15).forEach((ch) => {
          const li = document.createElement('li');
          li.textContent = `${ch.index + 1}. ${ch.title}`;
          previewToc.append(li);
        });
        if (tocData.chapters.length > 15) {
          const more = document.createElement('li');
          more.className = 'explore-toc-more';
          more.textContent = `… và ${tocData.chapters.length - 15} chương khác`;
          previewToc.append(more);
        }
      }
      syncPrefetchButtonLabel();
      if (prefetchBar) prefetchBar.hidden = true;
      if (previewCard) previewCard.hidden = false;
      if (scan.blockedInfo) {
        showBlocked(scan.blockedInfo.message, scan.blockedInfo.url || safeUrl);
        setStatus(`Đã quét ${tocData.chapters.length} chương trước khi trang nguồn chặn.`);
      } else {
        setStatus('');
      }
    } catch (err) {
      setStatus(err?.message || 'Không quét được mục lục từ URL này.', true);
    } finally {
      setBusy(false);
    }
  }

  async function savePendingTocBook() {
    if (!pendingToc) return null;
    const { tocData, originUrl, sourceDef, charset } = pendingToc;
    const meta = await ensureWebBookRecord({
      title: tocData.title,
      author: tocData.author,
      description: tocData.description,
      coverUrl: tocData.coverUrl || '',
      lang: sourceDef?.lang && sourceDef.lang !== 'auto' ? sourceDef.lang : '',
      charset,
      sourceId: sourceDef?.id || '',
      originUrl,
      currentUrl: tocData.chapters[0]?.url || originUrl,
      toc: tocData.chapters
    });
    hydrateWebBookCoverAsync(meta, tocData.coverUrl, onLibraryChanged);
    onLibraryChanged?.();
    return meta;
  }

  async function handleSaveAndReadToc() {
    if (!pendingToc || busy) return;
    setBusy(true);
    try {
      const meta = await savePendingTocBook();
      if (meta) onOpenBook?.(meta, null);
    } catch (err) {
      setStatus(err?.message || 'Không lưu được truyện web vào tủ.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handlePrefetchToc() {
    if (!pendingToc || prefetchAbort) return;
    try {
      const meta = await savePendingTocBook();
      if (!meta) return;
      const items = pendingToc.tocData.chapters.slice(0, getSelectedPrefetchCount());
      prefetchAbort = new AbortController();
      if (prefetchBar) prefetchBar.hidden = false;
      if (btnPrefetch) btnPrefetch.disabled = true;
      if (btnStopPrefetch) btnStopPrefetch.hidden = false;
      hideBlocked();

      const res = await prefetchWebChapters({
        meta,
        items,
        sourceDef: pendingToc.sourceDef,
        charset: pendingToc.charset,
        signal: prefetchAbort.signal,
        onProgress: ({ done, total, currentTitle }) => {
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
          if (prefetchFill) prefetchFill.style.width = `${pct}%`;
          if (prefetchLabel) prefetchLabel.textContent = `Đang tải offline ${done}/${total}${currentTitle ? ` · ${currentTitle}` : ''}`;
        }
      });

      const cachedCount = await listWebChapters(meta.id).then((l) => l.length).catch(() => 0);
      if (res.blockedInfo) {
        showBlocked(res.blockedInfo.message, res.blockedInfo.url);
        if (prefetchLabel) prefetchLabel.textContent = `Đã dừng vì trang chặn (${cachedCount} chương đã lưu offline).`;
      } else if (res.aborted) {
        if (prefetchLabel) prefetchLabel.textContent = `Đã dừng tải (${cachedCount} chương đã lưu offline).`;
      } else {
        if (prefetchLabel) prefetchLabel.textContent = `Hoàn tất: lưu mới ${res.saved}, đã có ${res.skipped}${res.failed ? `, lỗi ${res.failed}` : ''} (${cachedCount} chương offline).`;
        onToast?.(`Đã lưu offline ${cachedCount} chương cho "${meta.title}"`);
      }
      onLibraryChanged?.();
    } catch (err) {
      setStatus(err?.message || 'Lỗi khi tải trước chương offline.', true);
    } finally {
      prefetchAbort = null;
      if (btnPrefetch) btnPrefetch.disabled = false;
      if (btnStopPrefetch) btnStopPrefetch.hidden = true;
    }
  }

  async function handleTestEditorSelectors() {
    if (!editorTextarea || !editorTestOut) return;
    if (editorError) {
      editorError.hidden = true;
      editorError.textContent = '';
    }
    let validated;
    try {
      const parsed = JSON.parse(editorTextarea.value || '');
      validated = validateSourceDef(parsed);
    } catch (err) {
      if (editorError) {
        editorError.textContent = err?.message || 'JSON nguồn không hợp lệ';
        editorError.hidden = false;
      }
      return;
    }
    const testUrl = resolveSafeHttpsUrl(editorTestUrl?.value || validated.sampleUrl || '');
    if (!testUrl) {
      if (editorError) {
        editorError.textContent = 'Nhập URL HTTPS hợp lệ để thử tách selector.';
        editorError.hidden = false;
      }
      editorTestUrl?.focus();
      return;
    }

    if (btnEditorTest) btnEditorTest.disabled = true;
    editorTestOut.replaceChildren();
    const loadingP = document.createElement('p');
    loadingP.textContent = 'Đang tải và kiểm tra selector…';
    editorTestOut.append(loadingP);
    editorTestOut.hidden = false;

    try {
      const resp = await fetchExternalSource({ url: testUrl, charset: validated.charset || 'auto' });
      editorTestOut.replaceChildren();
      if (resp.blocked) {
        const b = document.createElement('strong');
        b.textContent = 'Trang nguồn đang chặn truy cập tự động';
        const p = document.createElement('p');
        p.textContent = resp.blockedMessage || 'Không thể thử selector trực tiếp trên trang này.';
        editorTestOut.append(b, p);
        return;
      }
      const finalUrl = resp.finalUrl || testUrl;
      const toc = extractTocFromHtml(resp.body, finalUrl, validated);
      const readable = extractReadableFromHtml(resp.body, finalUrl, validated);
      const sampleBlocks = extractParagraphBlocksFromHtml(readable.html).slice(0, 2);

      const addLine = (label, value) => {
        const row = document.createElement('p');
        const k = document.createElement('strong');
        k.textContent = `${label}: `;
        row.append(k, document.createTextNode(value));
        editorTestOut.append(row);
      };

      addLine('Tiêu đề', readable.title || toc.title || '—');
      addLine('Tác giả', readable.author || toc.author || '—');
      addLine('Bìa (URL)', readable.coverUrl || toc.coverUrl || 'Không tìm thấy');
      addLine(
        'Mục lục',
        `${toc.chapters.length} chương${toc.nextPageUrl ? ' (có trang mục lục kế tiếp)' : ''}`
      );
      addLine('Nội dung', `${readable.wordCount} từ/ký tự · ngôn ngữ ${readable.lang}`);

      if (sampleBlocks.length) {
        const hdr = document.createElement('strong');
        hdr.textContent = '2 đoạn mẫu:';
        editorTestOut.append(hdr);
        for (const blk of sampleBlocks) {
          const sp = document.createElement('p');
          sp.className = 'src-test-sample';
          sp.textContent = blk.text.slice(0, 240);
          editorTestOut.append(sp);
        }
      }
    } catch (err) {
      editorTestOut.replaceChildren();
      const p = document.createElement('p');
      p.textContent = err?.message || 'Lỗi khi thử tách selector.';
      editorTestOut.append(p);
    } finally {
      if (btnEditorTest) btnEditorTest.disabled = false;
    }
  }

  async function handleImportFromUrl() {
    const rawUrl = resolveSafeHttpsUrl(importUrlInput?.value || '');
    if (!rawUrl) {
      onToast?.('Vui lòng nhập URL HTTPS hợp lệ chứa tệp JSON nguồn');
      importUrlInput?.focus();
      return;
    }
    if (btnImportUrlGo) btnImportUrlGo.disabled = true;
    try {
      const resp = await fetchExternalSource({
        url: rawUrl,
        accept: 'application/json,text/plain;q=0.9,*/*;q=0.1',
        maxBytes: 512 * 1024
      });
      if (resp.blocked) {
        onToast?.(resp.blockedMessage || 'URL nguồn JSON đang chặn truy cập tự động');
        return;
      }
      if (resp.status < 200 || resp.status >= 300) {
        onToast?.(`Không tải được gói nguồn (HTTP ${resp.status})`);
        return;
      }
      const added = await importSourcesFromJson(resp.body);
      await refreshSources();
      if (importUrlBar) importUrlBar.hidden = true;
      if (importUrlInput) importUrlInput.value = '';
      onToast?.(`Đã nhập ${added.length} nguồn JSON từ URL HTTPS`);
    } catch (err) {
      onToast?.(err?.message || 'Không nhập được gói nguồn từ URL này');
    } finally {
      if (btnImportUrlGo) btnImportUrlGo.disabled = false;
    }
  }

  // Bind UI events
  btnReadNow?.addEventListener('click', handleReadNow);
  btnScanToc?.addEventListener('click', handleScanToc);
  btnSearch?.addEventListener('click', handleSearchInSource);
  sourceSelect?.addEventListener('change', updateSearchHint);
  prefetchCountSelect?.addEventListener('change', syncPrefetchButtonLabel);
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSearchInSource();
    }
  });
  urlInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleReadNow();
    }
  });
  btnSaveRead?.addEventListener('click', handleSaveAndReadToc);
  btnPrefetch?.addEventListener('click', handlePrefetchToc);
  btnStopPrefetch?.addEventListener('click', () => prefetchAbort?.abort());

  btnNewSource?.addEventListener('click', () => openEditor(makeSourceTemplateJson()));
  btnEditorCancel?.addEventListener('click', closeEditor);
  btnEditorTest?.addEventListener('click', handleTestEditorSelectors);
  editorModal?.addEventListener('click', (e) => {
    if (e.target === editorModal) closeEditor();
  });
  btnEditorSave?.addEventListener('click', async () => {
    try {
      const parsed = JSON.parse(editorTextarea?.value || '');
      await saveCustomSource(parsed);
      closeEditor();
      await refreshSources();
      onToast?.('Đã lưu nguồn JSON tùy chỉnh');
    } catch (err) {
      if (editorError) {
        editorError.textContent = err?.message || 'JSON nguồn không hợp lệ';
        editorError.hidden = false;
      }
    }
  });

  btnImportUrl?.addEventListener('click', () => {
    if (!importUrlBar) return;
    const willShow = importUrlBar.hidden;
    importUrlBar.hidden = !willShow;
    if (willShow) importUrlInput?.focus();
  });
  btnImportUrlCancel?.addEventListener('click', () => {
    if (importUrlBar) importUrlBar.hidden = true;
  });
  btnImportUrlGo?.addEventListener('click', handleImportFromUrl);
  importUrlInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleImportFromUrl();
    }
  });

  btnImportSource?.addEventListener('click', () => importFileInput?.click());
  importFileInput?.addEventListener('change', async () => {
    const file = importFileInput.files?.[0];
    importFileInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const added = await importSourcesFromJson(text);
      await refreshSources();
      onToast?.(`Đã nhập ${added.length} nguồn JSON an toàn`);
    } catch (err) {
      onToast?.(err?.message || 'Không nhập được tệp nguồn JSON');
    }
  });

  btnExportSource?.addEventListener('click', async () => {
    try {
      const customOnly = cachedSources.filter((s) => !s.builtin);
      const list = customOnly.length ? customOnly : cachedSources;
      const json = exportSourcesJson(list);
      const res = await saveTextFile(json, 'tieuthuvien-sources.json', 'application/json;charset=utf-8');
      if (!res?.cancelled) onToast?.(`Đã xuất ${list.length} nguồn JSON`);
    } catch (err) {
      onToast?.(err?.message || 'Không xuất được tệp nguồn JSON');
    }
  });

  const mangaDexExplore = createMangaDexExploreController({ onOpenBook, onLibraryChanged, onToast });

  refreshSources().catch(() => {});

  return {
    refreshSources,
    handleBack: () => {
      if (editorModal && !editorModal.hidden) {
        closeEditor();
        return true;
      }
      if (importUrlBar && !importUrlBar.hidden) {
        importUrlBar.hidden = true;
        return true;
      }
      if (mangaDexExplore?.handleBack?.()) return true;
      return false;
    }
  };
}
