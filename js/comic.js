import { createComicTranslateUI } from './comic-translate-ui.js';

const COMIC_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.avif', '.jxl'];
const COMIC_PREFS_KEY = 'ttv.comicPrefs';
const COLLATOR = new Intl.Collator([], { numeric: true, sensitivity: 'base' });
const DEFAULT_PREFS = { dir: 'ltr', layout: 'single', fit: 'width' };

export function isComicImageName(name = '') {
  const s = String(name || '');
  if (!s || s.includes('__MACOSX/')) return false;
  const base = s.split(/[\\/]/).pop() || '';
  if (!base || base.startsWith('._')) return false;
  const lower = base.toLowerCase();
  return COMIC_EXTS.some((ext) => lower.endsWith(ext));
}

export function sortComicEntries(names = []) {
  return [...names].filter(isComicImageName).sort(COLLATOR.compare);
}

export function getSpreadIndices(currentIdx, total, layout, isWide = true) {
  if (total <= 0) return [];
  const idx = Math.max(0, Math.min(total - 1, currentIdx));
  if (layout !== 'double' || !isWide || idx === 0) return [idx];
  const pairStart = idx % 2 === 1 ? idx : idx - 1;
  const out = [pairStart];
  if (pairStart + 1 < total) out.push(pairStart + 1);
  return out;
}

function loadComicPrefs(bookId) {
  try {
    const all = JSON.parse(localStorage.getItem(COMIC_PREFS_KEY) || '{}');
    const saved = (bookId && all[bookId]) || all._default || {};
    return {
      dir: saved.dir === 'rtl' ? 'rtl' : 'ltr',
      layout: ['single', 'double', 'webtoon'].includes(saved.layout) ? saved.layout : 'single',
      fit: saved.fit === 'height' ? 'height' : 'width'
    };
  } catch (_) {
    return { ...DEFAULT_PREFS };
  }
}

function saveComicPrefs(bookId, prefs) {
  try {
    const all = JSON.parse(localStorage.getItem(COMIC_PREFS_KEY) || '{}');
    all._default = prefs;
    if (bookId) all[bookId] = prefs;
    localStorage.setItem(COMIC_PREFS_KEY, JSON.stringify(all));
  } catch (_) {}
}

function guessMime(name = '') {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.jxl')) return 'image/jxl';
  return 'image/jpeg';
}

function createAbortError() {
  return new DOMException('Đã hủy tải trang truyện.', 'AbortError');
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

function checkPageIndex(index, count) {
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError('Số trang truyện không hợp lệ.');
  }
}

function clampPageIndex(index, count) {
  const value = Number(index);
  return Math.max(
    0,
    Math.min(count - 1, Number.isFinite(value) ? Math.trunc(value) : 0)
  );
}

function normalizeQuality(quality) {
  return quality === 'data' ? 'data' : 'data-saver';
}

function normalizeByteLimit(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function createPageCache({ count, readBlob, defaultRadius }) {
  const cache = new Map();
  const loading = new Map();

  let destroyed = false;
  let center = null;
  let radius = defaultRadius;

  function isInWindow(index) {
    return center === null || Math.abs(index - center) <= radius;
  }

  function releaseEntry(index) {
    const entry = cache.get(index);
    if (!entry) return;

    if (entry.url) {
      URL.revokeObjectURL(entry.url);
      entry.url = null;
    }

    entry.blob = null;
    cache.delete(index);
  }

  function pruneWindow(centerIdx, nextRadius = defaultRadius) {
    if (destroyed) return;

    center = clampPageIndex(centerIdx, count);
    radius = Number.isFinite(nextRadius)
      ? Math.max(0, Math.trunc(nextRadius))
      : defaultRadius;

    for (const index of cache.keys()) {
      if (!isInWindow(index)) releaseEntry(index);
    }
  }

  async function getPageBlob(index) {
    if (destroyed) throw createAbortError();
    checkPageIndex(index, count);

    const cached = cache.get(index);
    if (cached?.blob) return cached.blob;

    const pending = loading.get(index);
    if (pending) return pending;

    const task = Promise.resolve()
      .then(() => {
        if (destroyed) throw createAbortError();
        return readBlob(index);
      })
      .then((blob) => {
        if (destroyed) throw createAbortError();

        if (!(blob instanceof Blob) || !blob.size) {
          throw new Error('Trang truyện không có dữ liệu ảnh hợp lệ.');
        }

        if (isInWindow(index)) {
          cache.set(index, { url: null, blob });
        }

        return blob;
      });

    loading.set(index, task);

    try {
      return await task;
    } finally {
      if (loading.get(index) === task) {
        loading.delete(index);
      }
    }
  }

  async function getPageUrl(index) {
    if (destroyed) throw createAbortError();
    checkPageIndex(index, count);

    if (center === null) {
      pruneWindow(index);
    }

    const cached = cache.get(index);
    if (cached?.url) return cached.url;

    const blob = await getPageBlob(index);

    if (destroyed || !isInWindow(index)) {
      throw createAbortError();
    }

    let entry = cache.get(index);

    if (!entry) {
      entry = { url: null, blob };
      cache.set(index, entry);
    }

    if (!entry.url) {
      entry.url = URL.createObjectURL(entry.blob);
    }

    return entry.url;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;

    for (const index of cache.keys()) {
      releaseEntry(index);
    }

    loading.clear();
  }

  return {
    getPageUrl,
    getPageBlob,
    pruneWindow,
    destroy
  };
}

async function openCbzSource(blob) {
  const zip = await import('../vendor/foliate-js/vendor/zip.js');

  const {
    ZipReader,
    BlobReader,
    BlobWriter
  } = zip;

  if (!ZipReader || !BlobReader || !BlobWriter) {
    throw new Error('Không thể khởi tạo bộ đọc CBZ.');
  }

  const reader = new ZipReader(new BlobReader(blob), {
    useWebWorkers: false
  });

  let closed = false;

  async function closeReader() {
    if (closed) return;
    closed = true;

    try {
      await reader.close();
    } catch (_) {}
  }

  try {
    const entries = await reader.getEntries();

    const images = entries
      .filter((entry) => !entry.directory && isComicImageName(entry.filename))
      .sort((a, b) => COLLATOR.compare(a.filename, b.filename));

    if (!images.length) {
      throw new Error('Tệp CBZ không có trang ảnh hợp lệ.');
    }

    const names = images.map((entry) => entry.filename);

    const pageCache = createPageCache({
      count: images.length,
      defaultRadius: 3,

      async readBlob(index) {
        if (closed) throw createAbortError();

        const entry = images[index];
        const writer = new BlobWriter(guessMime(entry.filename));

        return entry.getData(writer, {
          useWebWorkers: false
        });
      }
    });

    return {
      kind: 'cbz',
      count: images.length,
      names,

      getPageUrl: pageCache.getPageUrl,
      getPageBlob: pageCache.getPageBlob,
      pruneWindow: pageCache.pruneWindow,

      destroy() {
        pageCache.destroy();
        return closeReader();
      }
    };
  } catch (error) {
    await closeReader();
    throw error;
  }
}

async function openCbrSource(blob) {
  const response = await fetch('/api/cbr/open', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream'
    },
    body: blob,
    cache: 'no-store'
  });

  if (!response.ok) {
    let message = '';

    try {
      const data = await response.json();
      if (typeof data?.error === 'string') {
        message = data.error;
      }
    } catch (_) {}

    throw new Error(
      message || `Không thể mở tệp CBR (HTTP ${response.status}).`
    );
  }

  const data = await response.json();
  const session = String(data?.session || '');

  if (!session) {
    throw new Error('Không nhận được phiên đọc CBR hợp lệ.');
  }

  let destroyed = false;
  const loading = new Map();
  const abortController = new AbortController();

  function closeSession() {
    const params = new URLSearchParams({ session });

    return fetch(`/api/cbr/close?${params}`, {
      method: 'POST',
      cache: 'no-store',
      keepalive: true
    }).catch(() => {});
  }

  const rawPages = Array.isArray(data.pages)
    ? data.pages
    : Array.isArray(data.names)
      ? data.names
      : [];

  const pages = rawPages
    .map((item, index) => {
      const name = typeof item === 'string'
        ? item
        : String(item?.name || item?.fileName || item?.filename || '');

      return {
        name,
        index: Number.isInteger(item?.index) && item.index >= 0
          ? item.index
          : index
      };
    })
    .filter((page) => isComicImageName(page.name))
    .sort((a, b) => COLLATOR.compare(a.name, b.name));

  if (!pages.length && Number.isSafeInteger(data.count) && data.count > 0) {
    for (let index = 0; index < data.count; index += 1) {
      pages.push({
        name: `Trang ${index + 1}`,
        index
      });
    }
  }

  if (!pages.length) {
    await closeSession();
    throw new Error('Tệp CBR không có trang ảnh hợp lệ.');
  }

  const names = pages.map((page) => page.name);

  function getPageUrl(index) {
    if (destroyed) throw createAbortError();
    checkPageIndex(index, pages.length);

    const params = new URLSearchParams({
      session,
      index: String(pages[index].index)
    });

    return `/api/cbr/page?${params}`;
  }

  async function getPageBlob(index) {
    if (destroyed) throw createAbortError();
    checkPageIndex(index, pages.length);

    const pending = loading.get(index);
    if (pending) return pending;

    const url = getPageUrl(index);

    const task = (async () => {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        signal: abortController.signal
      });

      if (!res.ok) {
        throw new Error(
          `Không thể tải trang ${index + 1} của CBR (HTTP ${res.status}).`
        );
      }

      const pageBlob = await res.blob();

      if (destroyed) throw createAbortError();

      if (!pageBlob.size) {
        throw new Error('Trang CBR không có dữ liệu ảnh.');
      }

      return pageBlob;
    })();

    loading.set(index, task);

    try {
      return await task;
    } finally {
      if (loading.get(index) === task) {
        loading.delete(index);
      }
    }
  }

  function pruneWindow() {
    // CBR dùng URL nội bộ, bộ nhớ ảnh do trình duyệt quản lý.
  }

  function destroy() {
    if (destroyed) return;

    destroyed = true;
    abortController.abort();
    loading.clear();

    return closeSession();
  }

  return {
    kind: 'cbr',
    count: pages.length,
    names,
    getPageUrl,
    getPageBlob,
    pruneWindow,
    destroy
  };
}

