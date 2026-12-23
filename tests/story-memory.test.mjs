// Run with node --test tests/story-memory.test.mjs. No network or API key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, eventsAt, normalizeMemory, orderOf, previousVolume, sceneContext } from '../js/story-memory.js';
import { sceneGlossary } from '../js/glossary.js';
import { translationMemory } from '../js/memory-store.js';
import { buildGeminiBatchSchema, hashText, lookupCachedChapterItems, orderedChunks, translateBatch } from '../js/translate.js';
import { makeSegmentKey, planSmartMerge } from '../js/db.js';

const pos = { bookId: 'book', chapterId: 'sec:9', order: 9, targetLang: 'vi', sourceHash: 'abc' };
const summary = (order, text, props) => normalizeMemory({ ...pos, chapterId: 'sec:' + order, order,
  kind: 'summary', text, updatedAt: order + 10, ...props });
const event = (start, props) => normalizeMemory({ ...pos, kind: 'event', slot: 'event:' + start, start,
  from: 'X', to: 'Rimuru', text: 'allies', updatedAt: 21, ...props });
const timeline = (...rows) => ({ ...buildTimeline(rows, pos), base: pos, length: 5 });
const items = Array.from({ length: 5 }, (_, i) => ({ id: String(i), text: 'X リムル ' + i }));
const glossaryItems = [
  { src: 'リムル', dst: 'Rimuru', aliases: ['FUTURE_ALIAS'], note: 'FUTURE_ROLE' },
  { src: '別名', dst: 'FUTURE_NAME', pinned: true }
];

// Exercise the public translation path with an in-process model response.
async function run(memory, input = items, opts = {}, memoryUpdates = []) {
  const sent = [], written = [], updates = [];
  await translateBatch(input, {
    provider: 'ollama', model: 'mock', bookId: pos.bookId, chapterId: pos.chapterId,
    glossaryItems, autoLearnGlossary: false, batchDelayMs: 0, retryDelays: [],
    memory, storySummary: 'FUTURE_LEGACY', initialContext: [{ src: 'late', vi: 'FUTURE_CACHE' }],
    autoUpdateSummary: true, updateStorySummary: true,
    onMemoryProgress: (text, next) => written.push([text, next]),
    onMemoryUpdate: e => updates.push(e),
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      const prompt = JSON.parse(payload.messages[1].content);
      sent.push({ prompt, body });
      const result = { items: prompt.items.map(it => ({ id: it.id, vi: 'line ' + it.id + ' X Rimuru' })),
        story_summary: 'snapshot ' + sent.length, memory_updates: memoryUpdates };
      return Response.json({ message: { content: JSON.stringify(result) } });
    },
    ...opts
  });
  return { sent, written, updates };
}

test('chapter 10 can only see summaries through 9, same book and target', () => {
  const m = timeline(summary(8, 'previous'), summary(9, 'current'), summary(29, 'later'),
    summary(8, 'other', { bookId: 'other' }), summary(8, 'en', { targetLang: 'en' }));
  assert.equal(m.previous.text, 'previous');
  assert.equal(m.summary.text, 'current');
  assert.deepEqual(m.history.map(r => r.order), [8]);
  assert.equal(timeline(summary(29, 'late'), summary(7, 'last')).previous.order, 7);
  assert.equal(timeline(summary(29, 'late')).previous, null);
});

test('web order comes from the live TOC, not a URL hash', () => {
  const old = summary(1, 'web', { chapterId: 'web:z' });
  const now = { ...pos, chapterId: 'web:a', order: 2 };
  assert.equal(buildTimeline([old], now).previous, null);
  now.webOrder = new Map([['web:z', 1], ['web:a', 2]]);
  assert.equal(buildTimeline([old], now).previous.text, 'web');
  assert.equal(orderOf('pdf:p12'), 11);
  assert.equal(orderOf('docx:12'), 12);
  assert.equal(orderOf('ch0'), null);
});

test('repeated lines never match a cache entry at another position', () => {
  const rows = items.map(it => ({ ...it, text: 'same' }));
  const cached = [0, 2, 3, 4].map(i => ({ key: makeSegmentKey(pos.bookId, pos.chapterId, i),
    srcHash: hashText('same'), dst: 'at ' + i, manual: true }));
  const { hits, missing } = lookupCachedChapterItems(rows, cached, pos);
  assert.deepEqual([...hits.keys()], ['0', '2', '3', '4']);
  assert.deepEqual(missing.map(it => it.id), ['1']);
  assert.deepEqual(orderedChunks(rows, [rows[1], rows[3]]).map(c => c.length), [1, 1]);
});

