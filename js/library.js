/* Tiểu Thư Viện — Library Manager (Step 2)
 * Manages importing books into IndexedDB, rendering Warm Folio shelf list,
 * safe hold-to-delete (#003) with Undo, and quick text/note creation.
 */

import {
  uid,
  saveBook,
  listBooks,
  getBookFile,
  deleteBook,
  restoreBook,
  computeBookFingerprint,
  ensureBookFingerprints
} from './db.js';
import { bindHoldToDelete } from './ui-buttons.js';

const SUPPORTED_EXT = new Set([
  'epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'cbz', 'cbr', 'docx', 'txt', 'md', 'html', 'htm', 'pdf'
]);

const MIME_TO_EXT = {
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/x-cbz': 'cbz',
  'application/vnd.comicbook+zip': 'cbz',
  'application/x-cbr': 'cbr',
  'application/vnd.comicbook-rar': 'cbr',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt'
};

function detectFormat(fileName = '', mime = '') {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fbz';
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lower.slice(dot + 1);
    if (SUPPORTED_EXT.has(ext)) return ext;
  }
  const cleanMime = String(mime || '').split(';', 1)[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];
  return dot >= 0 ? lower.slice(dot + 1) : 'txt';
}

function cleanTitle(fileName = '') {
  const noExt = fileName.replace(/\.(fb2\.zip|[^.]+)$/i, '');
  return noExt.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Tài liệu mới';
}

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function thumbModifier(fmt) {
  if (fmt === 'pdf') return 'book-thumb--ochre';
  if (fmt === 'cbz' || fmt === 'cbr') return 'book-thumb--ochre';
  if (['mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'docx'].includes(fmt)) return 'book-thumb--navy';
  return '';
}

export function createLibrary({
  listEl,
  countEl,
  emptyEl,
  onOpenBook,
  onBooksChange,
  onToast,
  onToastUndo
}) {
  let cachedBooks = [];
  let backfillRunning = false;

  async function refresh() {
    cachedBooks = await listBooks();
    render();
    if (onBooksChange) onBooksChange(cachedBooks);
    if (!backfillRunning && cachedBooks.some((b) => b && !b.fingerprint)) {
      backfillRunning = true;
      ensureBookFingerprints()
        .then(async (filled) => {
          if (filled > 0) cachedBooks = await listBooks();
        })
        .catch(() => {})
        .finally(() => { backfillRunning = false; });
    }
    return cachedBooks;
  }

  function render() {
    if (!listEl) return;
    listEl.replaceChildren();
    if (countEl) countEl.textContent = `${cachedBooks.length} cuốn`;
    if (emptyEl) emptyEl.hidden = cachedBooks.length > 0;

    cachedBooks.forEach((book) => {
      const li = document.createElement('li');
      li.className = 'book-row book-row--shelf';

      const thumb = document.createElement('button');
      thumb.type = 'button';
      thumb.className = `book-thumb book-thumb-btn ${thumbModifier(book.format)}`;
      if (book.coverDataUrl) {
        thumb.classList.add('book-thumb--img');
        const img = document.createElement('img');
        img.src = book.coverDataUrl;
        img.alt = `Bìa ${book.title}`;
        img.loading = 'lazy';
        thumb.append(img);
      } else {
        thumb.textContent = (book.format || 'TXT').toUpperCase();
      }
      thumb.setAttribute('aria-label', `Mở ${book.title}`);
      thumb.addEventListener('click', () => openById(book.id));

      const metaBtn = document.createElement('button');
      metaBtn.type = 'button';
      metaBtn.className = 'book-meta book-meta-btn';
      const h3 = document.createElement('h3');
      h3.textContent = book.title;
      const p = document.createElement('p');
      const pct = Math.round((Number(book.progress) || 0) * 100);
      p.textContent = `${book.author ? book.author + ' · ' : ''}${formatBytes(book.size)} · Đã đọc ${pct}%`;
      const bar = document.createElement('span');
      bar.className = 'book-progress-track';
      const fill = document.createElement('i');
      fill.style.width = `${pct}%`;
      bar.append(fill);
      metaBtn.append(h3, p, bar);
      metaBtn.addEventListener('click', () => openById(book.id));

      // #003 Hold-to-delete button
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'u003-btn';
      delBtn.setAttribute('aria-label', `Nhấn giữ để xóa ${book.title}`);
      delBtn.innerHTML =
        '<span class="u003-lab"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7"/></svg>Giữ xóa</span>' +
        '<span class="u003-lab u003-fill" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7"/></svg>Xóa…</span>';

      bindHoldToDelete(delBtn, async () => {
        const snapshot = await deleteBook(book.id);
        await refresh();
        if (snapshot && onToastUndo) {
          onToastUndo(`Đã xóa "${book.title}"`, async () => {
            await restoreBook(snapshot);
            await refresh();
            if (onToast) onToast(`Đã khôi phục "${book.title}"`);
          });
        }
      });

      li.append(thumb, metaBtn, delBtn);
      listEl.append(li);
    });
  }

  async function importFile(file) {
    if (!file) return null;
    const fmt = detectFormat(file.name, file.type);
    if (!SUPPORTED_EXT.has(fmt)) {
      if (onToast) onToast(`Chưa hỗ trợ định dạng .${fmt}`);
      return null;
    }
    const fingerprint = await computeBookFingerprint(file).catch(() => '');
    if (fingerprint) {
      const existingList = await listBooks();
      const matched = existingList.find((b) => b && b.fingerprint === fingerprint);
      if (matched) {
        const existingBlob = await getBookFile(matched.id).catch(() => null);
        if (existingBlob) {
          if (onToast) onToast(`Cuốn "${matched.title}" đã có sẵn trong thư viện`);
          await refresh();
          return matched;
        }
        const attached = {
          ...matched,
          fileName: file.name,
          mime: file.type || matched.mime || '',
          size: file.size,
          fingerprint,
          updatedAt: matched.updatedAt || matched.lastOpenedAt || Date.now()
        };
        await saveBook(attached, file);
        await refresh();
        if (onToast) onToast(`Đã ghép tệp vào tiến độ đã đồng bộ của "${matched.title}"`);
        return attached;
      }
    }
    const now = Date.now();
    const meta = {
      id: uid('book'),
      title: cleanTitle(file.name),
      author: '',
      fileName: file.name,
      format: fmt,
      mime: file.type || '',
      size: file.size,
      fingerprint,
      addedAt: now,
      lastOpenedAt: now,
      updatedAt: now,
      progress: 0,
      location: null,
      bookmarkCount: 0
    };
    await saveBook(meta, file);
    await refresh();
    return meta;
  }

  async function importTextSnippet(title, content) {
    const clean = (content || '').trim();
    if (!clean) return null;
    const safeTitle = (title || '').trim() || 'Ghi chú đọc nhanh';
    const blob = new Blob([clean], { type: 'text/plain;charset=utf-8' });
    const fingerprint = await computeBookFingerprint(blob).catch(() => '');
    const now = Date.now();
    const meta = {
      id: uid('book'),
      title: safeTitle,
      author: 'Tự tạo',
      fileName: `${safeTitle}.txt`,
      format: 'txt',
      mime: 'text/plain;charset=utf-8',
      size: blob.size,
      fingerprint,
      addedAt: now,
      lastOpenedAt: now,
      updatedAt: now,
      progress: 0,
      location: 0,
      bookmarkCount: 0
    };
    await saveBook(meta, blob);
    await refresh();
    return meta;
  }

  async function openById(id) {
    const meta = cachedBooks.find((b) => b.id === id);
    if (!meta) return;
    const blob = await getBookFile(id);
    if (!blob) {
      if (onToast) onToast('Chưa có tệp sách trên máy này — hãy dùng "Thêm sách" để nạp lại tệp gốc (tiến độ đã đồng bộ sẽ tự ghép)');
      return;
    }
    if (onOpenBook) onOpenBook(meta, blob);
  }

  async function openMostRecent() {
    if (!cachedBooks.length) {
      if (onToast) onToast('Thư viện đang trống — hãy thêm một cuốn sách trước');
      return false;
    }
    await openById(cachedBooks[0].id);
    return true;
  }

  return {
    refresh,
    importFile,
    importTextSnippet,
    openById,
    openMostRecent,
    getBooks: () => cachedBooks
  };
}
