import assert from 'node:assert/strict';
import { getTranslationsByChapter, makeChapterKey } from '../js/db.js';
import {
  isQuotaOrAuthStopError,
  estimateRemainingMs,
  normalizeRange,
  createBatchTranslateEngine
} from '../js/batch-translate.js';

// Contract check: db.getTranslationsByChapter expects (bookId, chapterId)
assert.equal(getTranslationsByChapter.length, 2);

function fakeHash(s) {
  return `h:${String(s || '').length}:${String(s || '').slice(0, 12)}`;
}

function makeFakeDeps({ chapters, initialTranslations = [], translateImpl, initialJobs = [] }) {
  const jobs = new Map(initialJobs.map((j) => [j.id, structuredClone(j)]));
  const trRows = [...initialTranslations];
  const calls = [];
  const timelineCalls = [];
  let sourceClosed = 0;

  const book = { id: 'book-1', title: 'Phàm Nhân Tu Tiên', format: 'epub' };

  const deps = {
    getBook: async (id) => (id === book.id ? book : null),
    getBookFile: async () => ({ size: 10 }),
    getSeries: async () => null,
    getTranslationsByChapter: async (bookId, chapterId) => {
      assert.equal(typeof bookId, 'string');
      assert.ok(!bookId.includes('::'), `bookId must not be pre-joined chapterKey: ${bookId}`);
      assert.equal(typeof chapterId, 'string');
      const chKey = makeChapterKey(bookId, chapterId);
      return trRows.filter((r) => r.chapterKey === chKey);
    },
    getBatchJob: async (id) => (jobs.has(id) ? structuredClone(jobs.get(id)) : null),
    listBatchJobs: async () => [...jobs.values()].map((j) => structuredClone(j)),
    saveBatchJob: async (job) => {
      const saved = structuredClone({ ...job, updatedAt: Date.now() });
      jobs.set(saved.id, saved);
      return structuredClone(saved);
    },
    deleteBatchJob: async (id) => { jobs.delete(id); },
    uid: (p) => `${p}-test-1`,
    hashText: fakeHash,
    getTranslatePrefs: () => ({ targetLang: 'vi' }),
    resolveEffectiveTranslatePrefs: ({ globalPrefs }) => ({ targetLang: globalPrefs.targetLang }),
    formatTranslateErrorMessage: (err) => String(err?.message || err).replace(/AIza[0-9A-Za-z_-]{16,}/g, '[ĐÃ ẨN KHÓA]'),
    formatFallbackNotice: ({ toModel }) => `Fallback -> ${toModel}`,
    readTimeline: async (b, lang, chapterId) => {
      timelineCalls.push({ bookId: b.id, lang, chapterId });
      return { base: { bookId: b.id, chapterId }, current: [], settings: {} };
    },
    translationMemory: () => ({ updateStorySummary: true }),
    openChapterSource: async () => ({
      totalChapters: chapters.length,
      chaptersMeta: chapters.map((ch, idx) => ({ index: idx, chapterId: ch.chapterId, title: ch.title })),
      webOrder: null,
      getChapterBlocks: async (idx) => ({ blocks: chapters[idx].blocks, title: chapters[idx].title }),
      close: () => { sourceClosed++; }
    }),
    translateBatch: async (items, opts) => {
      calls.push({ chapterId: opts.chapterId, count: items.length, disableNewTerms: opts.disableNewTerms });
      const res = await translateImpl(items, opts, trRows);
      return res;
    }
  };

  return { deps, book, jobs, trRows, calls, timelineCalls, getSourceClosed: () => sourceClosed };
}

// 1. Pure helpers
assert.equal(isQuotaOrAuthStopError({ status: 429 }), true);
assert.equal(isQuotaOrAuthStopError({ status: 401 }), true);
assert.equal(isQuotaOrAuthStopError(new Error('HTTP 429 quota exceeded')), true);
assert.equal(isQuotaOrAuthStopError(new Error('Thiếu API key')), true);
assert.equal(isQuotaOrAuthStopError(new Error('Network timeout')), false);
assert.equal(estimateRemainingMs([1000, 3000], 4), 8000);
assert.deepEqual(normalizeRange(-5, 99, 10), { startIndex: 0, endIndex: 9 });
assert.deepEqual(normalizeRange(5, 2, 10), { startIndex: 5, endIndex: 5 });

