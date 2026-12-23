// Exercise repository reads/writes and the translation pipeline with an in-memory
// request adapter. This does not emulate browser quota errors or transaction locking.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveMemory, listMemory, putTranslation, putTranslationsBatch, getTranslation,
  makeSegmentKey, makeChapterKey, dumpBackupData, deleteBook, restoreBook, planSmartMerge,
  listGlossary, putGlossaryBatch, deleteGlossaryByBook, replaceGlossaryByBook } from '../js/db.js';
import { readTimeline, translationMemory, countPendingMemory } from '../js/memory-store.js';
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

test('draft, suggestion, final snapshot, delete and undo round-trip', async () => {
  const chapterId = 'sec:2';
  await saveMemory({ ...pos, kind: 'settings', suggest: true });
  const load = () => readTimeline({ id: 'B' }, 'vi', chapterId, 'source', 5);
  const opts = translationMemory(await load(), { isCurrent: () => true });
  await opts.onMemoryProgress('partial', 2);
  assert.equal((await load()).draft.next, 2);
  assert.ok(!(await dumpBackupData()).storyMemory.some(r => r.kind === 'draft'));
  await opts.onMemorySuggestion({ evidence: 2, from: 'X', to: 'Rimuru', start: 3, text: 'ally' });
  assert.equal((await load()).events.length, 0);
  assert.ok((await load()).current.some(r => r.pending));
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

test('pending memory alerts: count splits current vs other chapters and onSuggestionSaved fires only on new writes', async () => {
  const ch1 = 'sec:10';
  const ch2 = 'sec:11';
  await saveMemory({ bookId: 'B', targetLang: 'vi', chapterId: ch1, order: 10, kind: 'settings', suggest: true });

  const loadCh1 = () => readTimeline({ id: 'B' }, 'vi', ch1, 'h1', 6);
  const loadCh2 = () => readTimeline({ id: 'B' }, 'vi', ch2, 'h2', 6);

  const savedEvents = [];
  const mem1 = await loadCh1();
  const baseOtherCh1 = mem1.pending.other;
  const opts1 = translationMemory(mem1, {
    isCurrent: () => true,
    onSuggestionSaved: row => savedEvents.push(row)
  });

  await opts1.onMemorySuggestion({ evidence: 1, from: 'A', to: 'B', start: 2, text: 'đổi xưng hô' });
  await opts1.onMemorySuggestion({ evidence: 1, from: 'A', to: 'B', start: 2, text: 'trùng slot' });
  assert.equal(savedEvents.length, 1);

  const abortedEvents = [];
  const abortedOpts = translationMemory(await loadCh1(), {
    signal: AbortSignal.abort(),
    isCurrent: () => true,
    onSuggestionSaved: row => abortedEvents.push(row)
  });
  await abortedOpts.onMemorySuggestion({ evidence: 2, from: 'C', to: 'D', start: 3, text: 'bị hủy' });
  assert.equal(abortedEvents.length, 0);

  const staleEvents = [];
  const staleOpts = translationMemory(await loadCh1(), {
    isCurrent: () => false,
    onSuggestionSaved: row => staleEvents.push(row)
  });
  await staleOpts.onMemorySuggestion({ evidence: 3, from: 'E', to: 'F', start: 4, text: 'đã đổi chương' });
  assert.equal(staleEvents.length, 0);

  const mem2 = await loadCh2();
  const opts2 = translationMemory(mem2, {
    isCurrent: () => true,
    onSuggestionSaved: row => savedEvents.push(row)
  });
  await opts2.onMemorySuggestion({ evidence: 0, from: 'X', to: 'Y', start: 1, text: 'chương khác' });
  assert.equal(savedEvents.length, 2);

  // Deleted pending row must not be counted.
  await saveMemory({ ...savedEvents[0], deleted: true, pending: true }, { expected: savedEvents[0].updatedAt });
  await opts1.onMemorySuggestion({ evidence: 4, from: 'M', to: 'N', start: 5, text: 'còn chờ ở ch1' });

  const after1 = await loadCh1();
  assert.equal(after1.pending.chapter, 1);
  assert.equal(after1.pending.other, baseOtherCh1 + 1);
  assert.equal(after1.pending.total, baseOtherCh1 + 2);
  assert.ok(after1.pending.otherChapters.some(c => c.label === 'Chương 12'));

  const after2 = await loadCh2();
  assert.equal(after2.pending.chapter, 1);
  assert.equal(after2.pending.other, baseOtherCh1 + 1);
  assert.ok(after2.pending.otherChapters.some(c => c.label === 'Chương 11'));

  const direct = countPendingMemory([
    { kind: 'event', chapterId: 'pdf:p3', order: 2, pending: true, deleted: false },
    { kind: 'event', chapterId: 'pdf:p1', order: 0, pending: false, deleted: false },
    { kind: 'event', chapterId: 'pdf:p4', order: 3, pending: true, deleted: true }
  ], 'pdf:p1');
  assert.equal(direct.chapter, 0);
  assert.equal(direct.other, 1);
  assert.equal(direct.otherChapters[0].label, 'Trang 3');
});
