// Exercise repository reads/writes and the translation pipeline with an in-memory
// request adapter. This does not emulate browser quota errors or transaction locking.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveMemory, listMemory, clearAutoMemory, putTranslation, putTranslationsBatch, getTranslation,
  makeSegmentKey, makeChapterKey, dumpBackupData, deleteBook, restoreBook, planSmartMerge,
  listGlossary, putGlossaryBatch, deleteGlossaryByBook, replaceGlossaryByBook,
  saveBatchJob, getBatchJob } from '../js/db.js';
import { readTimeline, translationMemory } from '../js/memory-store.js';
import { eventsAt } from '../js/story-memory.js';
import { translateBatch, hashText } from '../js/translate.js';

function setupStorage() {
  const stores = new Map();
  const request = result => {
    const req = { result: structuredClone(result) };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const db = {
    objectStoreNames: { contains: k => stores.has(k) },
    createObjectStore(name, { keyPath }) {
      const map = new Map();
      const store = {
        createIndex() {},
        get: k => request(map.get(k)),
        getKey: k => request(map.has(k) ? k : undefined),
        put: v => map.set(v[keyPath], structuredClone(v)),
        delete: k => map.delete(k),
        getAll: () => request([...map.values()]),
        index: k => ({ getAll: v => request([...map.values()].filter(r => r[k] === v)) })
      };
      stores.set(name, store);
      return store;
    },
    transaction() {
      const tx = { objectStore: name => stores.get(name) };
      setImmediate(() => tx.oncomplete?.());
      return tx;
    }
  };
  db.createObjectStore('books', { keyPath: 'id' }).put({ id: 'B', title: 'Fixture' });
  globalThis.indexedDB = {
    open() {
      const req = { result: db };
      queueMicrotask(() => { req.onupgradeneeded(); req.onsuccess(); });
      return req;
    }
  };
}
setupStorage();
const pos = { bookId: 'B', chapterId: 'sec:1', targetLang: 'vi', order: 1 };
const base = { ...pos, kind: 'summary', text: 'chapter two' };

test('optimistic writes protect manual summaries, stale responses, aborted requests and removed books', async () => {
  const user = await saveMemory({ ...base, manual: true }, { expected: 0 });
  assert.ok(user);
  assert.equal(await saveMemory(base, { expected: 0 }), null);
  assert.equal(await saveMemory(base, { automatic: true, expected: user.updatedAt }), null);
  assert.equal(await saveMemory(base, { signal: AbortSignal.abort() }), null);
  assert.equal(await saveMemory({ ...base, bookId: 'gone' }), null);
  assert.equal((await listMemory('B', 'vi'))[0].manual, true);
  assert.deepEqual(await listMemory('B', 'en'), []);
});

test('draft, auto-learned update, final snapshot, delete and undo round-trip', async () => {
  const chapterId = 'sec:2';
  const load = () => readTimeline({ id: 'B' }, 'vi', chapterId, 'source', 5);
  const opts = translationMemory(await load(), { isCurrent: () => true });
  await opts.onMemoryProgress('partial', 2);
  assert.equal((await load()).draft.next, 2);
  assert.ok(!(await dumpBackupData()).storyMemory.some(r => r.kind === 'draft'));
  await opts.onMemoryUpdate({ evidence: 2, from: 'X', to: 'Rimuru', self: 'tôi', call: 'ngài', start: 3, text: 'ally' });
  const loaded = await load();
  assert.equal(loaded.events.length, 1);
  assert.equal(loaded.events[0].manual, false);
  assert.equal(loaded.events[0].pending, false);
  assert.ok(loaded.events[0].slot.startsWith('event:auto:'));
  await opts.onMemoryProgress('complete', 5);
  assert.equal((await load()).draft, null);
  const snapshot = await deleteBook('B');
  assert.deepEqual(await listMemory('B', 'vi'), []);
  await restoreBook(snapshot);
  assert.equal((await load()).summary.text, 'complete');
  const later = translationMemory(await load(), { isCurrent: () => false });
  await later.onMemoryProgress('wrong tab', 5);
  assert.equal((await load()).summary.text, 'complete');
});

test('missing block 2 sees only block 1, cached manual edits survive, full cache is free', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({ id: String(i), text: 'same text' }));
  const records = items.map(({ id, text }) => ({
    ...pos, key: makeSegmentKey('B', pos.chapterId, id), chapterKey: makeChapterKey('B', pos.chapterId),
    id, manual: true, srcHash: hashText(text), dst: 'saved ' + id
  }));
  await putTranslationsBatch(records.filter(r => r.id !== '1'));
  const late = { ...records[0], dst: 'late', manual: false };
  await putTranslation(late);
  await putTranslationsBatch([late]);
  assert.equal((await getTranslation(late.key)).dst, 'saved 0');
  const prompts = [];
  const opts = {
    ...pos, provider: 'ollama', model: 'mock', glossaryItems: [], retryDelays: [],
    memory: await readTimeline({ id: 'B' }, 'vi', pos.chapterId, 'source', 5),
    updateStorySummary: true, onMemoryProgress: () => assert.fail('gap must not produce summary'),
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      prompts.push(JSON.parse(payload.messages[1].content));
      return Response.json({ message: { content: JSON.stringify({
        items: [{ id: '1', vi: 'new' }], story_summary: 'wrong'
      }) } });
    }
  };
  await translateBatch(items, opts);
  await translateBatch(items, opts);
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].items.map(r => r.id), ['1']);
  assert.deepEqual(prompts[0].context_prev.map(r => r.vi), ['saved 0']);
  assert.equal(prompts[0].story_summary_prev, undefined);
});