test('positioned notes take effect in the next block without leaking a future name or alias', async () => {
  const { sent, written } = await run(timeline(summary(8, 'previous'), summary(29, 'FUTURE'),
    event(2, { call: 'ngài' }), event(4, { pending: true, text: 'FUTURE' })));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].prompt.items.map(i => i.id), ['0', '1']);
  assert.equal(sent[0].prompt.story_summary_prev, 'previous');
  assert.deepEqual(sent[0].prompt.scene.notes, []);
  assert.equal(sent[0].prompt.active_glossary[0].vi, 'Rimuru');
  assert.doesNotMatch(JSON.stringify(sent), /FUTURE/);
  assert.equal(sent[1].prompt.scene.notes[0].call, 'ngài');
  assert.equal(sent[1].prompt.context_prev, undefined);
  assert.equal(sent[1].prompt.story_summary_prev, 'snapshot 1');
  assert.deepEqual(written, [['snapshot 1', 2], ['snapshot 2', 5]]);
});

test('flashback is isolated on both sides, including the rolling summary', async () => {
  const m = timeline(summary(8, 'present'), event(0), event(1, { flashback: true, end: 3, text: 'enemies' }));
  const { sent } = await run(m);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map(s => s.prompt.scene.notes[0].text), ['allies', 'enemies', 'allies']);
  assert.equal(sent[1].prompt.story_summary_prev, undefined);
  assert.equal(sent[2].prompt.story_summary_prev, 'snapshot 1');
  assert.ok(sent.every(s => !s.prompt.context_prev));
});

test('manual changes are directional, temporary overrides expire, and pending notes stay inactive', () => {
  const m = timeline(event(0), event(1, { end: 2, text: 'truce' }), event(2, { pending: true }));
  m.settings.usePairs = true;
  const reverse = { from: 'Rimuru', to: 'X', call: 'cậu' };
  const ctx = sceneContext(m, 1, 'X Rimuru', [reverse, { from: '*', to: 'Rimuru' }], '');
  assert.deepEqual(ctx.pairs, [reverse]);
  assert.equal(ctx.scene.notes[0].text, 'truce');
  assert.equal(eventsAt(m, 2)[0].text, 'allies');
});

test('noncontiguous translations cannot replace a whole chapter, even when AI returns a summary', async () => {
  assert.deepEqual((await run(timeline(), items.slice(2))).written, []);
  const draft = normalizeMemory({ ...pos, kind: 'draft', next: 2, text: 'draft' });
  const resumed = await run(timeline(draft), items.slice(2));
  assert.equal(resumed.sent[0].prompt.story_summary_prev, 'draft');
  assert.deepEqual(resumed.written, [['snapshot 1', 5]]);
  assert.deepEqual((await run(timeline(draft), items, { autoUpdateSummary: false })).written, []);
});

test('only valid Vietnamese memory_updates with self/call become auto-learned events', async () => {
  const m = timeline();
  assert.equal(m.settings.suggest, true);
  const valid = { id: '2', from: 'X', to: 'Rimuru', self: 'tôi', call: 'ngài', note: 'đồng minh' };
  const rawCjk = { id: '2', from: 'X', to: 'リムル', self: 'tôi', call: 'ngài', note: 'raw jp' };
  const missingPronouns = { id: '2', from: 'X', to: 'Rimuru', self: '', call: '', note: 'thiếu xưng hô' };
  const outOfRange = { id: '20', from: 'X', to: 'Rimuru', self: 'tôi', call: 'ngài', note: 'bad id' };
  const unmentioned = { id: '2', from: 'Ghost', to: 'Rimuru', self: 'tôi', call: 'ngài', note: 'not in text' };

  const { updates } = await run(m, items, {}, [valid, rawCjk, missingPronouns, outOfRange, unmentioned]);
  assert.deepEqual(updates.map(r => [r.start, r.evidence, r.from, r.to, r.self, r.call]), [
    [3, 2, 'X', 'Rimuru', 'tôi', 'ngài']
  ]);

  const disabled = timeline(normalizeMemory({ ...pos, kind: 'settings', suggest: false }));
  assert.equal(disabled.settings.suggest, false);
  const disabledRun = await run(disabled, items, {}, [valid]);
  assert.equal(disabledRun.updates.length, 0);

  const schema = buildGeminiBatchSchema({ includeMemoryUpdates: true });
  assert.ok(schema.properties.memory_updates);
  assert.deepEqual(schema.properties.memory_updates.items.required, ['id', 'from', 'to', 'self', 'call', 'note']);
  assert.ok(!buildGeminiBatchSchema().properties.memory_updates);
});

