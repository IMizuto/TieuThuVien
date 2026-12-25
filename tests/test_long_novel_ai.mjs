// Unit tests for Phase 10: Custom OpenAI-compatible, Pronoun Lock, Glossary Pinned Cap & Aliases,
// Smart Context Window, CJK Leftover Detection & 1-Pass Repair, disableNewTerms, storySummary.
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const db = await import('../js/db.js');
const gl = await import('../js/glossary.js');
const tr = await import('../js/translate.js');

// 1. Custom OpenAI-compatible provider, presets & HTTPS-only validation (localhost exception)
assert.ok(db.TRANSLATE_PROVIDER_IDS.includes('custom'));
assert.ok(tr.PROVIDERS.custom && tr.PROVIDERS.custom.needsKey && tr.PROVIDERS.custom.isLLM);
assert.equal(tr.CUSTOM_PROVIDER_PRESETS.length, 6);
const presetIds = tr.CUSTOM_PROVIDER_PRESETS.map((p) => p.id);
assert.deepEqual(presetIds, ['groq', 'cerebras', 'mistral', 'nvidia', 'siliconflow', 'deploy']);

assert.equal(tr.validateCustomBaseUrl('https://api.groq.com/openai/v1/').baseUrl, 'https://api.groq.com/openai/v1');
assert.equal(
  tr.resolveCustomChatCompletionsUrl('https://api.groq.com/openai/v1/'),
  'https://api.groq.com/openai/v1/chat/completions'
);
assert.equal(
  tr.resolveCustomChatCompletionsUrl('https://api.mistral.ai/v1/chat/completions'),
  'https://api.mistral.ai/v1/chat/completions'
);
// Localhost HTTP allowed
assert.equal(tr.validateCustomBaseUrl('http://127.0.0.1:8080/v1').ok, true);
assert.equal(tr.validateCustomBaseUrl('http://localhost:1234/v1').ok, true);
assert.equal(tr.validateCustomBaseUrl('http://[::1]:1234/v1').ok, true);
// Non-localhost HTTP, credentials, query/hash, non-HTTP schemes rejected
assert.equal(tr.validateCustomBaseUrl('http://api.example.com/v1').ok, false);
assert.equal(tr.validateCustomBaseUrl('https://user:pass@api.groq.com/openai/v1').ok, false);
assert.equal(tr.validateCustomBaseUrl('https://api.groq.com/openai/v1?key=abc').ok, false);
assert.equal(tr.validateCustomBaseUrl('https://api.groq.com/openai/v1#frag').ok, false);
assert.equal(tr.validateCustomBaseUrl('javascript:alert(1)').ok, false);
assert.equal(tr.validateCustomBaseUrl('file:///etc/passwd').ok, false);
assert.equal(tr.normalizeCustomBaseUrl('http://evil.example.com/v1'), '');

// Save invalid customBaseUrl must NOT clobber valid stored URL
tr.saveTranslatePrefs({ customBaseUrl: 'https://api.groq.com/openai/v1' });
assert.equal(tr.getTranslatePrefs().customBaseUrl, 'https://api.groq.com/openai/v1');
tr.saveTranslatePrefs({ customBaseUrl: 'http://bad.example.com/v1' });
assert.equal(tr.getTranslatePrefs().customBaseUrl, 'https://api.groq.com/openai/v1');
tr.saveTranslatePrefs({ customBaseUrl: '' });
assert.equal(tr.getTranslatePrefs().customBaseUrl, '');

// Isolated 5th API key slot (custom)
tr.setApiKey('custom', 'gsk-test-custom-key');
assert.equal(tr.getApiKey('custom'), 'gsk-test-custom-key');
assert.equal(tr.getTranslatePrefs().apiKeys, undefined);

// No silent cross-provider fallback when custom key or URL missing
tr.setApiKey('custom', '');
await assert.rejects(
  () => tr.translateText('Hello', {
    provider: 'custom',
    customBaseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    skipCache: true
  }),
  /Tùy chỉnh|OpenAI-compatible|Custom/i
);
tr.setApiKey('custom', 'gsk-test-key');
await assert.rejects(
  () => tr.translateText('Hello', {
    provider: 'custom',
    customBaseUrl: 'http://remote.insecure.test/v1',
    model: 'llama-3.3-70b-versatile',
    skipCache: true
  }),
  /HTTPS|URL|địa chỉ/i
);

