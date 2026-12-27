/* Tiểu Thư Viện — Book Studio UI Controller (Phase 18 · Step 18.3)
 * Safe DOM creation only (`createElement` + `textContent`, never `innerHTML` with user data).
 * Copies Android WebView File inputs to memory before resetting `input.value`.
 */

import {
  CUSTOM_SPLIT_PRESETS,
  parseTxtFilesToChapters,
  applyChapterEdits,
  packageChaptersToEpub,
  savePackagedEpubToLibrary
} from './book-studio.js';
import {
  BATCH_SUPPORTED_FORMATS,
  createBatchTranslateEngine,
  openBookChapterSource,
  formatDurationShort
} from './batch-translate.js';
import {
  buildBilingualEpub,
  buildChapterTitleIndex,
  triggerEpubDownload
} from './epub-export.js';
import { extractNovelEntriesFromZip } from './novel-finder.js';
import { blobToCoverDataUrl } from './covers.js';
import {
  listBooks,
  getBook,
  getBookFile,
  getSeries,
  getTranslationsByBook
} from './db.js';
import {
  getTranslatePrefs,
  resolveEffectiveTranslatePrefs,
  PROVIDERS
} from './translate.js';

const TOC_PAGE_SIZE = 50;
const INITIAL_TOC_LIMIT = 60;
const MAX_UI_LOGS = 20;

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

