// Unit tests for Phase 9: Free Tier pacing/chunking, 3-tier translate profiles, 6 genre presets & API key isolation
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const db = await import('../js/db.js');
const tr = await import('../js/translate.js');
const tp = await import('../js/translate-profile.js');

// 1. Step 9.0b: Free Tier pacing & chunk sizing (<= 10 RPM, under 15 RPM limit)
const defaultPrefs = tr.getTranslatePrefs();
assert.equal(defaultPrefs.batchDelayMs, 6000);
const shortItems = Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, text: `Đoạn ngắn ${i}` }));
const shortChunks = tr.chunkItemsForBatch(shortItems);
assert.equal(shortChunks.length, 2);
assert.equal(shortChunks[0].length, 35);
assert.equal(shortChunks[1].length, 5);
const longItems = Array.from({ length: 30 }, (_, i) => ({ id: `l${i}`, text: 'x'.repeat(150) }));
const longChunks = tr.chunkItemsForBatch(longItems);
assert.ok(longChunks.every((c) => c.reduce((sum, it) => sum + it.text.length, 0) <= 3200));

// 2. Step 9.1: Exact 6 genre presets matching spec
const expectedGenres = ['default', 'light-novel', 'xianxia', 'modern-zh', 'western-fantasy', 'nonfiction'];
assert.deepEqual(Object.keys(tr.GENRE_PRESETS), expectedGenres);
assert.deepEqual(db.TRANSLATE_GENRE_IDS, expectedGenres);

// 3. Step 9.1: Whitelist normalization, secret stripping & 300-char cap
const dirty = {
  provider: ' DeepSeek ',
  model: ' deepseek-reasoner ',
  sourceLang: ' JA ',
  targetLang: 'auto', // targetLang cannot be 'auto'
  genre: 'xianxia',
  styleNote: '  ' + 'a'.repeat(350) + '  ',
  apiKey: 'sk-must-be-stripped',
  token: 'tok-must-be-stripped',
  secret: 'sec-must-be-stripped'
};
const clean = db.normalizeBookTranslatePrefs(dirty);
assert.deepEqual(Object.keys(clean).sort(), ['genre', 'model', 'provider', 'sourceLang', 'styleNote']);
assert.equal(clean.provider, 'deepseek');
assert.equal(clean.model, 'deepseek-reasoner');
assert.equal(clean.sourceLang, 'ja');
assert.equal(clean.genre, 'xianxia');
assert.equal(clean.styleNote.length, 300);
assert.equal(db.normalizeBookTranslatePrefs({ apiKey: 'sk-only' }), null);
assert.equal(db.normalizeBookTranslatePrefs({ genre: 'invalid-genre' }), null);
assert.equal(db.normalizeBookTranslatePrefs({}), null);
assert.equal(db.normalizeBookTranslatePrefs(null), null);

// 4. Step 9.1: 3-tier inheritance (book > series > global) + no cross-provider model leak
const globalPrefs = {
  provider: 'gemini',
  sourceLang: 'auto',
  targetLang: 'vi',
  ollamaUrl: 'http://127.0.0.1:11434',
  batchDelayMs: 6000,
  autoLearnGlossary: true,
  models: {
    gemini: 'gemini-3.5-flash-lite',
    deepseek: 'deepseek-chat',
    openrouter: 'google/gemini-3.5-flash-lite',
    openai: 'gpt-4o-mini',
    ollama: 'qwen2.5:3b'
  },
  fallbackModels: {
    gemini: ['gemini-3.5-flash-lite', 'gemini-3.6-flash'],
    deepseek: [],
    openrouter: [],
    openai: [],
    ollama: []
  }
};
const seriesXianxia = {
  id: 'ser_tienhiep',
  title: 'Tiên hiệp',
  translatePrefs: { provider: 'deepseek', model: 'deepseek-reasoner', genre: 'xianxia', styleNote: 'Xưng hô cổ.' }
};
// Inherits everything from series
const effInherit = tr.resolveEffectiveTranslatePrefs({ globalPrefs, seriesMeta: seriesXianxia, bookMeta: { id: 'b1' } });
assert.equal(effInherit.provider, 'deepseek');
assert.equal(effInherit.model, 'deepseek-reasoner');
assert.equal(effInherit.genre, 'xianxia');
assert.equal(effInherit.styleNote, 'Xưng hô cổ.');
assert.equal(effInherit.sources.provider, 'series');
assert.equal(effInherit.sources.model, 'series');
assert.equal(effInherit.hasBookOverride, false);
assert.equal(effInherit.hasSeriesOverride, true);

