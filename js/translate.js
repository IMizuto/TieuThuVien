/* Tiểu Thư Viện — Multi-provider Translation Engine v2 & Durable Cache (Phase 5 · Step 5.2)
 *
 * Local-First & Zero-PII (Luật 91/2025/QH15):
 *  - API keys (BYOK) are stored strictly in localStorage['ttv.apiKeys'] (never in ttv.prefs, never hardcoded).
 *  - Calls go directly from browser to the user-selected endpoint (stateless).
 *  - Durable cache in IndexedDB (`ttv-db v3` `translations` store):
 *      key = `${bookId}::${chapterId}::${id}` (independent of provider/model/glossaryHash).
 *      Saves immediately after every batch; never stores transient loading/error text.
 *  - Batching (25-35 segments / ~2600-3200 chars), FIFO queue with pacing (6s default, <= 10 RPM),
 *    retry backoff (2s -> 4s -> 8s), fallback model chain, Gemini responseSchema + thinkingConfig.
 */

import {
  getTranslation,
  getTranslationsByKeys,
  getTranslationsByChapter,
  putTranslation,
  putTranslationsBatch,
  countTranslations,
  clearAllTranslations,
  makeChapterKey,
  makeSegmentKey,
  isTransientTranslationText,
  GLOSSARY_TYPES,
  TRANSLATE_GENRE_IDS,
  MAX_STYLE_NOTE_LEN,
  normalizeBookTranslatePrefs
} from './db.js';
export { TRANSLATE_GENRE_IDS, MAX_STYLE_NOTE_LEN, normalizeBookTranslatePrefs };
import {
  getEffectiveGlossaryForBook,
  filterRelevantGlossary,
  applyNewTermsToBook,
  matchGlossaryForText,
  glossaryFingerprint
} from './glossary.js';

export const TR_PREFS_KEY = 'ttv.translatePrefs';
export const API_KEYS_STORAGE = 'ttv.apiKeys';
export const LEGACY_PREF_KEY = 'ttv.prefs';

export const PROVIDERS = {
  free: {
    id: 'free',
    label: 'Miễn phí (Google GTX / MyMemory)',
    needsKey: false,
    isLLM: false,
    defaultModel: '',
    endpoint: ''
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (BYOK)',
    needsKey: true,
    isLLM: true,
    defaultModel: 'google/gemini-3.5-flash-lite',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions'
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini (BYOK)',
    needsKey: true,
    isLLM: true,
    defaultModel: 'gemini-3.5-flash-lite',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models'
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek (BYOK)',
    needsKey: true,
    isLLM: true,
    defaultModel: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/chat/completions'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (BYOK)',
    needsKey: true,
    isLLM: true,
    defaultModel: 'gpt-4o-mini',
    endpoint: 'https://api.openai.com/v1/chat/completions'
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama cục bộ',
    needsKey: false,
    isLLM: true,
    defaultModel: 'qwen2.5:3b',
    endpoint: 'http://127.0.0.1:11434'
  }
};

export const LANG_LABELS = {
  auto: 'Tự nhận diện',
  en: 'Tiếng Anh',
  vi: 'Tiếng Việt',
  zh: 'Tiếng Trung',
  ja: 'Tiếng Nhật',
  ko: 'Tiếng Hàn',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  ru: 'Tiếng Nga',
  es: 'Tiếng Tây Ban Nha'
};

export const GENRE_PRESETS = {
  default: {
    id: 'default',
    label: 'Văn học chung',
    shortLabel: 'Văn học',
    promptRule: ''
  },
  'light-novel': {
    id: 'light-novel',
    label: 'Light Novel / Isekai',
    shortLabel: 'Light Novel',
    promptRule: 'Văn phong Light Novel/Isekai trẻ trung, tự nhiên, mạch lạc; giữ nhịp hội thoại sinh động và sắc thái nhân vật, chuyển ngữ tên kỹ năng/hệ thống gọn gàng, tránh Hán-Việt nặng nề.'
  },
  xianxia: {
    id: 'xianxia',
    label: 'Tiên hiệp / Huyền huyễn',
    shortLabel: 'Tiên hiệp',
    promptRule: 'Văn phong cổ trang tiên hiệp/kiếm hiệp mượt mà: dùng từ Hán-Việt chuẩn xác cho cảnh giới, công pháp, đan dược, tông môn; giữ xưng hô cổ (ta/ngươi, tại hạ, đạo hữu, tiền bối, sư tôn).'
  },
  'modern-zh': {
    id: 'modern-zh',
    label: 'Đô thị / Hiện đại Trung',
    shortLabel: 'Đô thị',
    promptRule: 'Văn phong hiện đại đời thường, câu gọn gàng, tự nhiên; xưng hô đúng vai vế tuổi tác và bối cảnh công sở/học đường (tôi/cậu, anh/em, cháu/bác), hạn chế lạm dụng Hán-Việt thô cứng.'
  },
  'western-fantasy': {
    id: 'western-fantasy',
    label: 'Kỳ huyễn Tây phương',
    shortLabel: 'Kỳ huyễn',
    promptRule: 'Văn phong sử thi kỳ huyễn phương Tây trang trọng, giàu hình ảnh; giữ nguyên hoặc chuyển ngữ nhất quán tên riêng/địa danh/chức tước (hiệp sĩ, pháp sư, lãnh chúa, vương quốc), xưng hô rõ tôn ti.'
  },
  nonfiction: {
    id: 'nonfiction',
    label: 'Phi hư cấu / Học thuật',
    shortLabel: 'Phi hư cấu',
    promptRule: 'Văn phong rõ ràng, khách quan, mạch lạc và chính xác thuật ngữ chuyên môn; tránh thêm thắt cảm xúc hay bay bổng không có trong nguyên bản.'
  }
};

export function getGenrePreset(genreId = 'default') {
  const key = String(genreId || '').trim().toLowerCase();
  return GENRE_PRESETS[key] || GENRE_PRESETS.default;
}

export function normalizeStyleNote(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').trim().slice(0, MAX_STYLE_NOTE_LEN);
}

export function buildStyleInstruction({ genre = 'default', styleNote = '' } = {}) {
  const parts = [];
  const preset = getGenrePreset(genre);
  if (preset.promptRule) parts.push(`Thể loại (${preset.label}): ${preset.promptRule}`);
  const note = normalizeStyleNote(styleNote);
  if (note) parts.push(`Ghi chú văn phong riêng: ${note}`);
  return parts.join(' ');
}

export const DEFAULT_FALLBACK_MODELS = {
  gemini: ['gemini-3.5-flash-lite', 'gemini-3.6-flash'],
  openrouter: ['google/gemini-3.5-flash-lite', 'google/gemini-2.5-flash-lite'],
  deepseek: [],
  openai: [],
  ollama: []
};

export const RETIRED_MODEL_MIGRATIONS = {
  gemini: {
    'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
    'gemini-2.0-flash-lite-001': 'gemini-3.5-flash-lite',
    'gemini-2.0-flash': 'gemini-3.5-flash-lite',
    'gemini-2.0-flash-001': 'gemini-3.5-flash-lite',
    'gemini-2.5-flash': 'gemini-3.5-flash-lite'
  },
  openrouter: {
    'google/gemini-2.0-flash-lite-001': 'google/gemini-3.5-flash-lite',
    'google/gemini-2.0-flash-001': 'google/gemini-3.5-flash-lite'
  }
};

