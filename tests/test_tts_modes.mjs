// Unit tests for TTS translation-only / bilingual queue & voice routing (Phase 14 · Step 14.1)
import assert from 'node:assert/strict';
import {
  READ_MODES,
  READ_MODE_LABELS,
  TTS_STYLE_PRESETS,
  analyzeContextTone,
  pitchToEdgeHz,
  pitchHzToAndroidMultiplier,
  getEffectiveProsody,
  normalizeTtsSpeed,
  loadTtsPrefs,
  saveTtsPrefs,
  resolveVoiceForItem,
  pickWebSpeechVoice,
  parseTranslationSegmentIndex,
  buildTtsQueueFromCached,
  mergeShortTtsItems,
  createAudioPrefetchManager,
  buildTtsMediaSignature,
  syncAudioElementMetadata
} from '../js/tts.js';

// 1. Read modes & clear Vietnamese labels
assert.deepEqual(READ_MODES, ['src', 'dst', 'both']);
assert.equal(READ_MODE_LABELS.dst, 'Chỉ dịch');

// 2. Smart voice routing prevents foreign voice from reading Vietnamese translations
assert.equal(
  resolveVoiceForItem({ text: 'Xin chào các bạn', isDst: true }, { voice: 'ja-JP-NanamiNeural', dstVoice: 'auto' }),
  'vi-VN-HoaiMyNeural'
);
assert.equal(
  resolveVoiceForItem({ text: 'Hôm nay trời rất đẹp', isDst: true }, { voice: 'en-US-AriaNeural', dstVoice: 'auto' }),
  'vi-VN-HoaiMyNeural'
);
// Honors explicit Vietnamese voice chosen in single dropdown for dst items
assert.equal(
  resolveVoiceForItem({ text: 'Hôm nay trời rất đẹp', isDst: true }, { voice: 'vi-VN-NamMinhNeural', dstVoice: 'auto' }),
  'vi-VN-NamMinhNeural'
);
// Explicit dstVoice always wins for translation items
assert.equal(
  resolveVoiceForItem({ text: 'Hôm nay trời rất đẹp', isDst: true }, { voice: 'ja-JP-NanamiNeural', dstVoice: 'vi-VN-NamMinhNeural' }),
  'vi-VN-NamMinhNeural'
);
// Source items keep explicit source voice
assert.equal(
  resolveVoiceForItem({ text: '吾輩は猫である。', isDst: false }, { voice: 'ja-JP-NanamiNeural', dstVoice: 'vi-VN-NamMinhNeural' }),
  'ja-JP-NanamiNeural'
);
// Auto voice picks language-matching defaults
assert.equal(
  resolveVoiceForItem({ text: '吾輩は猫である。名前はまだ無い。', isDst: false }, { voice: 'auto' }),
  'ja-JP-NanamiNeural'
);
assert.equal(
  resolveVoiceForItem({ text: '今天天气很好，我们去散步吧。', isDst: false }, { voice: 'auto' }),
  'zh-CN-XiaoxiaoNeural'
);

// 3. Segment index parser
assert.equal(parseTranslationSegmentIndex({ key: 'book1::pdf:p3::12' }), 12);
assert.equal(parseTranslationSegmentIndex({ key: 'book1::sec:0::2' }), 2);
assert.equal(parseTranslationSegmentIndex({ key: 'legacy', id: '5' }), 5);
assert.equal(parseTranslationSegmentIndex({ key: 'legacy' }, 9), 9);

// 4. Cached queue builder: dst-only filters transient text & sorts numerically
const cached = [
  { key: 'b::pdf:p1::1', src: 'Second paragraph.', dst: 'Đoạn thứ hai.' },
  { key: 'b::pdf:p1::0', src: 'First paragraph.', dst: 'Đoạn thứ nhất.' },
  { key: 'b::pdf:p1::2', src: 'Third.', dst: 'Đang dịch…' }
];
const dstQueue = buildTtsQueueFromCached({
  readMode: 'dst',
  sourceItems: [{ text: 'First paragraph.' }, { text: 'Second paragraph.' }, { text: 'Third.' }],
  cachedRecords: cached
});
assert.equal(dstQueue.length, 2);
assert.equal(dstQueue[0].text, 'Đoạn thứ nhất.');
assert.equal(dstQueue[0].isDst, true);
assert.equal(dstQueue[1].text, 'Đoạn thứ hai.');

