/* Tiểu Thư Viện — Multi-provider Translation Engine & IndexedDB Cache (Step 3A)
 *
 * Local-First & Zero-PII (Luật 91/2025/QH15):
 *  - API keys (BYOK) are stored strictly in localStorage['ttv.apiKeys'] (never in ttv.prefs, never hardcoded).
 *  - Calls go directly from browser to the user-selected endpoint (stateless).
 *  - Cached translations live in IndexedDB `translations` store (`ttv-db v1`).
 *  - Supports Free (Google GTX + MyMemory fallback), OpenRouter, Gemini, DeepSeek, OpenAI, and Ollama.
 */

import {
  getTranslation,
  getTranslationsByKeys,
  putTranslation,
  putTranslationsBatch,
  countTranslations,
  clearAllTranslations
} from './db.js';
import {
  getEffectiveGlossaryForBook,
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
    defaultModel: 'google/gemini-2.0-flash-lite-001',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions'
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini (BYOK)',
    needsKey: true,
    isLLM: true,
    defaultModel: 'gemini-2.5-flash',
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

const DEFAULT_TR_PREFS = {
  provider: 'free',
  sourceLang: 'auto',
  targetLang: 'vi',
  ollamaUrl: 'http://127.0.0.1:11434',
  models: {
    openrouter: PROVIDERS.openrouter.defaultModel,
    gemini: PROVIDERS.gemini.defaultModel,
    deepseek: PROVIDERS.deepseek.defaultModel,
    openai: PROVIDERS.openai.defaultModel,
    ollama: PROVIDERS.ollama.defaultModel
  }
};

/** Safe read of non-secret translation preferences. */
export function getTranslatePrefs() {
  let saved = {};
  let legacy = {};
  try { saved = JSON.parse(localStorage.getItem(TR_PREFS_KEY) || '{}'); } catch (_) {}
  try { legacy = JSON.parse(localStorage.getItem(LEGACY_PREF_KEY) || '{}'); } catch (_) {}
  const provider = PROVIDERS[saved.provider]
    ? saved.provider
    : (PROVIDERS[legacy.provider] ? legacy.provider : DEFAULT_TR_PREFS.provider);
  return {
    provider,
    sourceLang: saved.sourceLang || DEFAULT_TR_PREFS.sourceLang,
    targetLang: saved.targetLang || DEFAULT_TR_PREFS.targetLang,
    ollamaUrl: (saved.ollamaUrl || DEFAULT_TR_PREFS.ollamaUrl).replace(/\/+$/, ''),
    models: {
      ...DEFAULT_TR_PREFS.models,
      ...(saved.models || {})
    }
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
    models: { ...cur.models, ...(patch.models || {}) }
  };
  try { localStorage.setItem(TR_PREFS_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

/** Isolated API key store (`ttv.apiKeys`) — never exported by default backup. */
export function getApiKeys() {
  try {
    const raw = JSON.parse(localStorage.getItem(API_KEYS_STORAGE) || '{}');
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
  try { localStorage.setItem(API_KEYS_STORAGE, JSON.stringify(keys)); } catch (_) {}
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

function sleep(ms, signal) {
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

/* ---- Free adapters: Google GTX -> MyMemory fallback ---- */

async function callGoogleGTX(text, sourceLang, targetLang, signal) {
  const sl = sourceLang && sourceLang !== 'auto' ? sourceLang : 'auto';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Google GTX HTTP ${res.status}`);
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
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  const translated = data?.responseData?.translatedText;
  if (typeof translated !== 'string' || !translated.trim()) {
    throw new Error(data?.responseDetails || 'MyMemory không trả về bản dịch');
  }
  if (data?.responseStatus && Number(data.responseStatus) >= 400) {
    throw new Error(translated);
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
  const lines = glossaryPairs.map((p) =>
    p.note ? `- "${p.src}" → "${p.dst}" (${p.note})` : `- "${p.src}" → "${p.dst}"`
  );
  return `\nQuy ước tên riêng & thuật ngữ bắt buộc giữ đúng:\n${lines.join('\n')}`;
}

function buildSystemPrompt(sourceLang, targetLang, isBatch, glossaryPairs = []) {
  const srcDesc = sourceLang && sourceLang !== 'auto' ? (LANG_LABELS[sourceLang] || sourceLang) : 'ngôn ngữ gốc';
  const dstDesc = LANG_LABELS[targetLang] || targetLang;
  const glBlock = formatGlossaryBlock(glossaryPairs);
  if (isBatch) {
    return (
      `Bạn là dịch giả văn học chuyên nghiệp. Hãy dịch chính xác, mượt mà và giữ đúng giọng văn từ ${srcDesc} sang ${dstDesc}. ` +
      'Đầu vào là một mảng JSON các đoạn văn bản. CHỈ trả về duy nhất một mảng JSON gồm đúng số lượng phần tử tương ứng, không thêm giải thích hay markdown.' +
      glBlock
    );
  }
  return (
    `Bạn là dịch giả văn học chuyên nghiệp. Hãy dịch chính xác, tự nhiên và giữ đúng giọng văn từ ${srcDesc} sang ${dstDesc}. ` +
    'CHỈ trả về bản dịch, không thêm mở đầu, chú thích hay dấu ngoặc kép thừa.' +
    glBlock
  );
}

function parseJsonArrayOutput(raw, expectedLen) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  // Strip optional ```json ... ``` fences
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) cleaned = fence[1].trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  try {
    const arr = JSON.parse(cleaned.slice(start, end + 1));
    if (Array.isArray(arr) && arr.length === expectedLen && arr.every((x) => typeof x === 'string')) {
      return arr.map((s) => s.trim());
    }
  } catch (_) {}
  return null;
}

async function callOpenAICompat({ url, apiKey, model, systemPrompt, userPrompt, signal, extraHeaders = {} }) {
  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || errJson?.message || '';
    } catch (_) {}
    throw new Error(`HTTP ${res.status}${detail ? ': ' + detail : ''}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Nhà cung cấp trả về nội dung rỗng');
  }
  return content.trim();
}

async function callGemini({ apiKey, model, systemPrompt, userPrompt, signal }) {
  const url = `${PROVIDERS.gemini.endpoint}/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.2 }
    })
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || '';
    } catch (_) {}
    throw new Error(`Gemini HTTP ${res.status}${detail ? ': ' + detail : ''}`);
  }
  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';
  if (!text) throw new Error('Gemini trả về nội dung rỗng');
  return text;
}

async function callOllama({ ollamaUrl, model, systemPrompt, userPrompt, signal }) {
  const url = `${ollamaUrl.replace(/\/+$/, '')}/api/chat`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        options: { temperature: 0.2 },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error('Không kết nối được Ollama. Kiểm tra Ollama đang chạy và biến môi trường OLLAMA_ORIGINS.');
  }
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('Ollama trả về nội dung rỗng');
  return text.trim();
}

async function invokeLLM({ provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt, signal }) {
  if (provider === 'gemini') {
    return callGemini({ apiKey, model, systemPrompt, userPrompt, signal });
  }
  if (provider === 'ollama') {
    return callOllama({ ollamaUrl, model, systemPrompt, userPrompt, signal });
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
    extraHeaders
  });
}

/* ---- Public translation API ---- */

/**
 * Translate a single paragraph/sentence with IndexedDB caching.
 * Returns { dst, fromCache, provider, model, fallbackUsed, cacheKey }.
 */
export async function translateText(rawText, opts = {}) {
  const text = normalizeText(rawText);
  if (!text) return { dst: '', fromCache: true, provider: 'free', model: '', fallbackUsed: false, cacheKey: '' };

  const prefs = getTranslatePrefs();
  const provider = PROVIDERS[opts.provider] ? opts.provider : prefs.provider;
  const sourceLang = opts.sourceLang || prefs.sourceLang;
  const targetLang = opts.targetLang || prefs.targetLang;
  const model = resolveModel(prefs, provider, opts.model);
  const bookId = opts.bookId || '_global';
  const ollamaUrl = (opts.ollamaUrl || prefs.ollamaUrl).replace(/\/+$/, '');
  const skipCache = Boolean(opts.skipCache);
  const signal = opts.signal;

  const isLLM = Boolean(PROVIDERS[provider]?.isLLM);
  let matchedGlossary = [];
  let glossaryHash = '';
  if (isLLM && !opts.skipGlossary) {
    const activeGlossary = Array.isArray(opts.glossaryItems)
      ? opts.glossaryItems
      : await getEffectiveGlossaryForBook(bookId === '_global' ? null : bookId);
    matchedGlossary = matchGlossaryForText(text, activeGlossary);
    glossaryHash = glossaryFingerprint(matchedGlossary);
  }

  const cacheKey = makeCacheKey({ bookId, text, provider, sourceLang, targetLang, model, glossaryHash });
  if (!skipCache) {
    try {
      const hit = await getTranslation(cacheKey);
      if (hit && typeof hit.dst === 'string' && hit.dst) {
        return {
          dst: hit.dst,
          fromCache: true,
          provider: hit.provider || provider,
          model: hit.model || model,
          fallbackUsed: Boolean(hit.fallbackUsed),
          cacheKey
        };
      }
    } catch (_) {}
  }

  let dst = '';
  let fallbackUsed = false;
  if (provider === 'free') {
    const out = await translateFreeSingle(text, sourceLang, targetLang, signal);
    dst = out.dst;
    fallbackUsed = out.fallbackUsed;
  } else {
    const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
    const systemPrompt = buildSystemPrompt(sourceLang, targetLang, false, matchedGlossary);
    dst = await invokeLLM({ provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt: text, signal });
  }

  if (!skipCache && dst) {
    putTranslation({
      key: cacheKey,
      bookId,
      provider,
      model,
      sourceLang,
      targetLang,
      srcHash: hashText(text),
      dst,
      fallbackUsed,
      createdAt: Date.now()
    }).catch(() => {});
  }

  return { dst, fromCache: false, provider, model, fallbackUsed, cacheKey };
}

/**
 * Translate a list of items `[{ id, text }]` with single-tx cache lookup,
 * light batching/concurrency (RAM 8 GB safe), and incremental callbacks.
 */
export async function translateBatch(items = [], opts = {}) {
  const results = new Map();
  if (!items.length) return results;

  const prefs = getTranslatePrefs();
  const provider = PROVIDERS[opts.provider] ? opts.provider : prefs.provider;
  const sourceLang = opts.sourceLang || prefs.sourceLang;
  const targetLang = opts.targetLang || prefs.targetLang;
  const model = resolveModel(prefs, provider, opts.model);
  const bookId = opts.bookId || '_global';
  const ollamaUrl = (opts.ollamaUrl || prefs.ollamaUrl).replace(/\/+$/, '');
  const signal = opts.signal;
  const onItemDone = opts.onItemDone;
  const onProgress = opts.onProgress;

  const isLLM = Boolean(PROVIDERS[provider]?.isLLM);
  const activeGlossary = isLLM && !opts.skipGlossary
    ? (Array.isArray(opts.glossaryItems)
      ? opts.glossaryItems
      : await getEffectiveGlossaryForBook(bookId === '_global' ? null : bookId))
    : [];

  const prepared = items
    .map((it) => ({ ...it, clean: normalizeText(it.text) }))
    .filter((it) => it.clean.length > 0)
    .map((it) => {
      const matched = isLLM ? matchGlossaryForText(it.clean, activeGlossary) : [];
      const glossaryHash = glossaryFingerprint(matched);
      return {
        ...it,
        matchedGlossary: matched,
        cacheKey: makeCacheKey({ bookId, text: it.clean, provider, sourceLang, targetLang, model, glossaryHash })
      };
    });

  // 1) Batch-read IndexedDB cache in a single transaction
  const cachedMap = await getTranslationsByKeys(prepared.map((p) => p.cacheKey)).catch(() => new Map());
  const pending = [];
  let doneCount = 0;

  for (const p of prepared) {
    const hit = cachedMap.get(p.cacheKey);
    if (hit && typeof hit.dst === 'string' && hit.dst) {
      results.set(p.id, { dst: hit.dst, fromCache: true, fallbackUsed: Boolean(hit.fallbackUsed) });
      doneCount++;
      onItemDone?.(p, hit.dst, true);
    } else {
      pending.push(p);
    }
  }
  onProgress?.(doneCount, prepared.length, cachedMap.size);
  if (!pending.length) return results;

  // 2) Execute uncached items cleanly with AbortSignal support
  const persistRecs = [];
  const recordResult = (item, dst, fallbackUsed = false) => {
    results.set(item.id, { dst, fromCache: false, fallbackUsed });
    const rec = {
      key: item.cacheKey,
      bookId,
      provider,
      model,
      sourceLang,
      targetLang,
      srcHash: hashText(item.clean),
      dst,
      fallbackUsed,
      createdAt: Date.now()
    };
    persistRecs.push(rec);
    doneCount++;
    onItemDone?.(item, dst, false);
    onProgress?.(doneCount, prepared.length, cachedMap.size);
  };

  if (provider === 'free') {
    // Low concurrency (2) + gentle pacing keeps Google GTX / MyMemory happy
    const concurrency = 2;
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
        const idx = cursor++;
        const item = pending[idx];
        const out = await translateFreeSingle(item.clean, sourceLang, targetLang, signal);
        recordResult(item, out.dst, out.fallbackUsed);
        if (cursor < pending.length) await sleep(80, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  } else {
    const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
    // Group up to 4 short paragraphs (~1800 chars) per LLM request
    const chunks = [];
    let cur = [];
    let curLen = 0;
    for (const p of pending) {
      if (cur.length >= 4 || (cur.length > 0 && curLen + p.clean.length > 1800)) {
        chunks.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(p);
      curLen += p.clean.length;
    }
    if (cur.length) chunks.push(cur);

    for (const chunk of chunks) {
      if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
      if (chunk.length === 1) {
        const systemPrompt = buildSystemPrompt(sourceLang, targetLang, false, chunk[0].matchedGlossary);
        const dst = await invokeLLM({
          provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt: chunk[0].clean, signal
        });
        recordResult(chunk[0], dst, false);
      } else {
        const chunkGlossary = matchGlossaryForText(chunk.map((c) => c.clean).join('\n'), activeGlossary);
        const systemPrompt = buildSystemPrompt(sourceLang, targetLang, true, chunkGlossary);
        const userPrompt = JSON.stringify(chunk.map((c) => c.clean));
        const raw = await invokeLLM({
          provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt, signal
        });
        const parsed = parseJsonArrayOutput(raw, chunk.length);
        if (parsed) {
          chunk.forEach((item, i) => recordResult(item, parsed[i], false));
        } else {
          // Graceful fallback: translate each item singly if model didn't obey strict JSON array
          for (const item of chunk) {
            if (signal?.aborted) throw new DOMException('Đã hủy dịch', 'AbortError');
            const singleSys = buildSystemPrompt(sourceLang, targetLang, false, item.matchedGlossary);
            const dst = await invokeLLM({
              provider, apiKey, model, ollamaUrl, systemPrompt: singleSys, userPrompt: item.clean, signal
            });
            recordResult(item, dst, false);
          }
        }
      }
    }
  }

  if (persistRecs.length) {
    await putTranslationsBatch(persistRecs).catch(() => {});
  }
  return results;
}

/** Optional BYOK/Ollama contextual explanation for dictionary card (explicit user click only). */
export async function explainTermWithAI(term, contextText = '', opts = {}) {
  const cleanTerm = normalizeText(term).slice(0, 80);
  if (!cleanTerm) throw new Error('Thiếu từ cần giải thích');
  const prefs = getTranslatePrefs();
  const provider = PROVIDERS[opts.provider] ? opts.provider : prefs.provider;
  if (!PROVIDERS[provider]?.isLLM) {
    throw new Error('Cần chọn nguồn AI (BYOK hoặc Ollama) trong Cài đặt để giải thích theo ngữ cảnh.');
  }
  const apiKey = requireKeyIfNeeded(provider, opts.apiKey);
  const model = resolveModel(prefs, provider, opts.model);
  const ollamaUrl = (opts.ollamaUrl || prefs.ollamaUrl).replace(/\/+$/, '');
  const systemPrompt =
    'Bạn là từ điển văn học song ngữ chính xác. Giải thích ngắn gọn từ/cụm từ sang tiếng Việt ' +
    '(gồm âm Hán-Việt nếu là chữ Hán/Nhật, nghĩa chính, sắc thái trong ngữ cảnh nếu có). Trình bày 2–4 dòng súc tích, không markdown.';
  const ctx = normalizeText(contextText).slice(0, 260);
  const userPrompt = ctx && ctx !== cleanTerm
    ? `Từ: "${cleanTerm}"\nNgữ cảnh: "${ctx}"`
    : `Từ: "${cleanTerm}"`;
  const text = await invokeLLM({ provider, apiKey, model, ollamaUrl, systemPrompt, userPrompt, signal: opts.signal });
  return { text, provider, model };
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
      bookId: '_selftest'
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