async function normalizeRemoteImage(result, fileName, maxBytes) {
  let blob;

  if (result instanceof Blob) {
    blob = result;
  } else if (result?.blob instanceof Blob) {
    blob = result.blob;
  } else if (
    typeof Response !== 'undefined' &&
    result instanceof Response
  ) {
    if (!result.ok) {
      throw new Error(`Không thể tải ảnh truyện (HTTP ${result.status}).`);
    }

    const length = Number(result.headers.get('Content-Length'));

    if (Number.isFinite(length) && length > maxBytes) {
      throw new Error('Ảnh truyện vượt quá giới hạn dung lượng.');
    }

    blob = await result.blob();
  } else if (
    result instanceof ArrayBuffer ||
    ArrayBuffer.isView(result)
  ) {
    blob = new Blob([result], { type: guessMime(fileName) });
  } else if (
    result?.bytes instanceof ArrayBuffer ||
    ArrayBuffer.isView(result?.bytes)
  ) {
    blob = new Blob([result.bytes], {
      type: result.mime || result.contentType || guessMime(fileName)
    });
  } else {
    const encoded = typeof result === 'string'
      ? result
      : result?.base64 || result?.dataUrl || result?.data;

    if (typeof encoded !== 'string' || !encoded) {
      throw new Error('Không nhận được dữ liệu ảnh truyện hợp lệ.');
    }

    let base64 = encoded;
    let mime = result?.mime || result?.contentType || guessMime(fileName);

    if (encoded.startsWith('data:')) {
      const comma = encoded.indexOf(',');
      const header = comma >= 0 ? encoded.slice(0, comma) : '';

      if (!/^data:image\/[a-z0-9.+-]+;base64$/i.test(header)) {
        throw new Error('Định dạng dữ liệu ảnh truyện không hợp lệ.');
      }

      mime = header.slice(5, -7);
      base64 = encoded.slice(comma + 1);
    }

    if (base64.length > Math.ceil(maxBytes / 3) * 4 + 4) {
      throw new Error('Ảnh truyện vượt quá giới hạn dung lượng.');
    }

    let binary;

    try {
      binary = atob(base64);
    } catch (_) {
      throw new Error('Không thể giải mã dữ liệu ảnh truyện.');
    }

    if (binary.length > maxBytes) {
      throw new Error('Ảnh truyện vượt quá giới hạn dung lượng.');
    }

    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }

    blob = new Blob([bytes], { type: mime });
  }

  if (!blob.size) {
    throw new Error('Trang truyện không có dữ liệu ảnh.');
  }

  if (blob.size > maxBytes) {
    throw new Error('Ảnh truyện vượt quá giới hạn dung lượng.');
  }

  const mime = String(blob.type || '').split(';')[0].trim().toLowerCase();

  if (
    mime &&
    mime !== 'application/octet-stream' &&
    !/^image\/(?:jpeg|jpg|png|webp|gif|bmp|avif|jxl|x-ms-bmp)$/.test(mime)
  ) {
    throw new Error('Định dạng ảnh truyện không được hỗ trợ.');
  }

  if (!mime || mime === 'application/octet-stream') {
    return blob.slice(0, blob.size, guessMime(fileName));
  }

  return blob;
}

