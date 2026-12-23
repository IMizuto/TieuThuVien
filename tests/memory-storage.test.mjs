// Exercise repository reads/writes and the translation pipeline with an in-memory
// request adapter. This does not emulate browser quota errors or transaction locking.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveMemory, listMemory, putTranslation, putTranslationsBatch, getTranslation,
  makeSegmentKey, makeChapterKey, dumpBackupData, deleteBook, restoreBook } from '../js/db.js';
import { readTimeline, translationMemory } from '../js/memory-store.js';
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