// 5. Bilingual interleaving skips missing/transient translation cleanly
const bothQueue = buildTtsQueueFromCached({
  readMode: 'both',
  sourceItems: [{ text: 'First paragraph.' }, { text: 'Second paragraph.' }, { text: 'Third.' }],
  cachedRecords: cached
});
assert.equal(bothQueue.length, 5);
assert.deepEqual(
  bothQueue.map((i) => [i.isDst, i.text]),
  [
    [false, 'First paragraph.'],
    [true, 'Đoạn thứ nhất.'],
    [false, 'Second paragraph.'],
    [true, 'Đoạn thứ hai.'],
    [false, 'Third.']
  ]
);

// 6. Src-only ignores cached translations
const srcQueue = buildTtsQueueFromCached({
  readMode: 'src',
  sourceItems: [{ text: 'Only original.' }],
  cachedRecords: cached
});
assert.equal(srcQueue.length, 1);
assert.equal(srcQueue[0].isDst, false);

// 7. Style presets, genre presets & pitch clamping
assert.equal(TTS_STYLE_PRESETS.length, 8);
const presetIds = TTS_STYLE_PRESETS.map((p) => p.id);
assert.ok(presetIds.includes('xianxia'));
assert.ok(presetIds.includes('romance'));
assert.ok(presetIds.includes('lightnovel'));
assert.ok(presetIds.includes('mystery'));
assert.equal(pitchToEdgeHz(-4), '-4Hz');
assert.equal(pitchToEdgeHz(0), '+0Hz');
assert.equal(pitchToEdgeHz(99), '+30Hz');
assert.equal(pitchToEdgeHz(-99), '-30Hz');
assert.equal(pitchHzToAndroidMultiplier(0), 1);
assert.equal(pitchHzToAndroidMultiplier(-4), 0.94);
assert.equal(pitchHzToAndroidMultiplier(8), 1.12);
assert.equal(pitchHzToAndroidMultiplier(-99), 0.6);
assert.equal(pitchHzToAndroidMultiplier(99), 1.45);
const storyProsody = getEffectiveProsody({ stylePreset: 'story', speed: 0.92, pitch: -4 });
assert.equal(storyProsody.rateStr, '-8%');
assert.equal(storyProsody.pitchStr, '-4Hz');

// 7b. Context-aware tone analyzer (local rule-based, zero API)
assert.equal(analyzeContextTone('Chương 12: Kiếm khí phá vân').kind, 'heading');
assert.equal(analyzeContextTone('“Ngươi dám động vào sư muội ta sao?!”').kind, 'dialogue-intense');
assert.equal(analyzeContextTone('“Ta… ta không cố ý…”').kind, 'dialogue-soft');
assert.equal(analyzeContextTone('Hắn lặng lẽ nhìn bầu trời đêm…').kind, 'pensive');
assert.equal(analyzeContextTone('Sáng hôm sau trời nắng dịu.').kind, 'narration');
const ctxOn = getEffectiveProsody(
  { stylePreset: 'natural', speed: 1, pitch: 0, contextTone: true },
  '“Ngươi dám động vào sư muội ta sao?!”'
);
assert.ok(ctxOn.speed > 1 && ctxOn.pitch > 0);
const ctxOff = getEffectiveProsody(
  { stylePreset: 'natural', speed: 1, pitch: 0, contextTone: false },
  '“Ngươi dám động vào sư muội ta sao?!”'
);
assert.equal(ctxOff.speed, 1);
assert.equal(ctxOff.pitch, 0);

