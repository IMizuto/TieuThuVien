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
  saveTranslatePrefs,
  buildGeminiThinkingConfig,
  formatTranslateErrorMessage,
  formatFallbackNotice
} = await import('../js/translate.js');

// 1. Defaults no longer reference retired gemini-2.0-* and include gemini-3.1-flash-lite
assert.equal(PROVIDERS.gemini.defaultModel, 'gemini-3.5-flash-lite');
assert.equal(PROVIDERS.openrouter.defaultModel, 'google/gemini-3.5-flash-lite');
assert.ok(!DEFAULT_FALLBACK_MODELS.gemini.some((m) => /gemini-2\.0/i.test(m)));
assert.deepEqual(DEFAULT_FALLBACK_MODELS.gemini, [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash'
]);

// 2. Pure migration helper
assert.equal(migrateRetiredModel('gemini', 'gemini-2.0-flash-lite'), 'gemini-3.5-flash-lite');
assert.equal(migrateRetiredModel('gemini', 'gemini-2.5-flash'), 'gemini-3.5-flash-lite');
assert.equal(migrateRetiredModel('gemini', 'gemini-3.1-flash-lite-preview'), 'gemini-3.1-flash-lite');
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

// 3b. Legacy exact default fallback auto-upgrades ONCE, while explicit v2 user save is preserved
store.set(TR_PREFS_KEY, JSON.stringify({
  provider: 'gemini',
  fallbackModels: {
    gemini: ['gemini-3.5-flash-lite', 'gemini-3.6-flash']
  }
}));
assert.deepEqual(getTranslatePrefs().fallbackModels.gemini, [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash'
]);

saveTranslatePrefs({
  fallbackModels: { gemini: ['gemini-3.5-flash-lite', 'gemini-3.6-flash'] }
});
assert.deepEqual(getTranslatePrefs().fallbackModels.gemini, [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash'
]);

// 4. Thinking config for Gemini 3.1 / 3.5 / 3.6
assert.deepEqual(buildGeminiThinkingConfig('gemini-3.1-flash-lite'), { thinkingLevel: 'minimal' });
assert.deepEqual(buildGeminiThinkingConfig('gemini-3.5-flash-lite'), { thinkingLevel: 'minimal' });
assert.deepEqual(buildGeminiThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'minimal' });

// 5. Error message formatting includes model + HTTP status + hint and masks secrets
const err429 = new Error('Quota exceeded for AIzaSyDummySecretKey1234567890');
err429.status = 429;
err429.model = 'gemini-3.5-flash-lite';
err429.retryAfterMs = 62000;
const msg429 = formatTranslateErrorMessage(err429);
assert.match(msg429, /gemini-3\.5-flash-lite/);
assert.match(msg429, /429/);
assert.match(msg429, /62s/);
assert.ok(!msg429.includes('AIzaSyDummySecretKey1234567890'));
assert.match(msg429, /\[KEY\]/);

const err404 = new Error('Model not found');
err404.status = 404;
err404.model = 'gemini-bad-model';
assert.match(formatTranslateErrorMessage(err404), /gemini-bad-model.*404.*Không tìm thấy model/i);

assert.equal(
  formatFallbackNotice({ fromModel: 'gemini-3.5-flash-lite', toModel: 'gemini-3.1-flash-lite', status: 429 }),
  'Chuyển sang gemini-3.1-flash-lite (gemini-3.5-flash-lite lỗi HTTP 429)'
);
assert.equal(
  formatFallbackNotice({ fromModel: 'gemini-3.5-flash-lite', toModel: 'gemini-3.1-flash-lite', skippedCooldown: true }),
  'Bỏ qua gemini-3.5-flash-lite (đang chờ 429) → gemini-3.1-flash-lite'
);

console.log('TRANSLATE_MIGRATION_TEST_OK');