test('manual locked event always beats AI auto-learned update on the same direction', () => {
  const locked = event(0, { slot: 'event:m1', from: 'X', to: 'Rimuru', self: 'em', call: 'anh', manual: true, updatedAt: 10 });
  const aiLater = event(2, { slot: 'event:auto:1:x:rimuru', from: 'X', to: 'Rimuru', self: 'tao', call: 'mày', manual: false, updatedAt: 99 });
  const m = timeline(locked, aiLater);
  assert.equal(eventsAt(m, 3)[0].self, 'em');
  assert.equal(eventsAt(m, 3)[0].manual, true);

  // Two AI auto-learned updates still advance sequentially.
  const ai1 = event(0, { slot: 'event:auto:0:a:b', from: 'A', to: 'B', self: 'tôi', call: 'cậu', manual: false, updatedAt: 10 });
  const ai2 = event(2, { slot: 'event:auto:1:a:b', from: 'A', to: 'B', self: 'anh', call: 'em', manual: false, updatedAt: 20 });
  assert.equal(eventsAt(timeline(ai1, ai2), 3)[0].self, 'anh');
});

test('manual snapshots survive a timeline correction, stale automatic ones do not', () => {
  const m = timeline(summary(2, 'changed', { updatedAt: 99 }), summary(5, 'stale'),
    summary(7, 'hand', { manual: true }), event(1, { sourceHash: 'different' }));
  assert.equal(m.stale.length, 2);
  assert.equal(m.previous.text, 'hand');
  assert.equal(translationMemory(timeline(summary(9, 'hand', { manual: true })), {}).updateStorySummary, false);
});

test('backup remaps the book via fingerprint and strips unrecognized fields', () => {
  const row = { ...summary(4, 'translated'), token: 'omit', key: 'bad' };
  const plan = planSmartMerge({ books: [{ id: 'local', fingerprint: 'fp' }] },
    { books: [{ id: 'book', fingerprint: 'fp' }], storyMemory: [row] });
  assert.equal(plan.memoryToPut.length, 1);
  assert.equal(plan.memoryToPut[0].bookId, 'local');
  assert.equal(plan.memoryToPut[0].token, undefined);
  assert.equal(JSON.parse(plan.memoryToPut[0].key)[0], 'local');
});

test('inheritance requires an unambiguous earlier volume in the same series', () => {
  const book = { id: 'B', volumeOrder: 2, seriesId: 's' };
  const a = { ...book, id: 'A', volumeOrder: 1 };
  assert.equal(previousVolume([a, book], book), a);
  assert.equal(previousVolume([a, book, { ...a, id: 'duplicate' }], book), null);
  assert.equal(previousVolume([a, book], a), null);
});

test('regression A: unclassified alias never leaks real dst; safe spelling and neutral public alias work', () => {
  const secret = [{ src: 'REAL_NAME', dst: 'HIDDEN_IDENTITY', aliases: ['仮面の男'], type: 'character' }];
  const leaked = sceneGlossary('仮面の男', secret, {});
  assert.equal(JSON.stringify(leaked).includes('HIDDEN_IDENTITY'), false);

  const spelling = [{
    src: 'リムル', dst: 'Rimuru', aliases: ['リムルン'], type: 'character',
    aliasMeta: { 'リムルン': { kind: 'spelling' } }
  }];
  assert.equal(sceneGlossary('リムルン', spelling, {})[0]?.dst, 'Rimuru');

  const publicAlias = [{
    src: 'REAL_NAME', dst: 'HIDDEN_IDENTITY', aliases: ['仮面の男'], type: 'character',
    aliasMeta: { '仮面の男': { kind: 'public', vi: 'Người đàn ông đeo mặt nạ' } }
  }];
  const masked = sceneGlossary('仮面の男', publicAlias, {});
  assert.equal(JSON.stringify(masked).includes('HIDDEN_IDENTITY'), false);
  assert.equal(masked[0]?.dst, 'Người đàn ông đeo mặt nạ');
});

test('regression C: rejecting a pending suggestion preserves later summary; deleting accepted event stales it', () => {
  const p = order => ({ bookId: 'B', targetLang: 'vi', chapterId: 'sec:' + order, order, sourceHash: 'v1' });
  const pending = normalizeMemory({ ...p(1), kind: 'event', slot: 'event:x', start: 3,
    from: 'X', to: 'Rimuru', text: 'ally', pending: true, updatedAt: 1 });
  const snapshot = normalizeMemory({ ...p(2), kind: 'summary', text: 'summary-3', updatedAt: 2 });
  const rejected = normalizeMemory({ ...pending, deleted: true, updatedAt: 3 });
  assert.equal(buildTimeline([pending, snapshot], p(3)).previous?.text, 'summary-3');
  assert.equal(buildTimeline([rejected, snapshot], p(3)).previous?.text, 'summary-3');

  const acceptedDeleted = normalizeMemory({ ...pending, pending: false, deleted: true, updatedAt: 3 });
  assert.equal(buildTimeline([acceptedDeleted, snapshot], p(3)).previous, null);
});
