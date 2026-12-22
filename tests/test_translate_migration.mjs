// Unit tests for retired Gemini/OpenRouter model auto-migration
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const {
  PROVIDERS,
  DEFAULT_FALLBACK_MODELS,
  TR_PREFS_KEY,
  migrateRetiredModel,
  getTranslatePrefs,
  buildGeminiThinkingConfig
} = await import('../js/translate.js');

// 1. Defaults no longer reference retired gemini-2.0-*
assert.equal(PROVIDERS.gemini.defaultModel, 'gemini-3.5-flash-lite');
assert.equal(PROVIDERS.openrouter.defaultModel, 'google/gemini-3.5-flash-lite');
assert.ok(!DEFAULT_FALLBACK_MODELS.gemini.some((m) => /gemini-2\.0/i.test(m)));
assert.deepEqual(DEFAULT_FALLBACK_MODELS.gemini, ['gemini-3.5-flash-lite', 'gemini-3.6-flash']);

// 2. Pure migration helper
assert.equal(migrateRetiredModel('gemini', 'gemini-2.0-flash-lite'), 'gemini-3.5-flash-lite');
assert.equal(migrateRetiredModel('gemini', 'gemini-2.5-flash'), 'gemini-3.5-flash-lite');
assert.equal(migrateRetiredModel('gemini', 'gemini-3.6-flash'), 'gemini-3.6-flash');
assert.equal(migrateRetiredModel('openrouter', 'google/gemini-2.0-flash-lite-001'), 'google/gemini-3.5-flash-lite');
assert.equal(migrateRetiredModel('deepseek', 'deepseek-chat'), 'deepseek-chat');

// 3. Auto-migration of saved localStorage prefs + deduplication
store.set(TR_PREFS_KEY, JSON.stringify({
  provider: 'gemini',
  models: {
    gemini: 'gemini-2.0-flash-lite',
    openrouter: 'google/gemini-2.0-flash-lite-001'
  },
  fallbackModels: {
    gemini: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite']
  }
}));
const prefs = getTranslatePrefs();
assert.equal(prefs.models.gemini, 'gemini-3.5-flash-lite');
assert.equal(prefs.models.openrouter, 'google/gemini-3.5-flash-lite');
assert.deepEqual(prefs.fallbackModels.gemini, ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite']);

// 4. Thinking config for Gemini 3.5 / 3.8
assert.deepEqual(buildGeminiThinkingConfig('gemini-3.5-flash-lite'), { thinkingLevel: 'minimal' });
assert.deepEqual(buildGeminiThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'minimal' });

console.log('TRANSLATE_MIGRATION_TEST_OK');