test('regression B: changed sourceHash persists across next chapter, reload and backup restore', async () => {
  const book = { id: 'B', title: 'Fixture', fingerprint: 'fp-b' };
  const ch1 = { bookId: 'B', targetLang: 'vi', chapterId: 'sec:1', order: 1, sourceHash: 'v1' };
  const saved = await saveMemory({
    ...ch1, kind: 'event', slot: 'event:stale-b', start: 3,
    from: 'X', to: 'Rimuru', text: 'ally', pending: false
  });
  assert.ok(saved);

  const localChanged = await readTimeline(book, 'vi', 'sec:1', 'v2', 10);
  assert.equal(eventsAt(localChanged, 5).length, 0);

  const following = await readTimeline(book, 'vi', 'sec:2', 's2-v1', 10);
  assert.equal(eventsAt(following, 0).length, 0);

  const backup = await dumpBackupData();
  const plan = planSmartMerge(
    { books: [{ id: 'B2', title: 'Fixture', fingerprint: 'fp-b' }], storyMemory: [] },
    { ...backup, books: [book] }
  );
  assert.ok(plan.memoryToPut.some(r => r.kind === 'source' && r.chapterId === 'sec:1' && r.sourceHash === 'v2'));
});

test('glossary replace and clear affect only target scope, reject empty input, and restore from backup', async () => {
  await putGlossaryBatch([
    { id: 'g-b1', bookId: 'B', src: 'リムル', dst: 'Rimuru', aliases: ['リムルン'], aliasMeta: { 'リムルン': { kind: 'spelling' } } },
    { id: 'g-b2', bookId: 'B', src: 'シオン', dst: 'Shion' },
    { id: 'g-s1', bookId: 'series:s1', src: 'テンペスト', dst: 'Tempest' },
    { id: 'g-all', bookId: '*', src: '魔王', dst: 'Ma Vương' }
  ]);

  await assert.rejects(() => replaceGlossaryByBook('B', []), /Không có mục glossary/);
  assert.equal((await listGlossary('B')).filter(it => it.bookId === 'B').length, 2);

  const rep = await replaceGlossaryByBook('B', [{ src: 'ベニマル', dst: 'Benimaru' }]);
  assert.equal(rep.deleted, 2);
  assert.equal(rep.inserted, 1);
  assert.deepEqual((await listGlossary('B')).filter(it => it.bookId === 'B').map(it => it.src), ['ベニマル']);
  assert.equal((await listGlossary('series:s1')).filter(it => it.bookId === 'series:s1').length, 1);
  assert.equal((await listGlossary('*')).filter(it => it.bookId === '*').length, 1);

  await deleteGlossaryByBook('B');
  assert.equal((await listGlossary('B')).filter(it => it.bookId === 'B').length, 0);
  assert.equal((await listGlossary('*')).filter(it => it.bookId === '*').length, 1);

  await putGlossaryBatch(rep.backup);
  const restored = (await listGlossary('B')).filter(it => it.bookId === 'B');
  assert.equal(restored.length, 2);
  assert.equal(restored.find(it => it.id === 'g-b1')?.aliasMeta?.['リムルン']?.kind, 'spelling');
});