export function migrateRetiredModel(provider, model) {
  const clean = String(model ?? '').trim();
  if (!clean) return '';
  const map = RETIRED_MODEL_MIGRATIONS[provider];
  if (!map) return clean;
  return map[clean.toLowerCase()] || clean;
}

export const DEFAULT_RETRY_DELAYS = [2000, 4000, 8000];

export const GEMINI_BATCH_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING' },
          vi: { type: 'STRING' }
        },
        required: ['id', 'vi']
      }
    },
    new_terms: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          raw: { type: 'STRING' },
          vi: { type: 'STRING' },
          type: { type: 'STRING', enum: [...GLOSSARY_TYPES] },
          note: { type: 'STRING' }
        },
        required: ['raw', 'vi', 'type']
      }
    }
  },
  required: ['items', 'new_terms']
};

const DEFAULT_TR_PREFS = {
  provider: 'free',
  sourceLang: 'auto',
  targetLang: 'vi',
  ollamaUrl: 'http://127.0.0.1:11434',
  autoLearnGlossary: true,
  batchDelayMs: 6000,
  models: {
    openrouter: PROVIDERS.openrouter.defaultModel,
    gemini: PROVIDERS.gemini.defaultModel,
    deepseek: PROVIDERS.deepseek.defaultModel,
    openai: PROVIDERS.openai.defaultModel,
    ollama: PROVIDERS.ollama.defaultModel
  },
  fallbackModels: {
    gemini: [...DEFAULT_FALLBACK_MODELS.gemini],
    openrouter: [...DEFAULT_FALLBACK_MODELS.openrouter],
    deepseek: [],
    openai: [],
    ollama: []
  }
};

function safeStorageGet(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch (_) {}
}

function normalizeModelList(raw, provider = '') {
  const arr = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,\r\n;]+/) : []);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = migrateRetiredModel(provider, item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function clampDelayMs(val, fallback = 4500) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(15000, Math.round(num)));
}

function normalizeFallbackMap(savedMap = {}, baseMap = DEFAULT_TR_PREFS.fallbackModels) {
  const out = {};
  for (const pid of Object.keys(DEFAULT_FALLBACK_MODELS)) {
    if (savedMap && Object.prototype.hasOwnProperty.call(savedMap, pid) && savedMap[pid] !== undefined) {
      out[pid] = normalizeModelList(savedMap[pid], pid);
    } else {
      out[pid] = normalizeModelList(baseMap[pid] ?? DEFAULT_FALLBACK_MODELS[pid], pid);
    }
  }
  return out;
}

/** Safe read of non-secret translation preferences. */
export function getTranslatePrefs() {
  let saved = {};
  let legacy = {};
  try { saved = JSON.parse(safeStorageGet(TR_PREFS_KEY) || '{}') || {}; } catch (_) {}
  try { legacy = JSON.parse(safeStorageGet(LEGACY_PREF_KEY) || '{}') || {}; } catch (_) {}
  const provider = PROVIDERS[saved.provider]
    ? saved.provider
    : (PROVIDERS[legacy.provider] ? legacy.provider : DEFAULT_TR_PREFS.provider);
  const mergedModels = {
    ...DEFAULT_TR_PREFS.models,
    ...(saved.models || {})
  };
  for (const pid of Object.keys(mergedModels)) {
    mergedModels[pid] = migrateRetiredModel(pid, mergedModels[pid]);
  }
  return {
    provider,
    sourceLang: saved.sourceLang || DEFAULT_TR_PREFS.sourceLang,
    targetLang: saved.targetLang || DEFAULT_TR_PREFS.targetLang,
    ollamaUrl: (saved.ollamaUrl || DEFAULT_TR_PREFS.ollamaUrl).replace(/\/+$/, ''),
    autoLearnGlossary: saved.autoLearnGlossary === undefined
      ? DEFAULT_TR_PREFS.autoLearnGlossary
      : Boolean(saved.autoLearnGlossary),
    batchDelayMs: clampDelayMs(saved.batchDelayMs, DEFAULT_TR_PREFS.batchDelayMs),
    models: mergedModels,
    fallbackModels: normalizeFallbackMap(saved.fallbackModels, DEFAULT_TR_PREFS.fallbackModels)
  };
}

/** Save non-secret translation preferences (never writes API keys). */
export function saveTranslatePrefs(patch = {}) {
  const cur = getTranslatePrefs();
  const next = {
    provider: PROVIDERS[patch.provider] ? patch.provider : cur.provider,
    sourceLang: patch.sourceLang || cur.sourceLang,
    targetLang: patch.targetLang || cur.targetLang,
    ollamaUrl: (patch.ollamaUrl ?? cur.ollamaUrl ?? DEFAULT_TR_PREFS.ollamaUrl).trim().replace(/\/+$/, '') || DEFAULT_TR_PREFS.ollamaUrl,
    autoLearnGlossary: patch.autoLearnGlossary === undefined
      ? cur.autoLearnGlossary
      : Boolean(patch.autoLearnGlossary),
    batchDelayMs: patch.batchDelayMs === undefined
      ? cur.batchDelayMs
      : clampDelayMs(patch.batchDelayMs, cur.batchDelayMs),
    models: { ...cur.models, ...(patch.models || {}) },
    fallbackModels: patch.fallbackModels
      ? normalizeFallbackMap(patch.fallbackModels, cur.fallbackModels)
      : cur.fallbackModels
  };
  safeStorageSet(TR_PREFS_KEY, JSON.stringify(next));
  return next;
}