// 2. Sequential 3 chapters: ch2 already fully cached -> skipped body, toc:titles translated
const chData = [
  { chapterId: 'sec:0', title: '第一章 初入', blocks: [{ tag: 'p', text: 'Đoạn một chương một dài.' }, { tag: 'p', text: 'Đoạn hai chương một dài.' }] },
  { chapterId: 'sec:1', title: '第二章 考验', blocks: [{ tag: 'p', text: 'Đoạn một chương hai đã dịch.' }] },
  { chapterId: 'sec:2', title: '第三章 离去', blocks: [{ tag: 'p', text: 'Đoạn một chương ba dài.' }] }
];

const preCached = [
  {
    chapterKey: 'book-1::sec:1',
    srcHash: fakeHash('Đoạn một chương hai đã dịch.'),
    dst: 'Bản dịch sẵn chương hai.',
    targetLang: 'vi'
  }
];

{
  const env = makeFakeDeps({
    chapters: chData,
    initialTranslations: preCached,
    translateImpl: async (items, opts, trRows) => {
      const m = new Map();
      for (const it of items) {
        const dst = `VI:${it.text}`;
        trRows.push({ chapterKey: `book-1::${opts.chapterId}`, srcHash: it.srcHash || fakeHash(it.text), dst, targetLang: 'vi' });
        m.set(it.id, { dst });
      }
      return m;
    }
  });
  const engine = createBatchTranslateEngine(env.deps);
  const job = await engine.createJob({ book: env.book, startIndex: 0, endIndex: 2, totalChapters: 3, translateTitles: true });
  const done = await engine.start(job);

  assert.equal(done.status, 'completed');
  assert.equal(done.stats.completedChapters, 2);
  assert.equal(done.stats.skippedChapters, 1);
  assert.equal(done.stats.cachedBlocks, 1);
  assert.equal(done.stats.translatedBlocks, 3);
  assert.equal(env.getSourceClosed(), 1);
  // sec:1 body should NOT be sent to translateBatch
  assert.ok(!env.calls.some((c) => c.chapterId === 'sec:1'));
  // toc:titles called for chapters
  assert.ok(env.calls.some((c) => c.chapterId === 'toc:titles' && c.disableNewTerms === true));
  // readTimeline invoked for translated body chapters
  assert.deepEqual(env.timelineCalls.map((t) => t.chapterId), ['sec:0', 'sec:2']);
}

// 3. Pause mid-chapter 2 -> reload new engine from saved store -> resume from chapter 2
{
  let engineRef = null;
  let pausedOnce = false;
  const env = makeFakeDeps({
    chapters: chData,
    translateImpl: async (items, opts, trRows) => {
      if (opts.chapterId === 'sec:1' && !pausedOnce) {
        pausedOnce = true;
        engineRef.pause();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const m = new Map();
      for (const it of items) {
        const dst = `VI:${it.text}`;
        trRows.push({ chapterKey: `book-1::${opts.chapterId}`, srcHash: it.srcHash || fakeHash(it.text), dst, targetLang: 'vi' });
        m.set(it.id, { dst });
      }
      return m;
    }
  });
  engineRef = createBatchTranslateEngine(env.deps);
  const job = await engineRef.createJob({ book: env.book, startIndex: 0, endIndex: 2, totalChapters: 3, translateTitles: false });
  const paused = await engineRef.start(job);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.currentIndex, 1);

  // Simulate app restart with a fresh engine instance reading persisted job
  const engine2 = createBatchTranslateEngine(env.deps);
  const savedList = await engine2.listSavedJobs();
  assert.equal(savedList.length, 1);
  const resumed = await engine2.start(savedList[0].id);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.currentIndex, 3);
  assert.equal(resumed.stats.completedChapters, 3);
}

// 4. Cancel preserves already translated cache
{
  let engineRef = null;
  const env = makeFakeDeps({
    chapters: chData,
    translateImpl: async (items, opts, trRows) => {
      if (opts.chapterId === 'sec:1') {
        engineRef.cancel();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const m = new Map();
      for (const it of items) {
        trRows.push({ chapterKey: `book-1::${opts.chapterId}`, srcHash: it.srcHash || fakeHash(it.text), dst: `VI:${it.text}`, targetLang: 'vi' });
        m.set(it.id, { dst: `VI:${it.text}` });
      }
      return m;
    }
  });
  engineRef = createBatchTranslateEngine(env.deps);
  const job = await engineRef.createJob({ book: env.book, startIndex: 0, endIndex: 2, totalChapters: 3, translateTitles: false });
  const cancelled = await engineRef.start(job);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(env.trRows.length, 2); // sec:0 cache kept intact
}

// 5. HTTP 429 / 401 with leaked API key pattern -> auto-pause immediately & redact secret
{
  const env = makeFakeDeps({
    chapters: chData,
    translateImpl: async () => {
      const err = new Error('HTTP 429 quota exceeded with key AIzaSySecretKey1234567890abcdef');
      err.status = 429;
      throw err;
    }
  });
  const engine = createBatchTranslateEngine(env.deps);
  const job = await engine.createJob({ book: env.book, startIndex: 0, endIndex: 2, totalChapters: 3, translateTitles: false });
  const stopped = await engine.start(job);
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.currentIndex, 0);
  assert.equal(env.calls.length, 1);
  assert.ok(!stopped.lastError.includes('AIzaSySecretKey'));
  assert.ok(stopped.lastError.includes('[ĐÃ ẨN KHÓA]'));
}

