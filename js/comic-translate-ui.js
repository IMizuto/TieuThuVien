import {
  getCachedComicPageTranslation,
  translateComicPage,
} from './comic-translate.js';

const PREF_KEY = 'ttv.comicTrPrefs';
const FRAME_SELECTOR = '.comic-page-frame[data-page-idx]';

function readPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    return {
      engine: prefs?.engine === 'vision' ? 'vision' : 'rapidocr',
      showBoxes: prefs?.showBoxes === true,
    };
  } catch {
    return { engine: 'rapidocr', showBoxes: false };
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function button(label, action, className = 'comic-tr-btn') {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', event => {
    event.stopPropagation();
    action();
  });
  return node;
}

function validBox(item) {
  const box = item?.box_2d;
  if (!Array.isArray(box) || box.length !== 4) return null;
  if (!box.every(n => Number.isFinite(n) && n >= 0 && n <= 1000)) return null;
  const [y1, x1, y2, x2] = box;
  return y2 > y1 && x2 > x1 ? box : null;
}

function scrollToNode(node) {
  if (!node) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  node.scrollIntoView({
    behavior: reduced ? 'auto' : 'smooth',
    block: 'nearest',
    inline: 'nearest',
  });
}

export function createComicTranslateUI({
  rootEl, viewportEl, toolbarEl, bookId, seriesId, bookMeta, seriesMeta,
  chapterId = 'comic', getCurrentIndex, getPageBlob, onToast,
}) {
  const prefs = readPrefs();
  const pageResults = new Map();
  let currentIndex = Number(getCurrentIndex());
  let activeIndex = -1;
  let activePage = -1;
  let controller = null;
  let revision = 0;
  let destroyed = false;

  const controls = el('div', 'comic-tr-controls');
  const btnTranslate = button('Dịch trang', () => openTranslate());
  const btnEngine = button('', switchEngine);
  const btnBoxes = button('Khung', toggleBoxes);
  btnTranslate.classList.add('comic-tr-primary');
  btnBoxes.title = 'Bật hoặc tắt khung thoại';
  controls.append(btnTranslate, btnEngine, btnBoxes);
  toolbarEl.append(controls);

  const tray = el('section', 'comic-tr-tray');
  tray.hidden = true;
  tray.setAttribute('role', 'region');
  tray.setAttribute('aria-label', 'Phụ đề dịch trang');

  const header = el('div', 'comic-tr-header');
  const heading = el('div', 'comic-tr-heading');
  const title = el('strong', 'comic-tr-title');
  const badge = el('span', 'comic-tr-badge', 'Đã lưu');
  const actions = el('div', 'comic-tr-actions');
  const btnTrayBoxes = button('Hiện khung', toggleBoxes);
  const btnRetry = button('Dịch lại', () => openTranslate(true));
  const btnClose = button('Đóng', closeTray);
  const privacy = el('p', 'comic-tr-privacy',
    'Chỉ gửi ảnh trang hiện tại bằng Gemini API key của bạn khi bấm Dịch.');
  const body = el('div', 'comic-tr-body');

  heading.append(title, badge);
  actions.append(btnTrayBoxes, btnRetry, btnClose);
  header.append(heading, actions);
  tray.append(header, privacy, body);
  rootEl.append(tray);

  for (const node of [controls, tray]) {
    for (const type of ['pointerdown', 'touchstart', 'click']) {
      node.addEventListener(type, event => event.stopPropagation());
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch {
      onToast?.('Không thể lưu tùy chọn dịch trang.');
    }
  }

  function invalidate() {
    revision++;
    controller?.abort();
    controller = null;
    activePage = activeIndex = -1;
    return revision;
  }

  function isCurrent(token) {
    return !destroyed && token === revision;
  }

  function updateControls() {
    const result = pageResults.get(currentIndex);
    const hasBoxes = result?.items?.some(item => validBox(item)) ?? false;
    const vision = prefs.engine === 'vision';
    btnEngine.textContent = vision ? 'Vision' : 'OCR';
    btnEngine.title = vision ? 'Chuyển sang RapidOCR' : 'Chuyển sang Vision AI';
    title.textContent = `Trang ${currentIndex + 1} · ${vision ? 'Vision AI' : 'RapidOCR'}`;
    badge.hidden = !result?.cached;
    privacy.hidden = !vision;
    btnRetry.disabled = !!controller;
    btnTranslate.disabled = !!controller;
    btnTrayBoxes.textContent = prefs.showBoxes ? 'Ẩn khung' : 'Hiện khung';
    for (const btn of [btnBoxes, btnTrayBoxes]) {
      btn.hidden = !hasBoxes;
      btn.disabled = !hasBoxes;
      btn.setAttribute('aria-pressed', String(prefs.showBoxes));
    }
  }

  function showMessage(text, ...buttons) {
    const state = el('div', 'comic-tr-state');
    state.append(el('p', 'comic-tr-message', text), ...buttons);
    body.replaceChildren(state);
  }

  function showWaiting() {
    showMessage('Trang này chưa có bản dịch.',
      button('Dịch trang này', () => openTranslate(), 'comic-tr-btn comic-tr-primary'));
  }

  function showError(error, force = false) {
    const other = prefs.engine === 'vision' ? 'RapidOCR' : 'Vision AI';
    const message = String(error?.message || 'Vui lòng kiểm tra cấu hình và thử lại.')
      .replace(/([?&]key=|Bearer\s+|AIza)[^\s&]+/gi, '[đã ẩn]')
      .slice(0, 320);
    showMessage(`Không thể dịch trang. ${message}`,
      button('Thử lại', () => openTranslate(force)),
      button(`Chuyển sang ${other}`, switchEngine));
    body.firstElementChild.setAttribute('role', 'alert');
  }

  function showLoading() {
    const status = el('div', 'comic-tr-state comic-tr-loading');
    const progress = el('span', 'comic-tr-message', 'Đang chuẩn bị trang…');
    progress.setAttribute('role', 'status');
    status.append(el('span', 'comic-tr-spinner'), progress, button('Hủy', () => {
      invalidate();
      updateControls();
      renderResult();
      syncAllVisibleOverlays();
    }));
    body.replaceChildren(status);
    return progress;
  }

  function selectItem(pageIndex, index, fromBox = false) {
    activePage = pageIndex;
    activeIndex = index;
    if (fromBox) {
      tray.hidden = false;
      renderResult(pageIndex);
    }
    for (const row of body.querySelectorAll('.comic-tr-item')) {
      const selected = Number(row.dataset.index) === index;
      row.classList.toggle('is-active', selected);
      row.setAttribute('aria-pressed', String(selected));
      if (selected && fromBox) scrollToNode(row);
    }
    let target;
    for (const box of viewportEl.querySelectorAll('.comic-bubble-box')) {
      const selected = Number(box.dataset.page) === pageIndex
        && Number(box.dataset.index) === index;
      box.classList.toggle('is-active', selected);
      box.setAttribute('aria-pressed', String(selected));
      if (selected) target = box;
    }
    if (!fromBox) scrollToNode(target);
  }

  function renderResult(pageIndex = currentIndex) {
    const result = pageResults.get(pageIndex);
    updateControls();
    if (tray.hidden) return;
    btnRetry.hidden = pageIndex !== currentIndex;
    if (!result) return showWaiting();
    title.textContent = `Trang ${pageIndex + 1} · ${
      prefs.engine === 'vision' ? 'Vision AI' : 'RapidOCR'}`;
    badge.hidden = !result.cached;
    if (!result.items?.length) {
      return showMessage('Không tìm thấy lời thoại trên trang này.');
    }
    body.replaceChildren();
    result.items.forEach((item, index) => {
      const row = button('', () => selectItem(pageIndex, index), 'comic-tr-item');
      row.dataset.index = String(index);
      const selected = activePage === pageIndex && activeIndex === index;
      row.classList.toggle('is-active', selected);
      row.setAttribute('aria-pressed', String(selected));
      const copy = el('span', 'comic-tr-copy');
      copy.append(el('span', 'comic-tr-vi', item.vi || '…'));
      if (item.src) copy.append(el('span', 'comic-tr-src', item.src));
      row.append(el('span', 'comic-tr-number', index + 1), copy);
      body.append(row);
    });
    body.scrollTop = 0;
  }

  function renderOverlaysForFrame(frameEl, pageIndex) {
    frameEl.querySelectorAll('.comic-overlay-layer').forEach(node => node.remove());
    if (destroyed || !prefs.showBoxes) return;
    pageIndex = Number(pageIndex);
    const result = pageResults.get(pageIndex);
    if (!result?.items?.length) return;
    const layer = el('div', 'comic-overlay-layer');
    result.items.forEach((item, index) => {
      const coords = validBox(item);
      if (!coords) return;
      const [ymin, xmin, ymax, xmax] = coords;
      const box = button('', () => {
        if (!controller) selectItem(pageIndex, index, true);
      }, 'comic-bubble-box');
      box.dataset.page = String(pageIndex);
      box.dataset.index = String(index);
      box.title = `Khung thoại ${index + 1}`;
      box.setAttribute('aria-label', box.title);
      box.append(el('span', 'comic-bubble-number', index + 1));
      Object.assign(box.style, {
        top: `${ymin / 10}%`, left: `${xmin / 10}%`,
        width: `${(xmax - xmin) / 10}%`, height: `${(ymax - ymin) / 10}%`,
      });
      const selected = activePage === pageIndex && activeIndex === index;
      box.classList.toggle('is-active', selected);
      box.setAttribute('aria-pressed', String(selected));
      box.addEventListener('pointerdown', event => event.stopPropagation());
      box.addEventListener('touchstart', event => event.stopPropagation());
      layer.append(box);
    });
    if (layer.childElementCount) frameEl.append(layer);
  }

  function syncAllVisibleOverlays() {
    viewportEl.querySelectorAll(FRAME_SELECTOR).forEach(frame => {
      renderOverlaysForFrame(frame, Number(frame.dataset.pageIdx));
    });
  }

  function toggleBoxes() {
    prefs.showBoxes = !prefs.showBoxes;
    savePrefs();
    updateControls();
    syncAllVisibleOverlays();
  }

  function switchEngine() {
    prefs.engine = prefs.engine === 'vision' ? 'rapidocr' : 'vision';
    savePrefs();
    pageResults.clear();
    return onPageChange(currentIndex);
  }

  function closeTray() {
    tray.hidden = true;
    if (!btnTranslate.disabled) btnTranslate.focus({ preventScroll: true });
  }

  async function onPageChange(pageIndex) {
    if (destroyed) return;
    const token = invalidate();
    currentIndex = Number(pageIndex);
    const mode = prefs.engine;
    btnRetry.hidden = false;
    updateControls();
    syncAllVisibleOverlays();
    if (!tray.hidden) showMessage('Đang đọc bản dịch đã lưu…');
    try {
      const result = await getCachedComicPageTranslation({
        bookId, chapterId, pageIndex: currentIndex, mode,
      });
      if (!isCurrent(token)) return;
      if (result) pageResults.set(currentIndex, result);
      else pageResults.delete(currentIndex);
      renderResult();
      syncAllVisibleOverlays();
    } catch {
      if (!isCurrent(token)) return;
      if (pageResults.has(currentIndex)) return renderResult();
      if (!tray.hidden) showMessage('Không đọc được bản dịch đã lưu.',
        button('Thử lại', () => onPageChange(currentIndex)),
        button('Dịch trang này', () => openTranslate(true)));
    }
  }

  async function openTranslate(force = false) {
    if (destroyed) return;
    tray.hidden = false;
    if (controller) return;
    const token = invalidate();
    const pageIndex = currentIndex;
    const mode = prefs.engine;
    const request = new AbortController();
    controller = request;
    btnRetry.hidden = false;
    updateControls();
    const progress = showLoading();
    const params = { bookId, chapterId, pageIndex, mode };
    try {
      let result = force ? null : await getCachedComicPageTranslation(params);
      if (!isCurrent(token)) return;
      if (!result) {
        const blob = await getPageBlob(pageIndex);
        if (!isCurrent(token)) return;
        if (!blob) throw new Error('Không đọc được ảnh trang hiện tại.');
        result = await translateComicPage({
          ...params, seriesId, bookMeta, seriesMeta, blob, force,
          signal: request.signal,
          onStatus(status) {
            if (isCurrent(token)) {
              progress.textContent = String(status?.message ?? status ?? 'Đang dịch…');
            }
          },
        });
      }
      if (!isCurrent(token)) return;
      pageResults.set(pageIndex, result);
      renderResult();
      syncAllVisibleOverlays();
    } catch (error) {
      if (!isCurrent(token)) return;
      if (error?.name === 'AbortError') renderResult();
      else showError(error, force);
    } finally {
      if (isCurrent(token)) {
        controller = null;
        updateControls();
      }
    }
  }

  function setChapterContext({
    chapterId: nextChapterId, bookMeta: nextBookMeta, seriesMeta: nextSeriesMeta,
  }) {
    if (destroyed) return;
    invalidate();
    chapterId = nextChapterId ?? 'comic';
    bookMeta = nextBookMeta;
    seriesMeta = nextSeriesMeta;
    pageResults.clear();
    return onPageChange(getCurrentIndex());
  }

  function destroy() {
    destroyed = true;
    invalidate();
    pageResults.clear();
    syncAllVisibleOverlays();
    controls.remove();
    tray.remove();
  }

  updateControls();
  void onPageChange(currentIndex);

  return {
    onPageChange, renderOverlaysForFrame, syncAllVisibleOverlays,
    setChapterContext, openTranslate, destroy,
  };
}