/** Isolated API key store (`ttv.apiKeys`) — never exported by default backup. */
export function getApiKeys() {
  try {
    const raw = JSON.parse(safeStorageGet(API_KEYS_STORAGE) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    return {};
  }
}

export function getApiKey(provider) {
  const keys = getApiKeys();
  return typeof keys[provider] === 'string' ? keys[provider].trim() : '';
}

export function setApiKey(provider, value) {
  if (!PROVIDERS[provider] || !PROVIDERS[provider].needsKey) return;
  const keys = getApiKeys();
  const clean = String(value || '').trim();
  if (clean) keys[provider] = clean;
  else delete keys[provider];
  safeStorageSet(API_KEYS_STORAGE, JSON.stringify(keys));
}

/** Resolve ordered unique fallback model chain `[primary, ...fallbacks]` strictly within one provider. */
export function resolveFallbackChain(prefs, provider, overrideModel = '', overrideFallbacks = null) {
  const info = PROVIDERS[provider];
  if (!info?.isLLM) return [''];
  const primary = migrateRetiredModel(provider, overrideModel || prefs?.models?.[provider] || info.defaultModel || '');
  const extraRaw = overrideFallbacks !== null && overrideFallbacks !== undefined
    ? overrideFallbacks
    : (prefs?.fallbackModels?.[provider] ?? DEFAULT_FALLBACK_MODELS[provider] ?? []);
  const extras = normalizeModelList(extraRaw, provider);
  return normalizeModelList([primary, ...extras], provider);
}

/**
 * Resolve effective 3-tier translation settings: `book > series > global`.
 * - Never carries a model from one provider over to a different provider.
 * - Never silently falls back across providers (missing key still throws for the effective provider).
 * - Never reads or merges API keys into the returned object.
 */
export function resolveEffectiveTranslatePrefs({
  globalPrefs = null,
  seriesMeta = null,
  bookMeta = null
} = {}) {
  const base = globalPrefs || getTranslatePrefs();
  const seriesPrefs = normalizeBookTranslatePrefs(seriesMeta?.translatePrefs ?? seriesMeta) || {};
  const bookPrefs = normalizeBookTranslatePrefs(bookMeta?.translatePrefs ?? bookMeta) || {};

  const pickField = (field, fallbackVal, validator = null) => {
    const ok = (v) => v !== undefined && v !== null && v !== '' && (!validator || validator(v));
    if (ok(bookPrefs[field])) return { value: bookPrefs[field], source: 'book' };
    if (ok(seriesPrefs[field])) return { value: seriesPrefs[field], source: 'series' };
    return { value: fallbackVal, source: 'global' };
  };

  const providerPick = pickField('provider', PROVIDERS[base.provider] ? base.provider : DEFAULT_TR_PREFS.provider, (p) => Boolean(PROVIDERS[p]));
  const provider = providerPick.value;
  const sourceLangPick = pickField('sourceLang', base.sourceLang || DEFAULT_TR_PREFS.sourceLang);
  const targetLangPick = pickField('targetLang', base.targetLang || DEFAULT_TR_PREFS.targetLang, (l) => l !== 'auto');
  const genrePick = pickField('genre', 'default', (g) => Boolean(GENRE_PRESETS[g]));
  const styleNotePick = pickField('styleNote', '');

  let model = '';
  let modelSource = 'global';
  if (PROVIDERS[provider]?.isLLM) {
    const seriesMatchesProvider = !seriesPrefs.provider || seriesPrefs.provider === provider;
    if (bookPrefs.model) {
      model = migrateRetiredModel(provider, bookPrefs.model);
      modelSource = 'book';
    } else if (seriesPrefs.model && seriesMatchesProvider) {
      model = migrateRetiredModel(provider, seriesPrefs.model);
      modelSource = 'series';
    } else {
      model = migrateRetiredModel(provider, base.models?.[provider] || PROVIDERS[provider].defaultModel || '');
      modelSource = 'global';
    }
  }

  const hasBookOverride = Object.keys(bookPrefs).length > 0;
  const hasSeriesOverride = Object.keys(seriesPrefs).length > 0;

  return {
    provider,
    model,
    sourceLang: sourceLangPick.value,
    targetLang: targetLangPick.value,
    genre: genrePick.value,
    styleNote: normalizeStyleNote(styleNotePick.value),
    ollamaUrl: (base.ollamaUrl || DEFAULT_TR_PREFS.ollamaUrl).replace(/\/+$/, ''),
    batchDelayMs: clampDelayMs(base.batchDelayMs, DEFAULT_TR_PREFS.batchDelayMs),
    autoLearnGlossary: base.autoLearnGlossary === undefined
      ? DEFAULT_TR_PREFS.autoLearnGlossary
      : Boolean(base.autoLearnGlossary),
    fallbackModels: normalizeFallbackMap(base.fallbackModels, DEFAULT_TR_PREFS.fallbackModels),
    sources: {
      provider: providerPick.source,
      model: modelSource,
      sourceLang: sourceLangPick.source,
      targetLang: targetLangPick.source,
      genre: genrePick.source,
      styleNote: styleNotePick.source
    },
    hasBookOverride,
    hasSeriesOverride
  };
}

/** Deterministic dual FNV-1a 32-bit hash (pure JS, works in any context without crypto.subtle). */
export function hashText(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Legacy v1 cache key builder kept for backward-compatible lookup of old records. */
export function makeCacheKey({
  bookId = '_global',
  text,
  provider,
  sourceLang = 'auto',
  targetLang = 'vi',
  model = '',
  glossaryHash = ''
}) {
  const h = hashText(text);
  const p = PROVIDERS[provider] ? provider : 'free';
  const m = PROVIDERS[p].isLLM ? (model || PROVIDERS[p].defaultModel) : 'gtx';
  const g = PROVIDERS[p].isLLM && glossaryHash ? `|g:${glossaryHash}` : '';
  return `tr1|${bookId || '_global'}|${sourceLang}>${targetLang}|${p}|${m}|${h}${g}`;
}

/** Light heuristic language detector for MyMemory fallback when sourceLang === 'auto'. */
export function detectSourceLang(text = '') {
  const s = String(text);
  if (/[\u3040-\u30ff]/.test(s)) return 'ja';
  if (/[\uac00-\ud7af]/.test(s)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(s)) return 'zh';
  if (/[\u0400-\u04ff]/.test(s)) return 'ru';
  if (/[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9áàãéèíìóòõúùýỳ]/.test(s)) return 'vi';
  return 'en';
}

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function makeHttpError(message, status = 0) {
  const err = new Error(message);
  if (status) err.status = status;
  return err;
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) {
    if (signal?.aborted) return Promise.reject(new DOMException('Đã hủy dịch', 'AbortError'));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Đã hủy dịch', 'AbortError'));
      return;
    }
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Đã hủy dịch', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveModel(prefs, provider, overrideModel) {
  const info = PROVIDERS[provider];
  if (!info?.isLLM) return '';
  return (overrideModel || prefs.models?.[provider] || info.defaultModel || '').trim();
}

function requireKeyIfNeeded(provider, overrideKey) {
  const info = PROVIDERS[provider];
  if (!info?.needsKey) return '';
  const key = (overrideKey ?? getApiKey(provider)).trim();
  if (!key) {
    throw new Error(`Chưa nhập API key cho ${info.label}. Mở tab Cài đặt để điền khóa BYOK.`);
  }
  return key;
}

/* ---- Pure v2 helpers: thinkingConfig, chunking, prompt builder, parser, cache lookup, retry/fallback ---- */

export function buildGeminiThinkingConfig(model = '') {
  const m = String(model || '').trim();
  if (/gemini-3/i.test(m)) return { thinkingLevel: 'minimal' };
  if (/gemini-2\.5-flash/i.test(m)) return { thinkingBudget: 0 };
  if (/gemini-2\.5-pro/i.test(m)) return { thinkingBudget: 128 };
  return null;
}

export function isRetryableHttpStatus(status) {
  const s = Number(status) || 0;
  return s === 429 || s === 503 || s === 502 || s === 504 || s === 500;
}

export function isThinkingConfigError(status, detail = '') {
  return Number(status) === 400 && /thinking|thinkingConfig|thinkingBudget|thinkingLevel|unknown name/i.test(String(detail || ''));
}

function isJsonFormatError(status, detail = '') {
  return Number(status) === 400 && /response_format|json_object|unsupported/i.test(String(detail || ''));
}

/**
 * Group readable segments into balanced JSON batches (default 15-25 items, ~1200-2000 chars).
 * Oversized single items still become a 1-item batch so loops never stall.
 */
export function chunkItemsForBatch(items = [], opts = {}) {
  const minItems = Math.max(1, Number(opts.minItems) || 25);
  const maxItems = Math.max(minItems, Number(opts.maxItems) || 35);
  const targetChars = Math.max(200, Number(opts.targetChars) || 2600);
  const maxChars = Math.max(targetChars, Number(opts.maxChars) || 3200);

  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const item of items) {
    const txt = String(item?.clean ?? item?.text ?? '');
    const len = txt.length;
    const hitHardCount = cur.length >= maxItems;
    const hitHardChars = cur.length > 0 && (curLen + len > maxChars);
    const hitSoftTarget = cur.length >= minItems && (curLen + len > targetChars);
    if (hitHardCount || hitHardChars || hitSoftTarget) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(item);
    curLen += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

export function buildBatchPromptPayload({
  chunk = [],
  prevContext = [],
  glossary = [],
  sourceLang = 'auto',
  targetLang = 'vi',
  autoLearnGlossary = true,
  genre = 'default',
  styleNote = ''
} = {}) {
  const srcDesc = sourceLang && sourceLang !== 'auto' ? (LANG_LABELS[sourceLang] || sourceLang) : 'ngôn ngữ gốc';
  const dstDesc = LANG_LABELS[targetLang] || targetLang;
  const styleRule = buildStyleInstruction({ genre, styleNote });

  const glossaryRule = autoLearnGlossary
    ? 'Trường `new_terms`: CHỈ trích xuất tên riêng/biệt danh/địa danh/tổ chức/kỹ năng/thuật ngữ thế giới riêng MỚI chưa có trong `active_glossary`. Ghi ngắn gọn giới tính, vai vế, kiểu xưng hô vào `note`. CẤM xuất danh từ chung thông thường.'
    : 'Trường `new_terms`: luôn trả về mảng rỗng `[]`.';

  const systemPrompt = [
    `Bạn là dịch giả văn học chuyên nghiệp. Hãy dịch chính xác, tự nhiên và giữ đúng giọng văn từ ${srcDesc} sang ${dstDesc}.`,
    ...(styleRule ? [styleRule] : []),
    'Đầu vào là JSON chứa `items` (mảng `{ id, text }`), tùy chọn `context_prev` (2-3 cặp câu cuối của lô trước) và `active_glossary` (quy ước tên riêng bắt buộc).',
    'CHỈ đọc `context_prev` để giữ mạch xưng hô và ngữ cảnh, TUYỆT ĐỐI không dịch lại hay đưa vào đầu ra.',
    'Giữ đúng mọi `id` từ `items`, KHÔNG gộp đoạn, KHÔNG tách dòng bằng \\n để chia đoạn, KHÔNG trả chuỗi rỗng.',
    'Trả về DUY NHẤT JSON hợp lệ dạng `{ "items": [{ "id": "...", "vi": "..." }], "new_terms": [{ "raw": "...", "vi": "...", "type": "character|place|term|skill|title", "note": "..." }] }`.',
    glossaryRule
  ].join(' ');

  const payload = {
    items: chunk.map((it) => ({
      id: String(it.id),
      text: String(it.clean ?? it.text ?? '')
    }))
  };

  if (Array.isArray(prevContext) && prevContext.length) {
    payload.context_prev = prevContext
      .slice(-3)
      .filter((c) => c && (c.src || c.jp) && (c.vi || c.dst))
      .map((c) => ({
        src: String(c.src ?? c.jp).trim(),
        vi: String(c.vi ?? c.dst).trim()
      }));
  }

  if (Array.isArray(glossary) && glossary.length) {
    payload.active_glossary = glossary.map((g) => ({
      raw: String(g.src ?? g.raw ?? '').trim(),
      vi: String(g.dst ?? g.vi ?? '').trim(),
      ...(g.type ? { type: g.type } : {}),
      ...(g.note ? { note: String(g.note).trim() } : {})
    }));
  }

  return {
    systemPrompt,
    userPrompt: JSON.stringify(payload)
  };
}

function stripJsonFence(raw) {
  let cleaned = String(raw || '').trim();
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) cleaned = fence[1].trim();
  return cleaned;
}

function normalizeNewTerms(rawTerms) {
  if (!Array.isArray(rawTerms)) return [];
  const out = [];
  for (const t of rawTerms) {
    if (!t || typeof t !== 'object') continue;
    const raw = String(t.raw ?? t.src ?? '').trim();
    const vi = String(t.vi ?? t.dst ?? '').trim();
    if (!raw || !vi) continue;
    const rawType = String(t.type || '').trim().toLowerCase();
    const type = GLOSSARY_TYPES.includes(rawType) ? rawType : 'term';
    out.push({
      raw,
      vi,
      type,
      note: String(t.note || '').trim()
    });
  }
  return out;
}

/**
 * Parse single-pass JSON batch output `{ items: [{ id, vi }], new_terms: [...] }`.
 * Also falls back to `[{ id, vi }]` object array or plain `string[]` when length matches.
 */
export function parseBatchResponse(raw, expectedIds = []) {
  const expectedSet = new Set(expectedIds.map((id) => String(id)));
  const itemsMap = new Map();
  let newTerms = [];
  if (typeof raw !== 'string' || !raw.trim()) {
    return { itemsMap, newTerms, matchedCount: 0, complete: false };
  }

  const cleaned = stripJsonFence(raw);
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch (_) {
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');
    if (objStart >= 0 && objEnd > objStart) {
      try { parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1)); } catch (_) {}
    }
    if (!parsed) {
      const arrStart = cleaned.indexOf('[');
      const arrEnd = cleaned.lastIndexOf(']');
      if (arrStart >= 0 && arrEnd > arrStart) {
        try { parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1)); } catch (_) {}
      }
    }
  }

  if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
    const list = Array.isArray(parsed.items) ? parsed.items : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.id ?? '').trim();
      const vi = String(entry.vi ?? entry.dst ?? '').trim();
      if (!id || !expectedSet.has(id) || !vi || isTransientTranslationText(vi)) continue;
      itemsMap.set(id, vi);
    }
    newTerms = normalizeNewTerms(parsed.new_terms);
  } else if (Array.isArray(parsed)) {
    if (parsed.length && parsed.every((x) => x && typeof x === 'object')) {
      for (const entry of parsed) {
        const id = String(entry.id ?? '').trim();
        const vi = String(entry.vi ?? entry.dst ?? '').trim();
        if (!id || !expectedSet.has(id) || !vi || isTransientTranslationText(vi)) continue;
        itemsMap.set(id, vi);
      }
    } else if (parsed.length === expectedIds.length && parsed.every((x) => typeof x === 'string')) {
      parsed.forEach((s, i) => {
        const vi = s.trim();
        if (vi && !isTransientTranslationText(vi)) {
          itemsMap.set(String(expectedIds[i]), vi);
        }
      });
    }
  }

  const matchedCount = itemsMap.size;
  return {
    itemsMap,
    newTerms,
    matchedCount,
    complete: expectedIds.length > 0 && matchedCount === expectedIds.length
  };
}

