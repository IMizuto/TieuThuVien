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
  getAllSources,
  saveCustomSource,
  removeCustomSource,
  matchSourceByUrl,
  extractReadableFromHtml,
  extractTocFromHtml,
  exportSourcesJson,
  importSourcesFromJson,
  resolveSafeHttpsUrl
} from './sources.js';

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
 * Find an existing `format: 'web'` book matching the given URL or origin TOC URL, or create a new one.
 */
async function ensureWebBookRecord({ title, author, lang, charset, sourceId, originUrl, currentUrl, toc = [], description = '', coverUrl = '' }) {
  const existing = await listBooks().catch(() => []);
  const normOrigin = resolveSafeHttpsUrl(originUrl || currentUrl);
  const safeCover = resolveSafeHttpsUrl(coverUrl || '');
  const hit = existing.find((b) =>
    String(b.format || '').toLowerCase() === 'web' &&
    (b.webOriginUrl === normOrigin || (normOrigin && b.webCurrentUrl === normOrigin))
  );
  if (hit) {
    const patch = {
      ...(toc.length ? { webToc: toc } : {}),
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
    lastChapter: toc[0]?.title || title || '',
    bookmarkCount: 0,
    status: 'unread',
    webOriginUrl: normOrigin,
    webCurrentUrl: currentUrl || normOrigin,
    webSourceId: sourceId || '',
    webCharset: charset || 'auto',
    webLang: lang || '',
    webCoverUrl: safeCover || '',
    webToc: Array.isArray(toc) ? toc.slice(0, 800) : []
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
      content: 'article, .chapter-content',
      toc: '.chapter-list a',
      tocTitle: 'h1',
      prev: 'a[rel="prev"]',
      next: 'a[rel="next"]',
      remove: ['.ads', '.comments']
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
  const btnPrefetch = document.getElementById('btn-explore-prefetch');
  const btnStopPrefetch = document.getElementById('btn-explore-stop');
  const prefetchBar = document.getElementById('explore-prefetch-bar');
  const prefetchFill = document.getElementById('explore-prefetch-fill');
  const prefetchLabel = document.getElementById('explore-prefetch-label');

  const sourceListEl = document.getElementById('explore-source-list');
  const btnNewSource = document.getElementById('btn-src-new');
  const btnImportSource = document.getElementById('btn-src-import');
  const btnExportSource = document.getElementById('btn-src-export');
  const importFileInput = document.getElementById('src-import-file');

  // Source JSON editor modal
  const editorModal = document.getElementById('source-editor-modal');
  const editorTextarea = document.getElementById('source-editor-json');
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
      badge.textContent = `${LANG_BADGE[s.lang] || s.lang} · ${s.charset.toUpperCase()}${s.builtin ? '' : ' · Tùy chỉnh'}`;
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
    editorModal.hidden = false;
    editorTextarea.focus();
  }

  function closeEditor() {
    if (editorModal) editorModal.hidden = true;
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
      const resp = await fetchExternalSource({ url: safeUrl, charset });
      if (resp.blocked) {
        setStatus('');
        showBlocked(resp.blockedMessage, resp.finalUrl || safeUrl);
        return;
      }
      const tocData = extractTocFromHtml(resp.body, resp.finalUrl || safeUrl, sourceDef);
      if (!tocData.chapters.length) {
        // Fallback: open directly as a single readable page? Suggest reading now.
        setStatus('Không tìm thấy danh sách chương theo selector nguồn này. Nếu đây là 1 chương lẻ, hãy bấm "Mở đọc ngay".', true);
        return;
      }

      pendingToc = {
        tocData,
        originUrl: resp.finalUrl || safeUrl,
        sourceDef,
        charset: resp.charset || charset
      };

      if (previewTitle) previewTitle.textContent = tocData.title;
      if (previewMeta) {
        previewMeta.textContent = `${tocData.author ? tocData.author + ' · ' : ''}${tocData.chapters.length} chương · ${sourceDef?.name || 'Tự nhận diện'}`;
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
      if (btnPrefetch) {
        const count = Math.min(10, tocData.chapters.length);
        btnPrefetch.textContent = `Tải trước ${count} chương đầu`;
      }
      if (prefetchBar) prefetchBar.hidden = true;
      if (previewCard) previewCard.hidden = false;
      setStatus('');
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
      const items = pendingToc.tocData.chapters.slice(0, 10);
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

  // Bind UI events
  btnReadNow?.addEventListener('click', handleReadNow);
  btnScanToc?.addEventListener('click', handleScanToc);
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

  refreshSources().catch(() => {});

  return {
    refreshSources,
    handleBack: () => {
      if (editorModal && !editorModal.hidden) {
        closeEditor();
        return true;
      }
      return false;
    }
  };
}