// 8. Web Speech voice picker chooses Vietnamese voice properly and avoids foreign fallback
const webVoices = [
  { name: 'Microsoft David', lang: 'en-US', localService: true },
  { name: 'Google Tiếng Việt', lang: 'vi-VN', localService: false },
  { name: 'Microsoft An Online (Natural)', lang: 'vi-VN', localService: false },
  { name: 'Google 日本語', lang: 'ja-JP', localService: false }
];
assert.equal(pickWebSpeechVoice(webVoices, 'vi-VN')?.name, 'Microsoft An Online (Natural)');
assert.equal(pickWebSpeechVoice(webVoices, 'vi')?.lang, 'vi-VN');
assert.equal(pickWebSpeechVoice(webVoices, 'ja-JP')?.name, 'Google 日本語');
assert.equal(pickWebSpeechVoice(webVoices, 'fr-FR'), null);
assert.equal(pickWebSpeechVoice([], 'vi-VN'), null);

// 9. All 8 style presets retain their speed across save/load & unrelated pref changes
{
  const prevLS = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); }
  };
  try {
    assert.equal(normalizeTtsSpeed(0.85, 1), 0.85);
    assert.equal(normalizeTtsSpeed(9, 0.92), 0.92);
    for (const preset of TTS_STYLE_PRESETS) {
      saveTtsPrefs({ stylePreset: preset.id, speed: preset.speed, pitch: preset.pitch });
      // Changing another option (readMode) must NOT reset preset speed back to 1
      saveTtsPrefs({ readMode: 'dst' });
      const loaded = loadTtsPrefs();
      assert.equal(loaded.speed, preset.speed, `Preset ${preset.id} lost speed`);
      assert.equal(loaded.pitch, preset.pitch, `Preset ${preset.id} lost pitch`);
      assert.equal(loaded.readMode, 'dst');
    }
  } finally {
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  }
}

// 10. Short paragraph merging keeps heading/src/dst separated and tracks all elements
{
  const elA = { id: 'a' };
  const elB = { id: 'b' };
  const elC = { id: 'c' };
  const elH = { id: 'h' };
  const elD = { id: 'd' };
  const merged = mergeShortTtsItems([
    { text: 'Chương 1: Khởi đầu', el: elH, isDst: false },
    { text: '“Này!”', el: elA, isDst: false },
    { text: '“Đi thôi!”', el: elB, isDst: false },
    { text: 'Câu dịch ngắn.', el: elC, isDst: true },
    { text: 'Một đoạn gốc rất dài '.repeat(5).trim(), el: elD, isDst: false }
  ], { minChars: 60, maxChars: 200 });
  assert.equal(merged.length, 4, 'Heading, merged dialogue, dst, and long src must remain 4 items');
  assert.equal(merged[0].text, 'Chương 1: Khởi đầu');
  assert.equal(merged[1].text, '“Này!” “Đi thôi!”');
  assert.deepEqual(merged[1].els, [elA, elB]);
  assert.equal(merged[1].el, elA);
  assert.equal(merged[2].isDst, true);
  assert.equal(merged[3].isDst, false);

  // Respects maxChars ceiling
  const capped = mergeShortTtsItems([
    { text: 'a'.repeat(40), isDst: false },
    { text: 'b'.repeat(40), isDst: false }
  ], { minChars: 60, maxChars: 70 });
  assert.equal(capped.length, 2);
}