// Slime overrides provider to gemini WITHOUT model -> must NOT carry deepseek-reasoner
const bookSlime = {
  id: 'b_slime',
  title: 'Slime',
  translatePrefs: { provider: 'gemini', genre: 'light-novel' }
};
const effSlime = tr.resolveEffectiveTranslatePrefs({ globalPrefs, seriesMeta: seriesXianxia, bookMeta: bookSlime });
assert.equal(effSlime.provider, 'gemini');
assert.equal(effSlime.model, 'gemini-3.5-flash-lite');
assert.equal(effSlime.genre, 'light-novel');
assert.equal(effSlime.styleNote, 'Xưng hô cổ.');
assert.equal(effSlime.sources.provider, 'book');
assert.equal(effSlime.sources.model, 'global');
assert.equal(effSlime.sources.styleNote, 'series');

// Retired model migration inside book/series override
const effRetired = tr.resolveEffectiveTranslatePrefs({
  globalPrefs,
  bookMeta: { translatePrefs: { provider: 'gemini', model: 'gemini-2.0-flash-lite' } }
});
assert.equal(effRetired.model, 'gemini-3.5-flash-lite');

// 5. Step 9.1: Prompt injection (batch + single) & stable cache key
const batchPayload = tr.buildBatchPromptPayload({
  chunk: [{ id: 'p1', text: 'Hello' }],
  genre: 'western-fantasy',
  styleNote: 'Giữ nguyên tên hiệp sĩ.'
});
assert.match(batchPayload.systemPrompt, /Kỳ huyễn Tây phương/);
assert.match(batchPayload.systemPrompt, /Giữ nguyên tên hiệp sĩ\./);

const singlePrompt = tr.buildSingleSystemPrompt('en', 'vi', [], {
  genre: 'nonfiction',
  styleNote: 'Dịch khách quan.'
});
assert.match(singlePrompt, /Phi hư cấu/);
assert.match(singlePrompt, /Dịch khách quan\./);
assert.equal(db.makeSegmentKey('b_slime', 'sec:0', 'p1'), 'b_slime::sec:0::p1');

// 6. Step 9.1: Missing key throws for effective provider (never silently falls back across providers)
await assert.rejects(
  () => tr.translateText('Hello world', { bookMeta: { id: 'b_ds', translatePrefs: { provider: 'deepseek' } }, skipCache: true }),
  /DeepSeek/i
);
await assert.rejects(
  () => tr.translateBatch([{ id: 'p1', text: 'Hello world' }], { bookMeta: { id: 'b_oa', translatePrefs: { provider: 'openai' } }, skipCache: true }),
  /OpenAI/i
);

// 7. Step 9.1: db record normalizers keep translatePrefs and drop secret keys
const bm = db.normalizeBookMeta({ id: 'b_norm', title: 'Book', translatePrefs: { provider: 'openrouter', apiKey: 'leak' } });
assert.deepEqual(bm.translatePrefs, { provider: 'openrouter' });
const sm = db.normalizeSeriesRecord({ id: 's_norm', title: 'Series', translatePrefs: { genre: 'modern-zh', secret: 'leak' } });
assert.deepEqual(sm.translatePrefs, { genre: 'modern-zh' });

// 8. Step 9.2: Isolated 4-provider API key storage
tr.setApiKey('gemini', 'AIza-test');
tr.setApiKey('deepseek', 'sk-ds-test');
tr.setApiKey('openrouter', 'sk-or-test');
tr.setApiKey('openai', 'sk-oa-test');
assert.equal(tr.getApiKey('gemini'), 'AIza-test');
assert.equal(tr.getApiKey('deepseek'), 'sk-ds-test');
assert.equal(tr.getApiKey('openrouter'), 'sk-or-test');
assert.equal(tr.getApiKey('openai'), 'sk-oa-test');
tr.setApiKey('openai', '');
assert.equal(tr.getApiKey('openai'), '');
assert.equal(tr.getApiKey('gemini'), 'AIza-test');
assert.equal(tr.getTranslatePrefs().apiKeys, undefined);

// 9. Step 9.3: Summary & chip formatting helpers (Node-safe)
const sumInherit = tp.formatTranslateSummary(effInherit);
assert.match(sumInherit, /Kế thừa Bộ: DeepSeek · deepseek-reasoner · Tiên hiệp/);
const chipSlime = tp.formatTranslateChipLabel(effSlime);
assert.match(chipSlime, /AI: Gemini · Light Novel/);
const effGlobal = tr.resolveEffectiveTranslatePrefs({ globalPrefs });
assert.equal(tp.formatTranslateChipLabel(effGlobal), '');

// 10. Phase 14C.3: MODEL_SUGGESTIONS, routingRules normalization & 4-tier resolution (book > series > rule > global)
for (const pid of ['gemini', 'deepseek', 'openrouter', 'openai', 'custom', 'ollama']) {
  assert.ok(Array.isArray(tr.MODEL_SUGGESTIONS[pid]) && tr.MODEL_SUGGESTIONS[pid].length > 0, `missing suggestions for ${pid}`);
}

