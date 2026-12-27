/* Tiểu Thư Viện — Persistent Sequential Batch Translation Queue (Phase 18 · Step 18.2)
 *
 * - Translates chapters sequentially (concurrency = 1) reusing Global FIFO Pacer in translate.js.
 * - Matches reader.js chapterIds (`txt:N`, `docx:N`, `sec:N`, `web:<id>`, `toc:titles`) for 100% cache reuse.
 * - Persists lightweight zero-secret job metadata in IndexedDB `batchJobs` after each chapter.
 * - Releases per-chapter DOM/EPUB handles promptly to stay well within 8 GB RAM.
 */

import { decodeTextBytes, splitTextIntoChapters } from './txt-utils.js';
import { makeWebChapterId } from './web-reader.js';
import {
  extractBlocksFromDocument,
  flattenTocItems,
  normalizeTocHref
} from './epub-export.js';

export const BATCH_SUPPORTED_FORMATS = new Set([
  'epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'docx', 'txt', 'md', 'html', 'htm', 'web'
]);

const QUOTA_OR_AUTH_RE = /429|quota|rate\s*limit|exceeded|api\s*key|unauthorized|forbidden|credit|billing|hạn\s*mức|thiếu\s*api\s*key/i;
const SKIP_TITLE_RE = /^(?:Phần|Trang|Chương chưa có tên)\s+\d+/i;
const MAX_LOGS = 30;
const MAX_CONSECUTIVE_ERRORS = 2;

export function isQuotaOrAuthStopError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 401 || status === 402 || status === 403 || status === 429) return true;
  const msg = String(err?.message || err || '');
  return QUOTA_OR_AUTH_RE.test(msg);
}

export function estimateRemainingMs(durationsMs = [], remainingChapters = 0) {
  const rem = Math.max(0, Number(remainingChapters) || 0);
  if (rem === 0) return 0;
  const valid = (Array.isArray(durationsMs) ? durationsMs : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0)
    .slice(-5);
  if (!valid.length) return 0;
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
  return Math.round(avg * rem);
}

export function normalizeRange(startIndex, endIndex, totalChapters) {
  const total = Math.max(0, Math.floor(Number(totalChapters) || 0));
  if (total === 0) return { startIndex: 0, endIndex: 0 };
  const s = Math.max(0, Math.min(total - 1, Math.floor(Number(startIndex) || 0)));
  const rawE = endIndex == null ? total - 1 : Math.floor(Number(endIndex) || 0);
  const e = Math.max(s, Math.min(total - 1, rawE));
  return { startIndex: s, endIndex: e };
}