/**
 * Pure cache matcher independent of `provider`, `model`, and `glossaryHash`.
 * Prefers exact `${bookId}::${chapterId}::${id}` (with matching `srcHash`),
 * then falls back to `srcHash` (reusing legacy v1/v2 records safely).
 */
export function lookupCachedChapterItems(items = [], cachedRecords = [], {
  bookId = '_global',
  chapterId = '',
  targetLang = 'vi'
} = {}) {
  const byKey = new Map();
  const bySrcHash = new Map();
  const pickBetter = (cur, cand) => {
    if (!cur) return cand;
    const curManual = Boolean(cur.manual);
    const candManual = Boolean(cand.manual);
    if (curManual && !candManual) return cur;
    if (!curManual && candManual) return cand;
    const curTs = Number(cur.updatedAt || cur.createdAt || 0);
    const candTs = Number(cand.updatedAt || cand.createdAt || 0);
    return candTs > curTs ? cand : cur;
  };

  for (const rec of Array.isArray(cachedRecords) ? cachedRecords : []) {
    if (!rec || !rec.key) continue;
    const dst = String(rec.dst ?? rec.vi ?? '').trim();
    if (!dst || isTransientTranslationText(dst)) continue;
    if (rec.targetLang && targetLang && rec.targetLang !== targetLang) continue;
    const cleanRec = { ...rec, dst };
    byKey.set(rec.key, pickBetter(byKey.get(rec.key), cleanRec));
    if (rec.srcHash) {
      bySrcHash.set(rec.srcHash, pickBetter(bySrcHash.get(rec.srcHash), cleanRec));
    }
  }

  const hits = new Map();
  const missing = [];
  for (const item of items) {
    const clean = item.clean ?? normalizeText(item.text);
    const srcHash = item.srcHash || hashText(clean);
    const segKey = chapterId ? makeSegmentKey(bookId, chapterId, item.id) : '';
    const keyHit = segKey ? byKey.get(segKey) : null;
    let chosen = null;
    if (keyHit && (!keyHit.srcHash || keyHit.srcHash === srcHash)) {
      chosen = keyHit;
    } else if (srcHash && bySrcHash.has(srcHash)) {
      chosen = bySrcHash.get(srcHash);
    }
    if (chosen) hits.set(item.id, chosen);
    else missing.push({ ...item, clean, srcHash });
  }
  return { hits, missing };
}

