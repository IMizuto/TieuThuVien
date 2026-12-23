import { searchManga, getMangaFeed } from './mangadex.js';
import { fetchExternalSourceImage } from './android-bridge.js';
import { blobToCoverDataUrl } from './covers.js';
import { saveBook, listBooks, updateBook, uid } from './db.js';

const MD_LANGS = Object.freeze(['vi', 'en', 'ja', 'zh']);
const MD_RATINGS = Object.freeze(['safe', 'suggestive']);
const MD_SEARCH_LIMIT = 15;
const MD_CHAPTER_LIMIT = 100;
const MD_COVER_MAX_BYTES = 2 * 1024 * 1024;

const MD_LANG_NAMES = Object.freeze({
  vi: 'Tiếng Việt',
  en: 'Tiếng Anh',
  ja: 'Tiếng Nhật',
  zh: 'Tiếng Trung',
  'zh-hk': 'Trung phồn thể',
  ko: 'Tiếng Hàn',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  es: 'Tiếng Tây Ban Nha',
  pt: 'Tiếng Bồ Đào Nha',
  ru: 'Tiếng Nga',
  th: 'Tiếng Thái',
  id: 'Tiếng Indonesia'
});

const MD_STATUS_NAMES = Object.freeze({
  ongoing: 'Đang phát hành',
  completed: 'Hoàn thành',
  hiatus: 'Tạm ngưng',
  cancelled: 'Đã ngừng'
});

function mdElement(tag, className, text) {
  const el = document.createElement(tag);

  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);

  return el;
}

function mdLanguageName(code) {
  const key = String(code || '').toLowerCase();

  return Object.hasOwn(MD_LANG_NAMES, key)
    ? MD_LANG_NAMES[key]
    : key.toUpperCase();
}

function mdAuthors(manga) {
  return Array.isArray(manga.authors)
    ? manga.authors.filter(Boolean).join(', ')
    : '';
}

function mdLanguages(manga) {
  if (!Array.isArray(manga.availableLanguages)) return '';

  return [...new Set(manga.availableLanguages.filter(Boolean))]
    .map(mdLanguageName)
    .join(', ');
}

function mdMetadata(manga) {
  const status = Object.hasOwn(MD_STATUS_NAMES, manga.status)
    ? MD_STATUS_NAMES[manga.status]
    : '';

  return [
    manga.originalLanguage
      ? `Gốc: ${mdLanguageName(manga.originalLanguage)}`
      : '',
    mdAuthors(manga),
    manga.year ? String(manga.year) : '',
    status
  ].filter(Boolean).join(' · ');
}

function mdChapterLabel(chapter, index) {
  if (chapter.label) return String(chapter.label);

  const parts = [
    chapter.volume ? `Tập ${chapter.volume}` : '',
    chapter.chapter ? `Chương ${chapter.chapter}` : '',
    chapter.title || ''
  ].filter(Boolean);

  return parts.join(' · ') || `Chương ${index + 1}`;
}

function mdNormalizeChapter(chapter) {
  return {
    id: chapter.id,
    chapter: String(chapter.chapter ?? ''),
    volume: String(chapter.volume ?? ''),
    title: String(chapter.title || ''),
    language: String(chapter.language || ''),
    pages: Number(chapter.pages) || 0,
    group: String(chapter.group || ''),
    label: String(chapter.label || '')
  };
}

function mdSafeCoverUrl(value) {
  if (!value) return '';

  try {
    const url = new URL(value);

    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'uploads.mangadex.org' ||
      url.username ||
      url.password ||
      url.port ||
      !url.pathname.startsWith('/covers/')
    ) {
      return '';
    }

    return url.href;
  } catch {
    return '';
  }
}

function mdErrorMessage(error, fallback) {
  const status = Number(error?.status || error?.statusCode);

  if (status === 429) {
    return 'MangaDex đang giới hạn yêu cầu. Vui lòng thử lại sau.';
  }

  if (status === 403) {
    return 'MangaDex đang từ chối yêu cầu truy cập.';
  }

  if (status === 404) {
    return 'Không tìm thấy nội dung trên MangaDex.';
  }

  if (status >= 500) {
    return 'Máy chủ MangaDex đang bận. Vui lòng thử lại sau.';
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'Bạn đang ngoại tuyến. Hãy kiểm tra kết nối mạng.';
  }

  return fallback;
}