function formatDurationShort(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec} giây`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min} phút ${remSec}s` : `${min} phút`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hrs} giờ ${remMin} phút`;
}

export { formatDurationShort };

function sanitizeErrorFallback(err) {
  return String(err?.message || err || 'Lỗi không xác định')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[ĐÃ ẨN KHÓA]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[ĐÃ ẨN KHÓA]')
    .replace(/(key|token|authorization)=[^\s&]+/gi, '$1=[ĐÃ ẨN]')
    .slice(0, 320);
}

/**
 * Open a memory-light sequential chapter reader matching reader.js `chapterId` conventions.
 * Caller MUST call `source.close()` in `finally`.
 */
export async function openBookChapterSource(meta, blob) {
  if (!meta?.id) throw new Error('Thiếu thông tin sách');
  const fmt = String(meta.format || '').toLowerCase();
  if (!BATCH_SUPPORTED_FORMATS.has(fmt)) {
    throw new Error(`Định dạng .${fmt || '?'} chưa hỗ trợ dịch hàng loạt`);
  }

  // 1. Web books (translate offline-cached chapters only; never scrapes network silently)
  if (fmt === 'web') {
    const { getWebChapter } = await import('./db.js');
    const toc = Array.isArray(meta.webToc) ? meta.webToc : [];
    const webOrder = new Map();
    const chaptersMeta = toc.map((ch, idx) => {
      const rawChapterId = makeWebChapterId(ch?.url || '');
      const chapterId = `web:${rawChapterId}`;
      webOrder.set(chapterId, idx);
      return {
        index: idx,
        chapterId,
        rawChapterId,
        url: ch?.url || '',
        title: String(ch?.title || `Chương ${idx + 1}`).trim()
      };
    });
    const parser = new DOMParser();
    return {
      totalChapters: chaptersMeta.length,
      chaptersMeta,
      webOrder,
      getChapterBlocks: async (idx) => {
        const info = chaptersMeta[idx];
        if (!info) return { blocks: [] };
        const rec = await getWebChapter(meta.id, info.rawChapterId).catch(() => null);
        if (!rec || !rec.html) return { blocks: [], notCachedOffline: true };
        const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${rec.html}</body></html>`, 'text/html');
        const blocks = extractBlocksFromDocument(doc);
        return { blocks, title: rec.title || info.title };
      },
      close: () => {}
    };
  }

  if (!blob) throw new Error('Không tìm thấy dữ liệu tệp của cuốn sách này trong máy');

  // 2. TXT / MD / HTML
  if (fmt === 'txt' || fmt === 'md' || fmt === 'html' || fmt === 'htm') {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const raw = decodeTextBytes(bytes);
    let chapters = [];
    if (fmt === 'html' || fmt === 'htm') {
      const parser = new DOMParser();
      const doc = parser.parseFromString(raw, 'text/html');
      const blocks = extractBlocksFromDocument(doc);
      if (!blocks.length) blocks.push({ tag: 'p', text: '' });
      const hasHeadings = blocks.some((b) => b.tag === 'h1' || b.tag === 'h2');
      if (hasHeadings) {
        let cur = null;
        for (const blk of blocks) {
          if ((blk.tag === 'h1' || blk.tag === 'h2') && (!cur || cur.blocks.length > 0)) {
            cur = { title: blk.text.slice(0, 120), blocks: [blk] };
            chapters.push(cur);
          } else {
            if (!cur) {
              cur = { title: meta.title || 'Mở đầu', blocks: [] };
              chapters.push(cur);
            }
            cur.blocks.push(blk);
          }
        }
        if (chapters.length < 2) chapters = [{ title: meta.title || 'Nội dung', blocks }];
      } else {
        chapters = [{ title: meta.title || 'Nội dung', blocks }];
      }
    } else {
      chapters = splitTextIntoChapters(raw, { format: fmt, fallbackTitle: meta.title || 'Nội dung' });
    }
    const chaptersMeta = chapters.map((ch, idx) => ({
      index: idx,
      chapterId: `txt:${idx}`,
      title: String(ch?.title || `Phần ${idx + 1}`).trim()
    }));
    return {
      totalChapters: chapters.length,
      chaptersMeta,
      webOrder: null,
      getChapterBlocks: async (idx) => {
        const ch = chapters[idx];
        return { blocks: ch?.blocks || [], title: ch?.title || '' };
      },
      close: () => { chapters = []; }
    };
  }

  // 3. DOCX
  if (fmt === 'docx') {
    const { openDocxBlob } = await import('./docx.js');
    let docxData = await openDocxBlob(blob, meta.title);
    const parser = new DOMParser();
    const chaptersMeta = (docxData.chapters || []).map((ch, idx) => ({
      index: idx,
      chapterId: `docx:${idx}`,
      title: String(ch?.title || `Phần ${idx + 1}`).trim()
    }));
    return {
      totalChapters: chaptersMeta.length,
      chaptersMeta,
      webOrder: null,
      getChapterBlocks: async (idx) => {
        const ch = docxData?.chapters?.[idx];
        if (!ch?.html) return { blocks: [] };
        const doc = parser.parseFromString(`<!DOCTYPE html><html><body>${ch.html}</body></html>`, 'text/html');
        const blocks = extractBlocksFromDocument(doc);
        return { blocks, title: ch.title || '' };
      },
      close: () => { docxData = null; }
    };
  }

  // 4. EPUB / MOBI / AZW3 / KF8 / FB2 / FBZ via foliate-js `makeBook`
  const { makeBook } = await import('../vendor/foliate-js/view.js');
  const fileObj = blob instanceof File
    ? blob
    : new File([blob], meta.fileName || `book.${fmt}`, { type: blob.type || 'application/octet-stream' });
  const book = await makeBook(fileObj);
  const sections = Array.isArray(book?.sections) ? book.sections : [];

  const titleBySec = new Map();
  const resolveToc = (href) => {
    const raw = String(href || '').trim();
    if (!raw) return null;
    const norm = normalizeTocHref(raw);
    const base = norm.split('#')[0];
    for (const c of [raw, norm, base]) {
      if (!c) continue;
      try {
        const hit = book.resolveHref?.(c);
        if (hit && typeof hit.index === 'number') return hit;
      } catch (_) {}
    }
    return null;
  };
  for (const item of flattenTocItems(book?.toc || [])) {
    const hit = resolveToc(item?.href);
    if (hit && !titleBySec.has(hit.index) && item?.label) {
      titleBySec.set(hit.index, String(item.label).trim());
    }
  }

  const validSections = [];
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (!sec || typeof sec.createDocument !== 'function') continue;
    validSections.push({
      secIndex: i,
      chapterId: `sec:${i}`,
      title: titleBySec.get(i) || ''
    });
  }

  return {
    totalChapters: validSections.length,
    chaptersMeta: validSections.map((v, idx) => ({
      index: idx,
      chapterId: v.chapterId,
      title: v.title || `Phần ${idx + 1}`
    })),
    webOrder: null,
    getChapterBlocks: async (idx) => {
      const info = validSections[idx];
      if (!info) return { blocks: [] };
      const sec = sections[info.secIndex];
      const doc = await sec.createDocument();
      const blocks = extractBlocksFromDocument(doc);
      const heading = blocks.find((b) => /^h[1-3]$/i.test(b.tag))?.text || '';
      return {
        blocks,
        title: titleBySec.get(info.secIndex) || heading.slice(0, 120) || `Phần ${idx + 1}`
      };
    },
    close: () => {
      try { book?.destroy?.(); } catch (_) {}
    }
  };
}