const rawRules = [
  { sourceLang: '*', genre: '*', provider: 'openai', model: 'gpt-4o-mini' }, // dropped: double wildcard
  { sourceLang: 'JA', genre: 'light-novel', provider: 'gemini', model: 'gemini-2.0-flash-lite', apiKey: 'leak-1' },
  { sourceLang: 'ja', genre: 'light-novel', provider: 'gemini', model: 'gemini-3.1-flash-lite', secret: 'leak-2' }, // overrides duplicate
  { sourceLang: 'ja', genre: '*', provider: 'openrouter', model: 'google/gemini-3.5-flash-lite' },
  { sourceLang: '*', genre: 'xianxia', provider: 'deepseek', model: 'deepseek-reasoner' },
  { sourceLang: 'zh', genre: 'xianxia', provider: 'deepseek', model: 'deepseek-chat' },
  { sourceLang: 'invalid', genre: 'xianxia', provider: 'openai' } // dropped
];
const normRules = tr.normalizeRoutingRules(rawRules);
assert.equal(normRules.length, 4);
assert.equal(normRules[0].model, 'gemini-3.1-flash-lite');
assert.equal(normRules[0].apiKey, undefined);
assert.equal(normRules[0].secret, undefined);

const manyRules = Array.from({ length: 18 }, (_, i) => ({
  sourceLang: i < 9 ? 'ja' : 'zh',
  genre: ['default', 'light-novel', 'xianxia', 'modern-zh', 'western-fantasy', 'nonfiction'][i % 6],
  provider: 'gemini'
}));
assert.ok(tr.normalizeRoutingRules(manyRules).length <= tr.MAX_ROUTING_RULES);

const globalWithRules = { ...globalPrefs, routingRules: normRules };

// Priority: (ja, light-novel) > (ja, *)
const effJaLn = tr.resolveEffectiveTranslatePrefs({
  globalPrefs: globalWithRules,
  bookMeta: { id: 'b_jaln', translatePrefs: { sourceLang: 'ja', genre: 'light-novel' } }
});
assert.equal(effJaLn.provider, 'gemini');
assert.equal(effJaLn.model, 'gemini-3.1-flash-lite');
assert.equal(effJaLn.sources.provider, 'rule');
assert.equal(effJaLn.sources.model, 'rule');
assert.match(tp.formatTranslateSummary(effJaLn), /^Quy tắc: /);

// sourceLang: 'auto' matches only (*, genre), never (ja, *)
const effAutoXianxia = tr.resolveEffectiveTranslatePrefs({
  globalPrefs: globalWithRules,
  bookMeta: { id: 'b_auto_xx', translatePrefs: { sourceLang: 'auto', genre: 'xianxia' } }
});
assert.equal(effAutoXianxia.provider, 'deepseek');
assert.equal(effAutoXianxia.model, 'deepseek-reasoner');
assert.equal(effAutoXianxia.sources.provider, 'rule');

// Exact (zh, xianxia) beats (*, xianxia)
const effZhXianxia = tr.resolveEffectiveTranslatePrefs({
  globalPrefs: globalWithRules,
  bookMeta: { id: 'b_zh_xx', translatePrefs: { sourceLang: 'zh', genre: 'xianxia' } }
});
assert.equal(effZhXianxia.provider, 'deepseek');
assert.equal(effZhXianxia.model, 'deepseek-chat');

// Series/Book override beats rule without leaking rule model to another provider
const effBookOverRule = tr.resolveEffectiveTranslatePrefs({
  globalPrefs: globalWithRules,
  bookMeta: { id: 'b_over', translatePrefs: { sourceLang: 'ja', genre: 'light-novel', provider: 'openai' } }
});
assert.equal(effBookOverRule.provider, 'openai');
assert.equal(effBookOverRule.model, 'gpt-4o-mini');
assert.equal(effBookOverRule.sources.provider, 'book');
assert.equal(effBookOverRule.sources.model, 'global');

// Rule selecting DeepSeek without API key throws for DeepSeek (no cross-provider fallback)
tr.setApiKey('deepseek', '');
tr.saveTranslatePrefs({ provider: 'free', routingRules: [{ sourceLang: '*', genre: 'xianxia', provider: 'deepseek' }] });
await assert.rejects(
  () => tr.translateText('Test text', { bookMeta: { id: 'b_rule_nokey', translatePrefs: { genre: 'xianxia' } }, skipCache: true }),
  /DeepSeek/i
);
tr.saveTranslatePrefs({ routingRules: [] });

console.log('TRANSLATE_PROFILES_TEST_OK');