// 2. normalizeBookTranslatePrefs: narratorPronoun <= 40, pronounPairs <= 30, storySummary <= 500
const manyPairs = Array.from({ length: 40 }, (_, i) => ({
  from: `Char${i}`,
  to: i % 2 === 0 ? '' : `Target${i}`,
  self: i % 2 === 0 ? 'tao' : 'ta',
  call: i % 2 === 0 ? '' : 'ngươi'
}));
const normPrefs = db.normalizeBookTranslatePrefs({
  provider: 'custom',
  narratorPronoun: '  ' + 't'.repeat(55) + '  ',
  pronounPairs: [
    ...manyPairs,
    { from: 'Char39', to: 'Target39', self: 'tôi', call: 'anh' }, // overrides duplicate key
    { from: '', self: 'ta', call: 'ngươi' }, // dropped
    { from: 'NoPronoun', self: '', call: '' } // dropped
  ],
  storySummary: '  ' + 's'.repeat(600) + '  ',
  apiKey: 'must-strip',
  customBaseUrl: 'must-strip-from-book-meta'
});
assert.equal(normPrefs.provider, 'custom');
assert.equal(normPrefs.narratorPronoun.length, db.MAX_NARRATOR_PRONOUN_LEN);
assert.equal(normPrefs.pronounPairs.length, db.MAX_PRONOUN_PAIRS);
assert.equal(normPrefs.storySummary.length, db.MAX_STORY_SUMMARY_LEN);
assert.equal(normPrefs.apiKey, undefined);
assert.equal(normPrefs.customBaseUrl, undefined);
const overriddenPair = normPrefs.pronounPairs.find((p) => p.from === 'Char39' && p.to === 'Target39');
assert.deepEqual(overriddenPair, { from: 'Char39', to: 'Target39', self: 'tôi', call: 'anh' });
assert.ok(normPrefs.pronounPairs.some((p) => p.to === '*'));

// Empty/secret-only stays null
assert.equal(db.normalizeBookTranslatePrefs({ narratorPronoun: '   ', pronounPairs: [], storySummary: '\r\n' }), null);

// 3. 3-tier inheritance for narratorPronoun, pronounPairs merge & storySummary
const effLong = tr.resolveEffectiveTranslatePrefs({
  globalPrefs: { ...tr.getTranslatePrefs(), provider: 'gemini' },
  seriesMeta: {
    translatePrefs: {
      narratorPronoun: 'ta',
      pronounPairs: [
        { from: 'A', to: 'B', self: 'ta', call: 'ngươi' },
        { from: 'C', to: '*', self: 'lão phu', call: '' }
      ],
      storySummary: 'Tóm tắt cấp bộ.'
    }
  },
  bookMeta: {
    translatePrefs: {
      narratorPronoun: 'tôi',
      pronounPairs: [
        { from: 'A', to: 'B', self: 'mình', call: 'cậu' }, // overrides series A->B
        { from: 'D', to: '*', self: 'tao', call: '' }
      ],
      storySummary: 'Tóm tắt tập 2.'
    }
  }
});
assert.equal(effLong.narratorPronoun, 'tôi');
assert.equal(effLong.sources.narratorPronoun, 'book');
assert.equal(effLong.storySummary, 'Tóm tắt tập 2.');
assert.equal(effLong.sources.storySummary, 'book');
assert.equal(effLong.sources.pronounPairs, 'book');
assert.equal(effLong.pronounPairs.length, 3);
assert.deepEqual(effLong.pronounPairs.find((p) => p.from === 'A' && p.to === 'B'), { from: 'A', to: 'B', self: 'mình', call: 'cậu' });
assert.deepEqual(effLong.pronounPairs.find((p) => p.from === 'C'), { from: 'C', to: '*', self: 'lão phu', call: '' });

