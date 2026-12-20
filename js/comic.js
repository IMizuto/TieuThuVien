/* Tiểu Thư Viện — CBZ / CBR Manga Reader Engine (Phase 2 · Step 4)
 *
 * Highlights:
 *  - Fixes upstream foliate-js comic-book.js case-sensitive extension bug (`.JPG`/`.PNG`/`.WEBP`).
 *  - Reuses bundled `vendor/foliate-js/vendor/zip.js` (zero extra deps) with sliding-window
 *    Blob URL cache (`URL.revokeObjectURL`) to keep RAM light on 8 GB machines.
 *  - CBR delegates safely to local `server.py` (`/api/cbr/session`) with friendly fallback instructions.
 *  - Manga UX: LTR / RTL direction, Single / Double spread (cover standalone), Webtoon vertical scroll,
 *    Fit width / Fit height, double-tap / +/- 2× zoom, per-book preferences in `ttv.comicPrefs`.
 */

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

/** Pure helper: compute page index array shown for current spread. */
export function getSpreadIndices(currentIdx, total, layout, isWide = true) {
  if (total <= 0) return [];
  const idx = Math.max(0, Math.min(total - 1, currentIdx));
  if (layout !== 'double' || !isWide || idx === 0) return [idx];
  // Pair pages after cover: (1,2), (3,4), ...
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

/* ---- Archive adapters (uniform interface: count, names, getPageUrl, release, destroy) ---- */

async function openCbzSource(blob) {
  const zipMod = await import('../vendor/foliate-js/vendor/zip.js');
  const reader = new zipMod.ZipReader(new zipMod.BlobReader(blob), { useWebWorkers: false });
  const rawEntries = await reader.getEntries();
  const byName = new Map();
  for (const e of rawEntries) {
    if (!e.directory && isComicImageName(e.filename)) byName.set(e.filename, e);
  }
  const names = sortComicEntries(Array.from(byName.keys()));
  if (!names.length) {
    await reader.close().catch(() => {});
    throw new Error('Tệp CBZ không có trang ảnh hợp lệ nào.');
  }

  const urlCache = new Map();
  const loading = new Map();

  async function getPageUrl(index) {
    if (urlCache.has(index)) return urlCache.get(index);
    if (loading.has(index)) return loading.get(index);
    const p = (async () => {
      const entry = byName.get(names[index]);
      const data = await entry.getData(new zipMod.BlobWriter(guessMime(names[index])));
      const url = URL.createObjectURL(data);
      urlCache.set(index, url);
      return url;
    })().finally(() => loading.delete(index));
    loading.set(index, p);
    return p;
  }

  function pruneWindow(centerIdx, radius = 3) {
    for (const [idx, url] of urlCache.entries()) {
      if (Math.abs(idx - centerIdx) > radius) {
        URL.revokeObjectURL(url);
        urlCache.delete(idx);
      }
    }
  }

  async function destroy() {
    for (const url of urlCache.values()) URL.revokeObjectURL(url);
    urlCache.clear();
    await reader.close().catch(() => {});
  }

  return { kind: 'cbz', count: names.length, names, getPageUrl, pruneWindow, destroy };
}

async function openCbrSource(blob) {
  if (navigator.onLine === false && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
    throw new Error('Đang offline — định dạng .cbr (RAR) cần máy chủ cục bộ server.py và 7-Zip/UnRAR. Bạn có thể chuyển .cbr sang .cbz để đọc offline 100%.');
  }
  let res;
  try {
    res = await fetch('/api/cbr/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob
    });
  } catch (_) {
    throw new Error('Không kết nối được server.py để giải nén .cbr. Hãy chạy python server.py (kèm 7-Zip nếu máy chưa có) hoặc chuyển .cbr sang .cbz.');
  }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Không mở được tệp CBR (HTTP ${res.status}). Hãy cài 7-Zip hoặc chuyển sang .cbz.`);
  }
  const session = data.session;
  const names = Array.isArray(data.pages) ? data.pages : [];

  return {
    kind: 'cbr',
    count: names.length,
    names,
    getPageUrl: async (idx) => `/api/cbr/page?session=${encodeURIComponent(session)}&index=${idx}`,
    pruneWindow: () => {},
    destroy: async () => {
      try {
        fetch(`/api/cbr/session?session=${encodeURIComponent(session)}`, {
          method: 'DELETE',
          keepalive: true
        }).catch(() => {});
      } catch (_) {}
    }
  };
}

/** Mount full Comic / Manga viewer inside `stageEl`. */
export async function mountComicReader({
  stageEl,
  bookId,
  ext,
  blob,
  initialPage = 1,
  onPageChange,
  onToggleHud,
  onToast
}) {
  const source = ext === 'cbr' ? await openCbrSource(blob) : await openCbzSource(blob);
  const prefs = loadComicPrefs(bookId);
  const isWide = () => window.matchMedia && window.matchMedia('(min-width: 768px)').matches;

  let currentIdx = Math.max(0, Math.min(source.count - 1, (Number(initialPage) || 1) - 1));
  let zoomed = false;
  let webtoonObserver = null;
  let lastTapAt = 0;

  const root = document.createElement('div');
  root.className = 'comic-root';

  const bar = document.createElement('div');
  bar.className = 'comic-toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Tùy chỉnh đọc truyện tranh');

  const mkBtn = (label, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'comic-btn';
    b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  };

  const btnDir = mkBtn('', () => {
    prefs.dir = prefs.dir === 'rtl' ? 'ltr' : 'rtl';
    saveComicPrefs(bookId, prefs);
    syncToolbar();
    render();
    onToast?.(prefs.dir === 'rtl' ? 'Chiều đọc: Phải → Trái (Manga)' : 'Chiều đọc: Trái → Phải');
  });

  const btnLayout = mkBtn('', () => {
    const order = ['single', 'double', 'webtoon'];
    prefs.layout = order[(order.indexOf(prefs.layout) + 1) % order.length];
    saveComicPrefs(bookId, prefs);
    zoomed = false;
    syncToolbar();
    render();
  });

  const btnFit = mkBtn('', () => {
    prefs.fit = prefs.fit === 'width' ? 'height' : 'width';
    saveComicPrefs(bookId, prefs);
    syncToolbar();
    applyCanvasClasses();
  });

  const btnZoom = mkBtn('Zoom 2×', () => {
    zoomed = !zoomed;
    syncToolbar();
    applyCanvasClasses();
  });

  const pageBadge = document.createElement('span');
  pageBadge.className = 'comic-page-badge';
  bar.append(btnDir, btnLayout, btnFit, btnZoom, pageBadge);

  const viewport = document.createElement('div');
  viewport.className = 'comic-viewport';
  root.append(viewport, bar);
  stageEl.replaceChildren(root);

  function syncToolbar() {
    btnDir.textContent = prefs.dir === 'rtl' ? 'RTL ◀' : 'LTR ▶';
    btnLayout.textContent = prefs.layout === 'double'
      ? 'Trang đôi'
      : (prefs.layout === 'webtoon' ? 'Webtoon' : 'Trang đơn');
    btnFit.textContent = prefs.fit === 'height' ? 'Vừa dọc' : 'Vừa ngang';
    btnFit.hidden = prefs.layout === 'webtoon';
    btnZoom.textContent = zoomed ? 'Zoom 1×' : 'Zoom 2×';
    btnZoom.classList.toggle('is-on', zoomed);
    pageBadge.textContent = `${currentIdx + 1} / ${source.count}`;
  }

  function applyCanvasClasses() {
    viewport.classList.toggle('is-webtoon', prefs.layout === 'webtoon');
    viewport.classList.toggle('is-double', prefs.layout === 'double' && isWide());
    viewport.classList.toggle('is-rtl', prefs.dir === 'rtl');
    viewport.classList.toggle('is-fit-height', prefs.fit === 'height' && prefs.layout !== 'webtoon');
    viewport.classList.toggle('is-zoomed', zoomed);
  }

  function emitPage() {
    pageBadge.textContent = `${currentIdx + 1} / ${source.count}`;
    onPageChange?.({
      pageNum: currentIdx + 1,
      numPages: source.count,
      fraction: source.count > 1 ? currentIdx / (source.count - 1) : 1,
      label: source.names[currentIdx] || `Trang ${currentIdx + 1}`
    });
  }

  function cleanupWebtoonObserver() {
    if (webtoonObserver) {
      webtoonObserver.disconnect();
      webtoonObserver = null;
    }
  }

  async function renderPaged() {
    cleanupWebtoonObserver();
    viewport.replaceChildren();
    applyCanvasClasses();
    const indices = getSpreadIndices(currentIdx, source.count, prefs.layout, isWide());
    const ordered = prefs.dir === 'rtl' && indices.length === 2 ? [indices[1], indices[0]] : indices;

    const spread = document.createElement('div');
    spread.className = 'comic-spread';
    viewport.append(spread);

    for (const idx of ordered) {
      const img = document.createElement('img');
      img.className = 'comic-img';
      img.alt = `Trang ${idx + 1}`;
      img.decoding = 'async';
      spread.append(img);
      source.getPageUrl(idx).then((url) => {
        if (img.isConnected) img.src = url;
      }).catch(() => {
        img.alt = `Lỗi tải trang ${idx + 1}`;
      });
    }
    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;
    source.pruneWindow(currentIdx, 3);
    // Warm up next adjacent page quietly
    const nextIdx = currentIdx + indices.length;
    if (nextIdx < source.count) source.getPageUrl(nextIdx).catch(() => {});
    emitPage();
  }

  function renderWebtoon() {
    cleanupWebtoonObserver();
    viewport.replaceChildren();
    applyCanvasClasses();

    const strip = document.createElement('div');
    strip.className = 'comic-webtoon-strip';
    const slots = [];
    for (let i = 0; i < source.count; i++) {
      const slot = document.createElement('div');
      slot.className = 'comic-slot';
      slot.dataset.idx = String(i);
      const ph = document.createElement('span');
      ph.className = 'comic-slot-ph';
      ph.textContent = `Trang ${i + 1}`;
      slot.append(ph);
      strip.append(slot);
      slots.push(slot);
    }
    viewport.append(strip);

    webtoonObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const idx = Number(e.target.dataset.idx);
        if (e.isIntersecting) {
          if (!e.target.querySelector('img')) {
            const img = document.createElement('img');
            img.className = 'comic-img';
            img.alt = `Trang ${idx + 1}`;
            img.decoding = 'async';
            e.target.replaceChildren(img);
            source.getPageUrl(idx).then((url) => {
              if (img.isConnected) img.src = url;
            }).catch(() => {});
          }
          currentIdx = idx;
          emitPage();
          source.pruneWindow(currentIdx, 5);
        }
      }
    }, { root: viewport, rootMargin: '600px 0px', threshold: 0.05 });

    slots.forEach((s) => webtoonObserver.observe(s));
    if (currentIdx > 0 && slots[currentIdx]) {
      requestAnimationFrame(() => slots[currentIdx].scrollIntoView({ block: 'start' }));
    }
    emitPage();
  }

  function render() {
    if (prefs.layout === 'webtoon') renderWebtoon();
    else renderPaged();
  }

  function stepPage(delta) {
    if (prefs.layout === 'webtoon') {
      goToPage(currentIdx + delta + 1);
      return;
    }
    const step = (prefs.layout === 'double' && isWide() && currentIdx > 0) ? 2 : 1;
    const next = Math.max(0, Math.min(source.count - 1, currentIdx + (delta > 0 ? step : -step)));
    if (next === currentIdx) return;
    currentIdx = next;
    zoomed = false;
    syncToolbar();
    renderPaged();
  }

  function goToPage(pageNum1Based) {
    const target = Math.max(0, Math.min(source.count - 1, (Number(pageNum1Based) || 1) - 1));
    currentIdx = target;
    zoomed = false;
    syncToolbar();
    if (prefs.layout === 'webtoon') {
      const slot = viewport.querySelector(`.comic-slot[data-idx="${target}"]`);
      slot?.scrollIntoView({ block: 'start' });
      emitPage();
    } else {
      renderPaged();
    }
  }

  // Tap zones (left/right page flip, center HUD toggle) + double-tap 2× zoom
  viewport.addEventListener('click', (e) => {
    const now = Date.now();
    if (now - lastTapAt < 280) {
      lastTapAt = 0;
      zoomed = !zoomed;
      syncToolbar();
      applyCanvasClasses();
      return;
    }
    lastTapAt = now;
    if (zoomed || prefs.layout === 'webtoon') {
      onToggleHud?.();
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const xRatio = (e.clientX - rect.left) / Math.max(1, rect.width);
    if (xRatio < 0.28) stepPage(prefs.dir === 'rtl' ? 1 : -1);
    else if (xRatio > 0.72) stepPage(prefs.dir === 'rtl' ? -1 : 1);
    else onToggleHud?.();
  });

  const onResize = () => {
    if (prefs.layout === 'double') renderPaged();
  };
  window.addEventListener('resize', onResize, { passive: true });

  syncToolbar();
  render();

  return {
    count: source.count,
    names: source.names,
    getDir: () => prefs.dir,
    goToPage,
    prevPage: () => stepPage(-1),
    nextPage: () => stepPage(1),
    toggleFlow: () => {
      prefs.layout = prefs.layout === 'webtoon' ? 'single' : 'webtoon';
      saveComicPrefs(bookId, prefs);
      syncToolbar();
      render();
      onToast?.(prefs.layout === 'webtoon' ? 'Đã bật cuộn dọc Webtoon' : 'Đã bật lật từng trang');
    },
    getCurrentIndex: () => currentIdx,
    destroy: () => {
      cleanupWebtoonObserver();
      window.removeEventListener('resize', onResize);
      source.destroy();
    }
  };
}