// 11. Prefetch manager: inFlight deduplication, concurrency cap, LRU eviction & pin protection
{
  let calls = 0;
  let activeNow = 0;
  let maxSeen = 0;
  const revoked = [];
  const resolvers = new Map();

  const mgr = createAudioPrefetchManager({
    maxCache: 3,
    lookahead: 5,
    maxConcurrent: 2,
    onRevoke: (entry) => revoked.push(entry.url),
    fetchFn: ({ id }) => new Promise((resolve) => {
      calls++;
      activeNow++;
      if (activeNow > maxSeen) maxSeen = activeNow;
      resolvers.set(id, () => {
        activeNow--;
        resolve({ url: `blob:${id}`, words: [] });
      });
    })
  });

  // Warm 5 tasks — maxConcurrent must stay <= 2
  const scheduled = mgr.warm([
    { key: 'k1', params: { id: '1' } },
    { key: 'k2', params: { id: '2' } },
    { key: 'k3', params: { id: '3' } },
    { key: 'k4', params: { id: '4' } },
    { key: 'k5', params: { id: '5' } }
  ]);
  assert.equal(scheduled, 5);
  await Promise.resolve();
  assert.equal(activeNow, 2, 'Should run at most 2 background fetches concurrently');
  assert.equal(calls, 2);

  // Calling get() on an in-flight key MUST reuse the exact same request (no duplicate call!)
  const p1a = mgr.get('k1', { id: '1' });
  const p1b = mgr.get('k1', { id: '1' });
  assert.equal(p1a, p1b);
  assert.equal(calls, 2, 'inFlight deduplication must prevent duplicate fetchFn calls');

  // Drain all 5 tasks
  while (resolvers.size > 0) {
    const [id, done] = resolvers.entries().next().value;
    resolvers.delete(id);
    if (id === '1') mgr.setPinned('k1'); // Pin k1 before eviction pressure hits!
    done();
    await new Promise((r) => setTimeout(r, 0));
  }
  await p1a;
  assert.equal(maxSeen, 2, 'Peak concurrency must never exceed maxConcurrent=2');
  assert.equal(mgr.has('k1'), true, 'Pinned key k1 must survive LRU eviction');
  assert.equal(mgr.cacheSize(), 3, 'Cache must stay capped at maxCache=3');
  assert.ok(revoked.includes('blob:2'), 'Oldest unpinned key k2 should be revoked');
  assert.ok(!revoked.includes('blob:1'), 'Pinned key k1 must never be revoked');
  assert.equal(mgr.cachedCount(['k1', 'k4', 'k5', 'k2']), 3);

  mgr.clear();
  assert.equal(mgr.cacheSize(), 0);
}

// 12. autoNextChapter & provider persist cleanly; legacy androidSource:'native' maps to provider:'device'
{
  const prevLS = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); }
  };
  try {
    assert.equal(loadTtsPrefs().autoNextChapter, true);
    assert.equal(loadTtsPrefs().provider, 'edge');
    saveTtsPrefs({ autoNextChapter: false, provider: 'google' });
    saveTtsPrefs({ speed: 1.25 });
    assert.equal(loadTtsPrefs().autoNextChapter, false);
    assert.equal(loadTtsPrefs().provider, 'google');
    assert.equal(loadTtsPrefs().speed, 1.25);
    // Legacy record without explicit provider
    store.set('ttv.ttsPrefs', JSON.stringify({ androidSource: 'native' }));
    assert.equal(loadTtsPrefs().provider, 'device');
  } finally {
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  }
}

// 13. Media session signature deduplicates identical updates (prevents 60fps bridge spam)
{
  const s1 = buildTtsMediaSignature({ active: true, playing: true, title: 'Truyện A', subtitle: 'Đoạn 1/10' });
  const s2 = buildTtsMediaSignature({ active: true, playing: true, title: 'Truyện A', subtitle: 'Đoạn 1/10' });
  assert.equal(s1, s2);
  assert.notEqual(s1, buildTtsMediaSignature({ active: true, playing: false, title: 'Truyện A', subtitle: 'Đoạn 1/10' }));
  assert.notEqual(s1, buildTtsMediaSignature({ active: false, playing: true, title: 'Truyện A', subtitle: 'Đoạn 1/10' }));
  assert.notEqual(s1, buildTtsMediaSignature({ active: true, playing: true, title: 'Truyện B', subtitle: 'Đoạn 1/10' }));
  assert.notEqual(s1, buildTtsMediaSignature({ active: true, playing: true, title: 'Truyện A', subtitle: 'Đoạn 2/10' }));
}

// 14. (#4) syncAudioElementMetadata handles preloaded audio whose loadedmetadata already fired
{
  const words = [{ text: 'Xin' }, { text: 'chào' }];
  const durMs = syncAudioElementMetadata({ readyState: 4, duration: 4.0 }, words);
  assert.equal(durMs, 4000);
  assert.equal(typeof words[0].offsetMs, 'number');
  assert.equal(typeof words[1].durationMs, 'number');
  assert.equal(syncAudioElementMetadata({ readyState: 0, duration: NaN }, []), 0);
  assert.equal(syncAudioElementMetadata({ readyState: 1, duration: 0 }, []), 0);
}

console.log('TTS_MODES_TEST_OK');