// 4. Glossary pinned cap does NOT evict matched non-pinned entries & aliases preserved
const hugePinned = Array.from({ length: 45 }, (_, i) => ({
  src: `PinnedAbsent${i}`,
  dst: `GhimVắng${i}`,
  pinned: true,
  type: 'character'
}));
const realMatches = [
  { src: 'Rimuru', dst: 'Rimuru', aliases: ['Satoru', 'Slime'], pinned: false, type: 'character' },
  { src: 'Tempest', dst: 'Tempest', aliases: ['Ma Quốc'], pinned: false, type: 'place' }
];
const filtered = gl.filterRelevantGlossary('Satoru founded Tempest today.', [...hugePinned, ...realMatches], 50);
assert.ok(filtered.some((x) => x.src === 'Rimuru'), 'Real match via alias must survive 45 absent pinned entries');
assert.ok(filtered.some((x) => x.src === 'Tempest'), 'Real match must survive 45 absent pinned entries');
const rimuruItem = filtered.find((x) => x.src === 'Rimuru');
assert.deepEqual(rimuruItem.aliases, ['Satoru', 'Slime']);
// Passive pinned capped at 20 (default 40% of 50)
assert.equal(filtered.filter((x) => x.pinned).length, 20);

// 5. filterRelevantPronouns keeps exact A->B and default A->*, excludes C->D
const relPr = tr.filterRelevantPronouns(
  'Lâm Phong nhìn Thanh Nhi rồi khẽ cười.',
  [
    { from: 'Lâm Phong', to: 'Thanh Nhi', self: 'huynh', call: 'muội' },
    { from: 'Lâm Phong', to: '*', self: 'ta', call: 'ngươi' },
    { from: 'Vương Hạo', to: 'Lý Minh', self: 'tao', call: 'mày' }
  ]
);
assert.equal(relPr.length, 2);
assert.ok(relPr.some((p) => p.from === 'Lâm Phong' && p.to === 'Thanh Nhi'));
assert.ok(relPr.some((p) => p.from === 'Lâm Phong' && p.to === '*'));
assert.ok(!relPr.some((p) => p.from === 'Vương Hạo'));

// 6. pickSmartContextPrev keeps 2 tail + up to 2 dialogue pairs in chronological order
const pairs = [
  { src: 's1', vi: 'Trời hôm nay đẹp quá.' },
  { src: 's2', vi: '«Ta sẽ không tha cho ngươi!»' },
  { src: 's3', vi: 'Mây bay lững lờ.' },
  { src: 's4', vi: 'Cậu đi đâu đấy?' },
  { src: 's5', vi: 'Đoạn áp chót.' },
  { src: 's6', vi: 'Đoạn cuối cùng.' }
];
const smartCtx = tr.pickSmartContextPrev(pairs);
assert.deepEqual(smartCtx.map((p) => p.src), ['s2', 's4', 's5', 's6']);

// 7. hasLeftoverCjk detects leftover Hanzi/Kana in Vietnamese, ignores Chinese/Japanese targets & CJK quotes
assert.equal(tr.hasLeftoverCjk('Hắn bước vào 天上殿 rồi im lặng.', '他走入天上殿。', 'vi'), true);
assert.equal(tr.hasLeftoverCjk('Anh ấy nói ありがとう rất khẽ.', 'ありがとう', 'vi'), true);
assert.equal(tr.hasLeftoverCjk('«Hắn bước vào điện rồi im lặng.»', '「彼は殿に入った。」', 'vi'), false);
assert.equal(tr.hasLeftoverCjk('彼は殿に入った。', 'He entered.', 'ja'), false);
assert.equal(tr.hasLeftoverCjk('他走入天上殿。', 'He entered.', 'zh'), false);

// 8. Default temperature, prompt payload (aliases, pronouns, disableNewTerms, story_summary) & schema
assert.equal(tr.DEFAULT_TRANSLATE_TEMPERATURE, 0.28);
const built = tr.buildBatchPromptPayload({
  chunk: [{ id: 'p1', text: 'リムルは笑った。' }],
  prevContext: smartCtx,
  glossary: [rimuruItem],
  sourceLang: 'ja',
  targetLang: 'vi',
  autoLearnGlossary: true,
  disableNewTerms: true,
  narratorPronoun: 'tôi',
  pronounRules: relPr,
  storySummary: 'Nhóm nhân vật vừa tới thủ đô.',
  requestStorySummary: true
});
const payloadObj = JSON.parse(built.userPrompt);
assert.equal(payloadObj.context_prev.length, 4);
assert.deepEqual(payloadObj.active_glossary[0].aliases, ['Satoru', 'Slime']);
assert.equal(payloadObj.narrator_pronoun, 'tôi');
assert.equal(payloadObj.pronoun_rules.length, 2);
assert.equal(payloadObj.story_summary_prev, 'Nhóm nhân vật vừa tới thủ đô.');
assert.match(built.systemPrompt, /story_summary/i);
assert.doesNotMatch(built.systemPrompt, /new_terms/i);