// 6. (#5) Repeated identical lines must match exact `bookId::chapterId::id` key, not a hash Set
{
  const repeatedCh = [
    { chapterId: 'sec:0', title: '第一章', blocks: [{ tag: 'p', text: 'Vâng.' }, { tag: 'p', text: 'Vâng.' }] }
  ];
  const partialCache = [
    {
      key: 'book-1::sec:0::0',
      chapterKey: 'book-1::sec:0',
      srcHash: fakeHash('Vâng.'),
      dst: 'Vâng ạ.',
      targetLang: 'vi'
    }
  ];
  const env = makeFakeDeps({
    chapters: repeatedCh,
    initialTranslations: partialCache,
    translateImpl: async (items, opts, trRows) => {
      const m = new Map();
      for (const it of items) {
        trRows.push({
          key: `book-1::${opts.chapterId}::${it.id}`,
          chapterKey: `book-1::${opts.chapterId}`,
          srcHash: it.srcHash,
          dst: 'Vâng ạ.',
          targetLang: 'vi'
        });
        m.set(it.id, { dst: 'Vâng ạ.' });
      }
      return m;
    }
  });
  const engine = createBatchTranslateEngine(env.deps);
  const job = await engine.createJob({ book: env.book, startIndex: 0, endIndex: 0, totalChapters: 1, translateTitles: false });
  const done = await engine.start(job);
  assert.equal(done.status, 'completed');
  assert.equal(done.stats.skippedChapters, 0);
  assert.ok(env.calls.some((c) => c.chapterId === 'sec:0'));
}

// 7. (#3a) Single network error on the LAST chapter must pause (never stay stuck at 'running')
{
  const env = makeFakeDeps({
    chapters: chData.slice(0, 2),
    translateImpl: async (items, opts, trRows) => {
      if (opts.chapterId === 'sec:1') {
        throw new Error('Network timeout');
      }
      const m = new Map();
      for (const it of items) {
        trRows.push({ key: `book-1::${opts.chapterId}::${it.id}`, chapterKey: `book-1::${opts.chapterId}`, srcHash: it.srcHash, dst: `VI:${it.text}`, targetLang: 'vi' });
        m.set(it.id, { dst: `VI:${it.text}` });
      }
      return m;
    }
  });
  const engine = createBatchTranslateEngine(env.deps);
  const job = await engine.createJob({ book: env.book, startIndex: 0, endIndex: 1, totalChapters: 2, translateTitles: false });
  const stopped = await engine.start(job);
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.currentIndex, 1);
  assert.ok(stopped.lastError.includes('Network timeout'));
}

// 8. (#3b) Single error on a middle chapter + success on last -> pause at failed chapter, then resume cleanly
{
  let failOnce = true;
  const env = makeFakeDeps({
    chapters: chData,
    translateImpl: async (items, opts, trRows) => {
      if (opts.chapterId === 'sec:1' && failOnce) {
        failOnce = false;
        throw new Error('Transient 502');
      }
      const m = new Map();
      for (const it of items) {
        trRows.push({ key: `book-1::${opts.chapterId}::${it.id}`, chapterKey: `book-1::${opts.chapterId}`, srcHash: it.srcHash, dst: `VI:${it.text}`, targetLang: 'vi' });
        m.set(it.id, { dst: `VI:${it.text}` });
      }
      return m;
    }
  });
  const engine = createBatchTranslateEngine(env.deps);
  const job = await engine.createJob({ book: env.book, startIndex: 0, endIndex: 2, totalChapters: 3, translateTitles: false });
  const paused = await engine.start(job);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.currentIndex, 1);

  const resumed = await engine.start(paused.id);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.currentIndex, 3);
}

console.log('TEST_BATCH_TRANSLATE_OK');