export async function openRemoteMangaSource({
  chapterId,
  quality = 'data-saver',
  loadPages,
  fetchImage,
  maxBytesSaver = 2 * 1024 * 1024,
  maxBytesFull = 8 * 1024 * 1024
}) {
  if (!chapterId) {
    throw new Error('Thiếu mã chương truyện.');
  }

  const requestedQuality = normalizeQuality(quality);

  if (typeof loadPages !== 'function') {
    const mangaDex = await import('./mangadex.js');
    loadPages = mangaDex.getChapterPages;
  }

  if (typeof loadPages !== 'function') {
    throw new Error('Không thể khởi tạo nguồn trang MangaDex.');
  }

  const result = await loadPages(chapterId, requestedQuality);
  let pages = Array.isArray(result?.pages) ? result.pages : [];

  if (!pages.length) {
    throw new Error('Chương này không có trang ảnh hợp lệ.');
  }

  let effectiveQuality = normalizeQuality(
    result.quality || requestedQuality
  );

  if (typeof fetchImage !== 'function') {
    const bridge = await import('./android-bridge.js');
    fetchImage = (url, opts) => bridge.fetchExternalSourceImage(url, { ...(opts || {}), throwOnError: true });
  }

  if (typeof fetchImage !== 'function') {
    throw new Error('Không thể khởi tạo bộ tải ảnh MangaDex.');
  }

  const maxBytes = effectiveQuality === 'data'
    ? normalizeByteLimit(maxBytesFull, 8 * 1024 * 1024)
    : normalizeByteLimit(maxBytesSaver, 2 * 1024 * 1024);

  const names = pages.map((page, index) => {
    return String(page?.fileName || `Trang ${index + 1}`);
  });

  let destroyed = false;
  let refreshPromise = null;
  let lastRefreshAt = 0;

  async function refreshPagesOnce() {
    if (destroyed) throw createAbortError();
    if (refreshPromise) return refreshPromise;
    const now = Date.now();
    if (lastRefreshAt && now - lastRefreshAt < 2000) return false;
    lastRefreshAt = now;
    refreshPromise = Promise.resolve()
      .then(() => loadPages(chapterId, effectiveQuality))
      .then((fresh) => {
        if (destroyed) return false;
        const freshPages = Array.isArray(fresh?.pages) ? fresh.pages : [];
        if (freshPages.length === pages.length) {
          pages = freshPages;
          effectiveQuality = normalizeQuality(fresh.quality || effectiveQuality);
          return true;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        refreshPromise = null;
      });
    return refreshPromise;
  }

  async function fetchSinglePageBlob(index) {
    const page = pages[index];
    let url;
    try {
      url = new URL(page?.url);
    } catch (_) {
      throw new Error(`Địa chỉ ảnh trang ${index + 1} không hợp lệ.`);
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Địa chỉ ảnh truyện phải sử dụng HTTPS hợp lệ.');
    }
    const image = await fetchImage(url.href, { maxBytes });
    if (destroyed) throw createAbortError();
    const blob = await normalizeRemoteImage(image, names[index], maxBytes);
    if (destroyed) throw createAbortError();
    return blob;
  }

  const pageCache = createPageCache({
    count: pages.length,
    defaultRadius: 2,

    async readBlob(index) {
      if (destroyed) throw createAbortError();
      try {
        return await fetchSinglePageBlob(index);
      } catch (firstErr) {
        if (destroyed || isAbortError(firstErr)) throw firstErr;
        const refreshed = await refreshPagesOnce();
        if (!refreshed) throw firstErr;
        return await fetchSinglePageBlob(index);
      }
    }
  });

  function destroy() {
    if (destroyed) return;

    destroyed = true;
    pageCache.destroy();
  }

  return {
    kind: 'mangadex',
    quality: effectiveQuality,
    count: pages.length,
    names,
    getPageUrl: pageCache.getPageUrl,
    getPageBlob: pageCache.getPageBlob,

    pruneWindow(centerIdx, radius = 2) {
      pageCache.pruneWindow(centerIdx, Math.min(2, radius));
    },

    destroy
  };
}

export async function mountComicReader({
  stageEl,
  bookId,
  chapterId = 'comic',
  bookMeta = null,
  seriesMeta = null,
  ext,
  blob,
  remoteManga,
  initialPage = 1,
  onPageChange,
  onToggleHud,
  onToast
}) {
  if (!stageEl || typeof stageEl.replaceChildren !== 'function') {
    throw new Error('Không tìm thấy vùng hiển thị truyện tranh.');
  }

  const prefs = loadComicPrefs(bookId);
  const remote = remoteManga || null;
  const chapters = Array.isArray(remote?.chapters) ? remote.chapters : [];

  const chapterIndex = chapters.length
    ? clampPageIndex(remote?.chapterIndex ?? 0, chapters.length)
    : 0;

  let source;

  if (remote) {
    source = await openRemoteMangaSource({
      chapterId: remote.chapterId,
      quality: remote.quality || 'data-saver',
      loadPages: remote.loadPages,
      fetchImage: remote.fetchImage,
      maxBytesSaver: remote.maxBytesSaver,
      maxBytesFull: remote.maxBytesFull
    });
  } else {
    const format = String(ext || '')
      .trim()
      .toLowerCase()
      .replace(/^\./, '');

    if (format === 'cbz') {
      source = await openCbzSource(blob);
    } else if (format === 'cbr') {
      source = await openCbrSource(blob);
    } else {
      throw new Error('Định dạng truyện tranh không được hỗ trợ.');
    }
  }

  let destroyed = false;
  let renderSeq = 0;
  let sourceSeq = 0;
  let loadSeq = 0;
  let chapterSeq = 0;
  let currentIdx = clampPageIndex(Number(initialPage) - 1, source.count);
  let requestedQuality = source.quality || 'data-saver';
  let changingQuality = false;
  let switchingChapter = false;
  let zoomed = false;
  let observer = null;
  let resizeObserver = null;
  let scrollFrame = 0;
  let resizeFrame = 0;
  let restoreFrame = 0;
  let tapTimer = 0;
  let lastTap = null;
  let pointerStart = null;
  let suppressTap = false;
  let programmaticScroll = false;
  let lastWide = false;
  let lastNotifiedIndex = -1;
  let lastNotifiedSource = null;

  const listeners = [];
  const webtoonSlots = [];
  const webtoonLoading = new Map();
  const webtoonVisible = new Set();
  const webtoonMounted = new Set();
  const activePointers = new Set();
  const preloadImages = new Map();

  function createElement(tag, className, text) {
    const element = document.createElement(tag);

    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;

    return element;
  }

  function listen(target, type, callback, options) {
    target.addEventListener(type, callback, options);
    listeners.push(() => {
      target.removeEventListener(type, callback, options);
    });
  }

  function toast(message) {
    if (destroyed || !message) return;

    if (typeof onToast === 'function') {
      onToast(message);
    }
  }

  function reportError(error, fallback) {
    if (destroyed || isAbortError(error)) return;

    toast(error?.message || fallback || 'Không thể tải trang truyện.');
  }

  function disposeSource(target) {
    if (!target) return;

    try {
      Promise.resolve(target.destroy()).catch(() => {});
    } catch (_) {}
  }

  const root = createElement('div', 'comic-reader');
  const toolbar = createElement('div', 'comic-toolbar');
  const viewport = createElement('div', 'comic-viewport');
  const content = createElement('div', 'comic-content');
  const pageBadge = createElement('span', 'comic-page-badge');

  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.flex = '1 1 0%';
  root.style.width = '100%';
  root.style.height = '100%';
  root.style.minHeight = '0';
  root.style.minWidth = '0';
  root.style.overflow = 'hidden';

  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Điều khiển truyện tranh');
  toolbar.style.display = 'flex';
  toolbar.style.alignItems = 'center';
  toolbar.style.flexWrap = 'wrap';
  toolbar.style.gap = '4px';
  toolbar.style.flexShrink = '0';
  toolbar.style.minWidth = '0';

  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', 'Trang truyện tranh');
  viewport.style.flex = '1 1 0%';
  viewport.style.minHeight = '0';
  viewport.style.minWidth = '0';
  viewport.style.overflow = 'auto';
  viewport.style.webkitOverflowScrolling = 'touch';
  viewport.style.overscrollBehavior = 'contain';
  viewport.style.touchAction = 'pan-x pan-y pinch-zoom';
  viewport.style.position = 'relative';

  content.style.width = '100%';
  content.style.minHeight = '100%';
  content.style.boxSizing = 'border-box';

  pageBadge.setAttribute('aria-live', 'polite');
  pageBadge.setAttribute('aria-atomic', 'true');
  pageBadge.style.whiteSpace = 'nowrap';
  pageBadge.style.marginInlineStart = 'auto';

  function makeButton(text, title, handler) {
    const button = createElement('button', 'comic-btn', text);

    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.style.whiteSpace = 'nowrap';
    button.style.flexShrink = '0';
    button.style.minHeight = '32px';
    button.style.paddingInline = '8px';

    listen(button, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();

      if (destroyed || button.disabled) return;

      try {
        const result = handler();

        if (result && typeof result.catch === 'function') {
          result.catch((error) => reportError(error));
        }
      } catch (error) {
        reportError(error);
      }
    });

    return button;
  }

  const btnDir = makeButton(
    '',
    'Đổi hướng đọc',
    toggleDirection
  );

  const btnLayout = makeButton(
    '',
    'Đổi chế độ hiển thị',
    toggleFlow
  );

  const btnFit = makeButton(
    '',
    'Đổi cách vừa trang',
    toggleFit
  );

  const btnZoom = makeButton(
    '',
    'Phóng to hoặc thu nhỏ',
    () => toggleZoom()
  );

  toolbar.append(btnDir, btnLayout, btnFit, btnZoom, pageBadge);

  let btnPrevChapter = null;
  let btnNextChapter = null;
  let btnQuality = null;

  if (remote) {
    toolbar.classList.add('has-remote');
    const remoteControls = createElement('div', 'comic-remote-controls');

    remoteControls.style.display = 'flex';
    remoteControls.style.alignItems = 'center';
    remoteControls.style.flexWrap = 'wrap';
    remoteControls.style.gap = '4px';
    remoteControls.style.flex = '1 1 100%';
    remoteControls.style.minWidth = '0';

    if (chapters.length > 1) {
      btnPrevChapter = makeButton(
        'Ch. trước',
        'Mở chương trước',
        () => switchChapter(chapterIndex - 1)
      );

      btnNextChapter = makeButton(
        'Ch. sau',
        'Mở chương sau',
        () => switchChapter(chapterIndex + 1)
      );

      remoteControls.append(btnPrevChapter, btnNextChapter);
    }

    btnQuality = makeButton(
      '',
      'Đổi chất lượng ảnh',
      changeQuality
    );

    btnQuality.style.marginInlineStart = 'auto';
    remoteControls.append(btnQuality);
    toolbar.append(remoteControls);
  }

  viewport.append(content);
  root.append(toolbar, viewport);
  stageEl.replaceChildren(root);

  const trUi = createComicTranslateUI({
    rootEl: root,
    viewportEl: viewport,
    toolbarEl: toolbar,
    bookId: bookId || bookMeta?.id || '_global',
    seriesId: bookMeta?.seriesId || seriesMeta?.id,
    bookMeta,
    seriesMeta,
    chapterId: remote?.chapterId || chapterId || 'comic',
    getCurrentIndex: () => currentIdx,
    getPageBlob: async (idx) => {
      if (destroyed) throw createAbortError();
      return source.getPageBlob(idx);
    },
    onToast
  });
  toolbar.classList.add('has-remote');

  function isWide() {
    return (viewport.clientWidth || stageEl.clientWidth || window.innerWidth) >= 768;
  }

  function getRadius() {
    return source.kind === 'mangadex' ? 2 : 3;
  }

  function getCurrentSpread() {
    return getSpreadIndices(
      currentIdx,
      source.count,
      prefs.layout,
      isWide()
    );
  }

  function getCurrentPageInfo() {
    return {
      index: currentIdx,
      pageNum: currentIdx + 1,
      count: source.count,
      label: source.names[currentIdx] || ''
    };
  }

  function updateToolbar() {
    if (destroyed) return;

    btnDir.textContent = prefs.dir === 'rtl' ? 'RTL' : 'LTR';
    btnDir.title = prefs.dir === 'rtl'
      ? 'Đang đọc từ phải sang trái'
      : 'Đang đọc từ trái sang phải';

    btnDir.setAttribute('aria-label', btnDir.title);

    btnLayout.textContent = prefs.layout === 'webtoon'
      ? 'Cuộn'
      : prefs.layout === 'double'
        ? '2 trang'
        : '1 trang';

    btnFit.textContent = prefs.fit === 'height'
      ? 'Vừa cao'
      : 'Vừa rộng';

    btnFit.disabled = prefs.layout === 'webtoon';

    btnZoom.textContent = zoomed ? '1×' : '2×';
    btnZoom.setAttribute('aria-pressed', String(zoomed));

    const spread = getCurrentSpread();

    pageBadge.textContent = spread.length === 2
      ? `${spread[0] + 1}–${spread[1] + 1}/${source.count}`
      : `${currentIdx + 1}/${source.count}`;

    if (btnQuality) {
      const displayQuality = changingQuality
        ? requestedQuality
        : source.quality;

      btnQuality.textContent = displayQuality === 'data'
        ? 'Bản gốc'
        : 'Tiết kiệm';

      btnQuality.title = displayQuality === 'data'
        ? 'Chuyển sang chế độ tiết kiệm dữ liệu'
        : 'Chuyển sang ảnh bản gốc';

      btnQuality.setAttribute('aria-label', btnQuality.title);
      btnQuality.setAttribute('aria-busy', String(changingQuality));
      btnQuality.setAttribute(
        'aria-pressed',
        String(displayQuality === 'data')
      );

      btnQuality.disabled = switchingChapter;
    }

    const canSwitch = typeof remote?.onSwitchChapter === 'function';

    if (btnPrevChapter) {
      btnPrevChapter.disabled = (
        !canSwitch ||
        switchingChapter ||
        chapterIndex <= 0
      );
    }

    if (btnNextChapter) {
      btnNextChapter.disabled = (
        !canSwitch ||
        switchingChapter ||
        chapterIndex >= chapters.length - 1
      );
    }

    root.dataset.dir = prefs.dir;
    root.dataset.layout = prefs.layout;
    root.dataset.fit = prefs.fit;
    root.dataset.kind = source.kind;

    root.classList.toggle('is-zoomed', zoomed);
    root.classList.toggle('is-webtoon', prefs.layout === 'webtoon');
    root.classList.toggle('is-double', prefs.layout === 'double');
    root.classList.toggle('is-rtl', prefs.dir === 'rtl');
  }

  function notifyPageChange() {
    if (destroyed) return;

    if (
      lastNotifiedIndex === currentIdx &&
      lastNotifiedSource === source
    ) {
      return;
    }

    lastNotifiedIndex = currentIdx;
    lastNotifiedSource = source;

    if (typeof onPageChange === 'function') {
      try {
        const pageNum = currentIdx + 1;
        const numPages = source.count;
        const fraction = numPages > 1 ? currentIdx / (numPages - 1) : 1;
        const label = source.names[currentIdx] || `Trang ${pageNum}`;
        onPageChange({ pageNum, numPages, fraction, label });
      } catch (error) {
        reportError(error, 'Không thể lưu vị trí đọc.');
      }
    }
    trUi?.onPageChange?.(currentIdx);
  }

  function isCurrentRender(seq, generation, target) {
    return (
      !destroyed &&
      seq === renderSeq &&
      generation === sourceSeq &&
      target === source
    );
  }

  function clearPreloadImages() {
    for (const image of preloadImages.values()) {
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    }

    preloadImages.clear();
  }

  function releaseWebtoonSlot(index) {
    const slot = webtoonSlots[index];
    if (!slot) return;

    const image = slot.querySelector('img');

    if (image) {
      if (image.naturalWidth && image.naturalHeight) {
        slot.style.aspectRatio = `${image.naturalWidth} / ${image.naturalHeight}`;
      }

      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    }

    slot.replaceChildren();
    slot.removeAttribute('aria-busy');
    slot.classList.remove('is-loaded', 'is-error');

    webtoonMounted.delete(index);
    webtoonLoading.delete(index);
  }

  function pruneCurrentWindow() {
    if (destroyed) return;

    const radius = getRadius();

    for (const index of webtoonMounted) {
      if (Math.abs(index - currentIdx) > radius) {
        releaseWebtoonSlot(index);
      }
    }

    for (const index of webtoonLoading.keys()) {
      if (Math.abs(index - currentIdx) > radius) {
        webtoonLoading.delete(index);
      }
    }

    for (const [index, image] of preloadImages) {
      if (Math.abs(index - currentIdx) > radius) {
        image.onload = null;
        image.onerror = null;
        image.removeAttribute('src');
        preloadImages.delete(index);
      }
    }

    source.pruneWindow(currentIdx, radius);
  }

  function clearRenderedContent() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }

    if (scrollFrame) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
    }

    if (restoreFrame) {
      cancelAnimationFrame(restoreFrame);
      restoreFrame = 0;
    }

    programmaticScroll = false;

    for (const image of content.querySelectorAll('img')) {
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    }

    clearPreloadImages();

    webtoonSlots.length = 0;
    webtoonLoading.clear();
    webtoonVisible.clear();
    webtoonMounted.clear();

    content.replaceChildren();
    content.removeAttribute('aria-busy');
  }

  function createPageImage(index) {
    const image = createElement('img', 'comic-page');

    image.alt = `Trang ${index + 1}`;
    image.draggable = false;
    image.decoding = 'async';
    image.dataset.index = String(index);

    image.style.display = 'block';
    image.style.userSelect = 'none';
    image.style.objectFit = 'contain';
    image.style.flexShrink = '0';

    return image;
  }

  function createPageError(index, retry) {
    const wrapper = createElement('div', 'comic-page-error');
    const message = createElement(
      'span',
      'comic-page-error-message',
      `Không thể tải trang ${index + 1}.`
    );

    const button = createElement('button', 'comic-btn', 'Thử lại');

    wrapper.style.display = 'flex';
    wrapper.style.flexDirection = 'column';
    wrapper.style.alignItems = 'center';
    wrapper.style.justifyContent = 'center';
    wrapper.style.gap = '8px';
    wrapper.style.minHeight = '120px';

    button.type = 'button';

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();

      if (destroyed) return;

      retry();
    }, { once: true });

    wrapper.append(message, button);

    return wrapper;
  }

  function preloadNextPage(index, seq, generation, target) {
    if (
      !isCurrentRender(seq, generation, target) ||
      index < 0 ||
      index >= target.count ||
      Math.abs(index - currentIdx) > getRadius() ||
      preloadImages.has(index)
    ) {
      return;
    }

    Promise.resolve()
      .then(() => {
        if (!isCurrentRender(seq, generation, target)) {
          throw createAbortError();
        }

        return target.getPageUrl(index);
      })
      .then((url) => {
        if (
          !isCurrentRender(seq, generation, target) ||
          Math.abs(index - currentIdx) > getRadius()
        ) {
          return;
        }

        // Ảnh CBZ và MangaDex đã nằm trong cache Blob.
        if (target.kind !== 'cbr') return;

        const image = document.createElement('img');

        image.decoding = 'async';

        image.onload = image.onerror = () => {
          image.onload = null;
          image.onerror = null;

          if (preloadImages.get(index) === image) {
            preloadImages.delete(index);
          }
        };

        preloadImages.set(index, image);
        image.src = url;
      })
      .catch(() => {
        // Preload không làm gián đoạn trang đang đọc.
      });
  }

  function applyPagedLayout() {
    if (prefs.layout === 'webtoon') return;

    const spread = getCurrentSpread();
    const fitHeight = prefs.fit === 'height' && !zoomed;

    content.style.display = 'flex';
    content.style.flexDirection = prefs.dir === 'rtl'
      ? 'row-reverse'
      : 'row';

    content.style.alignItems = fitHeight ? 'center' : 'flex-start';
    content.style.justifyContent = 'center';
    content.style.width = zoomed ? '200%' : '100%';
    content.style.height = fitHeight ? '100%' : 'auto';
    content.style.minHeight = '100%';

    for (const slot of content.children) {
      slot.style.flex = `0 0 ${100 / spread.length}%`;
      slot.style.width = `${100 / spread.length}%`;
      slot.style.minWidth = '0';
      slot.style.height = fitHeight ? '100%' : 'auto';

      const frame = slot.querySelector('.comic-page-frame');
      if (frame) {
        frame.style.height = fitHeight ? '100%' : 'auto';
      }
      const image = slot.querySelector('img');
      if (!image) continue;

      image.style.width = '100%';
      image.style.maxWidth = '100%';
      image.style.height = fitHeight ? '100%' : 'auto';
      image.style.maxHeight = fitHeight ? '100%' : 'none';
    }
  }

  async function renderPaged() {
    if (destroyed) return;

    const seq = ++renderSeq;
    const generation = sourceSeq;
    const target = source;

    clearRenderedContent();
    pruneCurrentWindow();

    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;

    const spread = getCurrentSpread();

    content.className = 'comic-content comic-spread';
    content.setAttribute('aria-busy', 'true');

    const tasks = spread.map(async (index) => {
      const slot = createElement('div', 'comic-page-slot');

      slot.dataset.index = String(index);
      slot.style.display = 'flex';
      slot.style.alignItems = 'center';
      slot.style.justifyContent = 'center';
      slot.style.minHeight = '80px';

      const loadingText = createElement(
        'span',
        'comic-loading',
        'Đang tải…'
      );

      slot.append(loadingText);
      content.append(slot);

      const showError = (error) => {
        if (
          !isCurrentRender(seq, generation, target) ||
          isAbortError(error)
        ) {
          return;
        }

        slot.replaceChildren(createPageError(index, () => {
          if (isCurrentRender(seq, generation, target)) {
            void renderPaged();
          }
        }));

        if (error) {
          reportError(error, `Không thể tải trang ${index + 1}.`);
        }
      };

      try {
        const url = await target.getPageUrl(index);

        if (!isCurrentRender(seq, generation, target)) return;

        const image = createPageImage(index);

        image.onload = () => {
          if (!isCurrentRender(seq, generation, target)) return;

          image.onload = null;
          image.onerror = null;
          slot.classList.add('is-loaded');
        };

        image.onerror = () => {
          image.onload = null;
          image.onerror = null;
          showError();
        };

        const frame = createElement('div', 'comic-page-frame');
        frame.dataset.pageIdx = String(index);
        frame.style.position = 'relative';
        frame.style.display = 'inline-block';
        frame.style.maxWidth = '100%';
        frame.append(image);
        slot.replaceChildren(frame);
        applyPagedLayout();
        trUi?.renderOverlaysForFrame?.(frame, index);
        image.src = url;
      } catch (error) {
        showError(error);
      }
    });

    applyPagedLayout();
    updateToolbar();
    notifyPageChange();

    await Promise.all(tasks);

    if (!isCurrentRender(seq, generation, target)) return;

    content.removeAttribute('aria-busy');

    const nextIndex = spread[spread.length - 1] + 1;

    preloadNextPage(nextIndex, seq, generation, target);
  }

  function loadWebtoonPage(index, seq, generation, target) {
    if (
      !isCurrentRender(seq, generation, target) ||
      prefs.layout !== 'webtoon' ||
      index < 0 ||
      index >= target.count ||
      Math.abs(index - currentIdx) > getRadius() ||
      webtoonLoading.has(index) ||
      webtoonMounted.has(index)
    ) {
      return;
    }

    const slot = webtoonSlots[index];
    if (!slot) return;

    const token = {};
    webtoonLoading.set(index, token);
    slot.setAttribute('aria-busy', 'true');

    function stillWanted() {
      return (
        isCurrentRender(seq, generation, target) &&
        prefs.layout === 'webtoon' &&
        webtoonSlots[index] === slot &&
        webtoonLoading.get(index) === token &&
        Math.abs(index - currentIdx) <= getRadius()
      );
    }

    function showError(error) {
      if (!stillWanted()) return;

      webtoonLoading.delete(index);
      slot.removeAttribute('aria-busy');

      if (isAbortError(error)) return;

      webtoonMounted.add(index);
      slot.classList.add('is-error');

      slot.replaceChildren(createPageError(index, () => {
        if (!isCurrentRender(seq, generation, target)) return;

        releaseWebtoonSlot(index);
        loadWebtoonPage(index, seq, generation, target);
      }));

      if (index === currentIdx && error) {
        reportError(error, `Không thể tải trang ${index + 1}.`);
      }
    }

    Promise.resolve()
      .then(() => {
        if (!stillWanted()) throw createAbortError();
        return target.getPageUrl(index);
      })
      .then((url) => {
        if (!stillWanted()) return;

        const image = createPageImage(index);

        image.style.width = '100%';
        image.style.height = 'auto';
        image.style.maxWidth = '100%';

        image.onload = () => {
          image.onload = null;
          image.onerror = null;

          if (!stillWanted()) return;

          const anchor = webtoonSlots[currentIdx];
          const oldTop = anchor?.getBoundingClientRect().top;

          if (image.naturalWidth && image.naturalHeight) {
            slot.style.aspectRatio = `${image.naturalWidth} / ${image.naturalHeight}`;
          }

          slot.classList.add('is-loaded');
          slot.removeAttribute('aria-busy');

          webtoonLoading.delete(index);
          webtoonMounted.add(index);

          if (
            index < currentIdx &&
            anchor &&
            Number.isFinite(oldTop)
          ) {
            const nextTop = anchor.getBoundingClientRect().top;
            const delta = nextTop - oldTop;

            if (Math.abs(delta) > 0.5) {
              viewport.scrollTop += delta;
            }
          }

          scheduleWebtoonScroll();
        };

        image.onerror = () => {
          image.onload = null;
          image.onerror = null;
          showError();
        };

        const frame = createElement('div', 'comic-page-frame');
        frame.dataset.pageIdx = String(index);
        frame.style.position = 'relative';
        frame.style.display = 'block';
        frame.style.width = '100%';
        frame.append(image);
        webtoonMounted.add(index);
        slot.replaceChildren(frame);
        trUi?.renderOverlaysForFrame?.(frame, index);
        image.src = url;
      })
      .catch(showError);
  }

  function refreshWebtoonWindow() {
    if (destroyed || prefs.layout !== 'webtoon') return;

    pruneCurrentWindow();

    const seq = renderSeq;
    const generation = sourceSeq;
    const target = source;
    const radius = getRadius();

    loadWebtoonPage(currentIdx, seq, generation, target);

    for (const index of webtoonVisible) {
      if (Math.abs(index - currentIdx) > radius) continue;

      if (target.kind === 'mangadex' && index > currentIdx + 1) {
        const slot = webtoonSlots[index];
        if (!slot) continue;

        const rect = slot.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();

        if (rect.top >= bounds.bottom || rect.bottom <= bounds.top) {
          continue;
        }
      }

      loadWebtoonPage(index, seq, generation, target);
    }

    if (currentIdx + 1 < target.count) {
      loadWebtoonPage(currentIdx + 1, seq, generation, target);
    }
  }

  function findWebtoonIndex() {
    if (!webtoonSlots.length) return currentIdx;

    const bounds = viewport.getBoundingClientRect();
    const referenceY = bounds.top + Math.min(
      bounds.height * 0.35,
      240
    );

    let low = 0;
    let high = webtoonSlots.length - 1;

    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const rect = webtoonSlots[mid].getBoundingClientRect();

      if (rect.bottom <= referenceY) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    if (
      viewport.scrollHeight > viewport.clientHeight &&
      viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2
    ) {
      return webtoonSlots.length - 1;
    }

    return low;
  }

  function scheduleWebtoonScroll() {
    if (
      destroyed ||
      prefs.layout !== 'webtoon' ||
      scrollFrame ||
      programmaticScroll
    ) {
      return;
    }

    const seq = renderSeq;
    const generation = sourceSeq;
    const target = source;

    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;

      if (
        !isCurrentRender(seq, generation, target) ||
        prefs.layout !== 'webtoon' ||
        programmaticScroll
      ) {
        return;
      }

      const index = findWebtoonIndex();

      if (index !== currentIdx) {
        currentIdx = index;
        updateToolbar();
        notifyPageChange();
      }

      refreshWebtoonWindow();
    });
  }

  function scrollToWebtoonPage(index) {
    if (destroyed || prefs.layout !== 'webtoon') return;

    const slot = webtoonSlots[index];
    if (!slot) return;

    const seq = renderSeq;
    const generation = sourceSeq;
    const target = source;

    if (restoreFrame) {
      cancelAnimationFrame(restoreFrame);
      restoreFrame = 0;
    }

    programmaticScroll = true;

    const bounds = viewport.getBoundingClientRect();
    const rect = slot.getBoundingClientRect();

    viewport.scrollTop += rect.top - bounds.top - viewport.clientTop;

    refreshWebtoonWindow();
    updateToolbar();
    notifyPageChange();

    restoreFrame = requestAnimationFrame(() => {
      restoreFrame = 0;

      if (!isCurrentRender(seq, generation, target)) return;

      programmaticScroll = false;
      refreshWebtoonWindow();
    });
  }

  function renderWebtoon() {
    if (destroyed) return;

    const seq = ++renderSeq;
    const generation = sourceSeq;
    const target = source;

    clearRenderedContent();
    pruneCurrentWindow();

    content.className = 'comic-content comic-webtoon';
    content.style.display = 'block';
    content.style.width = zoomed ? '200%' : '100%';
    content.style.height = 'auto';
    content.style.minHeight = '100%';
    content.style.overflowAnchor = 'none';

    viewport.scrollLeft = 0;

    const fragment = document.createDocumentFragment();

    for (let index = 0; index < target.count; index += 1) {
      const slot = createElement('div', 'comic-webtoon-page');

      slot.dataset.index = String(index);
      slot.style.width = '100%';
      slot.style.position = 'relative';
      slot.style.aspectRatio = '2 / 3';
      slot.style.overflow = 'hidden';
      slot.style.lineHeight = '0';
      slot.style.overflowAnchor = 'none';

      webtoonSlots.push(slot);
      fragment.append(slot);
    }

    content.append(fragment);

    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver((entries) => {
        if (
          !isCurrentRender(seq, generation, target) ||
          prefs.layout !== 'webtoon'
        ) {
          return;
        }

        for (const entry of entries) {
          const index = Number(entry.target.dataset.index);

          if (entry.isIntersecting) {
            webtoonVisible.add(index);
          } else {
            webtoonVisible.delete(index);
          }
        }

        refreshWebtoonWindow();
      }, {
        root: viewport,
        rootMargin: '600px 0px',
        threshold: 0
      });

      for (const slot of webtoonSlots) {
        observer.observe(slot);
      }
    }

    scrollToWebtoonPage(currentIdx);
  }

  function render() {
    if (destroyed) return;

    currentIdx = clampPageIndex(currentIdx, source.count);
    lastWide = isWide();

    if (prefs.layout === 'webtoon') {
      renderWebtoon();
      return;
    }

    return renderPaged();
  }

  function goToPage(pageNum) {
    if (destroyed) return;

    const page = Number(pageNum);

    if (!Number.isFinite(page)) return;

    const nextIndex = clampPageIndex(Math.trunc(page) - 1, source.count);

    currentIdx = nextIndex;
    pruneCurrentWindow();

    if (prefs.layout === 'webtoon') {
      scrollToWebtoonPage(currentIdx);
      return;
    }

    return renderPaged();
  }

  function prevPage() {
    if (destroyed) return;

    const spread = getCurrentSpread();
    const first = spread[0];

    if (first <= 0) {
      pruneCurrentWindow();
      return;
    }

    const previousIndex = prefs.layout === 'double' && isWide()
      ? Math.max(0, first - 2)
      : first - 1;

    return goToPage(previousIndex + 1);
  }

  function nextPage() {
    if (destroyed) return;

    const spread = getCurrentSpread();
    const last = spread[spread.length - 1];

    if (last >= source.count - 1) {
      pruneCurrentWindow();
      return;
    }

    return goToPage(last + 2);
  }

  function toggleDirection() {
    if (destroyed) return;

    prefs.dir = prefs.dir === 'rtl' ? 'ltr' : 'rtl';

    saveComicPrefs(bookId, prefs);
    updateToolbar();

    if (prefs.layout !== 'webtoon') {
      applyPagedLayout();
    }

    return prefs.dir;
  }

  function toggleFlow(layout) {
    if (destroyed) return;

    const layouts = ['single', 'double', 'webtoon'];

    if (layouts.includes(layout)) {
      prefs.layout = layout;
    } else {
      const index = layouts.indexOf(prefs.layout);
      prefs.layout = layouts[(index + 1) % layouts.length];
    }

    zoomed = false;

    saveComicPrefs(bookId, prefs);
    updateToolbar();

    return render();
  }

  function toggleFit() {
    if (destroyed || prefs.layout === 'webtoon') return;

    prefs.fit = prefs.fit === 'height' ? 'width' : 'height';
    zoomed = false;

    saveComicPrefs(bookId, prefs);
    updateToolbar();
    applyPagedLayout();

    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;

    return prefs.fit;
  }

  function toggleZoom(clientX, clientY) {
    if (destroyed) return;

    const bounds = viewport.getBoundingClientRect();

    const x = Number.isFinite(clientX)
      ? clientX - bounds.left
      : viewport.clientWidth / 2;

    const y = Number.isFinite(clientY)
      ? clientY - bounds.top
      : viewport.clientHeight / 2;

    const oldWidth = Math.max(1, viewport.scrollWidth);
    const oldHeight = Math.max(1, viewport.scrollHeight);

    const ratioX = (viewport.scrollLeft + x) / oldWidth;
    const ratioY = (viewport.scrollTop + y) / oldHeight;

    zoomed = !zoomed;

    if (prefs.layout === 'webtoon') {
      content.style.width = zoomed ? '200%' : '100%';
    } else {
      applyPagedLayout();
    }

    viewport.scrollLeft = Math.max(
      0,
      ratioX * viewport.scrollWidth - x
    );

    viewport.scrollTop = Math.max(
      0,
      ratioY * viewport.scrollHeight - y
    );

    updateToolbar();

    if (prefs.layout === 'webtoon') {
      scheduleWebtoonScroll();
    }

    return zoomed;
  }

  async function switchChapter(nextIndex) {
    if (
      destroyed ||
      switchingChapter ||
      typeof remote?.onSwitchChapter !== 'function' ||
      !Number.isInteger(nextIndex) ||
      nextIndex < 0 ||
      nextIndex >= chapters.length ||
      nextIndex === chapterIndex
    ) {
      return;
    }

    const seq = ++chapterSeq;

    ++loadSeq;
    changingQuality = false;
    requestedQuality = source.quality;
    switchingChapter = true;

    updateToolbar();

    try {
      await remote.onSwitchChapter(nextIndex);
    } catch (error) {
      if (!destroyed && seq === chapterSeq) {
        reportError(error, 'Không thể chuyển chương truyện.');
      }
    } finally {
      if (!destroyed && seq === chapterSeq) {
        switchingChapter = false;
        updateToolbar();
      }
    }
  }

  async function changeQuality() {
    if (destroyed || !remote || switchingChapter) return;

    const nextQuality = requestedQuality === 'data'
      ? 'data-saver'
      : 'data';

    const seq = ++loadSeq;

    requestedQuality = nextQuality;
    changingQuality = true;

    updateToolbar();

    if (typeof remote.onChangeQuality === 'function') {
      try {
        await remote.onChangeQuality(nextQuality);

        if (destroyed || seq !== loadSeq) return;

        changingQuality = false;

        // Caller có thể thay toàn bộ reader trong callback.
        if (btnQuality) {
          btnQuality.textContent = requestedQuality === 'data'
            ? 'Bản gốc'
            : 'Tiết kiệm';

          btnQuality.setAttribute('aria-busy', 'false');
          btnQuality.setAttribute(
            'aria-pressed',
            String(requestedQuality === 'data')
          );
        }
      } catch (error) {
        if (destroyed || seq !== loadSeq) return;

        requestedQuality = source.quality;
        changingQuality = false;
        updateToolbar();

        reportError(error, 'Không thể đổi chất lượng ảnh.');
      }

      return;
    }

    if (nextQuality === source.quality) {
      changingQuality = false;
      updateToolbar();
      return;
    }

    let nextSource = null;

    try {
      nextSource = await openRemoteMangaSource({
        chapterId: remote.chapterId,
        quality: nextQuality,
        loadPages: remote.loadPages,
        fetchImage: remote.fetchImage,
        maxBytesSaver: remote.maxBytesSaver,
        maxBytesFull: remote.maxBytesFull
      });

      if (destroyed || seq !== loadSeq) {
        disposeSource(nextSource);
        return;
      }

      const previousSource = source;
      const preservedIndex = currentIdx;

      ++sourceSeq;
      ++renderSeq;

      clearRenderedContent();

      source = nextSource;
      nextSource = null;

      currentIdx = clampPageIndex(preservedIndex, source.count);
      requestedQuality = source.quality;
      changingQuality = false;

      disposeSource(previousSource);

      pruneCurrentWindow();
      updateToolbar();

      await render();

      if (destroyed || seq !== loadSeq) return;

      if (source.quality !== nextQuality) {
        toast('Chương này chỉ có chất lượng ảnh hiện tại.');
      }
    } catch (error) {
      if (nextSource) {
        disposeSource(nextSource);
      }

      if (destroyed || seq !== loadSeq) return;

      requestedQuality = source.quality;
      changingQuality = false;

      updateToolbar();
      reportError(error, 'Không thể đổi chất lượng ảnh.');
    }
  }

  function clearTap() {
    if (tapTimer) {
      clearTimeout(tapTimer);
      tapTimer = 0;
    }

    lastTap = null;
  }

  function handleSingleTap(clientX) {
    if (destroyed) return;

    const bounds = viewport.getBoundingClientRect();

    if (!bounds.width) return;

    const position = (clientX - bounds.left) / bounds.width;

    if (zoomed || prefs.layout === 'webtoon') {
      if (typeof onToggleHud === 'function') {
        onToggleHud();
      }

      return;
    }

    if (position < 0.28) {
      if (prefs.dir === 'rtl') {
        void nextPage();
      } else {
        void prevPage();
      }

      return;
    }

    if (position > 0.72) {
      if (prefs.dir === 'rtl') {
        void prevPage();
      } else {
        void nextPage();
      }

      return;
    }

    if (typeof onToggleHud === 'function') {
      onToggleHud();
    }
  }

  function registerTap(clientX, clientY) {
    const now = performance.now();

    if (
      lastTap &&
      now - lastTap.time <= 300 &&
      Math.abs(clientX - lastTap.x) <= 32 &&
      Math.abs(clientY - lastTap.y) <= 32
    ) {
      clearTap();
      toggleZoom(clientX, clientY);
      return;
    }

    if (lastTap && tapTimer) {
      const previousX = lastTap.x;
      clearTap();
      handleSingleTap(previousX);
    }

    lastTap = {
      x: clientX,
      y: clientY,
      time: now
    };

    tapTimer = setTimeout(() => {
      tapTimer = 0;

      const tap = lastTap;
      lastTap = null;

      if (!destroyed && tap) {
        handleSingleTap(tap.x);
      }
    }, 300);
  }

  function onPointerDown(event) {
    if (destroyed || event.button !== 0) return;

    if (event.target.closest?.('button, a, input, select, textarea, .comic-overlay-layer, .comic-tr-tray')) {
      return;
    }

    activePointers.add(event.pointerId);

    if (activePointers.size > 1) {
      suppressTap = true;
      pointerStart = null;
      clearTap();
      return;
    }

    suppressTap = false;

    pointerStart = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scrollTop: viewport.scrollTop,
      scrollLeft: viewport.scrollLeft,
      time: performance.now(),
      moved: false
    };
  }

  function onPointerMove(event) {
    if (
      !pointerStart ||
      pointerStart.id !== event.pointerId
    ) {
      return;
    }

    if (
      Math.abs(event.clientX - pointerStart.x) > 12 ||
      Math.abs(event.clientY - pointerStart.y) > 12
    ) {
      pointerStart.moved = true;
    }
  }

  function onPointerUp(event) {
    activePointers.delete(event.pointerId);

    const start = pointerStart;

    if (!start || start.id !== event.pointerId) {
      if (!activePointers.size) {
        suppressTap = false;
      }

      return;
    }

    pointerStart = null;

    if (
      destroyed ||
      suppressTap ||
      start.moved ||
      activePointers.size ||
      performance.now() - start.time > 500 ||
      Math.abs(event.clientX - start.x) > 12 ||
      Math.abs(event.clientY - start.y) > 12 ||
      Math.abs(viewport.scrollTop - start.scrollTop) > 6 ||
      Math.abs(viewport.scrollLeft - start.scrollLeft) > 6
    ) {
      return;
    }

    registerTap(event.clientX, event.clientY);
  }

  function onPointerCancel(event) {
    activePointers.delete(event.pointerId);

    if (pointerStart?.id === event.pointerId) {
      pointerStart = null;
    }

    if (!activePointers.size) {
      suppressTap = false;
    }
  }

  function onKeyDown(event) {
    if (
      destroyed ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target.closest?.('button, a, input, select, textarea')
    ) {
      return;
    }

    switch (event.key) {
      case 'ArrowLeft':
        if (zoomed) return;

        event.preventDefault();

        if (prefs.dir === 'rtl') {
          void nextPage();
        } else {
          void prevPage();
        }
        break;

      case 'ArrowRight':
        if (zoomed) return;

        event.preventDefault();

        if (prefs.dir === 'rtl') {
          void prevPage();
        } else {
          void nextPage();
        }
        break;

      case 'PageUp':
        if (prefs.layout === 'webtoon') return;

        event.preventDefault();
        void prevPage();
        break;

      case 'PageDown':
        if (prefs.layout === 'webtoon') return;

        event.preventDefault();
        void nextPage();
        break;

      case 'Home':
        event.preventDefault();
        void goToPage(1);
        break;

      case 'End':
        event.preventDefault();
        void goToPage(source.count);
        break;

      case 'Escape':
        if (zoomed) {
          event.preventDefault();
          toggleZoom();
        }
        break;

      default:
        break;
    }
  }

  function scheduleResize() {
    if (destroyed || resizeFrame) return;

    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;

      if (destroyed) return;

      const wide = isWide();

      if (prefs.layout === 'double' && wide !== lastWide) {
        lastWide = wide;
        void renderPaged();
        return;
      }

      lastWide = wide;

      if (prefs.layout === 'webtoon') {
        scheduleWebtoonScroll();
      } else {
        applyPagedLayout();
      }
    });
  }

  function destroy() {
    if (destroyed) return;

    destroyed = true;

    ++renderSeq;
    ++sourceSeq;
    ++loadSeq;
    ++chapterSeq;

    clearTap();

    pointerStart = null;
    activePointers.clear();

    if (resizeFrame) {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = 0;
    }

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    for (const removeListener of listeners.splice(0)) {
      removeListener();
    }

    clearRenderedContent();
    try { trUi?.destroy?.(); } catch (_) {}
    disposeSource(source);

    if (root.parentNode === stageEl) {
      root.remove();
    }
  }

  try {
    listen(viewport, 'pointerdown', onPointerDown, { passive: true });
    listen(viewport, 'pointermove', onPointerMove, { passive: true });
    listen(window, 'pointerup', onPointerUp, { passive: true });
    listen(window, 'pointercancel', onPointerCancel, { passive: true });

    listen(viewport, 'scroll', scheduleWebtoonScroll, { passive: true });
    listen(viewport, 'keydown', onKeyDown);

    listen(viewport, 'dblclick', (event) => {
      if (event.target.closest?.('button, a, input, select, textarea')) {
        return;
      }

      event.preventDefault();
    });

    listen(viewport, 'dragstart', (event) => {
      if (event.target.tagName === 'IMG') {
        event.preventDefault();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleResize);
      resizeObserver.observe(viewport);
    } else {
      listen(window, 'resize', scheduleResize, { passive: true });
    }

    lastWide = isWide();

    updateToolbar();
    pruneCurrentWindow();

    const initialRender = render();

    if (initialRender && typeof initialRender.catch === 'function') {
      initialRender.catch((error) => {
        reportError(error, 'Không thể hiển thị truyện tranh.');
      });
    }
  } catch (error) {
    destroy();
    throw error;
  }

  return {
    get kind() {
      return source.kind;
    },

    get count() {
      return source.count;
    },

    get names() {
      return source.names;
    },

    get quality() {
      return source.quality;
    },

    getDir: () => prefs.dir,
    goToPage,
    prevPage,
    nextPage,
    toggleFlow,

    getCurrentIndex: () => currentIdx,

    getPageBlob: async (index) => {
      if (destroyed) throw createAbortError();

      const target = source;
      const generation = sourceSeq;

      const pageBlob = await target.getPageBlob(index);

      if (
        destroyed ||
        generation !== sourceSeq ||
        target !== source
      ) {
        throw createAbortError();
      }

      return pageBlob;
    },

    getCurrentPageInfo,
    destroy
  };
}