/**
 * Execute an LLM request sequentially across a fallback model chain with exponential backoff.
 * Aborts immediately on AbortError or auth errors (401/403).
 */
export async function executeWithRetryAndFallback(fn, {
  models = [''],
  retryDelays = DEFAULT_RETRY_DELAYS,
  signal = null,
  sleepFn = sleep,
  onRetry = null,
  onFallback = null
} = {}) {
  const chain = models.length ? models : [''];
  let lastErr = null;

  for (let mIdx = 0; mIdx < chain.length; mIdx++) {
    const model = chain[mIdx];
    const hasNextModel = mIdx < chain.length - 1;

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
      try {
        const out = await fn(model, attempt);
        return { out, model };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastErr = err;
        const status = Number(err?.status) || 0;
        if (status === 401 || status === 403) throw err;

        const retryable = isRetryableHttpStatus(status);
        if (retryable && attempt < retryDelays.length) {
          const delayMs = retryDelays[attempt];
          onRetry?.({ model, attempt: attempt + 1, maxRetries: retryDelays.length, delayMs, status, error: err });
          await sleepFn(delayMs, signal);
          continue;
        }

        // Exhausted retries or model-specific failure (404 / non-auth 400) -> try next model in chain
        if (hasNextModel && (retryable || status === 404 || status === 400)) {
          onFallback?.({ fromModel: model, toModel: chain[mIdx + 1], status, error: err });
          break;
        }

        throw err;
      }
    }
  }
  throw lastErr || new Error('Không thể hoàn tất yêu cầu dịch AI');
}

/* ---- Free adapters: Google GTX -> MyMemory fallback ---- */

async function callGoogleGTX(text, sourceLang, targetLang, signal) {
  const sl = sourceLang && sourceLang !== 'auto' ? sourceLang : 'auto';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw makeHttpError(`Google GTX HTTP ${res.status}`, res.status);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Phản hồi Google GTX không hợp lệ');
  }
  const translated = data[0].map((part) => (Array.isArray(part) ? (part[0] || '') : '')).join('').trim();
  if (!translated) throw new Error('Google GTX trả về chuỗi rỗng');
  return translated;
}

async function callMyMemory(text, sourceLang, targetLang, signal) {
  const sl = (!sourceLang || sourceLang === 'auto') ? detectSourceLang(text) : sourceLang;
  if (sl === targetLang) return text;
  const pair = `${sl}|${targetLang}`;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=${encodeURIComponent(pair)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw makeHttpError(`MyMemory HTTP ${res.status}`, res.status);
  const data = await res.json();
  const translated = data?.responseData?.translatedText;
  if (typeof translated !== 'string' || !translated.trim()) {
    throw new Error(data?.responseDetails || 'MyMemory không trả về bản dịch');
  }
  if (data?.responseStatus && Number(data.responseStatus) >= 400) {
    throw makeHttpError(translated, Number(data.responseStatus));
  }
  return translated.trim();
}

async function translateFreeSingle(text, sourceLang, targetLang, signal) {
  try {
    const dst = await callGoogleGTX(text, sourceLang, targetLang, signal);
    return { dst, fallbackUsed: false, engine: 'google-gtx' };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const dst = await callMyMemory(text, sourceLang, targetLang, signal);
    return { dst, fallbackUsed: true, engine: 'mymemory' };
  }
}

/* ---- LLM adapters (OpenAI-compatible, Gemini, Ollama) ---- */

function formatGlossaryBlock(glossaryPairs = []) {
  if (!glossaryPairs || !glossaryPairs.length) return '';
  const lines = glossaryPairs.map((p) => {
    const src = p.src ?? p.raw;
    const dst = p.dst ?? p.vi;
    return p.note ? `- "${src}" → "${dst}" (${p.note})` : `- "${src}" → "${dst}"`;
  });
  return `\nQuy ước tên riêng & thuật ngữ bắt buộc giữ đúng:\n${lines.join('\n')}`;
}

export function buildSingleSystemPrompt(sourceLang, targetLang, glossaryPairs = [], styleOpts = {}) {
  const srcDesc = sourceLang && sourceLang !== 'auto' ? (LANG_LABELS[sourceLang] || sourceLang) : 'ngôn ngữ gốc';
  const dstDesc = LANG_LABELS[targetLang] || targetLang;
  const styleRule = buildStyleInstruction(styleOpts);
  const glBlock = formatGlossaryBlock(glossaryPairs);
  return [
    `Bạn là dịch giả văn học chuyên nghiệp. Hãy dịch chính xác, tự nhiên và giữ đúng giọng văn từ ${srcDesc} sang ${dstDesc}.`,
    ...(styleRule ? [styleRule] : []),
    'CHỈ trả về bản dịch, không thêm mở đầu, chú thích hay dấu ngoặc kép thừa.'
  ].join(' ') + glBlock;
}

async function callOpenAICompat({
  url,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  signal,
  extraHeaders = {},
  temperature = 0.35,
  jsonMode = false,
  fetchImpl = fetch
}) {
  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const body = {
    model,
    temperature,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || errJson?.message || '';
    } catch (_) {}
    if (jsonMode && isJsonFormatError(res.status, detail)) {
      return callOpenAICompat({
        url, apiKey, model, systemPrompt, userPrompt, signal, extraHeaders, temperature, jsonMode: false, fetchImpl
      });
    }
    throw makeHttpError(`HTTP ${res.status}${detail ? ': ' + detail : ''}`, res.status);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Nhà cung cấp trả về nội dung rỗng');
  }
  return {
    text: content.trim(),
    usageMetadata: data?.usage || null,
    model
  };
}