test('agent memory auto-learning: deduplicates slot, respects abort/stale/manual lock, and clearAutoMemory spares manual and other chapters', async () => {
  const ch1 = 'sec:10';
  const ch2 = 'sec:11';
  const loadCh1 = () => readTimeline({ id: 'B' }, 'vi', ch1, 'h1', 6);
  const loadCh2 = () => readTimeline({ id: 'B' }, 'vi', ch2, 'h2', 6);

  const savedEvents = [];
  const mem1 = await loadCh1();
  const opts1 = translationMemory(mem1, {
    isCurrent: () => true,
    onMemoryUpdated: row => savedEvents.push(row)
  });

  const saved1 = await opts1.onMemoryUpdate({ evidence: 1, from: 'A', to: 'B', self: 'tôi', call: 'cậu', start: 2, text: 'đổi xưng hô' });
  const dup = await opts1.onMemoryUpdate({ evidence: 1, from: 'A', to: 'B', self: 'tao', call: 'mày', start: 2, text: 'trùng slot' });
  assert.ok(saved1);
  assert.equal(dup, null);
  assert.equal(savedEvents.length, 1);

  const abortedOpts = translationMemory(await loadCh1(), {
    signal: AbortSignal.abort(),
    isCurrent: () => true,
    onMemoryUpdated: row => savedEvents.push(row)
  });
  await abortedOpts.onMemoryUpdate({ evidence: 2, from: 'C', to: 'D', self: 'em', call: 'anh', start: 3, text: 'bị hủy' });
  assert.equal(savedEvents.length, 1);

  const staleOpts = translationMemory(await loadCh1(), {
    isCurrent: () => false,
    onMemoryUpdated: row => savedEvents.push(row)
  });
  await staleOpts.onMemoryUpdate({ evidence: 3, from: 'E', to: 'F', self: 'con', call: 'chú', start: 4, text: 'đã đổi chương' });
  assert.equal(savedEvents.length, 1);

  // Lock the auto-learned item manually -> later auto-update cannot overwrite it.
  const locked = await saveMemory({ ...saved1, manual: true, self: 'mình', call: 'bạn' }, { expected: saved1.updatedAt });
  assert.ok(locked);
  const overwrite = await saveMemory({ ...saved1, manual: false, self: 'tao', call: 'mày' }, { automatic: true, expected: locked.updatedAt });
  assert.equal(overwrite, null);

  // Add a second auto-learned item and a manual summary in ch1, plus an auto-learned item in ch2.
  await opts1.onMemoryUpdate({ evidence: 4, from: 'M', to: 'N', self: 'cháu', call: 'bác', start: 5, text: 'ai khác trong ch1' });
  await saveMemory({ bookId: 'B', targetLang: 'vi', chapterId: ch1, order: 10, kind: 'summary', text: 'tóm tắt tay ch1', manual: true });
  const opts2 = translationMemory(await loadCh2(), { isCurrent: () => true });
  await opts2.onMemoryUpdate({ evidence: 0, from: 'X', to: 'Y', self: 'tôi', call: 'ngài', start: 1, text: 'chương khác' });

  const cleared = await clearAutoMemory('B', 'vi', { chapterId: ch1 });
  assert.equal(cleared.cleared, 1);

  const after1 = await loadCh1();
  const ch1Events = after1.current.filter(r => r.kind === 'event' && !r.deleted);
  assert.equal(ch1Events.length, 1);
  assert.equal(ch1Events[0].manual, true);
  assert.equal(ch1Events[0].self, 'mình');
  assert.equal(after1.summary.text, 'tóm tắt tay ch1');

  const after2 = await loadCh2();
  const ch2Auto = after2.current.filter(r => r.kind === 'event' && !r.deleted && !r.manual);
  assert.equal(ch2Auto.length, 1);
});

test('deleteBook and restoreBook preserve batchJobs progress for undo', async () => {
  const job = await saveBatchJob({
    id: 'batch-undo-1',
    bookId: 'B',
    bookTitle: 'Fixture',
    format: 'epub',
    startIndex: 0,
    endIndex: 9,
    currentIndex: 4,
    totalChapters: 10,
    status: 'paused'
  });
  assert.equal((await getBatchJob(job.id))?.currentIndex, 4);

  const snap = await deleteBook('B');
  assert.ok(snap);
  assert.equal(snap.batchJobs.length, 1);
  assert.equal(await getBatchJob(job.id), null);

  await restoreBook(snap);
  const restored = await getBatchJob(job.id);
  assert.equal(restored?.currentIndex, 4);
  assert.equal(restored?.status, 'paused');
});
