/* Tiểu Thư Viện — Novel Finder UI Controller (Phase 21 · Step 21.2)
 * Adapted from Lucian UX/UI Prompt #034 (Airport autocomplete) · MIT License (c) 2026 Seokwoooo
 * Safe DOM creation only (createElement + textContent, zero innerHTML for user/network data).
 * Never fetches on keystroke — network calls only fire on explicit button click.
 */

import {
  CURATED_TITLE_HINTS,
  normalizeFinderQuery,
  detectScriptLang,
  foldDiacritics,
  findLocalTitleMatch,
  lookupOriginalTitlesFree,
  resolveOriginalTitleForSearch,
  suggestOriginalTitles,
  searchDownloadSources,
  inspectDirectSourceUrl,
  downloadAndPrepareNovel,
  saveNovelBundleToLibrary
} from './novel-finder.js';
import { getApiKeys, getTranslatePrefs } from './translate.js';

const HISTORY_KEY = 'ttv.finderHistory';
const MAX_HISTORY = 15;

const LANG_CODE = {
  zh: 'ZH',
  ja: 'JA',
  en: 'EN',
  ko: 'KO',
  vi: 'VI'
};

const KIND_LABELS = {
  'direct-txt': 'TXT',
  'direct-zip': 'ZIP',
  'direct-epub': 'EPUB',
  'direct-md': 'MD',
  page: 'Trang web'
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x) => x && typeof x === 'object' && typeof x.title === 'string' && x.title.trim())
      .slice(0, MAX_HISTORY)
      .map((x) => ({
        title: normalizeFinderQuery(x.title),
        lang: LANG_CODE[x.lang] ? x.lang : detectScriptLang(x.title),
        author: normalizeFinderQuery(x.author || ''),
        viTitle: normalizeFinderQuery(x.viTitle || ''),
        note: 'Đã tìm gần đây',
        source: 'history'
      }));
  } catch (_) {
    return [];
  }
}

function saveHistoryItem(item) {
  const title = normalizeFinderQuery(item?.title || '');
  if (!title) return;
  const entry = {
    title,
    lang: LANG_CODE[item?.lang] ? item.lang : detectScriptLang(title),
    author: normalizeFinderQuery(item?.author || '').slice(0, 80),
    viTitle: normalizeFinderQuery(item?.viTitle || '').slice(0, 120)
  };
  try {
    const prev = loadHistory().filter((x) => x.title.toLowerCase() !== title.toLowerCase());
    const next = [entry, ...prev].slice(0, MAX_HISTORY).map((x) => ({
      title: x.title,
      lang: x.lang,
      author: x.author,
      viTitle: x.viTitle
    }));
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch (_) {}
}

function matchesSuggestion(item, qLower) {
  if (!qLower) return true;
  const qFold = foldDiacritics(qLower);
  return (
    foldDiacritics(item.title).includes(qFold) ||
    foldDiacritics(item.viTitle || '').includes(qFold) ||
    foldDiacritics(item.author || '').includes(qFold) ||
    foldDiacritics(item.note || '').includes(qFold)
  );
}

function hasConfiguredAi() {
  try {
    const prefs = getTranslatePrefs?.() || {};
    if (prefs.provider === 'ollama') return true;
    const keys = getApiKeys?.() || {};
    return Boolean(prefs.provider && String(keys[prefs.provider] || '').trim());
  } catch (_) {
    return false;
  }
}

function buildSafeMatchText(parent, text, query) {
  const cleanText = String(text || '');
  const q = String(query || '').trim();
  if (!q) {
    parent.textContent = cleanText;
    return;
  }
  const idx = cleanText.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) {
    parent.textContent = cleanText;
    return;
  }
  if (idx > 0) parent.append(document.createTextNode(cleanText.slice(0, idx)));
  parent.append(el('mark', '', cleanText.slice(idx, idx + q.length)));
  const rest = cleanText.slice(idx + q.length);
  if (rest) parent.append(document.createTextNode(rest));
}