export async function callGemini({
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  signal,
  temperature = 0.35,
  responseSchema = null,
  useThinkingConfig = true,
  fetchImpl = fetch
}) {
  const url = `${PROVIDERS.gemini.endpoint}/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = { temperature };
  if (responseSchema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = responseSchema;
  }
  const thinkingConfig = useThinkingConfig ? buildGeminiThinkingConfig(model) : null;
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig
    })
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || '';
    } catch (_) {}
    if (useThinkingConfig && thinkingConfig && isThinkingConfigError(res.status, detail)) {
      return callGemini({
        apiKey, model, systemPrompt, userPrompt, signal, temperature, responseSchema, useThinkingConfig: false, fetchImpl
      });
    }
    throw makeHttpError(`Gemini HTTP ${res.status}${detail ? ': ' + detail : ''}`, res.status);
  }
  const data = await res.json();
  const usageMetadata = data?.usageMetadata || null;
  if (usageMetadata) {
    console.info('[TTV Translate] Gemini usage', {
      model,
      promptTokens: usageMetadata.promptTokenCount ?? 0,
      outputTokens: usageMetadata.candidatesTokenCount ?? 0,
      thoughtsTokens: usageMetadata.thoughtsTokenCount ?? 0,
      totalTokens: usageMetadata.totalTokenCount ?? 0
    });
  }
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';
  if (!text) throw new Error('Gemini trả về nội dung rỗng');
  return { text, usageMetadata, model };
}

async function callOllama({
  ollamaUrl,
  model,
  systemPrompt,
  userPrompt,
  signal,
  temperature = 0.35,
  jsonMode = false,
  fetchImpl = fetch
}) {
  const url = `${ollamaUrl.replace(/\/+$/, '')}/api/chat`;
  const payload = {
    model,
    stream: false,
    options: { temperature },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (jsonMode) payload.format = 'json';

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error('Không kết nối được Ollama. Kiểm tra Ollama đang chạy và biến môi trường OLLAMA_ORIGINS.');
  }
  if (!res.ok) throw makeHttpError(`Ollama HTTP ${res.status}`, res.status);
  const data = await res.json();
  const text = data?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('Ollama trả về nội dung rỗng');
  return { text: text.trim(), usageMetadata: null, model };
}

async function invokeLLM({
  provider,
  apiKey,
  model,
  ollamaUrl,
  systemPrompt,
  userPrompt,
  signal,
  temperature = 0.35,
  responseSchema = null,
  jsonMode = false,
  fetchImpl = fetch
}) {
  if (provider === 'gemini') {
    return callGemini({ apiKey, model, systemPrompt, userPrompt, signal, temperature, responseSchema, fetchImpl });
  }
  if (provider === 'ollama') {
    return callOllama({ ollamaUrl, model, systemPrompt, userPrompt, signal, temperature, jsonMode, fetchImpl });
  }
  const info = PROVIDERS[provider];
  const extraHeaders = provider === 'openrouter'
    ? { 'X-Title': 'Tieu Thu Vien (Local-First)' }
    : {};
  return callOpenAICompat({
    url: info.endpoint,
    apiKey,
    model,
    systemPrompt,
    userPrompt,
    signal,
    extraHeaders,
    temperature,
    jsonMode,
    fetchImpl
  });
}

/* ---- Public translation API ---- */

/**
 * Translate a single paragraph/sentence with durable IndexedDB caching.
 * Returns { dst, fromCache, provider, model, fallbackUsed, cacheKey, manual }.
 */
export async function translateText(rawText, opts = {}) {
  const text = normalizeText(rawText);
  if (!text) return { dst: '', fromCache: true, provider: 'free', model: '', fallbackUsed: false, cacheKey: '', manual: false };

  const prefs = getTranslatePrefs();
  const effective = resolveEffectiveTranslatePrefs({
    globalPrefs: prefs,
    seriesMeta: opts.seriesMeta,
    bookMeta: opts.bookMeta
  });
  const provider = PROVIDERS[opts.provider] ? opts.provider : effective.provider;
  const sourceLang = opts.sourceLang || effective.sourceLang;
  const targetLang = opts.targetLang || effective.targetLang;
  const genre = opts.genre || effective.genre;
  const styleNote = opts.styleNote !== undefined ? normalizeStyleNote(opts.styleNote) : effective.styleNote;
  const effectiveModelHint = opts.model || (provider === effective.provider ? effective.model : '');
  const model = resolveModel(prefs, provider, effectiveModelHint);
  const bookId = opts.bookId || opts.bookMeta?.id || '_global';
  const chapterId = opts.chapterId ? String(opts.chapterId) : '';
  const segId = opts.id !== undefined && opts.id !== null ? String(opts.id) : '';
  const ollamaUrl = (opts.ollamaUrl || effective.ollamaUrl).replace(/\/+$/, '');
  const skipCache = Boolean(opts.skipCache);
  const signal = opts.signal;
  const srcHash = hashText(text);

  const isLLM = Boolean(PROVIDERS[provider]?.isLLM);
  let matchedGlossary = [];
  let glossaryHash = '';
  if (isLLM && !opts.skipGlossary) {
    const activeGlossary = Array.isArray(opts.glossaryItems)
      ? opts.glossaryItems
      : await getEffectiveGlossaryForBook(bookId === '_global' ? null : bookId);
    matchedGlossary = filterRelevantGlossary(text, activeGlossary);
    glossaryHash = glossaryFingerprint(matchedGlossary);
  }

  const cacheKey = chapterId && segId
    ? makeSegmentKey(bookId, chapterId, segId)
    : makeSegmentKey(bookId, '_single', srcHash);
  const legacyKey = makeCacheKey({ bookId, text, provider, sourceLang, targetLang, model, glossaryHash });

  if (!skipCache) {
    try {
      const hit = await getTranslation(cacheKey);
      if (hit && typeof hit.dst === 'string' && !isTransientTranslationText(hit.dst) && (!hit.srcHash || hit.srcHash === srcHash) && (!hit.targetLang || hit.targetLang === targetLang)) {
        return {
          dst: hit.dst,
          fromCache: true,
          provider: hit.provider || provider,
          model: hit.model || model,
          fallbackUsed: Boolean(hit.fallbackUsed),
          cacheKey,
          manual: Boolean(hit.manual)
        };
      }
      if (legacyKey !== cacheKey) {
        const legacyHit = await getTranslation(legacyKey);
        if (legacyHit && typeof legacyHit.dst === 'string' && !isTransientTranslationText(legacyHit.dst)) {
          return {
            dst: legacyHit.dst,
            fromCache: true,
            provider: legacyHit.provider || provider,
            model: legacyHit.model || model,
            fallbackUsed: Boolean(legacyHit.fallbackUsed),
            cacheKey: legacyKey,
            manual: Boolean(legacyHit.manual)
          };
        }
      }
    } catch (_) {}
  }

  let dst = '';
  let usedModel = model;
  let fallbackUsed = false;
  if (provider === 'free') {
    const out = await executeWithRetryAndFallback(
      () => translateFreeSingle(text, sourceLang, targetLang, signal),
      { models: ['free'], retryDelays: [1500, 3000], signal, onRetry: opts.onRetry }
    );
    dst = out.out.dst;
    fallbackUsed = out.out.fallbackUsed;
  } else {
    const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
    const systemPrompt = buildSingleSystemPrompt(sourceLang, targetLang, matchedGlossary, { genre, styleNote });
    const chain = resolveFallbackChain(prefs, provider, effectiveModelHint, opts.fallbackModels);
    const res = await executeWithRetryAndFallback(
      (m) => invokeLLM({ provider, apiKey, model: m, ollamaUrl, systemPrompt, userPrompt: text, signal, temperature: 0.35 }),
      {
        models: chain,
        retryDelays: opts.retryDelays || DEFAULT_RETRY_DELAYS,
        signal,
        onRetry: opts.onRetry,
        onFallback: opts.onModelFallback
      }
    );
    dst = res.out.text;
    usedModel = res.model;
    fallbackUsed = usedModel !== chain[0];
  }

  const now = Date.now();
  if (!skipCache && dst && !isTransientTranslationText(dst)) {
    const rec = {
      key: cacheKey,
      bookId,
      ...(chapterId ? { chapterId, chapterKey: makeChapterKey(bookId, chapterId), id: segId } : {}),
      provider,
      model: usedModel,
      sourceLang,
      targetLang,
      srcHash,
      dst,
      manual: Boolean(opts.manual),
      fallbackUsed,
      createdAt: now,
      updatedAt: now
    };
    putTranslation(rec).catch(() => {});
  }

  return { dst, fromCache: false, provider, model: usedModel, fallbackUsed, cacheKey, manual: Boolean(opts.manual) };
}

/**
 * Translate a list of items `[{ id, text }]` sequentially (FIFO) in JSON batches (15-25 items),
 * persisting immediately after every batch and safely learning new glossary terms.
 */
export async function translateBatch(items = [], opts = {}) {
  const results = new Map();
  if (!items.length) return results;

  const prefs = getTranslatePrefs();
  const effective = resolveEffectiveTranslatePrefs({
    globalPrefs: prefs,
    seriesMeta: opts.seriesMeta,
    bookMeta: opts.bookMeta
  });
  const provider = PROVIDERS[opts.provider] ? opts.provider : effective.provider;
  const sourceLang = opts.sourceLang || effective.sourceLang;
  const targetLang = opts.targetLang || effective.targetLang;
  const genre = opts.genre || effective.genre;
  const styleNote = opts.styleNote !== undefined ? normalizeStyleNote(opts.styleNote) : effective.styleNote;
  const effectiveModelHint = opts.model || (provider === effective.provider ? effective.model : '');
  const model = resolveModel(prefs, provider, effectiveModelHint);
  const bookId = opts.bookId || opts.bookMeta?.id || '_global';
  const chapterId = opts.chapterId ? String(opts.chapterId) : '';
  const ollamaUrl = (opts.ollamaUrl || effective.ollamaUrl).replace(/\/+$/, '');
  const signal = opts.signal;
  const skipCache = Boolean(opts.skipCache);
  const batchDelayMs = opts.batchDelayMs === undefined ? prefs.batchDelayMs : clampDelayMs(opts.batchDelayMs, prefs.batchDelayMs);
  const autoLearn = opts.autoLearnGlossary === undefined ? prefs.autoLearnGlossary : Boolean(opts.autoLearnGlossary);
  const onItemDone = opts.onItemDone;
  const onProgress = opts.onProgress;
  const onBatchDone = opts.onBatchDone;
  const onNewTerms = opts.onNewTerms;
  const onRetry = opts.onRetry;
  const onModelFallback = opts.onModelFallback;

  const isLLM = Boolean(PROVIDERS[provider]?.isLLM);
  let activeGlossary = isLLM && !opts.skipGlossary
    ? (Array.isArray(opts.glossaryItems)
      ? opts.glossaryItems
      : await getEffectiveGlossaryForBook(bookId === '_global' ? null : bookId))
    : [];

  const prepared = items
    .map((it) => {
      const clean = normalizeText(it.text);
      const srcHash = hashText(clean);
      return {
        ...it,
        id: String(it.id),
        clean,
        srcHash,
        cacheKey: chapterId ? makeSegmentKey(bookId, chapterId, it.id) : makeSegmentKey(bookId, '_single', srcHash)
      };
    })
    .filter((it) => it.clean.length > 0);

  if (!prepared.length) return results;

  // 1) Read durable cache (independent of provider/model/glossaryHash when chapterId is given)
  const hitMap = new Map();
  let pending = prepared;
  if (!skipCache) {
    if (chapterId) {
      const chapRecs = await getTranslationsByChapter(bookId, chapterId).catch(() => []);
      const lookup = lookupCachedChapterItems(prepared, chapRecs, { bookId, chapterId, targetLang });
      lookup.hits.forEach((rec, id) => hitMap.set(id, rec));
      pending = lookup.missing;
    } else {
      const keyPairs = prepared.map((p) => {
        const matched = isLLM ? matchGlossaryForText(p.clean, activeGlossary) : [];
        const legacyKey = makeCacheKey({ bookId, text: p.clean, provider, sourceLang, targetLang, model, glossaryHash: glossaryFingerprint(matched) });
        return { p, legacyKey };
      });
      const allKeys = [];
      keyPairs.forEach(({ p, legacyKey }) => {
        allKeys.push(p.cacheKey);
        if (legacyKey !== p.cacheKey) allKeys.push(legacyKey);
      });
      const cachedMap = await getTranslationsByKeys(allKeys).catch(() => new Map());
      pending = [];
      for (const { p, legacyKey } of keyPairs) {
        const hit = cachedMap.get(p.cacheKey) || cachedMap.get(legacyKey);
        if (hit && typeof hit.dst === 'string' && !isTransientTranslationText(hit.dst)) {
          hitMap.set(p.id, hit);
        } else {
          pending.push(p);
        }
      }
    }
  }

  let doneCount = 0;
  const cacheHits = hitMap.size;
  for (const p of prepared) {
    const hit = hitMap.get(p.id);
    if (hit) {
      results.set(p.id, { dst: hit.dst, fromCache: true, fallbackUsed: Boolean(hit.fallbackUsed), manual: Boolean(hit.manual) });
      doneCount++;
      onItemDone?.(p, hit.dst, true, hit);
    }
  }
  onProgress?.(doneCount, prepared.length, cacheHits);
  if (!pending.length) return results;

  const makeRecord = (item, dst, usedModel, fallbackUsed = false) => {
    const now = Date.now();
    return {
      key: item.cacheKey,
      bookId,
      ...(chapterId ? { chapterId, chapterKey: makeChapterKey(bookId, chapterId), id: item.id } : {}),
      provider,
      model: usedModel,
      sourceLang,
      targetLang,
      srcHash: item.srcHash,
      dst,
      manual: false,
      fallbackUsed,
      createdAt: now,
      updatedAt: now
    };
  };

  const emitItem = (item, dst, usedModel, fallbackUsed, batchRecs) => {
    if (!dst || isTransientTranslationText(dst)) return false;
    results.set(item.id, { dst, fromCache: false, fallbackUsed, manual: false });
    batchRecs.push(makeRecord(item, dst, usedModel, fallbackUsed));
    doneCount++;
    onItemDone?.(item, dst, false, { manual: false, model: usedModel });
    onProgress?.(doneCount, prepared.length, cacheHits);
    return true;
  };

  // 2) Execute uncached items sequentially (FIFO)
  if (provider === 'free') {
    let buffer = [];
    for (let i = 0; i < pending.length; i++) {
      if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
      const item = pending[i];
      if (i > 0) await sleep(120, signal);
      const { out } = await executeWithRetryAndFallback(
        () => translateFreeSingle(item.clean, sourceLang, targetLang, signal),
        { models: ['free'], retryDelays: [1500, 3000], signal, onRetry }
      );
      emitItem(item, out.dst, 'gtx', out.fallbackUsed, buffer);
      if (buffer.length >= 8 || i === pending.length - 1) {
        await putTranslationsBatch(buffer).catch(() => {});
        onBatchDone?.({ chunkIndex: Math.floor(i / 8), totalChunks: Math.ceil(pending.length / 8), savedCount: buffer.length, model: out.engine, usageMetadata: null });
        buffer = [];
      }
    }
    return results;
  }

  const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
  const modelChain = resolveFallbackChain(prefs, provider, effectiveModelHint, opts.fallbackModels);
  const chunks = chunkItemsForBatch(pending, opts.chunkOpts);

  // Seed rolling context from explicit initialContext or trailing cached segments
  let prevContext = Array.isArray(opts.initialContext)
    ? opts.initialContext.slice(-3)
    : [];
  if (!prevContext.length && hitMap.size) {
    const trailing = [];
    for (const p of prepared) {
      const hit = hitMap.get(p.id);
      if (hit) trailing.push({ src: p.clean, vi: hit.dst });
    }
    prevContext = trailing.slice(-3);
  }

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
    if (cIdx > 0 && batchDelayMs > 0) {
      await sleep(batchDelayMs, signal);
    }

    const chunk = chunks[cIdx];
    const chunkText = chunk.map((c) => c.clean).join('\n');
    const chunkGlossary = filterRelevantGlossary(chunkText, activeGlossary);
    const { systemPrompt, userPrompt } = buildBatchPromptPayload({
      chunk,
      prevContext,
      glossary: chunkGlossary,
      sourceLang,
      targetLang,
      autoLearnGlossary: autoLearn && bookId !== '_global',
      genre,
      styleNote
    });

    const { out, model: usedModel } = await executeWithRetryAndFallback(
      (m) => invokeLLM({
        provider,
        apiKey,
        model: m,
        ollamaUrl,
        systemPrompt,
        userPrompt,
        signal,
        temperature: 0.35,
        responseSchema: provider === 'gemini' ? GEMINI_BATCH_RESPONSE_SCHEMA : null,
        jsonMode: provider !== 'gemini'
      }),
      {
        models: modelChain,
        retryDelays: opts.retryDelays || DEFAULT_RETRY_DELAYS,
        signal,
        onRetry,
        onFallback: onModelFallback
      }
    );

    const parsed = parseBatchResponse(out.text, chunk.map((c) => c.id));
    const batchRecs = [];
    const missingFromBatch = [];
    const usedFallback = usedModel !== modelChain[0];

    for (const item of chunk) {
      const vi = parsed.itemsMap.get(item.id);
      if (vi) {
        emitItem(item, vi, usedModel, usedFallback, batchRecs);
      } else {
        missingFromBatch.push(item);
      }
    }

    // Repair any rare dropped segment sequentially (never concurrent bursts)
    for (const item of missingFromBatch) {
      if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
      if (batchDelayMs > 0) await sleep(Math.min(batchDelayMs, 2000), signal);
      const singleGlossary = filterRelevantGlossary(item.clean, activeGlossary);
      const singleSys = buildSingleSystemPrompt(sourceLang, targetLang, singleGlossary, { genre, styleNote });
      const singleRes = await executeWithRetryAndFallback(
        (m) => invokeLLM({
          provider, apiKey, model: m, ollamaUrl, systemPrompt: singleSys, userPrompt: item.clean, signal, temperature: 0.35
        }),
        {
          models: modelChain,
          retryDelays: opts.retryDelays || DEFAULT_RETRY_DELAYS,
          signal,
          onRetry,
          onFallback: onModelFallback
        }
      );
      emitItem(item, singleRes.out.text, singleRes.model, singleRes.model !== modelChain[0], batchRecs);
    }

    // Persist immediately after every completed batch
    if (batchRecs.length) {
      await putTranslationsBatch(batchRecs).catch(() => {});
    }

    // Update rolling 2-3 context pairs for the next batch
    const completedPairs = chunk
      .map((item) => {
        const res = results.get(item.id);
        return res?.dst ? { src: item.clean, vi: res.dst } : null;
      })
      .filter(Boolean);
    if (completedPairs.length) {
      prevContext = completedPairs.slice(-3);
    }

    // Safely merge newly discovered glossary terms without touching `locked` entries
    if (autoLearn && bookId !== '_global' && parsed.newTerms.length) {
      const merged = await applyNewTermsToBook(bookId, parsed.newTerms).catch(() => null);
      if (merged && (merged.stats.added > 0 || merged.stats.mergedAlias > 0)) {
        activeGlossary = await getEffectiveGlossaryForBook(bookId).catch(() => activeGlossary);
        onNewTerms?.(merged);
      }
    }

    onBatchDone?.({
      chunkIndex: cIdx,
      totalChunks: chunks.length,
      savedCount: batchRecs.length,
      model: usedModel,
      usageMetadata: out.usageMetadata || null
    });
  }

  return results;
}

/** Optional BYOK/Ollama contextual explanation for dictionary card (explicit user click only). */
export async function explainTermWithAI(term, contextText = '', opts = {}) {
  const cleanTerm = normalizeText(term).slice(0, 80);
  if (!cleanTerm) throw new Error('Thiếu từ cần giải thích');
  const prefs = getTranslatePrefs();
  const effective = resolveEffectiveTranslatePrefs({
    globalPrefs: prefs,
    seriesMeta: opts.seriesMeta,
    bookMeta: opts.bookMeta
  });
  const provider = PROVIDERS[opts.provider] ? opts.provider : effective.provider;
  if (!PROVIDERS[provider]?.isLLM) {
    throw new Error('Cần chọn nguồn AI (BYOK hoặc Ollama) trong Cài đặt để giải thích theo ngữ cảnh.');
  }
  const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
  const model = resolveModel(prefs, provider, opts.model || (provider === effective.provider ? effective.model : ''));
  const ollamaUrl = (opts.ollamaUrl || effective.ollamaUrl).replace(/\/+$/, '');
  const systemPrompt =
    'Bạn là từ điển văn học song ngữ chính xác. Giải thích ngắn gọn từ/cụm từ sang tiếng Việt ' +
    '(gồm âm Hán-Việt nếu là chữ Hán/Nhật, nghĩa chính, sắc thái trong ngữ cảnh nếu có). Trình bày 2–4 dòng súc tích, không markdown.';
  const ctx = normalizeText(contextText).slice(0, 260);
  const userPrompt = ctx && ctx !== cleanTerm
    ? `Từ: "${cleanTerm}"\nNgữ cảnh: "${ctx}"`
    : `Từ: "${cleanTerm}"`;
  const res = await invokeLLM({ provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt, signal: opts.signal, temperature: 0.3 });
  return { text: res.text, provider, model: res.model };
}

/** Quick connectivity check for Settings UI (skips cache). */
export async function testProvider(opts = {}) {
  const sampleSrc = 'A quiet library welcomes every reader.';
  const targetLang = opts.targetLang || getTranslatePrefs().targetLang || 'vi';
  const sourceLang = targetLang === 'en' ? 'vi' : 'en';
  const text = targetLang === 'en' ? 'Một thư viện yên tĩnh luôn chào đón mọi độc giả.' : sampleSrc;
  const started = performance.now();
  try {
    const out = await translateText(text, {
      ...opts,
      sourceLang,
      targetLang,
      skipCache: true,
      bookId: '_selftest',
      retryDelays: []
    });
    return {
      ok: true,
      provider: out.provider,
      model: out.model,
      sample: out.dst,
      fallbackUsed: out.fallbackUsed,
      latencyMs: Math.round(performance.now() - started)
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      latencyMs: Math.round(performance.now() - started)
    };
  }
}

export async function getTranslationCacheCount() {
  try { return await countTranslations(); } catch (_) { return 0; }
}

export async function clearTranslationCache() {
  await clearAllTranslations();
}