async function defaultDeps() {
  const [db, tr, mem] = await Promise.all([
    import('./db.js'),
    import('./translate.js'),
    import('./memory-store.js')
  ]);
  return {
    getBook: db.getBook,
    getBookFile: db.getBookFile,
    getSeries: db.getSeries,
    getTranslationsByChapter: db.getTranslationsByChapter,
    getBatchJob: db.getBatchJob,
    listBatchJobs: db.listBatchJobs,
    saveBatchJob: db.saveBatchJob,
    deleteBatchJob: db.deleteBatchJob,
    uid: db.uid,
    translateBatch: tr.translateBatch,
    getTranslatePrefs: tr.getTranslatePrefs,
    resolveEffectiveTranslatePrefs: tr.resolveEffectiveTranslatePrefs,
    formatTranslateErrorMessage: tr.formatTranslateErrorMessage,
    formatFallbackNotice: tr.formatFallbackNotice,
    hashText: tr.hashText,
    readTimeline: mem.readTimeline,
    translationMemory: mem.translationMemory,
    openChapterSource: openBookChapterSource
  };
}

/**
 * Create a persistent sequential batch translation engine.
 * Pass `deps` in Node unit tests to run fully without DOM/IndexedDB.
 */
export function createBatchTranslateEngine(customDeps = null) {
  let activeJob = null;
  let activeAbort = null;
  let running = false;
  let pauseRequested = false;
  let cancelRequested = false;
  let cachedDeps = null;

  async function deps() {
    if (customDeps) return customDeps;
    if (!cachedDeps) cachedDeps = await defaultDeps();
    return cachedDeps;
  }

  function pushLog(job, message, onLog) {
    const time = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const line = `[${time}] ${String(message || '').slice(0, 180)}`;
    job.logs = [...(Array.isArray(job.logs) ? job.logs : []), line].slice(-MAX_LOGS);
    onLog?.(line, job);
  }

  function emit(job, extra, onUpdate) {
    onUpdate?.({
      ...job,
      stats: { ...job.stats },
      logs: [...(job.logs || [])],
      ...(extra || {})
    });
  }

  async function createJob({
    book,
    startIndex = 0,
    endIndex = null,
    totalChapters = 0,
    translateTitles = false,
    targetLang = ''
  } = {}) {
    if (!book?.id) throw new Error('Hãy chọn một cuốn sách trước khi dịch');
    const d = await deps();
    const prefs = d.getTranslatePrefs?.() || { targetLang: 'vi' };
    const effective = d.resolveEffectiveTranslatePrefs
      ? d.resolveEffectiveTranslatePrefs({ globalPrefs: prefs, bookMeta: book })
      : prefs;
    const range = normalizeRange(startIndex, endIndex, totalChapters);
    const job = {
      id: d.uid ? d.uid('batch') : `batch_${Date.now().toString(36)}`,
      bookId: book.id,
      bookTitle: book.title || '',
      format: String(book.format || '').toLowerCase(),
      startIndex: range.startIndex,
      endIndex: range.endIndex,
      currentIndex: range.startIndex,
      totalChapters: Math.max(0, Number(totalChapters) || 0),
      status: 'idle',
      translateTitles: translateTitles !== false,
      targetLang: targetLang || effective.targetLang || 'vi',
      stats: {
        completedChapters: 0,
        skippedChapters: 0,
        failedChapters: 0,
        translatedBlocks: 0,
        cachedBlocks: 0
      },
      lastError: '',
      logs: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    const saved = d.saveBatchJob ? await d.saveBatchJob(job) : job;
    activeJob = saved;
    return saved;
  }

  async function start(jobOrId, { onUpdate, onLog, onFallback } = {}) {
    if (running) throw new Error('Đang có một hàng đợi dịch chạy. Hãy tạm dừng hoặc chờ hoàn tất.');
    const d = await deps();
    let job = typeof jobOrId === 'string'
      ? await d.getBatchJob?.(jobOrId)
      : (jobOrId ? { ...jobOrId, stats: { ...(jobOrId.stats || {}) }, logs: [...(jobOrId.logs || [])] } : null);
    if (!job?.bookId) throw new Error('Không tìm thấy phiên dịch hàng loạt');

    const book = await d.getBook?.(job.bookId);
    if (!book) throw new Error('Cuốn sách của phiên dịch này không còn trong thư viện');

    const needsBlob = String(book.format || '').toLowerCase() !== 'web';
    const blob = needsBlob ? await d.getBookFile?.(book.id) : null;
    if (needsBlob && !blob) throw new Error('Không tìm thấy dữ liệu tệp sách trên máy');

    const seriesMeta = book.seriesId && d.getSeries
      ? await d.getSeries(book.seriesId).catch(() => null)
      : null;

    running = true;
    pauseRequested = false;
    cancelRequested = false;
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    activeJob = job;

    let source = null;
    const durationsMs = [];
    let consecutiveErrors = 0;
    let runFailedCount = 0;
    let firstFailedIdx = null;

    try {
      source = await d.openChapterSource(book, blob);
      const total = source.totalChapters;
      if (!total) {
        throw new Error('Không tìm thấy chương/nội dung văn bản nào để dịch');
      }
      job.totalChapters = total;
      const range = normalizeRange(job.startIndex, job.endIndex, total);
      job.startIndex = range.startIndex;
      job.endIndex = range.endIndex;
      job.currentIndex = Math.max(range.startIndex, Math.min(range.endIndex + 1, job.currentIndex));
      job.status = 'running';
      job.lastError = '';
      if (d.saveBatchJob) job = await d.saveBatchJob(job);
      activeJob = job;

      pushLog(job, `Bắt đầu dịch "${book.title}" (Chương ${job.currentIndex + 1} → ${job.endIndex + 1}/${total})`, onLog);
      emit(job, { chapterTitle: '', batchDone: 0, batchTotal: 0, etaMs: 0 }, onUpdate);

      for (let idx = job.currentIndex; idx <= job.endIndex; idx++) {
        if (pauseRequested || cancelRequested || signal.aborted) break;

        const chInfo = source.chaptersMeta?.[idx] || { chapterId: `ch:${idx}`, title: `Chương ${idx + 1}` };
        const chapterId = chInfo.chapterId;
        const chStartedAt = Date.now();

        emit(job, {
          currentIndex: idx,
          chapterTitle: chInfo.title || `Chương ${idx + 1}`,
          batchDone: 0,
          batchTotal: 0,
          etaMs: estimateRemainingMs(durationsMs, job.endIndex - idx + 1)
        }, onUpdate);

        let extracted;
        try {
          extracted = await source.getChapterBlocks(idx);
        } catch (err) {
          job.stats.failedChapters += 1;
          runFailedCount += 1;
          if (firstFailedIdx === null) firstFailedIdx = idx;
          pushLog(job, `Lỗi đọc chương ${idx + 1}: ${sanitizeErrorFallback(err)}`, onLog);
          job.currentIndex = idx + 1;
          if (d.saveBatchJob) job = await d.saveBatchJob(job);
          continue;
        }

        const rawBlocks = Array.isArray(extracted?.blocks) ? extracted.blocks : [];
        const rawTitle = String(extracted?.title || chInfo.title || '').trim();
        if (!rawBlocks.length) {
          job.stats.skippedChapters += 1;
          pushLog(
            job,
            extracted?.notCachedOffline
              ? `Bỏ qua chương ${idx + 1} (${rawTitle || chapterId}): chưa tải offline`
              : `Bỏ qua chương ${idx + 1}: không có văn bản`,
            onLog
          );
          job.currentIndex = idx + 1;
          if (d.saveBatchJob) job = await d.saveBatchJob(job);
          continue;
        }

        const items = rawBlocks.map((b, i) => {
          const text = String(b?.text || '').trim();
          return {
            id: String(i),
            text,
            srcHash: d.hashText ? d.hashText(text) : text
          };
        }).filter((it) => it.text.length >= 2);

        if (!items.length) {
          job.stats.skippedChapters += 1;
          job.currentIndex = idx + 1;
          if (d.saveBatchJob) job = await d.saveBatchJob(job);
          continue;
        }

        // Check cached translations in DB by exact segment key (`bookId::chapterId::id`) + `srcHash`
        // (matching translate.js so repeated lines never cause false cache-full skips).
        const cachedByKey = new Map();
        const legacyHashCounts = new Map();
        if (d.getTranslationsByChapter) {
          const existing = await d.getTranslationsByChapter(book.id, chapterId).catch(() => []);
          for (const rec of Array.isArray(existing) ? existing : []) {
            if (rec && typeof rec.dst === 'string' && rec.dst.trim() && rec.srcHash) {
              if (!job.targetLang || !rec.targetLang || rec.targetLang === job.targetLang) {
                if (typeof rec.key === 'string' && rec.key) {
                  cachedByKey.set(rec.key, rec.srcHash);
                } else {
                  legacyHashCounts.set(rec.srcHash, (legacyHashCounts.get(rec.srcHash) || 0) + 1);
                }
              }
            }
          }
        }
        let hitCount = 0;
        for (const it of items) {
          const segKey = `${book.id}::${chapterId}::${it.id}`;
          if (cachedByKey.has(segKey) && cachedByKey.get(segKey) === it.srcHash) {
            hitCount++;
          } else if (legacyHashCounts.get(it.srcHash) > 0) {
            legacyHashCounts.set(it.srcHash, legacyHashCounts.get(it.srcHash) - 1);
            hitCount++;
          }
        }

        let chapterFailed = false;
        let chapterErr = null;

        if (hitCount === items.length) {
          job.stats.skippedChapters += 1;
          job.stats.cachedBlocks += hitCount;
          pushLog(job, `Chương ${idx + 1} (${rawTitle || chapterId}): đã đủ cache (${hitCount} đoạn)`, onLog);
        } else {
          try {
            let memOpts = {};
            if (d.readTimeline && d.translationMemory) {
              const signature = d.hashText
                ? d.hashText(items.map((b) => b.srcHash).join('|'))
                : String(items.length);
              const memory = await d.readTimeline(
                book,
                job.targetLang,
                chapterId,
                signature,
                items.length,
                source.webOrder
              );
              memOpts = d.translationMemory(memory, {
                signal,
                isCurrent: () => !signal.aborted && !pauseRequested && !cancelRequested
              });
            }

            const batchRes = await d.translateBatch(items, {
              bookId: book.id,
              chapterId,
              bookMeta: book,
              seriesMeta,
              signal,
              ...memOpts,
              onProgress: (done, totalItems, hits) => {
                emit(job, {
                  currentIndex: idx,
                  chapterTitle: rawTitle || `Chương ${idx + 1}`,
                  batchDone: done,
                  batchTotal: totalItems,
                  batchHits: hits || 0,
                  etaMs: estimateRemainingMs(durationsMs, job.endIndex - idx + 1)
                }, onUpdate);
              },
              onModelFallback: (info) => {
                const notice = d.formatFallbackNotice ? d.formatFallbackNotice(info) : `Chuyển model dự phòng: ${info?.toModel || ''}`;
                pushLog(job, notice, onLog);
                onFallback?.(info);
              }
            });

            consecutiveErrors = 0;
            const gotCount = batchRes && typeof batchRes.size === 'number' ? batchRes.size : items.length;
            const freshTranslated = Math.max(0, gotCount - hitCount);
            job.stats.cachedBlocks += hitCount;
            job.stats.translatedBlocks += freshTranslated;
            job.stats.completedChapters += 1;
            durationsMs.push(Date.now() - chStartedAt);
            pushLog(job, `Xong chương ${idx + 1} (${rawTitle || chapterId}): +${freshTranslated} mới, ${hitCount} cache`, onLog);
          } catch (err) {
            if (err?.name === 'AbortError' || pauseRequested || cancelRequested) {
              break;
            }
            chapterFailed = true;
            chapterErr = err;
          }
        }

        if (chapterFailed && chapterErr) {
          const safeMsg = d.formatTranslateErrorMessage
            ? d.formatTranslateErrorMessage(chapterErr)
            : sanitizeErrorFallback(chapterErr);
          job.lastError = safeMsg;
          job.stats.failedChapters += 1;
          runFailedCount += 1;
          if (firstFailedIdx === null) firstFailedIdx = idx;
          pushLog(job, `Dừng ở chương ${idx + 1}: ${safeMsg}`, onLog);

          if (isQuotaOrAuthStopError(chapterErr)) {
            job.status = 'paused';
            job.currentIndex = idx;
            if (d.saveBatchJob) job = await d.saveBatchJob(job);
            activeJob = job;
            emit(job, { chapterTitle: rawTitle, etaMs: 0 }, onUpdate);
            return job;
          }

          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            job.status = 'paused';
            job.currentIndex = idx;
            pushLog(job, 'Tạm dừng tự động do lỗi liên tiếp. Kiểm tra mạng/API rồi nhấn Tiếp tục.', onLog);
            if (d.saveBatchJob) job = await d.saveBatchJob(job);
            activeJob = job;
            emit(job, { chapterTitle: rawTitle, etaMs: 0 }, onUpdate);
            return job;
          }
        }

        // Optional chapter title translation (reuses `toc:titles` cache)
        if (
          !chapterFailed &&
          job.translateTitles !== false &&
          rawTitle &&
          !SKIP_TITLE_RE.test(rawTitle) &&
          !pauseRequested &&
          !cancelRequested &&
          !signal.aborted
        ) {
          let titleCached = false;
          const titleHash = d.hashText ? d.hashText(rawTitle) : rawTitle;
          if (d.getTranslationsByChapter) {
            const tocRows = await d.getTranslationsByChapter(book.id, 'toc:titles').catch(() => []);
            titleCached = (Array.isArray(tocRows) ? tocRows : []).some((r) => r?.srcHash === titleHash && r?.dst?.trim());
          }
          if (!titleCached) {
            try {
              await d.translateBatch(
                [{ id: rawTitle, text: rawTitle, srcHash: titleHash }],
                {
                  bookId: book.id,
                  chapterId: 'toc:titles',
                  bookMeta: book,
                  seriesMeta,
                  disableNewTerms: true,
                  autoUpdateSummary: false,
                  signal
                }
              );
            } catch (err) {
              if (err?.name === 'AbortError' || pauseRequested || cancelRequested) break;
              if (isQuotaOrAuthStopError(err)) {
                const safeMsg = d.formatTranslateErrorMessage
                  ? d.formatTranslateErrorMessage(err)
                  : sanitizeErrorFallback(err);
                job.lastError = safeMsg;
                job.status = 'paused';
                job.currentIndex = idx + 1;
                pushLog(job, `Tạm dừng khi dịch tiêu đề chương ${idx + 1}: ${safeMsg}`, onLog);
                if (d.saveBatchJob) job = await d.saveBatchJob(job);
                activeJob = job;
                emit(job, { chapterTitle: rawTitle, etaMs: 0 }, onUpdate);
                return job;
              }
              pushLog(job, `Bỏ qua tiêu đề chương ${idx + 1}: ${sanitizeErrorFallback(err)}`, onLog);
            }
          }
        }

        if (!chapterFailed) {
          job.currentIndex = idx + 1;
        }
        job.updatedAt = Date.now();
        if (d.saveBatchJob) job = await d.saveBatchJob(job);
        activeJob = job;
        emit(job, {
          chapterTitle: rawTitle,
          etaMs: estimateRemainingMs(durationsMs, job.endIndex - idx)
        }, onUpdate);
      }

      if (cancelRequested) {
        job.status = 'cancelled';
        pushLog(job, 'Đã hủy hàng đợi. Các chương đã dịch vẫn được giữ nguyên.', onLog);
      } else if (pauseRequested || signal.aborted) {
        job.status = 'paused';
        pushLog(job, `Đã tạm dừng ở chương ${Math.min(job.currentIndex + 1, job.endIndex + 1)}. Có thể tiếp tục bất kỳ lúc nào.`, onLog);
      } else if (runFailedCount > 0 || job.currentIndex <= job.endIndex) {
        job.status = 'paused';
        if (firstFailedIdx !== null) job.currentIndex = firstFailedIdx;
        pushLog(job, `Tạm dừng vì có ${Math.max(1, runFailedCount)} chương lỗi (bắt đầu từ chương ${job.currentIndex + 1}). Nhấn Tiếp tục để dịch bù.`, onLog);
      } else if (job.currentIndex > job.endIndex) {
        job.status = 'completed';
        pushLog(job, `Hoàn tất hàng đợi! Đã dịch ${job.stats.completedChapters} chương, bỏ qua ${job.stats.skippedChapters} chương.`, onLog);
      }

      if (d.saveBatchJob) job = await d.saveBatchJob(job);
      activeJob = job;
      emit(job, { chapterTitle: '', batchDone: 0, batchTotal: 0, etaMs: 0 }, onUpdate);
      return job;
    } catch (err) {
      if (cancelRequested) {
        job.status = 'cancelled';
        pushLog(job, 'Đã hủy hàng đợi.', onLog);
      } else if (pauseRequested || err?.name === 'AbortError') {
        job.status = 'paused';
        pushLog(job, 'Đã tạm dừng hàng đợi.', onLog);
      } else {
        const safeMsg = d.formatTranslateErrorMessage
          ? d.formatTranslateErrorMessage(err)
          : sanitizeErrorFallback(err);
        job.status = isQuotaOrAuthStopError(err) ? 'paused' : 'error';
        job.lastError = safeMsg;
        pushLog(job, `Lỗi: ${safeMsg}`, onLog);
      }
      if (d.saveBatchJob) job = await d.saveBatchJob(job);
      activeJob = job;
      emit(job, { chapterTitle: '', etaMs: 0 }, onUpdate);
      return job;
    } finally {
      try { source?.close?.(); } catch (_) {}
      running = false;
      activeAbort = null;
      pauseRequested = false;
      cancelRequested = false;
    }
  }

  function pause() {
    if (!running) return false;
    pauseRequested = true;
    try { activeAbort?.abort(); } catch (_) {}
    return true;
  }

  function cancel() {
    if (!running) return false;
    cancelRequested = true;
    try { activeAbort?.abort(); } catch (_) {}
    return true;
  }

  async function listSavedJobs() {
    const d = await deps();
    return d.listBatchJobs ? await d.listBatchJobs() : [];
  }

  async function removeJob(id) {
    const d = await deps();
    if (d.deleteBatchJob && id) await d.deleteBatchJob(id);
    if (activeJob?.id === id) activeJob = null;
  }

  return {
    createJob,
    start,
    pause,
    cancel,
    isRunning: () => running,
    getActiveJob: () => activeJob,
    listSavedJobs,
    removeJob
  };
}