async function mdSaveCoverInBackground(bookId, coverUrl, onLibraryChanged) {
  const url = mdSafeCoverUrl(coverUrl);
  if (!url) return;

  try {
    const blob = await fetchExternalSourceImage({
      url,
      maxBytes: MD_COVER_MAX_BYTES
    });

    if (
      !blob ||
      !blob.size ||
      blob.size > MD_COVER_MAX_BYTES
    ) {
      return;
    }

    const coverDataUrl = await blobToCoverDataUrl(blob);

    if (
      typeof coverDataUrl !== 'string' ||
      !coverDataUrl.startsWith('data:image/jpeg;base64,')
    ) {
      return;
    }

    const books = await listBooks();
    const book = books.find((item) => item.id === bookId);

    if (
      !book ||
      book.format !== 'mangadex' ||
      book.coverDataUrl ||
      book.mangaDexCoverUrl !== url
    ) {
      return;
    }

    await updateBook(bookId, { coverDataUrl });
    await onLibraryChanged?.();
  } catch {
    // Bìa là dữ liệu tùy chọn. Không làm gián đoạn việc đọc.
  }
}

export function createMangaDexExploreController({
  onOpenBook,
  onLibraryChanged,
  onToast
} = {}) {
  const byId = (id) => document.getElementById(id);

  const input = byId('md-search-input');
  const langSelect = byId('md-lang-select');
  const searchButton = byId('btn-md-search');
  const status = byId('md-status');
  const results = byId('md-results');

  const detailCard = byId('md-detail-card');
  const detailTitle = byId('md-detail-title');
  const detailMeta = byId('md-detail-meta');
  const detailDesc = byId('md-detail-desc');
  const detailChapters = byId('md-detail-chapters');
  const closeButton = byId('btn-md-detail-close');
  const saveButton = byId('btn-md-save-read');

  const requiredElements = [
    input,
    langSelect,
    searchButton,
    status,
    results,
    detailCard,
    detailTitle,
    detailMeta,
    detailDesc,
    detailChapters,
    closeButton,
    saveButton
  ];

  // Cho phép sử dụng web-reader.js với giao diện cũ chưa có panel.
  if (requiredElements.some((el) => !el)) {
    return {
      handleBack: () => false,
      destroy: () => {}
    };
  }

  let searchSeq = 0;
  let detailSeq = 0;
  let saving = false;
  let destroyed = false;
  let currentDetail = null;
  let lastDetailTrigger = null;
  let lastSearchQuery = '';

  const defaultSaveLabel = saveButton.textContent.trim();
  const defaultSearchLabel = searchButton.textContent.trim();

  function selectedLanguages() {
    const value = langSelect.value;

    return MD_LANGS.includes(value)
      ? [value]
      : [...MD_LANGS];
  }

  function setStatus(message, state = '') {
    status.textContent = message;
    status.hidden = !message;

    if (state) {
      status.dataset.state = state;
    } else {
      delete status.dataset.state;
    }
  }

  function setSearchBusy(busy) {
    results.setAttribute('aria-busy', String(busy));

    searchButton.textContent = busy
      ? 'Đang tìm…'
      : defaultSearchLabel;
  }

  function setSaveBusy(busy) {
    saving = busy;

    saveButton.disabled = busy || !currentDetail?.chapters.length;
    saveButton.textContent = busy
      ? 'Đang lưu…'
      : defaultSaveLabel;

    detailCard.setAttribute('aria-busy', String(busy));

    for (const button of detailChapters.querySelectorAll('button')) {
      button.disabled = busy;
    }

    for (const button of results.querySelectorAll('button')) {
      button.disabled = busy;
    }

    input.disabled = busy;
    langSelect.disabled = busy;
    searchButton.disabled = busy;
  }

  function closeDetail({ restoreFocus = false } = {}) {
    detailSeq += 1;
    currentDetail = null;

    detailCard.hidden = true;
    detailCard.setAttribute('aria-busy', 'false');

    detailTitle.textContent = '';
    detailMeta.textContent = '';
    detailDesc.textContent = '';
    detailDesc.hidden = true;
    detailChapters.replaceChildren();

    saveButton.disabled = true;
    saveButton.textContent = defaultSaveLabel;

    results.hidden = false;

    if (restoreFocus && lastDetailTrigger?.isConnected) {
      lastDetailTrigger.focus({ preventScroll: true });
      lastDetailTrigger.scrollIntoView({
        block: 'nearest',
        behavior: 'auto'
      });
    }

    lastDetailTrigger = null;
  }

  function handleBack() {
    if (detailCard.hidden) return false;

    closeDetail({ restoreFocus: true });
    return true;
  }

  function renderResults(items, langs) {
    const fragment = document.createDocumentFragment();

    for (const manga of items) {
      const item = mdElement('article', 'md-result-item');
      const body = mdElement('div', 'md-result-body');

      const title = mdElement(
        'h4',
        'md-result-title',
        manga.title || 'Truyện chưa có tên'
      );

      const meta = mdElement(
        'p',
        'md-result-meta',
        mdMetadata(manga)
      );

      body.append(title);

      if (meta.textContent) body.append(meta);

      const languages = mdLanguages(manga);

      if (languages) {
        body.append(
          mdElement(
            'p',
            'md-result-langs',
            `Bản dịch: ${languages}`
          )
        );
      }

      const action = mdElement(
        'button',
        'md-btn md-btn-secondary md-view-chapters',
        'Xem chương'
      );

      action.type = 'button';
      action.setAttribute(
        'aria-label',
        `Xem chương của ${manga.title || 'truyện này'}`
      );
      action.setAttribute('aria-controls', 'md-detail-card');

      action.addEventListener('click', () => {
        void openDetail(manga, [...langs], action);
      });

      item.append(body, action);
      fragment.append(item);
    }

    results.replaceChildren(fragment);
  }

  async function runSearch() {
    if (saving || destroyed) return;

    const query = input.value.trim();
    const langs = selectedLanguages();
    const seq = ++searchSeq;

    closeDetail();
    results.replaceChildren();
    lastSearchQuery = '';

    if (!query) {
      setSearchBusy(false);
      setStatus('Nhập tên truyện để tìm trên MangaDex.');
      input.focus();
      return;
    }

    lastSearchQuery = query;

    setSearchBusy(true);
    setStatus('Đang tìm truyện trên MangaDex…', 'loading');

    try {
      const response = await searchManga(query, {
        limit: MD_SEARCH_LIMIT,
        offset: 0,
        langs,
        contentRatings: [...MD_RATINGS]
      });

      if (destroyed || seq !== searchSeq) return;

      const items = Array.isArray(response?.items)
        ? response.items
            .filter((manga) =>
              manga?.id &&
              MD_RATINGS.includes(manga.contentRating)
            )
            .slice(0, MD_SEARCH_LIMIT)
        : [];

      if (!items.length) {
        setStatus('Không tìm thấy truyện phù hợp với bộ lọc.');
        return;
      }

      renderResults(items, langs);

      const total = Number(response.total) || items.length;

      setStatus(
        total > items.length
          ? `Hiển thị ${items.length} kết quả đầu tiên.`
          : `Tìm thấy ${items.length} truyện.`,
        'success'
      );
    } catch (error) {
      if (destroyed || seq !== searchSeq) return;

      setStatus(
        mdErrorMessage(
          error,
          'Không thể tìm truyện trên MangaDex. Vui lòng thử lại.'
        ),
        'error'
      );
    } finally {
      if (!destroyed && seq === searchSeq) {
        setSearchBusy(false);
      }
    }
  }

  function renderChapters(chapters, total) {
    const fragment = document.createDocumentFragment();

    const countLabel = total > chapters.length
      ? `${chapters.length} chương đầu tiên trong ${total} chương`
      : `${chapters.length} chương`;

    fragment.append(
      mdElement(
        'p',
        'md-chapter-count',
        `${countLabel} · Chạm để lưu và đọc`
      )
    );

    chapters.forEach((chapter, index) => {
      const button = mdElement('button', 'md-chapter-btn');
      button.type = 'button';

      const label = mdChapterLabel(chapter, index);

      const title = mdElement(
        'span',
        'md-chapter-title',
        label
      );

      const infoText = [
        mdLanguageName(chapter.language),
        chapter.pages > 0 ? `${chapter.pages} trang` : '',
        chapter.group || ''
      ].filter(Boolean).join(' · ');

      button.append(title);

      if (infoText) {
        button.append(
          mdElement('span', 'md-chapter-meta', infoText)
        );
      }

      button.setAttribute(
        'aria-label',
        `Lưu và đọc ${label}${infoText ? `, ${infoText}` : ''}`
      );

      button.addEventListener('click', () => {
        void saveAndRead(index);
      });

      fragment.append(button);
    });

    detailChapters.replaceChildren(fragment);
    detailChapters.scrollTop = 0;
  }

  async function openDetail(manga, langs, trigger) {
    if (
      saving ||
      destroyed ||
      !manga?.id ||
      !MD_RATINGS.includes(manga.contentRating)
    ) {
      return;
    }

    const seq = ++detailSeq;

    currentDetail = null;
    lastDetailTrigger = trigger;

    results.hidden = true;
    detailCard.hidden = false;
    detailCard.setAttribute('aria-busy', 'true');

    detailTitle.textContent = manga.title || 'Truyện chưa có tên';

    const languages = mdLanguages(manga);

    detailMeta.textContent = [
      mdMetadata(manga),
      languages ? `Bản dịch: ${languages}` : '',
      `Đang lọc: ${langs.map(mdLanguageName).join(', ')}`
    ].filter(Boolean).join('\n');

    const description = String(manga.description || '').trim();

    detailDesc.textContent = description;
    detailDesc.hidden = !description;

    saveButton.disabled = true;
    saveButton.textContent = defaultSaveLabel;

    detailChapters.replaceChildren(
      mdElement('p', 'md-empty', 'Đang tải danh sách chương…')
    );

    closeButton.focus({ preventScroll: true });

    detailCard.scrollIntoView({
      block: 'nearest',
      behavior: 'auto'
    });

    try {
      const feed = await getMangaFeed(manga.id, {
        langs: [...langs],
        limit: MD_CHAPTER_LIMIT,
        offset: 0,
        order: 'asc'
      });

      if (destroyed || seq !== detailSeq) return;

      const chapters = Array.isArray(feed?.chapters)
        ? feed.chapters
            .filter((chapter) =>
              chapter?.id &&
              langs.includes(chapter.language)
            )
            .slice(0, MD_CHAPTER_LIMIT)
            .map(mdNormalizeChapter)
        : [];

      if (!chapters.length) {
        detailChapters.replaceChildren(
          mdElement(
            'p',
            'md-empty',
            'Chưa có chương phù hợp. Hãy thử ngôn ngữ khác.'
          )
        );
        return;
      }

      currentDetail = {
        manga,
        langs: [...langs],
        chapters,
        seq
      };

      renderChapters(
        chapters,
        Math.max(Number(feed.total) || 0, chapters.length)
      );

      saveButton.disabled = false;
    } catch (error) {
      if (destroyed || seq !== detailSeq) return;

      const message = mdElement(
        'p',
        'md-empty md-error',
        mdErrorMessage(
          error,
          'Không thể tải danh sách chương MangaDex.'
        )
      );

      const retry = mdElement(
        'button',
        'md-btn md-btn-secondary',
        'Thử lại'
      );

      retry.type = 'button';

      retry.addEventListener('click', () => {
        void openDetail(manga, langs, trigger);
      });

      detailChapters.replaceChildren(message, retry);
    } finally {
      if (!destroyed && seq === detailSeq) {
        detailCard.setAttribute('aria-busy', 'false');
      }
    }
  }

  async function saveAndRead(startIndex = 0) {
    if (saving || destroyed || !currentDetail) return;

    const { manga, langs, chapters, seq } = currentDetail;

    if (
      !Number.isInteger(startIndex) ||
      startIndex < 0 ||
      startIndex >= chapters.length ||
      !MD_RATINGS.includes(manga.contentRating)
    ) {
      return;
    }

    const firstChapter = chapters[startIndex];

    setSaveBusy(true);

    let saved = false;

    try {
      const books = await listBooks();

      if (destroyed || seq !== detailSeq) return;

      const existing = books.find((book) =>
        book.format === 'mangadex' &&
        book.mangaDexId === manga.id
      );

      const now = Date.now();
      const coverUrl = mdSafeCoverUrl(manga.coverUrl);

      const chapterPatch = {
        lastOpenedAt: now,
        progress: 0,
        location: 1,
        lastChapter: firstChapter.label || '',
        mangaDexLangs: [...langs],
        mangaDexChapterIndex: startIndex,
        mangaDexChapters: chapters.map(mdNormalizeChapter)
      };

      let meta;

      if (existing) {
        const patch = {
          ...chapterPatch,
          mangaDexQuality: existing.mangaDexQuality === 'data'
            ? 'data'
            : 'data-saver'
        };

        await updateBook(existing.id, patch);

        meta = {
          ...existing,
          ...patch
        };
      } else {
        meta = {
          id: uid('md'),
          title: manga.title || 'Truyện chưa có tên',
          author: mdAuthors(manga),
          format: 'mangadex',
          fileName: `${manga.id}.mangadex`,
          size: 0,
          addedAt: now,
          sourceLang: manga.originalLanguage || 'ja',
          mangaDexId: manga.id,
          mangaDexCoverUrl: coverUrl,
          mangaDexQuality: 'data-saver',
          ...chapterPatch
        };

        await saveBook(meta, null);

        if (coverUrl) {
          void mdSaveCoverInBackground(
            meta.id,
            coverUrl,
            onLibraryChanged
          );
        }
      }

      saved = true;

      try {
        await onLibraryChanged?.();
      } catch {
        // Sách đã lưu thành công, vẫn tiếp tục mở trình đọc.
      }

      if (destroyed || seq !== detailSeq) return;

      await onOpenBook?.(meta, null);
    } catch (error) {
      if (destroyed || seq !== detailSeq) return;

      const message = saved
        ? 'Đã lưu truyện vào tủ nhưng chưa thể mở trình đọc.'
        : error?.name === 'QuotaExceededError'
          ? 'Bộ nhớ không đủ để lưu truyện.'
          : 'Không thể lưu truyện MangaDex. Vui lòng thử lại.';

      setStatus(message, 'error');
      onToast?.(message);
    } finally {
      if (!destroyed) setSaveBusy(false);
    }
  }

  function onSearchClick() {
    void runSearch();
  }

  function onSearchKeydown(event) {
    if (event.key !== 'Enter' || event.isComposing) return;

    event.preventDefault();
    void runSearch();
  }

  function onLanguageChange() {
    if (saving || destroyed) return;

    if (lastSearchQuery && input.value.trim()) {
      void runSearch();
      return;
    }

    searchSeq += 1;
    closeDetail();
    results.replaceChildren();
    setSearchBusy(false);
    setStatus('');
  }

  function onCloseClick() {
    handleBack();
  }

  function onSaveClick() {
    void saveAndRead(0);
  }

  function onDetailKeydown(event) {
    if (event.key !== 'Escape' || detailCard.hidden) return;

    event.preventDefault();
    event.stopPropagation();
    handleBack();
  }

  function destroy() {
    destroyed = true;
    searchSeq += 1;
    detailSeq += 1;
    currentDetail = null;
    lastDetailTrigger = null;

    searchButton.removeEventListener('click', onSearchClick);
    input.removeEventListener('keydown', onSearchKeydown);
    langSelect.removeEventListener('change', onLanguageChange);
    closeButton.removeEventListener('click', onCloseClick);
    saveButton.removeEventListener('click', onSaveClick);
    detailCard.removeEventListener('keydown', onDetailKeydown);

    results.replaceChildren();
    detailChapters.replaceChildren();
    detailCard.hidden = true;
    results.hidden = false;

    setSearchBusy(false);
    setSaveBusy(false);
  }

  searchButton.addEventListener('click', onSearchClick);
  input.addEventListener('keydown', onSearchKeydown);
  langSelect.addEventListener('change', onLanguageChange);
  closeButton.addEventListener('click', onCloseClick);
  saveButton.addEventListener('click', onSaveClick);
  detailCard.addEventListener('keydown', onDetailKeydown);

  detailCard.hidden = true;
  saveButton.disabled = true;
  results.hidden = false;

  return {
    handleBack,
    destroy
  };
}

let mangaDexExploreController = null;

export function initMangaDexExplore(options = {}) {
  if (!mangaDexExploreController) {
    const controller = createMangaDexExploreController(options);

    mangaDexExploreController = {
      handleBack: controller.handleBack,
      destroy() {
        controller.destroy();
        mangaDexExploreController = null;
      }
    };
  }

  return mangaDexExploreController;
}