const schemaNoTermsWithSum = tr.buildGeminiBatchSchema({ includeNewTerms: false, includeStorySummary: true });
assert.equal(schemaNoTermsWithSum.properties.new_terms, undefined);
assert.ok(schemaNoTermsWithSum.properties.story_summary);

const parsedSummary = tr.parseBatchResponse(
  JSON.stringify({
    items: [{ id: 'p1', vi: 'Rimuru mỉm cười.' }],
    new_terms: [],
    story_summary: 'x'.repeat(620)
  }),
  ['p1']
);
assert.equal(parsedSummary.itemsMap.get('p1'), 'Rimuru mỉm cười.');
assert.equal(parsedSummary.storySummary.length, db.MAX_STORY_SUMMARY_LEN);

// 9. Global flags defaults & persistence
assert.equal(tr.getTranslatePrefs().disableNewTerms, false);
assert.equal(tr.getTranslatePrefs().autoUpdateSummary, true);
tr.saveTranslatePrefs({ disableNewTerms: true, autoUpdateSummary: false });
assert.equal(tr.getTranslatePrefs().disableNewTerms, true);
assert.equal(tr.getTranslatePrefs().autoUpdateSummary, false);

// 10. End-to-end mock fetch: custom endpoint, temperature 0.28, 1-pass CJK repair & last-chunk story_summary only
const calls = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ url: String(url), auth: init.headers?.Authorization, body });
  // Batch call (JSON mode)
  if (body.response_format?.type === 'json_object') {
    const userObj = JSON.parse(body.messages[1].content);
    const items = userObj.items.map((it) => ({
      id: it.id,
      vi: it.id === 'p1' ? 'Hắn bước vào 天上殿 rồi im lặng.' : `Đã dịch ${it.id}.`
    }));
    const resp = { items, new_terms: [{ raw: '天上殿', vi: 'Thiên Thượng Điện', type: 'place' }] };
    if (/story_summary/i.test(body.messages[0].content)) {
      resp.story_summary = 'Nhân vật đã tới Thiên Thượng Điện.';
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(resp) } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  // Single CJK repair call
  return new Response(JSON.stringify({
    choices: [{ message: { content: 'Hắn bước vào Thiên Thượng Điện rồi im lặng.' } }]
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
};

try {
  tr.saveTranslatePrefs({ disableNewTerms: true, autoUpdateSummary: true });
  let capturedSummary = '';
  const twoChunkItems = Array.from({ length: 36 }, (_, i) => ({
    id: `p${i + 1}`,
    text: `他走入天上殿第${i + 1}步。`
  }));
  const resMap = await tr.translateBatch(twoChunkItems, {
    provider: 'custom',
    customBaseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    apiKey: 'gsk-mock-key',
    bookId: 'b_mock',
    chapterId: 'ch1',
    targetLang: 'vi',
    sourceLang: 'zh',
    skipCache: true,
    skipGlossary: true,
    batchDelayMs: 0,
    updateStorySummary: true,
    onStorySummary: (s) => { capturedSummary = s; }
  });
  // Verify endpoint, auth & temperature
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer gsk-mock-key');
  assert.equal(calls[0].body.temperature, 0.28);
  // Batch 1 must NOT request story_summary; batch 2 MUST request story_summary
  const batchCalls = calls.filter((c) => c.body.response_format?.type === 'json_object');
  assert.equal(batchCalls.length, 2);
  assert.doesNotMatch(batchCalls[0].body.messages[0].content, /story_summary/i);
  assert.match(batchCalls[1].body.messages[0].content, /story_summary/i);
  // 1-pass CJK repair improved p1
  assert.equal(resMap.get('p1').dst, 'Hắn bước vào Thiên Thượng Điện rồi im lặng.');
  const repairCalls = calls.filter((c) => !c.body.response_format);
  assert.equal(repairCalls.length, 1);
  // Summary callback fired once with last batch summary
  assert.equal(capturedSummary, 'Nhân vật đã tới Thiên Thượng Điện.');
} finally {
  globalThis.fetch = origFetch;
}

console.log('LONG_NOVEL_AI_TEST_OK');