function createExternalAnchor(label, url, className = 'btn-mini') {
  const a = el('a', className, label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

export function createNovelFinderController({
  onOpenStudio,
  onSendToStudio,
  onOpenBook,
  onLibraryChanged,
  onOpenSettings,
  onToast
} = {}) {
  const byId = (id) => document.getElementById(id);

  const root = byId('nf-autocomplete');
  const titleInput = byId('nf-title-input');
  const ghostEl = byId('nf-title-ghost');
  const langBadgeEl = byId('nf-lang-badge');
  const suggestList = byId('nf-suggest-list');
  const langSelect = byId('nf-lang-select');
  const formatSelect = byId('nf-format-select');
  const aiBtn = byId('btn-nf-ai-suggest');
  const searchBtn = byId('btn-nf-search');
  const statusEl = byId('nf-status');
  const externalLinksEl = byId('nf-external-links');
  const blockedBoxEl = byId('nf-blocked-box');
  const blockedMsgEl = byId('nf-blocked-msg');
  const blockedOpenEl = byId('nf-blocked-open');
  const resultsEl = byId('nf-results');
  const directUrlInput = byId('nf-direct-url');
  const inspectUrlBtn = byId('btn-nf-inspect-url');
  const directResultEl = byId('nf-direct-result');
  const openStudioBtn = byId('btn-finder-open-studio');

  openStudioBtn?.addEventListener('click', () => onOpenStudio?.());

  if (!root || !titleInput || !suggestList) {
    return { handleBack: () => false };
  }

  let hlEl = suggestList.querySelector('.u034-hl');
  if (!hlEl) {
    hlEl = el('li', 'u034-hl');
    hlEl.setAttribute('role', 'presentation');
    suggestList.append(hlEl);
  }

  let aiSuggestions = [];
  let aiSuggestionsQuery = '';
  let shownItems = [];
  let activeIndex = 0;
  let listboxOpen = false;
  let selectedItem = null;
  let aiBusy = false;
  let searchBusy = false;
  let inspectBusy = false;

  function setStatus(message, { isError = false, actionLabel = '', onAction = null } = {}) {
    if (!statusEl) return;
    if (!message) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      statusEl.classList.remove('is-error');
      return;
    }
    statusEl.hidden = false;
    statusEl.classList.toggle('is-error', Boolean(isError));
    statusEl.replaceChildren(document.createTextNode(String(message)));
    if (actionLabel && typeof onAction === 'function') {
      const btn = el('button', 'btn-mini nf-inline-action', actionLabel);
      btn.type = 'button';
      btn.addEventListener('click', onAction);
      statusEl.append(document.createTextNode(' '), btn);
    }
  }

  function updateGhostAndMark() {
    if (!hlEl) return;
    hlEl.style.setProperty('--i', String(activeIndex));
    const options = suggestList.querySelectorAll('.u034-o');
    options.forEach((node, idx) => {
      node.setAttribute('aria-selected', String(idx === activeIndex));
    });
    if (listboxOpen && shownItems[activeIndex]) {
      titleInput.setAttribute('aria-activedescendant', `nf-opt-${activeIndex}`);
    } else {
      titleInput.removeAttribute('aria-activedescendant');
    }

    if (!ghostEl) return;
    ghostEl.replaceChildren();
    const raw = titleInput.value;
    const item = shownItems[activeIndex];
    if (!listboxOpen || !raw || !item) return;
    const lowerRaw = raw.toLowerCase();
    const candidate = item.title.toLowerCase().startsWith(lowerRaw)
      ? item.title
      : (item.viTitle && item.viTitle.toLowerCase().startsWith(lowerRaw) ? item.viTitle : '');
    if (!candidate || candidate.toLowerCase() === lowerRaw) return;
    const b = el('b', '', raw);
    ghostEl.append(b, document.createTextNode(candidate.slice(raw.length)));
    if (candidate !== item.title) {
      ghostEl.append(document.createTextNode(` → ${item.title}`));
    }
  }

  function setListboxOpen(open) {
    listboxOpen = Boolean(open);
    suggestList.hidden = !listboxOpen;
    titleInput.setAttribute('aria-expanded', String(listboxOpen));
    if (!listboxOpen) {
      ghostEl?.replaceChildren();
      titleInput.removeAttribute('aria-activedescendant');
    }
  }

  function buildPool() {
    const history = loadHistory();
    const curated = CURATED_TITLE_HINTS.map((x) => ({ ...x, source: 'curated' }));
    const merged = [...aiSuggestions, ...history, ...curated];
    const out = [];
    const seen = new Set();
    for (const item of merged) {
      if (!item?.title) continue;
      const key = item.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  }

  function renderSuggestions({ forceOpen = false } = {}) {
    const query = normalizeFinderQuery(titleInput.value);
    const qLower = query.toLowerCase();
    const qFold = foldDiacritics(query);
    if (aiSuggestions.length && qFold && qFold === aiSuggestionsQuery) {
      const rest = buildPool()
        .filter((it) => it.source !== 'ai' && it.source !== 'wiki' && matchesSuggestion(it, qLower));
      const mergedShown = [];
      const seenTitles = new Set();
      for (const item of [...aiSuggestions, ...rest]) {
        if (!item?.title) continue;
        const key = item.title.toLowerCase();
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        mergedShown.push(item);
        if (mergedShown.length >= 6) break;
      }
      shownItems = mergedShown;
    } else {
      const pool = buildPool();
      shownItems = qLower ? pool.filter((item) => matchesSuggestion(item, qLower)).slice(0, 5) : pool.slice(0, 5);
    }
    activeIndex = 0;

    suggestList.querySelectorAll('.u034-o, .u034-none').forEach((n) => n.remove());
    hlEl.style.opacity = shownItems.length ? '1' : '0';

    if (forceOpen) setListboxOpen(true);

    if (!shownItems.length) {
      const empty = el('li', 'u034-none', `Không có gợi ý sẵn cho “${query}”. Bấm “Tìm tên gốc (Wiki / AI)” hoặc “Tìm nguồn tải”.`);
      empty.setAttribute('role', 'presentation');
      suggestList.append(empty);
      updateGhostAndMark();
      return;
    }

    shownItems.forEach((item, idx) => {
      const li = el('li', 'u034-o');
      li.id = `nf-opt-${idx}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(idx === 0));

      const badge = el('i', `nf-lang-chip is-${item.lang || 'en'}`, LANG_CODE[item.lang] || 'TXT');
      badge.setAttribute('aria-hidden', 'true');

      const textWrap = el('span', 'nf-opt-body');
      const strong = el('b', '');
      buildSafeMatchText(strong, item.title, query);
      const subParts = [item.viTitle, item.author, item.source === 'ai' ? 'AI gợi ý' : item.note].filter(Boolean);
      const sub = el('small', '', subParts.join(' · ') || 'Tên gốc');
      textWrap.append(strong, sub);

      const tagLabel = item.source === 'ai'
        ? 'AI'
        : (item.source === 'wiki' ? 'Wiki' : (item.source === 'history' ? 'Gần đây' : (item.source === 'local' ? 'Từ điển' : 'Gợi ý')));
      const tag = el('em', '', tagLabel);
      li.append(badge, textWrap, tag);

      li.addEventListener('pointermove', () => {
        if (activeIndex !== idx) {
          activeIndex = idx;
          updateGhostAndMark();
        }
      });
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        chooseSuggestion(idx);
      });
      suggestList.append(li);
    });

    updateGhostAndMark();
  }

  function chooseSuggestion(idx) {
    const item = shownItems[idx];
    if (!item) return;
    selectedItem = item;
    titleInput.value = item.title;
    if (langBadgeEl) langBadgeEl.textContent = LANG_CODE[item.lang] || detectScriptLang(item.title).toUpperCase();
    root.classList.add('is-set');
    if (langSelect && langSelect.value === 'auto' && ['zh', 'ja', 'en'].includes(item.lang)) {
      langSelect.value = item.lang;
    }
    saveHistoryItem(item);
    setListboxOpen(false);
    setStatus(`Đã chọn tên gốc: ${item.title}${item.viTitle ? ` (${item.viTitle})` : ''}. Bấm “Tìm nguồn tải”.`);
  }

  function renderExternalLinks(links = []) {
    if (!externalLinksEl) return;
    externalLinksEl.replaceChildren();
    if (!links.length) {
      externalLinksEl.hidden = true;
      return;
    }
    externalLinksEl.hidden = false;
    externalLinksEl.append(el('span', 'nf-ext-label', 'Mở tìm trên trình duyệt:'));
    for (const link of links) {
      externalLinksEl.append(createExternalAnchor(link.label, link.url, 'nf-ext-chip'));
    }
  }

  function renderBlocked(boxMessage, openUrl) {
    if (!blockedBoxEl) return;
    blockedBoxEl.hidden = false;
    if (blockedMsgEl) blockedMsgEl.textContent = boxMessage || 'Trang nguồn đang chặn truy cập tự động. Hãy mở bằng trình duyệt.';
    if (blockedOpenEl) {
      blockedOpenEl.hidden = !openUrl;
      if (openUrl) blockedOpenEl.href = openUrl;
    }
  }

  function hideBlocked() {
    if (blockedBoxEl) blockedBoxEl.hidden = true;
  }

  function renderDirectResult(res) {
    if (!directResultEl) return;
    directResultEl.hidden = false;
    directResultEl.replaceChildren();

    if (res.blocked) {
      const card = el('div', 'nf-direct-card is-blocked');
      card.append(el('strong', '', 'Nguồn đang chặn truy cập tự động'));
      card.append(el('p', 'nf-direct-note', res.blockedMessage || 'Hãy mở liên kết trong trình duyệt để tải tệp về máy rồi nạp vào Xưởng Sách.'));
      const actions = el('div', 'nf-card-actions');
      actions.append(createExternalAnchor('Mở trong trình duyệt', res.url, 'btn-mini btn-mini--active'));
      const studioBtn = el('button', 'btn-mini', 'Mở Xưởng Sách');
      studioBtn.type = 'button';
      studioBtn.addEventListener('click', () => onOpenStudio?.());
      actions.append(studioBtn);
      card.append(actions);
      directResultEl.append(card);
      return;
    }

    if (res.isDirectFile) {
      const label = KIND_LABELS[res.kind] || 'Tệp';
      const card = el('div', 'nf-direct-card is-ready');
      const head = el('div', 'nf-card-head');
      head.append(el('span', 'nf-kind-badge is-direct', label));
      head.append(el('strong', 'nf-card-title', res.fileName || res.url));
      card.append(head);
      card.append(el('p', 'nf-direct-note', `URL hợp lệ (${res.host}). Bấm tải để tự giải nén (nếu là .zip), nhận bảng mã GB18030/UTF-8 và đóng gói EPUB 3 vào Thư viện.`));

      // Lucian #004 Progress download button (adapted to Warm Folio)
      const u004 = el('div', 'ux u004 nf-u004');
      u004.dataset.state = 'idle';
      const dlBtn = el('button', 'u004-btn');
      dlBtn.type = 'button';
      dlBtn.setAttribute('aria-label', `Tải và đóng gói ${res.fileName || 'sách'} vào Thư viện`);

      const track = el('span', 'u004-track');
      track.setAttribute('aria-hidden', 'true');
      const bar = el('span', 'u004-bar');
      track.append(bar);

      const idleSpan = el('span', 'u004-idle');
      idleSpan.setAttribute('aria-hidden', 'true');
      const arwSpan = el('span', 'u004-arw');
      const arwSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      arwSvg.setAttribute('viewBox', '0 0 24 24');
      const arwGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      arwGroup.setAttribute('class', 'u004-a');
      const arwPath1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      arwPath1.setAttribute('d', 'M12 4.5v11M7 11l5 5 5-5');
      arwGroup.append(arwPath1);
      const arwPath2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      arwPath2.setAttribute('d', 'M5 19.5h14');
      arwSvg.append(arwGroup, arwPath2);
      arwSpan.append(arwSvg);
      idleSpan.append(arwSpan, el('b', '', 'Tải & Thêm Thư viện'), el('small', '', label));

      const runSpan = el('span', 'u004-run');
      runSpan.setAttribute('aria-hidden', 'true');
      const pctEl = el('b', 'u004-pct', '0%');
      const stageEl = el('small', 'u004-eta', 'Đang tải…');
      runSpan.append(pctEl, stageEl);

      const okSpan = el('span', 'u004-ok');
      okSpan.setAttribute('aria-hidden', 'true');
      const okIconWrap = el('i', '');
      const okSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      okSvg.setAttribute('viewBox', '0 0 16 16');
      const okPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      okPath.setAttribute('d', 'M3.5 8.4l3 3 6-6.4');
      okSvg.append(okPath);
      okIconWrap.append(okSvg);
      okSpan.append(okIconWrap, el('span', '', 'Đã thêm vào Thư viện'));

      const liveEl = el('span', 'u004-live');
      liveEl.setAttribute('aria-live', 'polite');

      dlBtn.append(track, idleSpan, runSpan, okSpan);
      u004.append(dlBtn, liveEl);
      card.append(u004);

      const postActions = el('div', 'nf-card-actions');
      const sendStudioBtn = el('button', 'btn-mini', 'Tải & Mở trong Xưởng Sách');
      sendStudioBtn.type = 'button';
      const extOpen = createExternalAnchor('Mở trình duyệt', res.url, 'btn-mini');
      postActions.append(sendStudioBtn, extOpen);
      card.append(postActions);

      const STAGE_TEXT = {
        download: 'Đang tải tệp…',
        extract: 'Đang giải nén…',
        parse: 'Đang tách chương…',
        pack: 'Đang đóng gói EPUB 3…',
        done: 'Hoàn tất'
      };
      let dlAbort = null;
      const setProgress = (fraction, stage) => {
        const p = Math.max(0, Math.min(1, Number(fraction) || 0));
        dlBtn.style.setProperty('--p', p.toFixed(4));
        pctEl.textContent = `${Math.round(p * 100)}%`;
        stageEl.textContent = STAGE_TEXT[stage] || 'Đang xử lý…';
      };

      const startDownload = async (mode = 'library') => {
        if (dlAbort) {
          dlAbort.abort();
          return;
        }
        const abortCtrl = new AbortController();
        dlAbort = abortCtrl;
        u004.dataset.state = 'run';
        sendStudioBtn.disabled = true;
        setProgress(0.05, 'download');
        liveEl.textContent = 'Bắt đầu tải sách';

        const preferredTitle = selectedItem?.viTitle || selectedItem?.title || normalizeFinderQuery(titleInput.value);
        const preferredAuthor = selectedItem?.author || '';
        const preferredLang = langSelect?.value || 'auto';

        try {
          const bundle = await downloadAndPrepareNovel(res.url, {
            preferredTitle,
            preferredAuthor,
            preferredLang,
            signal: abortCtrl.signal,
            onProgress: (p) => setProgress(p.fraction, p.stage)
          });

          if (!bundle.ok) {
            u004.dataset.state = 'idle';
            setProgress(0, 'download');
            setStatus(bundle.blockedMessage || bundle.message || 'Không tải được tệp nguồn.', { isError: true });
            return;
          }

          if (mode === 'studio') {
            if (bundle.mode === 'txt-files' && typeof onSendToStudio === 'function') {
              u004.dataset.state = 'idle';
              setProgress(0, 'download');
              onSendToStudio({
                files: bundle.files,
                title: bundle.title,
                author: bundle.author,
                lang: bundle.lang
              });
              setStatus(`Đã nạp ${bundle.files.length} tệp vào Xưởng Sách.`);
              return;
            }
            if (bundle.mode === 'epub') {
              onToast?.('Đây là tệp EPUB sẵn — đang lưu thẳng vào Thư viện.');
            }
          }

          const saved = await saveNovelBundleToLibrary(bundle, {
            onProgress: (p) => setProgress(p.fraction, p.stage)
          });
          onLibraryChanged?.();
          u004.dataset.state = 'fold';
          liveEl.textContent = 'Đã thêm vào Thư viện';
          setTimeout(() => {
            if (u004.isConnected) u004.dataset.state = 'done';
          }, 420);

          postActions.replaceChildren();
          if (typeof onOpenBook === 'function') {
            const readNowBtn = el('button', 'btn-mini btn-mini--active', 'Đọc ngay');
            readNowBtn.type = 'button';
            readNowBtn.addEventListener('click', () => onOpenBook(saved.meta, saved.blob));
            postActions.append(readNowBtn);
          }
          if (bundle.mode === 'txt-files' && typeof onSendToStudio === 'function') {
            const editBtn = el('button', 'btn-mini', 'Mở trong Xưởng Sách');
            editBtn.type = 'button';
            editBtn.addEventListener('click', () => onSendToStudio({
              files: bundle.files,
              title: bundle.title,
              author: bundle.author,
              lang: bundle.lang
            }));
            postActions.append(editBtn);
          }
          postActions.append(createExternalAnchor('Mở trình duyệt', res.url, 'btn-mini'));
          setStatus(`Đã thêm “${saved.meta.title}” vào Thư viện.`);
        } catch (err) {
          u004.dataset.state = 'idle';
          setProgress(0, 'download');
          if (err?.name === 'AbortError') {
            liveEl.textContent = 'Đã hủy tải';
            setStatus('Đã hủy tải tệp.');
          } else {
            const msg = err?.message || 'Tải hoặc đóng gói sách thất bại.';
            setStatus(msg, { isError: true });
            onToast?.(msg, 4200);
          }
        } finally {
          dlAbort = null;
          sendStudioBtn.disabled = false;
        }
      };

      dlBtn.addEventListener('click', () => {
        if (u004.dataset.state === 'done' || u004.dataset.state === 'fold') {
          u004.dataset.state = 'idle';
          setProgress(0, 'download');
          return;
        }
        void startDownload('library');
      });
      sendStudioBtn.addEventListener('click', () => {
        void startDownload('studio');
      });

      directResultEl.append(card);
      return;
    }

    const links = Array.isArray(res.links) ? res.links : [];
    const card = el('div', 'nf-direct-card');
    card.append(el('strong', '', links.length ? `Tìm thấy ${links.length} liên kết tệp trên trang` : 'Chưa thấy liên kết .txt / .zip / .epub trực tiếp'));
    if (!links.length) {
      card.append(el('p', 'nf-direct-note', 'Trang có thể dùng nút tải động hoặc yêu cầu đăng nhập. Bạn có thể mở trên trình duyệt để tải tệp về rồi đóng gói trong Xưởng Sách.'));
      const actions = el('div', 'nf-card-actions');
      actions.append(createExternalAnchor('Mở trong trình duyệt', res.url, 'btn-mini'));
      card.append(actions);
      directResultEl.append(card);
      return;
    }
    const list = el('ul', 'nf-link-list');
    for (const item of links) {
      const li = el('li', 'nf-link-item');
      li.append(el('span', 'nf-kind-badge is-direct', KIND_LABELS[item.kind] || 'Tệp'));
      const textWrap = el('span', 'nf-link-text');
      textWrap.append(el('strong', '', item.fileName || item.label), el('small', '', item.host));
      const pickBtn = el('button', 'btn-mini', 'Chọn link này');
      pickBtn.type = 'button';
      pickBtn.addEventListener('click', () => {
        if (directUrlInput) directUrlInput.value = item.url;
        void runInspectUrl(item.url);
      });
      li.append(textWrap, pickBtn, createExternalAnchor('Mở', item.url, 'btn-mini'));
      list.append(li);
    }
    card.append(list);
    directResultEl.append(card);
  }

  function renderResults(results = []) {
    if (!resultsEl) return;
    resultsEl.replaceChildren();
    if (!results.length) {
      resultsEl.append(el('p', 'nf-empty-note', 'Không trích được kết quả phù hợp. Hãy thử đổi tên gốc hoặc bấm mở trực tiếp trên Google / DuckDuckGo / Baidu ở trên.'));
      return;
    }
    for (const item of results) {
      const card = el('article', 'nf-result-card');
      const head = el('div', 'nf-card-head');
      const badge = el('span', `nf-kind-badge${item.isDirectFile ? ' is-direct' : ''}`, KIND_LABELS[item.kind] || 'Trang web');
      head.append(badge, el('h4', 'nf-card-title', item.title || item.host));
      card.append(head);
      card.append(el('p', 'nf-card-host', item.fileName ? `${item.host} · ${item.fileName}` : item.host));
      if (item.snippet) card.append(el('p', 'nf-card-snippet', item.snippet));
      const actions = el('div', 'nf-card-actions');
      const pickBtn = el('button', 'btn-mini btn-mini--active', item.isDirectFile ? 'Chọn URL này' : 'Dò link tải');
      pickBtn.type = 'button';
      pickBtn.addEventListener('click', () => {
        if (directUrlInput) {
          directUrlInput.value = item.url;
          directUrlInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        void runInspectUrl(item.url);
      });
      actions.append(pickBtn, createExternalAnchor('Mở trình duyệt', item.url, 'btn-mini'));
      card.append(actions);
      resultsEl.append(card);
    }
  }

  async function runAiSuggest() {
    if (aiBusy) return;
    const query = normalizeFinderQuery(titleInput.value);
    if (!query) {
      setStatus('Hãy nhập tên truyện tiếng Việt hoặc tên gốc trước khi tìm tên gốc.', { isError: true });
      titleInput.focus();
      return;
    }
    aiBusy = true;
    if (aiBtn) {
      aiBtn.disabled = true;
      aiBtn.textContent = 'Đang tìm…';
    }
    const langHint = langSelect?.value || 'auto';
    const aiReady = hasConfiguredAi();
    setStatus('Đang tra tên gốc (Từ điển cục bộ · Wikipedia / Wikidata)…');
    try {
      const merged = [];
      const seen = new Set();
      const sources = [];
      const pushUnique = (item, src) => {
        if (!item?.title) return;
        const key = `${item.lang || ''}:${item.title.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        merged.push({ ...item, source: item.source || src });
      };

      const localHit = findLocalTitleMatch(query, { langHint, history: loadHistory() });
      if (localHit) {
        pushUnique(localHit, 'local');
        sources.push('Từ điển');
      }

      const wikiRes = await lookupOriginalTitlesFree(query, { langHint });
      if (wikiRes?.items?.length) {
        wikiRes.items.forEach((it) => pushUnique(it, 'wiki'));
        sources.push('Wikipedia');
      }

      if (aiReady) {
        try {
          const aiRes = await suggestOriginalTitles(query, { langHint });
          if (aiRes?.items?.length) {
            aiRes.items.forEach((it) => pushUnique(it, 'ai'));
            sources.push(aiRes.model ? `AI (${aiRes.model})` : 'AI');
          }
        } catch (aiErr) {
          if (!merged.length) throw aiErr;
        }
      }

      if (!merged.length) {
        const msg = aiReady
          ? 'Không tìm thấy tên gốc trên Wikipedia hoặc AI. Bạn có thể tự nhập tên gốc rồi bấm Tìm nguồn tải.'
          : 'Không tìm thấy tên gốc miễn phí trên Wikipedia/Wikidata. Nhập API key để dùng thêm AI hoặc tự dán tên chữ gốc.';
        setStatus(msg, {
          isError: !aiReady,
          actionLabel: aiReady ? '' : 'Mở Cài đặt',
          onAction: aiReady ? null : () => onOpenSettings?.()
        });
        return;
      }

      aiSuggestions = merged;
      aiSuggestionsQuery = foldDiacritics(query);
      renderSuggestions({ forceOpen: true });
      setStatus(`Đã tìm thấy ${merged.length} tên gốc (${sources.join(' + ')}). Chọn 1 dòng bên dưới.`);
    } catch (err) {
      const msg = err?.message || 'Không thể tra cứu tên gốc.';
      const needsKey = /API key|Cài đặt|chưa nhập|chọn nguồn AI/i.test(msg);
      setStatus(msg, {
        isError: true,
        actionLabel: needsKey ? 'Mở Cài đặt' : '',
        onAction: needsKey ? () => onOpenSettings?.() : null
      });
    } finally {
      aiBusy = false;
      if (aiBtn) {
        aiBtn.disabled = false;
        aiBtn.textContent = 'Tìm tên gốc (Wiki / AI)';
      }
    }
  }

  async function runSearch() {
    if (searchBusy) return;
    const title = normalizeFinderQuery(titleInput.value);
    if (!title) {
      setStatus('Hãy nhập hoặc chọn tên truyện trước khi tìm nguồn tải.', { isError: true });
      titleInput.focus();
      return;
    }
    setListboxOpen(false);
    hideBlocked();

    const langHint = langSelect?.value || 'auto';
    const format = formatSelect?.value || 'txt';
    const aiReady = hasConfiguredAi();

    searchBusy = true;
    if (searchBtn) {
      searchBtn.disabled = true;
      searchBtn.textContent = 'Đang tìm…';
    }
    if (resultsEl) resultsEl.setAttribute('aria-busy', 'true');

    try {
      let searchTitle = title;
      let searchLang = langHint;
      let conversionNote = '';
      let unresolvedViNote = false;

      if (selectedItem?.title === title) {
        searchLang = langHint !== 'auto' ? langHint : (selectedItem.lang || detectScriptLang(title));
      } else {
        setStatus(`Đang quy đổi tên gốc cho “${title}”…`);
        const resolved = await resolveOriginalTitleForSearch(title, {
          langHint,
          history: loadHistory(),
          hasAiKey: aiReady
        });
        if (resolved.converted && resolved.resolvedTitle) {
          searchTitle = resolved.resolvedTitle;
          searchLang = resolved.lang;
          const srcLabel = resolved.source === 'local' ? 'Từ điển' : (resolved.source === 'wiki' ? 'Wikipedia' : 'AI');
          conversionNote = `Đã tự quy đổi “${title}” → “${searchTitle}” (${srcLabel}) · `;
          if (resolved.candidates?.length) {
            aiSuggestions = resolved.candidates;
            aiSuggestionsQuery = foldDiacritics(title);
          }
          selectedItem = {
            ...(resolved.matched || { title: searchTitle, lang: searchLang }),
            viTitle: resolved.matched?.viTitle || title
          };
          if (langBadgeEl) langBadgeEl.textContent = LANG_CODE[searchLang] || detectScriptLang(searchTitle).toUpperCase();
          saveHistoryItem(selectedItem);
        } else {
          saveHistoryItem({ title, lang: langHint === 'auto' ? detectScriptLang(title) : langHint });
          if (detectScriptLang(title) === 'vi' && ['zh', 'ja', 'ko'].includes(langHint)) {
            unresolvedViNote = true;
          }
        }
      }

      setStatus(`${conversionNote}Đang tìm nguồn tải cho “${searchTitle}”…`);
      const res = await searchDownloadSources(searchTitle, {
        lang: searchLang,
        format
      });
      renderExternalLinks(res.externalLinks);
      if (res.blocked) {
        resultsEl?.replaceChildren();
        renderBlocked(res.blockedMessage, res.externalLinks?.[0]?.url || res.searchUrl);
        setStatus(`${conversionNote}Máy tìm kiếm đang giới hạn tự động. Dùng liên kết trình duyệt bên dưới hoặc dán URL trực tiếp.`, { isError: true });
        return;
      }
      renderResults(res.results);
      if (unresolvedViNote) {
        setStatus(
          `Chưa tìm thấy tên gốc (${langHint.toUpperCase()}) cho “${title}” nên kết quả có thể vẫn là web Việt. Tìm thấy ${res.results.length} kết quả.`,
          {
            isError: false,
            actionLabel: aiReady ? '' : 'Mở Cài đặt',
            onAction: aiReady ? null : () => onOpenSettings?.()
          }
        );
      } else {
        setStatus(`${conversionNote}Tìm thấy ${res.results.length} kết quả cho “${res.query}”.`);
      }
    } catch (err) {
      const msg = err?.message || 'Không thể kết nối tầng tìm kiếm.';
      setStatus(msg, { isError: true });
      onToast?.(msg, 3800);
    } finally {
      searchBusy = false;
      if (searchBtn) {
        searchBtn.disabled = false;
        searchBtn.textContent = 'Tìm nguồn tải';
      }
      if (resultsEl) resultsEl.setAttribute('aria-busy', 'false');
    }
  }

  async function runInspectUrl(overrideUrl) {
    if (inspectBusy) return;
    const targetUrl = String(overrideUrl ?? directUrlInput?.value ?? '').trim();
    if (!targetUrl) {
      setStatus('Hãy dán URL nguồn truyện (https://...).', { isError: true });
      directUrlInput?.focus();
      return;
    }
    inspectBusy = true;
    if (inspectUrlBtn) {
      inspectUrlBtn.disabled = true;
      inspectUrlBtn.textContent = 'Đang kiểm tra…';
    }
    try {
      const res = await inspectDirectSourceUrl(targetUrl);
      renderDirectResult(res);
      if (res.blocked) {
        setStatus('Trang nguồn chặn truy cập tự động. Hãy mở trong trình duyệt.', { isError: true });
      } else if (res.isDirectFile) {
        setStatus(`URL tệp hợp lệ: ${res.fileName || res.url}`);
      } else {
        setStatus(`Đã quét trang nguồn: ${res.links.length} liên kết tệp.`);
      }
    } catch (err) {
      const msg = err?.message || 'Không thể kiểm tra URL.';
      setStatus(msg, { isError: true });
      onToast?.(msg, 3600);
    } finally {
      inspectBusy = false;
      if (inspectUrlBtn) {
        inspectUrlBtn.disabled = false;
        inspectUrlBtn.textContent = 'Kiểm tra URL';
      }
    }
  }

  // Event bindings (strictly no network requests on input)
  titleInput.addEventListener('focus', () => renderSuggestions({ forceOpen: true }));
  titleInput.addEventListener('input', () => {
    root.classList.remove('is-set');
    selectedItem = null;
    if (aiSuggestionsQuery && foldDiacritics(titleInput.value) !== aiSuggestionsQuery) {
      aiSuggestions = [];
      aiSuggestionsQuery = '';
    }
    renderSuggestions({ forceOpen: true });
  });
  titleInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' && shownItems.length) {
      e.preventDefault();
      if (!listboxOpen) setListboxOpen(true);
      activeIndex = (activeIndex + 1) % shownItems.length;
      updateGhostAndMark();
    } else if (e.key === 'ArrowUp' && shownItems.length) {
      e.preventDefault();
      if (!listboxOpen) setListboxOpen(true);
      activeIndex = (activeIndex - 1 + shownItems.length) % shownItems.length;
      updateGhostAndMark();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (listboxOpen && shownItems[activeIndex] && titleInput.value.trim() !== shownItems[activeIndex].title) {
        chooseSuggestion(activeIndex);
      } else {
        void runSearch();
      }
    } else if (e.key === 'Tab' && listboxOpen && ghostEl?.textContent && !e.shiftKey) {
      e.preventDefault();
      chooseSuggestion(activeIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setListboxOpen(false);
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (listboxOpen && !root.contains(e.target)) {
      setListboxOpen(false);
    }
  });

  aiBtn?.addEventListener('click', () => { void runAiSuggest(); });
  searchBtn?.addEventListener('click', () => { void runSearch(); });
  inspectUrlBtn?.addEventListener('click', () => { void runInspectUrl(); });
  directUrlInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runInspectUrl();
    }
  });

  renderSuggestions({ forceOpen: false });

  return {
    handleBack: () => {
      if (listboxOpen) {
        setListboxOpen(false);
        return true;
      }
      return false;
    }
  };
}