export function createBookStudioController({
  onOpenBook,
  onLibraryChanged,
  onToast,
  onOpenSettings
} = {}) {
  const byId = (id) => document.getElementById(id);

  // Book Studio container
  const panelStudio = byId('studio-panel') || byId('explore-panel-studio');

  // Book Studio inner tool tabs
  const modePackBtn = byId('btn-bs-mode-pack');
  const modeBatchBtn = byId('btn-bs-mode-batch');
  const panelPack = byId('bs-panel-pack');
  const panelBatch = byId('bs-panel-batch');

  // If template does not have Book Studio markup, degrade gracefully
  if (!panelStudio || !panelPack || !panelBatch) {
    return {
      refreshBooks: async () => {},
      handleBack: () => false
    };
  }

  /* ---- Tool mode switching ---- */
  function setToolMode(mode) {
    const isPack = mode !== 'batch';
    modePackBtn?.classList.toggle('is-active', isPack);
    modePackBtn?.setAttribute('aria-selected', String(isPack));
    modeBatchBtn?.classList.toggle('is-active', !isPack);
    modeBatchBtn?.setAttribute('aria-selected', String(!isPack));
    panelPack.hidden = !isPack;
    panelBatch.hidden = isPack;
    if (!isPack) void refreshBooks();
  }

  modePackBtn?.addEventListener('click', () => setToolMode('pack'));
  modeBatchBtn?.addEventListener('click', () => setToolMode('batch'));

  /* =====================================================================
   * Tool 1: TXT/MD -> EPUB 3 Packager
   * ===================================================================== */
  const txtInput = byId('bs-txt-files');
  const dropZoneEl = byId('bs-drop-zone');
  const dropZoneBtn = byId('bs-u032-zone');
  const clearFilesBtn = byId('btn-bs-clear-files');
  const agentStepsEl = byId('bs-u454-steps');
  const agentFillEl = byId('bs-u454-fill');
  const fileListEl = byId('bs-file-list');
  const titleInput = byId('bs-book-title');
  const authorInput = byId('bs-book-author');
  const langSelect = byId('bs-book-lang');
  const splitModeSelect = byId('bs-split-mode');
  const customRegexWrap = byId('bs-custom-regex-wrap');
  const customRegexInput = byId('bs-custom-regex');
  const regexPresetsEl = byId('bs-regex-presets');
  const chunkSizeWrap = byId('bs-chunk-size-wrap');
  const chunkSizeInput = byId('bs-chunk-size');
  const coverInput = byId('bs-cover-input');
  const coverPreview = byId('bs-cover-preview');
  const coverClearBtn = byId('btn-bs-cover-clear');
  const previewBtn = byId('btn-bs-preview');
  const saveLibBtn = byId('btn-bs-save-library');
  const downloadEpubBtn = byId('btn-bs-download-epub');
  const packStatusEl = byId('bs-pack-status');
  const previewBox = byId('bs-preview-box');
  const previewStatsEl = byId('bs-preview-stats');
  const tocListEl = byId('bs-toc-list');
  const tocMoreBtn = byId('btn-bs-toc-more');

  let loadedFiles = []; // [{ name, size, bytes, format }]
  let parsedChapters = []; // [{ id, title, blocks, sourceFile, enabled, charCount }]
  let tocVisibleCount = INITIAL_TOC_LIMIT;
  let coverDataUrl = '';
  let packingBusy = false;

  // Populate regex preset chips
  if (regexPresetsEl) {
    const frag = document.createDocumentFragment();
    for (const preset of CUSTOM_SPLIT_PRESETS) {
      const chip = el('button', 'bs-chip', preset.label);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        if (customRegexInput) customRegexInput.value = preset.pattern;
      });
      frag.append(chip);
    }
    regexPresetsEl.replaceChildren(frag);
  }

  function syncSplitExtraRows() {
    const mode = splitModeSelect?.value || 'auto';
    if (customRegexWrap) customRegexWrap.hidden = mode !== 'custom';
    if (chunkSizeWrap) chunkSizeWrap.hidden = mode !== 'chunk';
  }
  splitModeSelect?.addEventListener('change', syncSplitExtraRows);
  syncSplitExtraRows();

  function setPackStatus(message, { isError = false, openMeta = null } = {}) {
    if (!packStatusEl) return;
    packStatusEl.replaceChildren();
    if (!message) {
      packStatusEl.hidden = true;
      return;
    }
    packStatusEl.hidden = false;
    packStatusEl.classList.toggle('is-error', isError);
    packStatusEl.append(el('span', 'bs-status-msg', message));
    if (openMeta) {
      const openBtn = el('button', 'btn-mini btn-mini--active', 'Mở đọc ngay');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => void onOpenBook?.(openMeta, null));
      packStatusEl.append(openBtn);
    }
  }

  function syncPackButtons() {
    const hasFiles = loadedFiles.length > 0;
    const hasEnabled = parsedChapters.some((ch) => ch.enabled !== false);
    if (clearFilesBtn) clearFilesBtn.hidden = !hasFiles;
    if (saveLibBtn) saveLibBtn.disabled = packingBusy || !hasEnabled;
    if (downloadEpubBtn) downloadEpubBtn.disabled = packingBusy || !hasEnabled;
    if (previewBtn) previewBtn.disabled = packingBusy || !hasFiles;
  }

  function renderFileList() {
    if (!fileListEl) return;
    const frag = document.createDocumentFragment();
    loadedFiles.forEach((f, idx) => {
      const li = el('li', 'bs-file-item');
      const info = el('div', 'bs-file-info');
      info.append(el('span', 'bs-file-name', `${idx + 1}. ${f.name}`));
      info.append(el('span', 'bs-file-size', formatBytes(f.size)));

      const acts = el('div', 'bs-file-acts');
      const up = el('button', 'bs-icon-btn', '↑');
      up.type = 'button';
      up.disabled = idx === 0;
      up.setAttribute('aria-label', `Chuyển ${f.name} lên`);
      up.addEventListener('click', () => {
        const tmp = loadedFiles[idx - 1];
        loadedFiles[idx - 1] = loadedFiles[idx];
        loadedFiles[idx] = tmp;
        renderFileList();
        parsedChapters = [];
        if (previewBox) previewBox.hidden = true;
        syncPackButtons();
      });

      const down = el('button', 'bs-icon-btn', '↓');
      down.type = 'button';
      down.disabled = idx === loadedFiles.length - 1;
      down.setAttribute('aria-label', `Chuyển ${f.name} xuống`);
      down.addEventListener('click', () => {
        const tmp = loadedFiles[idx + 1];
        loadedFiles[idx + 1] = loadedFiles[idx];
        loadedFiles[idx] = tmp;
        renderFileList();
        parsedChapters = [];
        if (previewBox) previewBox.hidden = true;
        syncPackButtons();
      });

      const del = el('button', 'bs-icon-btn bs-icon-btn--danger', '×');
      del.type = 'button';
      del.setAttribute('aria-label', `Bỏ tệp ${f.name}`);
      del.addEventListener('click', () => {
        loadedFiles.splice(idx, 1);
        renderFileList();
        parsedChapters = [];
        if (previewBox) previewBox.hidden = true;
        syncPackButtons();
      });

      acts.append(up, down, del);
      li.append(info, acts);
      frag.append(li);
    });
    fileListEl.replaceChildren(frag);
  }

  function renderTocPreview() {
    if (!previewBox || !tocListEl) return;
    if (!parsedChapters.length) {
      previewBox.hidden = true;
      return;
    }
    previewBox.hidden = false;
    const enabledCount = parsedChapters.filter((ch) => ch.enabled !== false).length;
    if (previewStatsEl) {
      previewStatsEl.textContent = `Đã tách ${parsedChapters.length} chương (đang chọn ${enabledCount} chương). Có thể sửa trực tiếp tiêu đề mục lục.`;
    }

    const slice = parsedChapters.slice(0, tocVisibleCount);
    const frag = document.createDocumentFragment();
    slice.forEach((ch, idx) => {
      const li = el('li', 'bs-toc-item');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = ch.enabled !== false;
      chk.setAttribute('aria-label', `Đưa chương ${idx + 1} vào EPUB`);
      chk.addEventListener('change', () => {
        ch.enabled = chk.checked;
        if (previewStatsEl) {
          const en = parsedChapters.filter((c) => c.enabled !== false).length;
          previewStatsEl.textContent = `Đã tách ${parsedChapters.length} chương (đang chọn ${en} chương). Có thể sửa trực tiếp tiêu đề mục lục.`;
        }
        syncPackButtons();
      });

      const num = el('span', 'bs-toc-num', String(idx + 1));
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'modal-field bs-toc-input';
      inp.value = ch.title;
      inp.maxLength = 160;
      inp.setAttribute('aria-label', `Tiêu đề chương ${idx + 1}`);
      inp.addEventListener('input', () => {
        ch.title = inp.value;
      });

      const meta = el('span', 'bs-toc-meta', `${ch.blocks.length} đoạn`);
      li.append(chk, num, inp, meta);
      frag.append(li);
    });
    tocListEl.replaceChildren(frag);

    if (tocMoreBtn) {
      const rem = parsedChapters.length - slice.length;
      tocMoreBtn.hidden = rem <= 0;
      if (rem > 0) tocMoreBtn.textContent = `Xem thêm ${Math.min(TOC_PAGE_SIZE, rem)} chương (còn ${rem})`;
    }
  }

  tocMoreBtn?.addEventListener('click', () => {
    tocVisibleCount += TOC_PAGE_SIZE;
    renderTocPreview();
  });

  function runPreviewParse() {
    if (!loadedFiles.length) {
      setPackStatus('Hãy chọn ít nhất 1 tệp .txt hoặc .md trước.', { isError: true });
      return false;
    }
    try {
      const res = parseTxtFilesToChapters(loadedFiles, {
        splitMode: splitModeSelect?.value || 'auto',
        customRegex: customRegexInput?.value || '',
        chunkSize: Number(chunkSizeInput?.value) || 30000
      });
      parsedChapters = res.chapters;
      tocVisibleCount = INITIAL_TOC_LIMIT;
      renderTocPreview();
      syncPackButtons();
      setPackStatus(`Đã phân tích ${res.stats.files} tệp → ${res.stats.chapters} chương (${res.stats.paragraphs} đoạn).`);
      return true;
    } catch (err) {
      setPackStatus(err?.message || 'Không tách được chương từ tệp nguồn.', { isError: true });
      return false;
    }
  }

  async function ingestLocalFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setPackStatus('Đang đọc tệp vào bộ nhớ…');
    let added = 0;
    let zipInfoCount = 0;
    for (const f of files) {
      const name = String(f.name || 'tep.txt');
      try {
        const buf = await f.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (/\.zip$/i.test(name)) {
          const extracted = await extractNovelEntriesFromZip(bytes);
          if (extracted.kind === 'epub') {
            onToast?.(`“${name}” là tệp EPUB sẵn — hãy thêm trực tiếp ở tab Thư viện.`, 4200);
            continue;
          }
          for (const entry of extracted.files) {
            loadedFiles.push(entry);
            added++;
            zipInfoCount++;
          }
        } else {
          loadedFiles.push({
            name,
            size: bytes.byteLength,
            bytes,
            format: /\.md$/i.test(name) ? 'md' : 'txt'
          });
          added++;
        }
      } catch (err) {
        onToast?.(err?.message || `Không đọc được tệp ${name}`, 4200);
      }
    }
    if (added > 0 && titleInput && !titleInput.value.trim()) {
      const firstStem = loadedFiles[0].name.replace(/\.(txt|md|zip)$/i, '').replace(/[_]+/g, ' ').trim();
      titleInput.value = firstStem;
    }
    renderFileList();
    if (added > 0) {
      const ok = runPreviewParse();
      if (ok && zipInfoCount > 0) {
        onToast?.(`Đã giải nén an toàn ${zipInfoCount} tệp từ gói ZIP.`);
      }
    } else {
      syncPackButtons();
    }
  }

  txtInput?.addEventListener('change', async () => {
    // Copy FileList before clearing input.value (Android WebView SAF safety)
    const files = Array.from(txtInput.files || []);
    txtInput.value = '';
    await ingestLocalFiles(files);
  });

  dropZoneBtn?.addEventListener('click', () => {
    txtInput?.click();
  });

  if (dropZoneEl) {
    let dragDepth = 0;
    const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    dropZoneEl.addEventListener('dragenter', (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth += 1;
      dropZoneEl.classList.add('is-over');
    });
    dropZoneEl.addEventListener('dragover', (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      dropZoneEl.classList.add('is-over');
    });
    dropZoneEl.addEventListener('dragleave', (e) => {
      if (!isFileDrag(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropZoneEl.classList.remove('is-over');
    });
    dropZoneEl.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      dropZoneEl.classList.remove('is-over');
      if (e.dataTransfer?.files?.length) {
        void ingestLocalFiles(e.dataTransfer.files);
      }
    });
  }

  clearFilesBtn?.addEventListener('click', () => {
    loadedFiles = [];
    parsedChapters = [];
    renderFileList();
    renderTocPreview();
    setPackStatus('');
    syncPackButtons();
  });

  coverInput?.addEventListener('change', async () => {
    const file = coverInput.files?.[0] || null;
    coverInput.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const blob = new Blob([buf], { type: file.type || 'image/jpeg' });
      const dataUrl = await blobToCoverDataUrl(blob);
      if (!dataUrl) throw new Error('Không nén được ảnh bìa');
      coverDataUrl = dataUrl;
      if (coverPreview) {
        coverPreview.src = dataUrl;
        coverPreview.hidden = false;
      }
      if (coverClearBtn) coverClearBtn.hidden = false;
    } catch (err) {
      onToast?.(err?.message || 'Không đọc được ảnh bìa đã chọn');
    }
  });

  coverClearBtn?.addEventListener('click', () => {
    coverDataUrl = '';
    if (coverPreview) {
      coverPreview.removeAttribute('src');
      coverPreview.hidden = true;
    }
    if (coverClearBtn) coverClearBtn.hidden = true;
  });

  previewBtn?.addEventListener('click', () => runPreviewParse());

  async function buildPackagedEpub() {
    if (!parsedChapters.length && !runPreviewParse()) return null;
    const bookTitle = (titleInput?.value || '').trim() || loadedFiles[0]?.name?.replace(/\.(txt|md)$/i, '') || 'Sách mới';
    const edited = applyChapterEdits(parsedChapters);
    return packageChaptersToEpub({
      title: bookTitle,
      author: (authorInput?.value || '').trim(),
      language: langSelect?.value || 'vi',
      coverDataUrl,
      chapters: edited
    });
  }

  saveLibBtn?.addEventListener('click', async () => {
    if (packingBusy) return;
    packingBusy = true;
    syncPackButtons();
    setPackStatus('Đang đóng gói EPUB 3 và lưu vào Thư viện…');
    try {
      const packaged = await buildPackagedEpub();
      if (!packaged) return;
      const bookTitle = (titleInput?.value || '').trim() || 'Sách mới';
      const { meta } = await savePackagedEpubToLibrary({
        bytes: packaged.bytes,
        title: bookTitle,
        author: (authorInput?.value || '').trim(),
        language: langSelect?.value || 'vi',
        coverDataUrl
      });
      await onLibraryChanged?.();
      await refreshBooks();
      setPackStatus(
        `Đã lưu "${meta.title}" (${packaged.stats.chapters} chương · ${formatBytes(packaged.bytes.length)}) vào Thư viện.`,
        { openMeta: meta }
      );
      onToast?.(`Đã đóng gói & lưu "${meta.title}"`);
    } catch (err) {
      setPackStatus(err?.message || 'Đóng gói EPUB thất bại.', { isError: true });
    } finally {
      packingBusy = false;
      syncPackButtons();
    }
  });

  downloadEpubBtn?.addEventListener('click', async () => {
    if (packingBusy) return;
    packingBusy = true;
    syncPackButtons();
    setPackStatus('Đang tạo tệp EPUB để tải xuống…');
    try {
      const packaged = await buildPackagedEpub();
      if (!packaged) return;
      const bookTitle = (titleInput?.value || '').trim() || 'Sách mới';
      const info = await triggerEpubDownload(packaged.bytes, bookTitle, 'plain');
      if (info?.cancelled) {
        setPackStatus('Đã hủy tải tệp EPUB.');
      } else {
        setPackStatus(`Đã xuất ${info?.fileName || packaged.fileName} (${packaged.stats.chapters} chương).`);
      }
    } catch (err) {
      setPackStatus(err?.message || 'Không xuất được tệp EPUB.', { isError: true });
    } finally {
      packingBusy = false;
      syncPackButtons();
    }
  });

  syncPackButtons();

  /* =====================================================================
   * Tool 2: Persistent Batch Translation Queue & 1-Tap EPUB Export
   * ===================================================================== */
  const resumeBanner = byId('bs-resume-banner');
  const resumeTitleEl = byId('bs-resume-title');
  const resumeMetaEl = byId('bs-resume-meta');
  const bannerResumeBtn = byId('btn-bs-banner-resume');
  const bannerDismissBtn = byId('btn-bs-banner-dismiss');

  const bookSelect = byId('bs-batch-book');
  const refreshBooksBtn = byId('btn-bs-refresh-books');
  const aiInfoEl = byId('bs-batch-ai-info');
  const openSettingsBtn = byId('btn-bs-open-settings');

  const rangeStartInput = byId('bs-range-start');
  const rangeEndInput = byId('bs-range-end');
  const rangeChipBtns = Array.from(document.querySelectorAll('[data-bs-range]'));
  const translateTitlesChk = byId('bs-translate-titles');

  const startBtn = byId('btn-bs-start');
  const pauseBtn = byId('btn-bs-pause');
  const resumeBtn = byId('btn-bs-resume');
  const cancelBtn = byId('btn-bs-cancel');

  const progressBox = byId('bs-progress-box');
  const progressTextEl = byId('bs-progress-text');
  const progressEtaEl = byId('bs-progress-eta');
  const progressTrackEl = byId('bs-progress-track');
  const progressBarEl = byId('bs-progress-bar');
  const progressStatsEl = byId('bs-progress-stats');

  const exportLayoutSelect = byId('bs-export-layout');
  const exportEpubBtn = byId('btn-bs-export-epub');
  const logEl = byId('bs-batch-log');

  const engine = createBatchTranslateEngine();
  let libraryBooks = [];
  let selectedBookTotal = 0;
  let pausedJobForBanner = null;
  let currentUiJob = null;
  let exportBusy = false;

  function appendLogLines(lines = []) {
    if (!logEl) return;
    const trimmed = lines.slice(-MAX_UI_LOGS);
    const frag = document.createDocumentFragment();
    for (const line of trimmed) {
      frag.append(el('div', 'bs-log-line', line));
    }
    logEl.replaceChildren(frag);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function updateAiInfoBanner(book = null) {
    if (!aiInfoEl) return;
    const prefs = getTranslatePrefs();
    const eff = resolveEffectiveTranslatePrefs({ globalPrefs: prefs, bookMeta: book });
    const pInfo = PROVIDERS[eff.provider] || { label: eff.provider, isLLM: false };
    const pLabel = String(pInfo.label || eff.provider).replace(/\s*\(BYOK\)\s*$/i, '');
    const mLabel = pInfo.isLLM && eff.model ? ` · ${eff.model}` : '';
    aiInfoEl.textContent = `AI đang dùng: ${pLabel}${mLabel} → ${String(eff.targetLang || 'vi').toUpperCase()}`;
  }

  function syncBatchButtons() {
    const running = engine.isRunning();
    const hasBook = Boolean(bookSelect?.value);
    const canResumeCurrent = !running && currentUiJob && currentUiJob.status === 'paused';

    if (startBtn) {
      startBtn.hidden = running || canResumeCurrent;
      startBtn.disabled = !hasBook || exportBusy;
    }
    if (pauseBtn) pauseBtn.hidden = !running;
    if (resumeBtn) {
      resumeBtn.hidden = !canResumeCurrent;
      resumeBtn.disabled = exportBusy;
    }
    if (cancelBtn) cancelBtn.hidden = !running && !canResumeCurrent;
    if (bookSelect) bookSelect.disabled = running;
    if (rangeStartInput) rangeStartInput.disabled = running;
    if (rangeEndInput) rangeEndInput.disabled = running;
    if (translateTitlesChk) translateTitlesChk.disabled = running;
    if (exportEpubBtn) exportEpubBtn.disabled = running || exportBusy || !hasBook;
  }

  function renderAgentSteps(state, clampedPct) {
    if (!agentStepsEl || !state) return;
    const totalRange = Math.max(1, (state.endIndex - state.startIndex) + 1);
    const s = state.stats || {};
    const doneCh = (s.completedChapters || 0) + (s.skippedChapters || 0);
    const st = String(state.status || 'idle');

    const map = {
      prepare: { status: 'wait', meta: '' },
      translate: { status: 'wait', meta: '' },
      cache: { status: 'wait', meta: '' },
      done: { status: 'wait', meta: '' }
    };
    let fillRatio = 0;

    if (st === 'completed') {
      map.prepare = { status: 'done', meta: `${totalRange} ch` };
      map.translate = { status: 'done', meta: `${doneCh}/${totalRange} ch` };
      map.cache = { status: 'done', meta: `${s.translatedBlocks || 0} mới · ${s.cachedBlocks || 0} cache` };
      map.done = { status: 'done', meta: '100%' };
      fillRatio = 1;
    } else if (st === 'running') {
      map.prepare = { status: 'done', meta: `${totalRange} ch` };
      map.translate = { status: 'run', meta: `${doneCh}/${totalRange} ch` };
      map.cache = {
        status: (s.translatedBlocks || 0) + (s.cachedBlocks || 0) > 0 ? 'run' : 'wait',
        meta: `${s.translatedBlocks || 0} mới · ${s.cachedBlocks || 0} cache`
      };
      map.done = { status: 'wait', meta: `${clampedPct}%` };
      fillRatio = Math.max(0.28, Math.min(0.85, 0.33 + (clampedPct / 100) * 0.45));
    } else if (st === 'paused') {
      map.prepare = { status: 'done', meta: `${totalRange} ch` };
      map.translate = { status: 'wait', meta: `Dừng ${doneCh}/${totalRange}` };
      map.cache = {
        status: (s.translatedBlocks || 0) + (s.cachedBlocks || 0) > 0 ? 'done' : 'wait',
        meta: `${s.translatedBlocks || 0} mới · ${s.cachedBlocks || 0} cache`
      };
      map.done = { status: 'wait', meta: 'Tạm dừng' };
      fillRatio = Math.max(0.33, (clampedPct / 100) * 0.67);
    } else if (st === 'cancelled' || st === 'error') {
      map.prepare = { status: 'done', meta: `${totalRange} ch` };
      map.translate = { status: 'wait', meta: st === 'cancelled' ? 'Đã hủy' : 'Lỗi' };
      map.cache = {
        status: (s.translatedBlocks || 0) > 0 ? 'done' : 'wait',
        meta: `${s.translatedBlocks || 0} mới`
      };
      map.done = { status: 'wait', meta: `${clampedPct}%` };
      fillRatio = Math.min(0.6, (clampedPct / 100) * 0.6);
    }

    agentStepsEl.classList.toggle('is-done', st === 'completed');
    if (agentFillEl) agentFillEl.style.setProperty('--u454-p', fillRatio.toFixed(3));
    agentStepsEl.querySelectorAll('.u454-s[data-bs-step]').forEach((li) => {
      const key = li.getAttribute('data-bs-step');
      const info = map[key];
      if (!info) return;
      li.dataset.s = info.status;
      if (info.status === 'run') li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
      const metaEl = li.querySelector(`[data-bs-meta="${key}"]`);
      if (metaEl) metaEl.textContent = info.meta;
    });
  }

  function renderJobProgress(state) {
    if (!progressBox || !state) return;
    progressBox.hidden = false;
    const totalRange = Math.max(1, (state.endIndex - state.startIndex) + 1);
    const doneCh = Math.max(0, Math.min(totalRange, state.currentIndex - state.startIndex));
    const pct = state.status === 'completed'
      ? 100
      : Math.round(((doneCh + (state.batchTotal ? (state.batchDone || 0) / state.batchTotal : 0)) / totalRange) * 100);
    const clampedPct = Math.max(0, Math.min(100, pct));

    if (progressBarEl) progressBarEl.style.width = `${clampedPct}%`;
    if (progressTrackEl) progressTrackEl.setAttribute('aria-valuenow', String(clampedPct));
    renderAgentSteps(state, clampedPct);

    if (progressTextEl) {
      const chNum = Math.min(state.endIndex + 1, state.currentIndex + 1);
      const statusLabel = state.status === 'running'
        ? `Đang dịch chương ${chNum}/${state.endIndex + 1}`
        : state.status === 'paused'
          ? `Đã tạm dừng ở chương ${chNum}/${state.endIndex + 1}`
          : state.status === 'completed'
            ? 'Hoàn tất hàng đợi dịch'
            : state.status === 'cancelled'
              ? 'Đã hủy hàng đợi'
              : 'Lỗi hàng đợi';
      const titlePart = state.chapterTitle ? ` — ${state.chapterTitle}` : '';
      const batchPart = state.batchTotal ? ` (${state.batchDone || 0}/${state.batchTotal} đoạn)` : '';
      progressTextEl.textContent = `${statusLabel}${titlePart}${batchPart}`;
    }

    if (progressEtaEl) {
      progressEtaEl.textContent = state.etaMs > 0 && state.status === 'running'
        ? `Còn khoảng ${formatDurationShort(state.etaMs)}`
        : `${clampedPct}%`;
    }

    if (progressStatsEl) {
      const s = state.stats || {};
      const errPart = state.lastError ? ` · Lỗi: ${state.lastError}` : '';
      progressStatsEl.textContent =
        `Xong: ${s.completedChapters || 0} ch · Bỏ qua/Cache: ${s.skippedChapters || 0} ch · Đoạn mới: ${s.translatedBlocks || 0} · Cache: ${s.cachedBlocks || 0}${errPart}`;
    }

    if (Array.isArray(state.logs) && state.logs.length) {
      appendLogLines(state.logs);
    }
  }

  async function refreshPausedBanner() {
    if (!resumeBanner) return;
    try {
      const jobs = await engine.listSavedJobs();
      const paused = jobs.find((j) => j.status === 'paused') || null;
      pausedJobForBanner = paused;
      if (!paused || engine.isRunning()) {
        resumeBanner.hidden = true;
        return;
      }
      resumeBanner.hidden = false;
      if (resumeTitleEl) resumeTitleEl.textContent = `Tiếp tục: ${paused.bookTitle || 'Sách'}`;
      if (resumeMetaEl) {
        resumeMetaEl.textContent =
          `Chương ${paused.currentIndex + 1} → ${paused.endIndex + 1}` +
          (paused.lastError ? ` · ${paused.lastError}` : '');
      }
    } catch (_) {
      resumeBanner.hidden = true;
    }
  }

  async function probeSelectedBookChapters() {
    const id = bookSelect?.value || '';
    const book = libraryBooks.find((b) => b.id === id) || null;
    updateAiInfoBanner(book);
    selectedBookTotal = 0;
    if (!book) {
      syncBatchButtons();
      return;
    }
    let src = null;
    try {
      const needsBlob = String(book.format || '').toLowerCase() !== 'web';
      const blob = needsBlob ? await getBookFile(book.id) : null;
      src = await openBookChapterSource(book, blob);
      selectedBookTotal = src.totalChapters;
      if (rangeStartInput) {
        rangeStartInput.max = String(Math.max(1, selectedBookTotal));
        rangeStartInput.value = '1';
      }
      if (rangeEndInput) {
        rangeEndInput.max = String(Math.max(1, selectedBookTotal));
        rangeEndInput.value = String(Math.max(1, selectedBookTotal));
      }
      if (aiInfoEl) {
        aiInfoEl.textContent += ` · ${selectedBookTotal} chương`;
      }
    } catch (err) {
      onToast?.(err?.message || 'Không đếm được số chương của sách này');
    } finally {
      try { src?.close?.(); } catch (_) {}
      syncBatchButtons();
    }
  }

  async function refreshBooks() {
    if (!bookSelect) return;
    try {
      const prevId = bookSelect.value;
      const all = await listBooks();
      libraryBooks = all.filter((b) => BATCH_SUPPORTED_FORMATS.has(String(b.format || '').toLowerCase()));
      const frag = document.createDocumentFragment();
      if (!libraryBooks.length) {
        const opt = el('option', '', 'Chưa có sách hỗ trợ trong Thư viện');
        opt.value = '';
        frag.append(opt);
      } else {
        for (const b of libraryBooks) {
          const opt = el('option', '', `${b.title} (${String(b.format || '').toUpperCase()})`);
          opt.value = b.id;
          frag.append(opt);
        }
      }
      bookSelect.replaceChildren(frag);
      if (prevId && libraryBooks.some((b) => b.id === prevId)) {
        bookSelect.value = prevId;
      }
      if (!engine.isRunning()) {
        await probeSelectedBookChapters();
      }
      await refreshPausedBanner();
    } catch (_) {}
  }

  bookSelect?.addEventListener('change', () => {
    currentUiJob = null;
    void probeSelectedBookChapters();
  });
  refreshBooksBtn?.addEventListener('click', () => void refreshBooks());
  openSettingsBtn?.addEventListener('click', () => onOpenSettings?.());

  rangeChipBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!selectedBookTotal) return;
      const startVal = Math.max(1, Math.min(selectedBookTotal, Number(rangeStartInput?.value) || 1));
      const mode = btn.dataset.bsRange;
      const endVal = mode === 'all'
        ? selectedBookTotal
        : Math.min(selectedBookTotal, startVal + (Number(mode) || 10) - 1);
      if (rangeEndInput) rangeEndInput.value = String(endVal);
    });
  });

  async function runJob(jobOrId) {
    if (resumeBanner) resumeBanner.hidden = true;
    syncBatchButtons();
    try {
      const finalJob = await engine.start(jobOrId, {
        onUpdate: (st) => {
          currentUiJob = st;
          renderJobProgress(st);
          syncBatchButtons();
        },
        onFallback: (info) => {
          onToast?.(`Đang chuyển model dự phòng: ${info?.toModel || ''}`, 3500);
        }
      });
      currentUiJob = finalJob;
      renderJobProgress(finalJob);
      await refreshPausedBanner();
      if (finalJob?.status === 'completed') {
        onToast?.(`Hoàn tất dịch "${finalJob.bookTitle}"! Bạn có thể xuất EPUB ngay.`);
      }
    } catch (err) {
      onToast?.(err?.message || 'Không khởi chạy được hàng đợi dịch');
    } finally {
      syncBatchButtons();
    }
  }

  startBtn?.addEventListener('click', async () => {
    const id = bookSelect?.value || '';
    const book = libraryBooks.find((b) => b.id === id);
    if (!book) {
      onToast?.('Hãy chọn một cuốn sách trước.');
      return;
    }
    if (!selectedBookTotal) {
      await probeSelectedBookChapters();
    }
    if (!selectedBookTotal) {
      onToast?.('Sách này chưa có chương văn bản để dịch.');
      return;
    }
    const startIdx = Math.max(0, (Number(rangeStartInput?.value) || 1) - 1);
    const endIdx = Math.max(startIdx, (Number(rangeEndInput?.value) || selectedBookTotal) - 1);
    const job = await engine.createJob({
      book,
      startIndex: startIdx,
      endIndex: endIdx,
      totalChapters: selectedBookTotal,
      translateTitles: translateTitlesChk ? translateTitlesChk.checked : false
    });
    currentUiJob = job;
    void runJob(job);
  });

  pauseBtn?.addEventListener('click', () => {
    engine.pause();
    onToast?.('Đang tạm dừng sau lô hiện tại…');
  });

  resumeBtn?.addEventListener('click', () => {
    if (currentUiJob?.id) void runJob(currentUiJob.id);
  });

  cancelBtn?.addEventListener('click', async () => {
    if (engine.isRunning()) {
      engine.cancel();
      return;
    }
    if (currentUiJob?.id) {
      await engine.removeJob(currentUiJob.id);
      currentUiJob = null;
      if (progressBox) progressBox.hidden = true;
      await refreshPausedBanner();
      syncBatchButtons();
      onToast?.('Đã xóa phiên dịch dở dang (bản dịch đã lưu vẫn còn nguyên).');
    }
  });

  bannerResumeBtn?.addEventListener('click', () => {
    if (!pausedJobForBanner) return;
    currentUiJob = pausedJobForBanner;
    if (bookSelect && libraryBooks.some((b) => b.id === pausedJobForBanner.bookId)) {
      bookSelect.value = pausedJobForBanner.bookId;
    }
    void runJob(pausedJobForBanner.id);
  });

  bannerDismissBtn?.addEventListener('click', async () => {
    if (!pausedJobForBanner) return;
    await engine.removeJob(pausedJobForBanner.id);
    pausedJobForBanner = null;
    await refreshPausedBanner();
  });

  // 1-tap EPUB export directly from Book Studio using IndexedDB cached translations
  exportEpubBtn?.addEventListener('click', async () => {
    if (exportBusy || engine.isRunning()) return;
    const id = bookSelect?.value || currentUiJob?.bookId || '';
    if (!id) {
      onToast?.('Hãy chọn cuốn sách muốn xuất EPUB.');
      return;
    }
    exportBusy = true;
    const defaultLabel = exportEpubBtn.textContent;
    exportEpubBtn.textContent = 'Đang xuất EPUB…';
    syncBatchButtons();

    let src = null;
    try {
      const book = await getBook(id);
      if (!book) throw new Error('Không tìm thấy sách trong Thư viện');
      const needsBlob = String(book.format || '').toLowerCase() !== 'web';
      const blob = needsBlob ? await getBookFile(book.id) : null;
      src = await openBookChapterSource(book, blob);
      if (!src.totalChapters) throw new Error('Sách không có nội dung văn bản để xuất');

      const prefs = getTranslatePrefs();
      const seriesMeta = book.seriesId ? await getSeries(book.seriesId).catch(() => null) : null;
      const eff = resolveEffectiveTranslatePrefs({ globalPrefs: prefs, seriesMeta, bookMeta: book });
      const records = await getTranslationsByBook(book.id).catch(() => []);
      const { translationIndex, chapterFirstDstMap } = buildChapterTitleIndex(records, { preferredTargetLang: eff.targetLang });

      const chapters = [];
      for (let i = 0; i < src.totalChapters; i++) {
        const res = await src.getChapterBlocks(i);
        if (res?.blocks?.length) {
          chapters.push({
            chapterId: src.chaptersMeta?.[i]?.chapterId || '',
            title: res.title || src.chaptersMeta?.[i]?.title || `Phần ${chapters.length + 1}`,
            blocks: res.blocks
          });
        }
      }
      if (!chapters.length) {
        throw new Error('Chưa có chương văn bản khả dụng (sách web cần tải offline trước).');
      }

      const layout = exportLayoutSelect?.value === 'translated-only' ? 'translated-only' : 'interleave';
      const { bytes, stats } = await buildBilingualEpub({
        title: book.title,
        author: book.author || '',
        language: 'vi',
        targetLang: eff.targetLang || 'vi',
        layout,
        coverDataUrl: book.coverDataUrl || '',
        chapters,
        translationIndex,
        chapterFirstDstMap
      });
      const info = await triggerEpubDownload(bytes, book.title, layout);
      if (info?.cancelled) {
        onToast?.('Đã hủy lưu tệp EPUB');
      } else {
        const tocNote = stats.translatedTitlesCount ? ` · ${stats.translatedTitlesCount} tiêu đề dịch` : '';
        onToast?.(`Đã xuất ${info.fileName} (${stats.translatedBlocks}/${stats.totalBlocks} đoạn dịch${tocNote})`, 4200);
      }
    } catch (err) {
      onToast?.(err?.message || 'Xuất EPUB thất bại.');
    } finally {
      try { src?.close?.(); } catch (_) {}
      exportBusy = false;
      exportEpubBtn.textContent = defaultLabel;
      syncBatchButtons();
    }
  });

  // Initial lightweight check for paused queue banner
  void refreshPausedBanner();

  function loadExternalFiles({ files = [], title = '', author = '', lang = '' } = {}) {
    const list = Array.isArray(files) ? files.filter((f) => f && f.bytes) : [];
    if (!list.length) return false;
    setToolMode('pack');
    loadedFiles = list.map((f) => ({
      name: String(f.name || 'chuong.txt'),
      size: Number(f.size) || f.bytes.byteLength || 0,
      bytes: f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes),
      format: f.format || (/\.md$/i.test(String(f.name || '')) ? 'md' : 'txt')
    }));
    parsedChapters = [];
    if (titleInput && title) titleInput.value = String(title).trim();
    if (authorInput && author) authorInput.value = String(author).trim();
    if (langSelect && lang && ['vi', 'zh', 'ja', 'en', 'ko'].includes(lang)) {
      langSelect.value = lang;
    }
    renderFileList();
    syncPackButtons();
    return runPreviewParse();
  }

  return {
    refreshBooks,
    loadExternalFiles,
    handleBack: () => false
  };
}
