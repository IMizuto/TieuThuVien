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
  buildTtsQueueFromCached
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

console.log('TTS_MODES_TEST_OK');
