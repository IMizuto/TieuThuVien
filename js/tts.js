/* Tiểu Thư Viện — Hybrid TTS Engine (Step 4B)
 * Prefers server.py edge-tts (Neural MP3 + exact WordBoundary timestamps for #476 karaoke).
 * Gracefully falls back to browser Web Speech API when server.py is offline or fails.
 * Supports: TXT/MD/HTML, foliate-js chapter iframes, and PDF extracted page text.
 * Read modes: 'src' (bản gốc) | 'dst' (bản dịch .ttv-bi-dst) | 'both' (song ngữ xen kẽ).
 * Memory-safe for 8 GB RAM: lookahead 3 paragraphs with inFlight deduplication, max 8 blob URLs in RAM, 2 pooled <audio> elements.
 */

import { detectSourceLang, hashText, getApiKey } from './translate.js';
import { getTranslationsByChapter, isTransientTranslationText } from './db.js';
import {
  TTS_PROVIDERS,
  TTS_PROVIDER_LABELS,
  TTS_PROVIDER_BADGES,
  GOOGLE_TTS_VOICES,
  GEMINI_TTS_VOICES,
  OPENAI_TTS_VOICES,
  loadCustomTtsConfig,
  buildGeminiTtsStylePrompt,
  maskTtsErrorMessage,
  synthesizeGoogleTts,
  synthesizeGeminiTts,
  synthesizeOpenAiTts
} from './tts-providers.js';
import {
  isAndroidApp,
  getAndroidTtsVoices,
  getAndroidTtsEngines,
  setAndroidTtsEngine,
  hasAndroidEdgeTts,
  androidEdgeTtsSynthesize,
  androidTtsSpeak,
  androidTtsStop,
  openAndroidTtsSettings,
  onAndroidTtsEvent,
  updateAndroidTtsMediaSession,
  onAndroidTtsMediaAction
} from './android-bridge.js';

const TTS_PREFS_KEY = 'ttv.ttsPrefs';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, blockquote, li';
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const DEFAULT_PREFS = {
  provider: 'edge',
  voice: 'auto',
  dstVoice: 'auto',
  stylePreset: 'natural',
  pitch: 0,
  speed: 1,
  readMode: 'src',
  contextTone: true,
  androidSource: 'edge',
  autoNextChapter: true
};
export const READ_MODES = ['src', 'dst', 'both'];

export function makeTtsChunkKey(text, voice, rate, pitch = '+0Hz') {
  return `${voice}|${rate}|${pitch}|${text.length}|${hashText(text)}`;
}

export function buildTtsMediaSignature({ active = false, playing = false, title = '', subtitle = '' } = {}) {
  return `${active ? 1 : 0}|${playing ? 1 : 0}|${String(title || '').trim()}|${String(subtitle || '').trim()}`;
}
export const READ_MODE_LABELS = {
  src: 'Chỉ gốc',
  dst: 'Chỉ dịch',
  both: 'Song ngữ'
};

export const TTS_STYLE_PRESETS = [
  { id: 'natural', label: 'Tự nhiên', speed: 1, pitch: 0 },
  { id: 'story', label: 'Kể chuyện ấm', speed: 0.92, pitch: -4 },
  { id: 'xianxia', label: 'Tiên hiệp · Huyền huyễn', speed: 0.96, pitch: -6 },
  { id: 'romance', label: 'Ngôn tình · Đời thường', speed: 0.95, pitch: 2 },
  { id: 'lightnovel', label: 'Light Novel · Hài hước', speed: 1.08, pitch: 4 },
  { id: 'mystery', label: 'Trinh thám · Kinh dị', speed: 0.88, pitch: -8 },
  { id: 'night', label: 'Đêm khuya', speed: 0.85, pitch: -6 },
  { id: 'study', label: 'Đọc nhanh · Tài liệu', speed: 1.25, pitch: 2 }
];
export const PITCH_VALUES = [-8, -4, 0, 4, 8];

const DEFAULT_VOICES = {
  vi: 'vi-VN-HoaiMyNeural',
  en: 'en-US-AriaNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural'
};

const FALLBACK_VOICES = [
  { id: 'vi-VN-HoaiMyNeural', lang: 'vi', label: 'Hoài My (Nữ · Việt · Thân thiện)', supportsPitch: false },
  { id: 'vi-VN-NamMinhNeural', lang: 'vi', label: 'Nam Minh (Nam · Việt · Trầm ấm)', supportsPitch: false },
  { id: 'en-US-AvaMultilingualNeural', lang: 'multi', label: 'Ava Đa ngữ (Nữ · Biểu cảm · Đọc Việt)', multilingual: true, supportsPitch: true },
  { id: 'en-US-EmmaMultilingualNeural', lang: 'multi', label: 'Emma Đa ngữ (Nữ · Trong sáng · Đọc Việt)', multilingual: true, supportsPitch: true },
  { id: 'en-US-AndrewMultilingualNeural', lang: 'multi', label: 'Andrew Đa ngữ (Nam · Kể chuyện · Đọc Việt)', multilingual: true, supportsPitch: true },
  { id: 'en-US-BrianMultilingualNeural', lang: 'multi', label: 'Brian Đa ngữ (Nam · Gần gũi · Đọc Việt)', multilingual: true, supportsPitch: true },
  { id: 'ko-KR-HyunsuMultilingualNeural', lang: 'multi', label: 'Hyunsu Đa ngữ (Nam · Tự nhiên · Đọc Việt)', multilingual: true, supportsPitch: true },
  { id: 'en-US-AriaNeural', lang: 'en', label: 'Aria (Nữ · Anh-Mỹ · Tự tin)', supportsPitch: true },
  { id: 'en-US-JennyNeural', lang: 'en', label: 'Jenny (Nữ · Anh-Mỹ · Dịu dàng)', supportsPitch: true },
  { id: 'en-US-GuyNeural', lang: 'en', label: 'Guy (Nam · Anh-Mỹ · Nhiệt huyết)', supportsPitch: true },
  { id: 'en-US-ChristopherNeural', lang: 'en', label: 'Christopher (Nam · Anh-Mỹ · Trầm ổn)', supportsPitch: true },
  { id: 'en-GB-HollieNeural', lang: 'en', label: 'Hollie (Nữ · Anh-Anh)', supportsPitch: true },
  { id: 'en-GB-OliverNeural', lang: 'en', label: 'Oliver (Nam · Anh-Anh)', supportsPitch: true },
  { id: 'zh-CN-XiaoxiaoNeural', lang: 'zh', label: 'Xiaoxiao (Nữ · Trung · Ấm áp)', supportsPitch: true },
  { id: 'zh-CN-XiaoyiNeural', lang: 'zh', label: 'Xiaoyi (Nữ · Trung · Tươi sáng)', supportsPitch: true },
  { id: 'zh-CN-YunxiNeural', lang: 'zh', label: 'Yunxi (Nam · Trung · Truyền cảm)', supportsPitch: true },
  { id: 'zh-CN-YunjianNeural', lang: 'zh', label: 'Yunjian (Nam · Trung · Kể chuyện)', supportsPitch: true },
  { id: 'zh-CN-YunyangNeural', lang: 'zh', label: 'Yunyang (Nam · Trung · Chuẩn mực)', supportsPitch: true },
  { id: 'ja-JP-NanamiNeural', lang: 'ja', label: 'Nanami (Nữ · Nhật · Thân thiện)', supportsPitch: true },
  { id: 'ja-JP-KeitaNeural', lang: 'ja', label: 'Keita (Nam · Nhật · Tích cực)', supportsPitch: true },
  { id: 'ko-KR-SunHiNeural', lang: 'ko', label: 'SunHi (Nữ · Hàn · Thân thiện)', supportsPitch: true },
  { id: 'ko-KR-InJoonNeural', lang: 'ko', label: 'InJoon (Nam · Hàn · Ấm áp)', supportsPitch: true }
];

const isReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function getStylePreset(id) {
  return TTS_STYLE_PRESETS.find((p) => p.id === id) || TTS_STYLE_PRESETS[0];
}

export function pitchToEdgeHz(pitch) {
  const n = Math.max(-30, Math.min(30, Math.round(Number(pitch) || 0)));
  return `${n >= 0 ? '+' : ''}${n}Hz`;
}

export function pitchHzToAndroidMultiplier(pitch) {
  const hz = Math.max(-30, Math.min(30, Number(pitch) || 0));
  return Math.max(0.6, Math.min(1.6, Number((1 + hz * 0.015).toFixed(3))));
}

const HEADING_TONE_RE = /^(chương|hồi|quyển|tập|phần|chapter|part|prologue|epilogue|第[\d一二三四五六七八九十百千]+[章节回])\b/i;
const DIALOGUE_START_RE = /^["“「『«]|^(?:—|--|-)\s+\S/;
const DIALOGUE_QUOTE_RE = /["“「『«][^"”」』»]{2,}["”」』»]/;

export function analyzeContextTone(text = '') {
  const t = String(text || '').trim();
  if (!t) return { kind: 'narration', speedDelta: 0, pitchDelta: 0, pauseMs: 120 };
  if (t.length <= 90 && HEADING_TONE_RE.test(t)) {
    return { kind: 'heading', speedDelta: -0.06, pitchDelta: -2, pauseMs: 420 };
  }
  const hasDialogue = DIALOGUE_START_RE.test(t) || DIALOGUE_QUOTE_RE.test(t);
  const hasExclaim = /[!！]/.test(t);
  const endsQuestion = /[?？]["”」』»)]*$/.test(t);
  const hasEllipsis = /(?:…|\.\.\.)/.test(t);
  if (hasDialogue) {
    if (hasExclaim) return { kind: 'dialogue-intense', speedDelta: 0.08, pitchDelta: 4, pauseMs: 180 };
    if (endsQuestion) return { kind: 'dialogue-question', speedDelta: 0.02, pitchDelta: 3, pauseMs: 220 };
    if (hasEllipsis) return { kind: 'dialogue-soft', speedDelta: -0.07, pitchDelta: -2, pauseMs: 280 };
    return { kind: 'dialogue', speedDelta: 0.03, pitchDelta: 2, pauseMs: 200 };
  }
  if (hasExclaim) return { kind: 'exclaim', speedDelta: 0.07, pitchDelta: 3, pauseMs: 180 };
  if (endsQuestion) return { kind: 'question', speedDelta: 0, pitchDelta: 2, pauseMs: 220 };
  if (/(?:…|\.\.\.)["”」』»)]*$/.test(t) || /^\([^()]+\)$|^（[^（）]+）$/.test(t)) {
    return { kind: 'pensive', speedDelta: -0.08, pitchDelta: -4, pauseMs: 360 };
  }
  return { kind: 'narration', speedDelta: 0, pitchDelta: 0, pauseMs: 120 };
}

export function getEffectiveProsody(prefs = {}, text = '') {
  const preset = getStylePreset(prefs.stylePreset);
  const baseSpeed = Number.isFinite(Number(prefs.speed)) && Number(prefs.speed) > 0
    ? Number(prefs.speed)
    : preset.speed;
  const rawPitch = prefs.pitch !== undefined && prefs.pitch !== null
    ? Number(prefs.pitch)
    : preset.pitch;
  const basePitch = Number.isFinite(rawPitch) ? Math.max(-30, Math.min(30, Math.round(rawPitch))) : 0;
  const tone = (prefs?.contextTone && text)
    ? analyzeContextTone(text)
    : { kind: 'narration', speedDelta: 0, pitchDelta: 0, pauseMs: 0 };
  const speed = Math.max(0.65, Math.min(2.2, Number((baseSpeed + tone.speedDelta).toFixed(2))));
  const pitch = Math.max(-30, Math.min(30, Math.round(basePitch + tone.pitchDelta)));
  return {
    speed,
    pitch,
    rateStr: speedToEdgeRate(speed),
    pitchStr: pitchToEdgeHz(pitch),
    preset,
    tone
  };
}

export function normalizeTtsSpeed(rawSpeed, fallbackSpeed = 1) {
  const n = Number(rawSpeed);
  if (Number.isFinite(n) && n >= 0.65 && n <= 2.2) {
    return Number(n.toFixed(2));
  }
  const fb = Number(fallbackSpeed);
  return Number.isFinite(fb) && fb >= 0.65 && fb <= 2.2 ? Number(fb.toFixed(2)) : 1;
}

export function loadTtsPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(TTS_PREFS_KEY) || '{}'); } catch (_) {}
  const preset = getStylePreset(saved.stylePreset || DEFAULT_PREFS.stylePreset);
  const rawPitch = saved.pitch !== undefined ? Number(saved.pitch) : preset.pitch;
  const androidSource = saved.androidSource === 'native' ? 'native' : 'edge';
  const provider = TTS_PROVIDERS.includes(saved.provider)
    ? saved.provider
    : (androidSource === 'native' ? 'device' : DEFAULT_PREFS.provider);
  return {
    provider,
    voice: saved.voice || DEFAULT_PREFS.voice,
    dstVoice: saved.dstVoice || DEFAULT_PREFS.dstVoice,
    stylePreset: preset.id,
    pitch: Number.isFinite(rawPitch) ? Math.max(-30, Math.min(30, Math.round(rawPitch))) : 0,
    speed: saved.speed !== undefined ? normalizeTtsSpeed(saved.speed, preset.speed) : preset.speed,
    readMode: READ_MODES.includes(saved.readMode) ? saved.readMode : DEFAULT_PREFS.readMode,
    contextTone: saved.contextTone !== false,
    androidSource,
    autoNextChapter: saved.autoNextChapter !== false
  };
}

export function saveTtsPrefs(patch) {
  const cur = loadTtsPrefs();
  const next = { ...cur, ...patch };
  try { localStorage.setItem(TTS_PREFS_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

function speedToEdgeRate(speed) {
  const pct = Math.round((Number(speed) - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${Math.max(-50, Math.min(100, pct))}%`;
}

function base64ToBlobUrl(b64, mime = 'audio/mpeg') {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  return URL.createObjectURL(blob);
}

const HAS_WORD_RE = /[^\s\p{P}\p{S}]/u;

function splitLongChunk(text, maxLen = 1500) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || !HAS_WORD_RE.test(clean)) return [];
  if (clean.length <= maxLen) return [clean];
  const sents = clean.match(/[^.!?。！？]+[.!?。！？]+|[^.!?。！？]+$/g) || [clean];
  const out = [];
  let buf = '';
  for (const s of sents) {
    const t = s.trim();
    if (!t || !HAS_WORD_RE.test(t)) continue;
    if (buf && buf.length + t.length + 1 > maxLen) {
      out.push(buf);
      buf = t;
    } else {
      buf = buf ? `${buf} ${t}` : t;
    }
  }
  if (buf && HAS_WORD_RE.test(buf)) out.push(buf);
  return out;
}

/** Approximate word timings proportionally when edge-tts falls back to SentenceBoundary. */
function interpolateWordTimings(words, durationMs) {
  if (!words.length || !(durationMs > 0)) return;
  const weights = words.map((w) => Math.max(1, String(w.text || '').length));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let offset = 0;
  words.forEach((w, i) => {
    const dur = (weights[i] / totalW) * durationMs;
    w.offsetMs = offset;
    w.durationMs = Math.max(50, dur);
    offset += dur;
  });
}

/** Sync duration metadata & approximate word timings even if `loadedmetadata` fired during preload. */
export function syncAudioElementMetadata(audioEl, words = []) {
  const durMs = (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration * 1000
    : 0;
  if (durMs > 0 && Array.isArray(words) && words.length && words[0].offsetMs === undefined) {
    interpolateWordTimings(words, durMs);
  }
  return durMs;
}

function splitPdfChunks(text) {
  return splitLongChunk(text, 280);
}

function voiceLangPrefix(voiceId) {
  const m = String(voiceId || '').match(/^([a-z]{2})-[A-Z]{2}/);
  return m ? m[1] : '';
}

function resolveVoiceForText(text, prefVoice) {
  if (prefVoice && prefVoice !== 'auto') return prefVoice;
  const lang = detectSourceLang(text);
  return DEFAULT_VOICES[lang] || DEFAULT_VOICES.en;
}

/**
 * Smart per-item voice router for `src` / `dst` / `both` modes:
 * - Never reads a Vietnamese translation (`isDst: true`) with a Japanese/English/Chinese voice.
 * - Honors explicit `dstVoice`, or explicit `voice` when its language matches the translated item.
 */
export function resolveVoiceForItem(item, prefs = {}) {
  const provider = prefs?.provider || 'edge';
  const prefVoice = prefs?.voice || 'auto';
  const prefDstVoice = prefs?.dstVoice || 'auto';
  if (provider === 'google') {
    if (item?.isDst) return prefDstVoice !== 'auto' ? prefDstVoice : (GOOGLE_TTS_VOICES.some((v) => v.id === prefVoice) ? prefVoice : 'auto');
    return GOOGLE_TTS_VOICES.some((v) => v.id === prefVoice) ? prefVoice : 'auto';
  }
  if (provider === 'gemini') {
    const pick = item?.isDst ? (prefDstVoice !== 'auto' ? prefDstVoice : prefVoice) : prefVoice;
    return GEMINI_TTS_VOICES.some((v) => v.id === pick) ? pick : 'Kore';
  }
  if (provider === 'openai') {
    const pick = item?.isDst ? (prefDstVoice !== 'auto' ? prefDstVoice : prefVoice) : prefVoice;
    return (pick && pick !== 'auto') ? pick : 'alloy';
  }
  const text = String(item?.text || '');
  if (item?.isDst) {
    if (prefDstVoice && prefDstVoice !== 'auto') return prefDstVoice;
    const dstLang = detectSourceLang(text) || 'vi';
    const expectedLang = (dstLang === 'en' && !/[a-zA-Z]{3,}/.test(text)) ? 'vi' : dstLang;
    const targetLang = item?.targetLang || expectedLang;
    const pickedLang = prefVoice !== 'auto' ? voiceLangPrefix(prefVoice) : '';
    if (pickedLang && pickedLang === targetLang) return prefVoice;
    return DEFAULT_VOICES[targetLang] || DEFAULT_VOICES.vi;
  }
  return resolveVoiceForText(text, prefVoice);
}

export function pickWebSpeechVoice(voices = [], langTag = 'vi-VN') {
  const list = Array.isArray(voices) ? voices : [];
  if (!list.length) return null;
  const want = String(langTag || 'vi-VN').trim().toLowerCase().replace(/_/g, '-');
  const wantBase = want.split('-', 1)[0];

  const rankVoice = (v) => {
    const vLang = String(v?.lang || '').trim().toLowerCase().replace(/_/g, '-');
    const vBase = vLang.split('-', 1)[0];
    if (vLang !== want && vBase !== wantBase) return -1;
    let score = vLang === want ? 100 : 60;
    const name = String(v?.name || '').toLowerCase();
    if (/(natural|neural|hoaimy|namminh|online)/.test(name)) score += 16;
    if (name.includes('google')) score += 12;
    if (v?.localService) score += 6;
    return score;
  };

  let best = null;
  let bestScore = -1;
  for (const v of list) {
    const sc = rankVoice(v);
    if (sc > bestScore) {
      bestScore = sc;
      best = v;
    }
  }
  return best;
}

/** Parse numeric segment index from IndexedDB `translations.key` (`bookId::chapterId::idx`). */
export function parseTranslationSegmentIndex(rec, fallbackIdx = 0) {
  const rawKey = String(rec?.key || '');
  const parts = rawKey.split('::');
  if (parts.length >= 3) {
    const tail = parts[parts.length - 1];
    const n = Number(tail);
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  const direct = Number(rec?.id);
  if (rec?.id !== undefined && rec?.id !== null && Number.isSafeInteger(direct) && direct >= 0) {
    return direct;
  }
  return fallbackIdx;
}

function splitPdfParagraphsForTts(text) {
  const cleaned = String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!cleaned) return [];
  const paras = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length > 1) return paras;
  const sents = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [cleaned];
  const groups = [];
  let buf = '';
  for (const s of sents) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (buf && (buf.length + trimmed.length) > 340) {
      groups.push(buf);
      buf = trimmed;
    } else {
      buf = buf ? `${buf} ${trimmed}` : trimmed;
    }
  }
  if (buf) groups.push(buf);
  return groups;
}

/**
 * Pure TTS queue builder backed by cached IndexedDB translation records.
 * Used for PDF (`pdf:pN`) and for chapters where `.ttv-bi-dst` DOM nodes are not currently mounted.
 */
export function buildTtsQueueFromCached({
  readMode = 'src',
  sourceItems = [], // [{ text, el }]
  cachedRecords = [],
  chunkMaxLen = 1500,
  targetLang = ''
} = {}) {
  const valid = (Array.isArray(cachedRecords) ? cachedRecords : [])
    .filter((r) => r && typeof r.dst === 'string' && !isTransientTranslationText(r.dst))
    .map((r, i) => ({
      idx: parseTranslationSegmentIndex(r, i),
      src: String(r.src || ''),
      dst: String(r.dst || '').trim(),
      el: null
    }))
    .sort((a, b) => a.idx - b.idx);

  const dstByIdx = new Map();
  for (const rec of valid) dstByIdx.set(rec.idx, rec);

  const out = [];
  if (readMode === 'dst') {
    for (const rec of valid) {
      const el = sourceItems[rec.idx]?.el || null;
      splitLongChunk(rec.dst, chunkMaxLen).forEach((chunk) => {
        out.push({ text: chunk, el, isDst: true, ...(targetLang ? { targetLang } : {}) });
      });
    }
    return out;
  }

  sourceItems.forEach((srcItem, i) => {
    splitLongChunk(srcItem?.text, chunkMaxLen).forEach((chunk) => {
      out.push({ text: chunk, el: srcItem?.el || null, isDst: false });
    });
    if (readMode === 'both') {
      const rec = dstByIdx.get(i);
      if (rec) {
        splitLongChunk(rec.dst, chunkMaxLen).forEach((chunk) => {
          out.push({ text: chunk, el: srcItem?.el || null, isDst: true, ...(targetLang ? { targetLang } : {}) });
        });
      }
    }
  });
  return out;
}

export function mergeShortTtsItems(items = [], { minChars = 60, maxChars = 420 } = {}) {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const text = String(raw?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const isDst = Boolean(raw?.isDst);
    const rawEls = Array.isArray(raw?.els) ? raw.els : (raw?.el ? [raw.el] : []);
    const els = [];
    for (const e of rawEls) {
      if (e && !els.includes(e)) els.push(e);
    }
    const prev = out[out.length - 1];
    if (
      prev &&
      Boolean(prev.isDst) === isDst &&
      analyzeContextTone(prev.text).kind !== 'heading' &&
      analyzeContextTone(text).kind !== 'heading' &&
      (prev.text.length < minChars || text.length < minChars) &&
      (prev.text.length + 1 + text.length <= maxChars)
    ) {
      prev.text = `${prev.text} ${text}`;
      for (const e of els) {
        if (!prev.els.includes(e)) prev.els.push(e);
      }
      prev.el = prev.els[0] || null;
      continue;
    }
    out.push({
      ...raw,
      text,
      isDst,
      els,
      el: els[0] || null
    });
  }
  return out;
}

export function createAudioPrefetchManager({
  fetchFn,
  maxCache = 8,
  lookahead = 3,
  maxConcurrent = 2,
  onRevoke = null,
  onCached = null
} = {}) {
  const cache = new Map(); // key -> entry
  const inFlight = new Map(); // key -> Promise
  let bgQueue = []; // [{ key, params }]
  let bgActive = 0;
  let pinnedKey = '';
  let epoch = 0;

  function evictIfNeeded() {
    while (cache.size > maxCache) {
      let victimKey = null;
      for (const k of cache.keys()) {
        if (k !== pinnedKey) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === null) break;
      const old = cache.get(victimKey);
      cache.delete(victimKey);
      try { onRevoke?.(old, victimKey); } catch (_) {}
    }
  }

  function touchCache(key, entry) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, entry);
    evictIfNeeded();
  }

  function setPinned(key) {
    pinnedKey = key ? String(key) : '';
  }

  function has(key) {
    return cache.has(key);
  }

  function peek(key) {
    return cache.has(key) ? cache.get(key) : null;
  }

  function cachedCount(keys = []) {
    let n = 0;
    for (const k of keys) {
      if (cache.has(k)) n++;
    }
    return n;
  }

  function get(key, params) {
    if (cache.has(key)) {
      const entry = cache.get(key);
      touchCache(key, entry);
      return Promise.resolve(entry);
    }
    if (inFlight.has(key)) {
      return inFlight.get(key);
    }
    const myEpoch = epoch;
    const p = Promise.resolve()
      .then(() => fetchFn(params))
      .then((entry) => {
        if (myEpoch === epoch && entry) {
          touchCache(key, entry);
          try { onCached?.(key, entry); } catch (_) {}
        } else if (myEpoch !== epoch && entry) {
          try { onRevoke?.(entry, key); } catch (_) {}
        }
        return entry;
      })
      .finally(() => {
        if (myEpoch === epoch && inFlight.get(key) === p) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, p);
    return p;
  }

  function drainBg() {
    const myEpoch = epoch;
    while (bgActive < maxConcurrent && bgQueue.length > 0) {
      const task = bgQueue.shift();
      if (!task || cache.has(task.key) || inFlight.has(task.key)) continue;
      bgActive++;
      get(task.key, task.params)
        .catch(() => {})
        .finally(() => {
          if (myEpoch === epoch) {
            bgActive = Math.max(0, bgActive - 1);
            drainBg();
          }
        });
    }
  }

  function warm(tasks = []) {
    const slice = Array.isArray(tasks) ? tasks.slice(0, Math.max(0, lookahead)) : [];
    const nextQueue = [];
    const seen = new Set();
    let scheduled = 0;
    for (const t of slice) {
      if (!t?.key || seen.has(t.key)) continue;
      seen.add(t.key);
      if (cache.has(t.key) || inFlight.has(t.key)) continue;
      nextQueue.push(t);
      scheduled++;
    }
    bgQueue = nextQueue;
    drainBg();
    return scheduled;
  }

  function cancelBackground() {
    bgQueue = [];
  }

  function clear() {
    epoch++;
    bgQueue = [];
    bgActive = 0;
    inFlight.clear();
    pinnedKey = '';
    cache.forEach((v, k) => {
      try { onRevoke?.(v, k); } catch (_) {}
    });
    cache.clear();
  }

  return {
    get,
    warm,
    has,
    peek,
    setPinned,
    cachedCount,
    inFlightCount: () => inFlight.size,
    cacheSize: () => cache.size,
    cancelBackground,
    clear
  };
}

function langCodeFromVoice(voice) {
  const m = String(voice || '').match(/^([a-z]{2}-[A-Z]{2})/);
  return m ? m[1] : 'vi-VN';
}

export function createTtsController({
  getActiveBook,
  getCurrentDocContext,
  getChapterRef,
  getPdfPageText,
  goNextChapter,
  onActiveChange,
  onToast
}) {
  const playerEl = document.getElementById('tts-player');
  const badgeEl = document.getElementById('tts-badge');
  const counterEl = document.getElementById('tts-counter');
  const karaokeBox = document.getElementById('tts-karaoke');
  const lineFill = document.getElementById('tts-line-fill');

  const playBtns = Array.from(document.querySelectorAll('[data-tts-play]'));
  const prevBtns = Array.from(document.querySelectorAll('[data-tts-prev]'));
  const nextBtns = Array.from(document.querySelectorAll('[data-tts-next]'));
  const ringWraps = Array.from(document.querySelectorAll('[data-tts-ring]'));

  const providerSelect = document.getElementById('tts-provider');
  const androidEngineSelect = document.getElementById('tts-android-engine');
  const voiceSelect = document.getElementById('tts-voice');
  const dstVoiceSelect = document.getElementById('tts-dst-voice');
  const androidSettingsBtn = document.getElementById('tts-android-settings');
  const presetSelect = document.getElementById('tts-preset');
  const speedStepEl = document.getElementById('tts-speed-step');
  const speedDecBtn = document.getElementById('tts-speed-dec');
  const speedBtn = document.getElementById('tts-speed');
  const speedIncBtn = document.getElementById('tts-speed-inc');
  const pitchStepEl = document.getElementById('tts-pitch-step');
  const pitchDecBtn = document.getElementById('tts-pitch-dec');
  const pitchBtn = document.getElementById('tts-pitch');
  const pitchIncBtn = document.getElementById('tts-pitch-inc');
  const autoNextSwitch = document.getElementById('tts-auto-next');
  const contextToneBtn = document.getElementById('tts-context-tone');
  const modeBtn = document.getElementById('tts-mode');
  const modeSegEl = document.getElementById('tts-mode-seg');
  const modeThumbEl = document.getElementById('tts-mode-thumb');
  const modeSegBtns = Array.from(document.querySelectorAll('[data-tts-mode]'));
  const btnCollapse = document.getElementById('tts-collapse');
  const btnExpand = document.getElementById('tts-expand');
  const btnClose = document.getElementById('tts-close');
  const miniClose = document.getElementById('tts-mini-close');
  const miniTitle = document.getElementById('tts-mini-title');
  const miniSub = document.getElementById('tts-mini-sub');

  let prefs = loadTtsPrefs();
  let serverHasEdge = null; // null = unchecked, true/false
  let edgeCheckedAt = 0;
  const HEALTH_RETRY_TTL_MS = 30_000;
  let availableVoices = FALLBACK_VOICES;

  let queue = []; // [{ text, el, els, isDst }]
  let idx = 0;
  let playing = false;
  let paused = false;
  let loading = false;
  let engineUsed = 'edge'; // 'edge' | 'android' | 'webspeech'
  let activeParagraphEls = [];
  let activeAndroidUtteranceId = '';
  let androidUttSeq = 0;
  let currentPauseMs = 0;
  let nextItemTimer = null;
  let autoResumeOnChapter = false;
  let autoResumeFallbackTimer = null;
  let autoNextStretchTimer = null;
  let lastModeIdx = Math.max(0, READ_MODES.indexOf(prefs.readMode));
  let thumbRafId = 0;
  let lastMediaSig = '';
  let webMediaSessionBound = false;

  // Pool of 2 <audio> elements for gapless paragraph handoff
  const audioPool = [new Audio(), new Audio()];
  audioPool.forEach((a) => { a.preload = 'auto'; });
  let activeSlot = 0;
  let standbyKey = '';
  const getActiveAudio = () => audioPool[activeSlot];
  const getStandbyAudio = () => audioPool[1 - activeSlot];
  function resetAudioEl(el) {
    if (!el) return;
    el.onloadedmetadata = null;
    el.onended = null;
    try { el.pause(); } catch (_) {}
    el.removeAttribute('src');
    try { el.load(); } catch (_) {}
  }

  let currentWords = []; // [{ text, offsetMs, durationMs, span }]
  let currentDurationMs = 0;
  let rafId = 0;

  async function synthesizeAudioRaw({ text, voice, rate, pitch, speed, toneKind, provider, signal }) {
    const activeProvider = provider || prefs.provider || 'edge';
    if (activeProvider === 'google') {
      return synthesizeGoogleTts({ text, lang: voice, signal });
    }
    if (activeProvider === 'gemini') {
      const cfg = loadCustomTtsConfig();
      const style = buildGeminiTtsStylePrompt(prefs.stylePreset, toneKind);
      return synthesizeGeminiTts({
        text,
        voice,
        model: cfg.geminiModel,
        style,
        apiKey: getApiKey('gemini'),
        signal
      });
    }
    if (activeProvider === 'openai') {
      const cfg = loadCustomTtsConfig();
      const apiKey = cfg.openaiBaseUrl
        ? (getApiKey('custom') || getApiKey('openai'))
        : getApiKey('openai');
      return synthesizeOpenAiTts({
        text,
        voice: cfg.openaiCustomVoice || voice,
        model: cfg.openaiModel,
        speed: Number(speed) || prefs.speed || 1,
        baseUrl: cfg.openaiBaseUrl,
        apiKey,
        signal
      });
    }
    let data;
    if (isAndroidApp() && hasAndroidEdgeTts()) {
      data = await androidEdgeTtsSynthesize({ text, voice, rate, pitch, signal });
    } else {
      const res = await fetch('./api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ text, voice, rate, pitch })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    }
    if (!data?.ok || !data?.audioBase64) throw new Error(data?.error || 'Lỗi audio rỗng');
    const url = base64ToBlobUrl(data.audioBase64, data.mime || 'audio/mpeg');
    return { url, words: Array.isArray(data.words) ? data.words : [] };
  }

  // Lookahead 3 paragraphs, inFlight deduplication, max 8 blob URLs in RAM (8 GB friendly)
  const prefetch = createAudioPrefetchManager({
    fetchFn: synthesizeAudioRaw,
    maxCache: 8,
    lookahead: 3,
    maxConcurrent: 2,
    onRevoke: (entry) => {
      if (entry?.url) {
        try { URL.revokeObjectURL(entry.url); } catch (_) {}
      }
    },
    onCached: () => updateCounterText()
  });

  function isPooledAudioEngine(eng = engineUsed) {
    return eng === 'edge' || eng === 'google' || eng === 'gemini' || eng === 'openai';
  }

  function providerVariantTag(provider = prefs.provider) {
    if (provider === 'gemini') return loadCustomTtsConfig().geminiModel;
    if (provider === 'openai') {
      const cfg = loadCustomTtsConfig();
      return `${cfg.openaiBaseUrl || 'openai'}|${cfg.openaiModel}|${cfg.openaiCustomVoice || ''}`;
    }
    return '';
  }

  function makeChunkKey(text, voice, rate, pitch = '+0Hz', provider = prefs.provider) {
    const tag = providerVariantTag(provider);
    return `${provider}|${tag}|${makeTtsChunkKey(text, voice, rate, pitch)}`;
  }

  function makeTaskForIndex(i) {
    const item = queue[i];
    if (!item) return null;
    const provider = prefs.provider || 'edge';
    const voice = resolveVoiceForItem(item, prefs);
    const eff = getEffectiveProsody(prefs, item.text);
    const { rateStr, pitchStr, speed, tone } = eff;
    const key = makeChunkKey(item.text, voice, rateStr, pitchStr, provider);
    return {
      key,
      params: { text: item.text, voice, rate: rateStr, pitch: pitchStr, speed, toneKind: tone?.kind || 'narration', provider }
    };
  }

  function getReadyLookaheadCount(fromIdx = idx) {
    const maxLook = (prefs.provider === 'gemini' || prefs.provider === 'openai') ? 2 : 3;
    const keys = [];
    for (let i = fromIdx + 1; i <= fromIdx + maxLook && i < queue.length; i++) {
      const t = makeTaskForIndex(i);
      if (t) keys.push(t.key);
    }
    return prefetch.cachedCount(keys);
  }

  function updateCounterText() {
    const total = queue.length;
    const humanIdx = total ? idx + 1 : 0;
    if (!counterEl) return;
    if (!total) {
      counterEl.textContent = 'Sẵn sàng';
      return;
    }
    const ready = isPooledAudioEngine() ? getReadyLookaheadCount(idx) : 0;
    counterEl.textContent = ready > 0
      ? `Đoạn ${humanIdx} / ${total} · sẵn ${ready}`
      : `Đoạn ${humanIdx} / ${total}`;
  }

  function populateProviderSelect() {
    if (!providerSelect) return;
    providerSelect.replaceChildren();
    TTS_PROVIDERS.forEach((pid) => {
      const o = document.createElement('option');
      o.value = pid;
      o.textContent = TTS_PROVIDER_LABELS[pid] || pid;
      providerSelect.append(o);
    });
    providerSelect.value = TTS_PROVIDERS.includes(prefs.provider) ? prefs.provider : 'edge';
  }

  function populateAndroidEngineSelect() {
    if (!androidEngineSelect) return;
    if (!isAndroidApp() || prefs.provider !== 'device') {
      androidEngineSelect.hidden = true;
      return;
    }
    const engines = getAndroidTtsEngines();
    if (!engines.length) {
      androidEngineSelect.hidden = true;
      return;
    }
    androidEngineSelect.replaceChildren();
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = 'Bộ đọc máy: Tự động (ưu tiên Google)';
    androidEngineSelect.append(autoOpt);
    let activePkg = 'auto';
    engines.forEach((e) => {
      const o = document.createElement('option');
      o.value = String(e.name || '');
      o.textContent = `${e.label || e.name}${e.isDefault ? ' · Mặc định' : ''}`;
      if (e.active) activePkg = o.value;
      androidEngineSelect.append(o);
    });
    androidEngineSelect.value = activePkg;
    androidEngineSelect.hidden = false;
  }

  async function probeVoices() {
    populateProviderSelect();
    if (prefs.provider === 'google' || prefs.provider === 'gemini' || prefs.provider === 'openai') {
      if (androidEngineSelect) androidEngineSelect.hidden = true;
      if (androidSettingsBtn) androidSettingsBtn.hidden = true;
      populateVoiceSelect();
      return true;
    }
    if (isAndroidApp()) {
      populateAndroidEngineSelect();
      if (prefs.provider === 'edge' && hasAndroidEdgeTts()) {
        serverHasEdge = true;
        edgeCheckedAt = Date.now();
        if (androidSettingsBtn) androidSettingsBtn.hidden = true;
        availableVoices = FALLBACK_VOICES;
        populateVoiceSelect();
        return true;
      }
      serverHasEdge = false;
      edgeCheckedAt = Date.now();
      const nativeVoices = getAndroidTtsVoices();
      const hasVi = nativeVoices.some((v) => String(v?.lang || '').toLowerCase() === 'vi');
      if (androidSettingsBtn) androidSettingsBtn.hidden = hasVi || prefs.provider !== 'device';
      availableVoices = nativeVoices;
      populateVoiceSelect();
      return false;
    }
    if (prefs.provider === 'device') {
      if (androidSettingsBtn) androidSettingsBtn.hidden = true;
      populateVoiceSelect();
      return false;
    }
    if (serverHasEdge === true) return true;
    if (serverHasEdge === false && Date.now() - edgeCheckedAt < HEALTH_RETRY_TTL_MS) return false;
    edgeCheckedAt = Date.now();
    try {
      const res = await fetch('./api/tts/voices', { cache: 'no-store' });
      if (!res.ok) throw new Error('no-api');
      const data = await res.json();
      serverHasEdge = Boolean(data.edge_tts);
      if (Array.isArray(data.voices) && data.voices.length) availableVoices = data.voices;
    } catch (_) {
      serverHasEdge = false;
    }
    populateVoiceSelect();
    return serverHasEdge;
  }

  const VOICE_GROUP_LABELS = [
    ['vi', 'Tiếng Việt (Bản xứ)'],
    ['multi', 'Đa ngữ (Đọc Việt · Hỗ trợ Pitch)'],
    ['en', 'Tiếng Anh'],
    ['zh', 'Tiếng Trung'],
    ['ja', 'Tiếng Nhật'],
    ['ko', 'Tiếng Hàn']
  ];

  function fillGroupedVoiceOptions(selectEl, voices, autoLabel) {
    if (!selectEl) return;
    selectEl.replaceChildren();
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = autoLabel;
    selectEl.append(autoOpt);

    const usedIds = new Set();
    for (const [groupKey, groupLabel] of VOICE_GROUP_LABELS) {
      const items = voices.filter((v) => v && v.lang === groupKey);
      if (!items.length) continue;
      const og = document.createElement('optgroup');
      og.label = groupLabel;
      items.forEach((v) => {
        usedIds.add(v.id);
        const o = document.createElement('option');
        o.value = v.id;
        o.textContent = v.label;
        og.append(o);
      });
      selectEl.append(og);
    }

    const leftovers = voices.filter((v) => v && !usedIds.has(v.id));
    if (leftovers.length) {
      const og = document.createElement('optgroup');
      og.label = 'Giọng khác';
      leftovers.forEach((v) => {
        const o = document.createElement('option');
        o.value = v.id;
        o.textContent = v.label;
        og.append(o);
      });
      selectEl.append(og);
    }
  }

  function populatePresetSelect() {
    if (!presetSelect) return;
    presetSelect.replaceChildren();
    TTS_STYLE_PRESETS.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `Phong cách: ${p.label}`;
      presetSelect.append(o);
    });
    presetSelect.value = prefs.stylePreset || 'natural';
  }

  function getVoicesForActiveProvider() {
    if (prefs.provider === 'google') return GOOGLE_TTS_VOICES;
    if (prefs.provider === 'gemini') return GEMINI_TTS_VOICES;
    if (prefs.provider === 'openai') {
      const custom = loadCustomTtsConfig().openaiCustomVoice;
      return custom
        ? [{ id: custom, lang: 'multi', label: `${custom} (Tùy chỉnh)`, multilingual: true, supportsPitch: false }, ...OPENAI_TTS_VOICES]
        : OPENAI_TTS_VOICES;
    }
    return availableVoices;
  }

  function populateVoiceSelect() {
    populateProviderSelect();
    populatePresetSelect();
    const list = getVoicesForActiveProvider();
    if (voiceSelect) {
      const autoLabel = prefs.provider === 'google'
        ? 'Tự động (theo ngôn ngữ)'
        : (prefs.provider === 'gemini' ? 'Mặc định (Kore)' : (prefs.provider === 'openai' ? 'Mặc định (Alloy)' : 'Tự động (theo ngôn ngữ)'));
      fillGroupedVoiceOptions(voiceSelect, list, autoLabel);
      voiceSelect.value = prefs.voice;
      if (voiceSelect.value !== prefs.voice) {
        voiceSelect.value = 'auto';
        prefs = saveTtsPrefs({ voice: 'auto' });
      }
    }
    if (dstVoiceSelect) {
      const viVoices = list.filter((v) => v && (v.lang === 'vi' || v.lang === 'multi' || v.multilingual));
      fillGroupedVoiceOptions(dstVoiceSelect, viVoices.length ? viVoices : list, 'Giọng dịch: Tự động');
      dstVoiceSelect.value = prefs.dstVoice;
      if (dstVoiceSelect.value !== prefs.dstVoice) {
        dstVoiceSelect.value = 'auto';
        prefs = saveTtsPrefs({ dstVoice: 'auto' });
      }
    }
  }

  function selectedVoiceSupportsPitch() {
    if (prefs.provider === 'google' || prefs.provider === 'gemini' || prefs.provider === 'openai') {
      return false;
    }
    const activeVoiceId = prefs.readMode === 'dst'
      ? (prefs.dstVoice !== 'auto' ? prefs.dstVoice : (prefs.voice !== 'auto' ? prefs.voice : 'vi-VN-HoaiMyNeural'))
      : (prefs.voice !== 'auto' ? prefs.voice : '');
    if (!activeVoiceId) return true;
    const hit = availableVoices.find((v) => v.id === activeVoiceId);
    if (hit && hit.supportsPitch === false) return false;
    if (activeVoiceId.startsWith('vi-VN-')) return false;
    return true;
  }

  function triggerStepRoll(el, dir) {
    if (!el || isReducedMotion()) return;
    el.classList.remove('is-roll-up', 'is-roll-down');
    void el.offsetWidth;
    el.classList.add(dir > 0 ? 'is-roll-up' : 'is-roll-down');
  }

  function triggerStepShake(stepEl) {
    if (!stepEl || isReducedMotion()) return;
    stepEl.classList.remove('is-shake');
    void stepEl.offsetWidth;
    stepEl.classList.add('is-shake');
  }

  function syncModeThumb(animate = true) {
    if (!modeSegEl || !modeThumbEl || !modeSegBtns.length) return;
    const activeIdx = Math.max(0, modeSegBtns.findIndex((b) => b.dataset.ttsMode === prefs.readMode));
    const btn = modeSegBtns[activeIdx];
    const width = modeSegEl.clientWidth;
    if (!btn || !width) return;
    const dir = activeIdx >= lastModeIdx ? 1 : -1;
    lastModeIdx = activeIdx;
    if (!animate || isReducedMotion()) {
      modeThumbEl.style.transition = 'none';
      modeThumbEl.style.setProperty('--l', `${btn.offsetLeft}px`);
      modeThumbEl.style.setProperty('--r', `${Math.max(0, width - btn.offsetLeft - btn.offsetWidth)}px`);
      void modeThumbEl.offsetWidth;
      modeThumbEl.style.transition = '';
      return;
    }
    modeThumbEl.style.setProperty('--tl', dir > 0 ? '.52s' : '.32s');
    modeThumbEl.style.setProperty('--tr', dir > 0 ? '.32s' : '.52s');
    modeThumbEl.style.setProperty('--l', `${btn.offsetLeft}px`);
    modeThumbEl.style.setProperty('--r', `${Math.max(0, width - btn.offsetLeft - btn.offsetWidth)}px`);
  }

  function handleMediaAction(action) {
    switch (String(action || '')) {
      case 'play':
        if (paused) resume();
        else if (!playing) togglePlayPause();
        break;
      case 'pause':
        pause();
        break;
      case 'toggle':
        togglePlayPause();
        break;
      case 'prev':
        stepParagraph(-1);
        break;
      case 'next':
        stepParagraph(1);
        break;
      case 'stop':
        close();
        break;
      default:
        break;
    }
  }

  function bindWebMediaSessionOnce() {
    if (webMediaSessionBound || typeof navigator === 'undefined' || !navigator.mediaSession) return;
    webMediaSessionBound = true;
    const ms = navigator.mediaSession;
    const bind = (act, fn) => {
      try { ms.setActionHandler(act, fn); } catch (_) {}
    };
    bind('play', () => handleMediaAction('play'));
    bind('pause', () => handleMediaAction('pause'));
    bind('previoustrack', () => handleMediaAction('prev'));
    bind('nexttrack', () => handleMediaAction('next'));
    bind('stop', () => handleMediaAction('stop'));
  }

  function syncMediaSession() {
    const active = Boolean(playerEl && !playerEl.hidden && (playing || paused));
    const isPlayingNow = Boolean(playing && !paused);
    const title = String(getActiveBook?.()?.meta?.title || 'Tiểu Thư Viện').trim() || 'Tiểu Thư Viện';
    const modeLabel = READ_MODE_LABELS[prefs.readMode] || 'Chỉ gốc';
    const subtitle = queue.length
      ? `Đoạn ${idx + 1}/${queue.length} · ${modeLabel}`
      : 'Sẵn sàng';
    const sig = buildTtsMediaSignature({ active, playing: isPlayingNow, title, subtitle });
    if (sig === lastMediaSig) return;
    lastMediaSig = sig;

    if (isAndroidApp()) {
      updateAndroidTtsMediaSession({ active, playing: isPlayingNow, title, subtitle });
    }
    if (typeof navigator !== 'undefined' && navigator.mediaSession) {
      bindWebMediaSessionOnce();
      try {
        navigator.mediaSession.playbackState = active ? (isPlayingNow ? 'playing' : 'paused') : 'none';
        if (active && typeof MediaMetadata === 'function') {
          navigator.mediaSession.metadata = new MediaMetadata({ title, artist: subtitle, album: 'Tiểu Thư Viện' });
        }
      } catch (_) {}
    }
  }

  function syncUI() {
    if (playerEl) {
      playerEl.classList.toggle('is-playing', playing && !paused && !loading);
    }
    if (badgeEl) {
      const isFb = engineUsed === 'webspeech';
      badgeEl.classList.toggle('is-fallback', isFb);
      if (engineUsed === 'android') badgeEl.textContent = 'Android TTS';
      else if (isFb) badgeEl.textContent = 'Web Speech';
      else if (engineUsed === 'google') badgeEl.textContent = TTS_PROVIDER_BADGES.google;
      else if (engineUsed === 'gemini') badgeEl.textContent = TTS_PROVIDER_BADGES.gemini;
      else if (engineUsed === 'openai') badgeEl.textContent = TTS_PROVIDER_BADGES.openai;
      else badgeEl.textContent = isAndroidApp() ? 'Edge Neural' : 'edge-tts Neural';
    }
    const total = queue.length;
    const humanIdx = total ? idx + 1 : 0;
    const modeLabel = READ_MODE_LABELS[prefs.readMode] || 'Chỉ gốc';
    updateCounterText();
    const speedIdx = SPEEDS.findIndex((s) => Math.abs(s - prefs.speed) < 1e-6);
    if (speedBtn) speedBtn.textContent = `${prefs.speed}×`;
    if (speedDecBtn) speedDecBtn.setAttribute('aria-disabled', String(prefs.speed <= SPEEDS[0] + 1e-6));
    if (speedIncBtn) speedIncBtn.setAttribute('aria-disabled', String(speedIdx >= SPEEDS.length - 1 || prefs.speed >= SPEEDS[SPEEDS.length - 1] - 1e-6));
    const canPitch = selectedVoiceSupportsPitch();
    if (pitchBtn) {
      pitchBtn.textContent = canPitch ? pitchToEdgeHz(prefs.pitch) : '0Hz';
      pitchBtn.classList.toggle('is-muted', !canPitch);
      pitchBtn.title = canPitch
        ? 'Độ trầm/bổng (Hz) — bấm để về 0Hz'
        : 'Giọng vi-VN bản xứ chỉ hỗ trợ 0Hz; hãy chọn giọng Đa ngữ để chỉnh Pitch';
    }
    if (pitchDecBtn) pitchDecBtn.setAttribute('aria-disabled', String(!canPitch || prefs.pitch <= PITCH_VALUES[0]));
    if (pitchIncBtn) pitchIncBtn.setAttribute('aria-disabled', String(!canPitch || prefs.pitch >= PITCH_VALUES[PITCH_VALUES.length - 1]));
    if (pitchStepEl) pitchStepEl.classList.toggle('is-muted', !canPitch);
    if (autoNextSwitch) {
      const autoOn = prefs.autoNextChapter !== false;
      autoNextSwitch.setAttribute('aria-checked', String(autoOn));
      autoNextSwitch.classList.toggle('is-on', autoOn);
    }
    if (contextToneBtn) {
      const on = prefs.contextTone !== false;
      contextToneBtn.textContent = on ? 'Tone: Ngữ cảnh' : 'Tone: Cố định';
      contextToneBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      contextToneBtn.classList.toggle('is-on', on);
      contextToneBtn.classList.toggle('is-muted', !on);
    }
    if (presetSelect) presetSelect.value = prefs.stylePreset || 'natural';
    if (modeBtn) modeBtn.textContent = modeLabel;
    modeSegBtns.forEach((b) => {
      const on = b.dataset.ttsMode === prefs.readMode;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (dstVoiceSelect) {
      dstVoiceSelect.hidden = prefs.readMode !== 'both';
    }
    if (voiceSelect) {
      voiceSelect.setAttribute('aria-label', prefs.readMode === 'dst' ? 'Chọn giọng đọc bản dịch' : 'Chọn giọng đọc gốc');
    }
    playBtns.forEach((b) => {
      b.disabled = loading;
      b.setAttribute('aria-label', playing && !paused ? 'Tạm dừng đọc' : 'Bắt đầu đọc');
    });
    const curText = queue[idx]?.text || '';
    if (miniTitle) miniTitle.textContent = curText || 'Đọc to sách';
    if (miniSub) {
      if (loading) miniSub.textContent = 'Đang tạo giọng đọc…';
      else if (total) {
        const engLabel = engineUsed === 'android'
          ? 'Android TTS'
          : (engineUsed === 'webspeech' ? 'Web Speech' : 'Neural');
        miniSub.textContent = `${humanIdx}/${total} · ${modeLabel} · ${prefs.speed}× · ${engLabel}`;
      }
      else miniSub.textContent = `${modeLabel} · Sẵn sàng`;
    }
    updateLineFill();
    const isOpenNow = Boolean(playerEl && !playerEl.hidden);
    if (isOpenNow && !playerEl.classList.contains('is-mini')) {
      cancelAnimationFrame(thumbRafId);
      thumbRafId = requestAnimationFrame(() => syncModeThumb(true));
    }
    document.body.classList.toggle('tts-open', isOpenNow);
    onActiveChange?.(isOpenNow);
    syncMediaSession();
  }

  function setActiveParagraphEl(itemOrEl) {
    activeParagraphEls.forEach((e) => {
      try { e.classList.remove('ttv-tts-active'); } catch (_) {}
    });
    activeParagraphEls = [];
    if (!itemOrEl) return;
    const els = Array.isArray(itemOrEl.els)
      ? itemOrEl.els.filter(Boolean)
      : (itemOrEl.el ? [itemOrEl.el] : (itemOrEl.classList ? [itemOrEl] : []));
    activeParagraphEls = els;
    els.forEach((e) => {
      try { e.classList.add('ttv-tts-active'); } catch (_) {}
    });
    if (els[0]) {
      try {
        els[0].scrollIntoView({
          behavior: isReducedMotion() ? 'auto' : 'smooth',
          block: 'start'
        });
      } catch (_) {}
    }
  }

  function renderKaraokeWords(text, words = []) {
    currentWords = [];
    if (!karaokeBox || karaokeBox.hidden) return;
    const p = document.createElement('p');
    p.className = 'u476-tx';

    if (words && words.length > 0) {
      words.forEach((w, i) => {
        const span = document.createElement('span');
        span.className = 'u476-w';
        span.textContent = w.text + (i < words.length - 1 ? ' ' : '');
        span.addEventListener('click', () => {
          const curAudio = getActiveAudio();
          if (isPooledAudioEngine() && Number.isFinite(curAudio.duration) && curAudio.duration > 0) {
            curAudio.currentTime = Math.max(0, w.offsetMs / 1000);
            if (paused) resume();
            paintKaraoke(w.offsetMs + 1);
          }
        });
        p.append(span);
        currentWords.push({ ...w, span });
      });
    } else {
      // Web Speech / SentenceBoundary fallback: clickable word spans
      const toks = String(text || '').trim().split(/\s+/).filter(Boolean);
      let cursor = 0;
      toks.forEach((tok, i) => {
        const span = document.createElement('span');
        span.className = 'u476-w';
        span.textContent = tok + (i < toks.length - 1 ? ' ' : '');
        const startChar = text.indexOf(tok, cursor);
        cursor = startChar >= 0 ? startChar + tok.length : cursor + tok.length + 1;
        const wordObj = { text: tok, charStart: Math.max(0, startChar), span };
        span.addEventListener('click', () => {
          const curAudio = getActiveAudio();
          if (isPooledAudioEngine() && wordObj.offsetMs !== undefined && Number.isFinite(curAudio.duration) && curAudio.duration > 0) {
            curAudio.currentTime = Math.max(0, wordObj.offsetMs / 1000);
            if (paused) resume();
            paintKaraoke(wordObj.offsetMs + 1);
          }
        });
        p.append(span);
        currentWords.push(wordObj);
      });
    }
    karaokeBox.replaceChildren(p);
    karaokeBox.scrollTop = 0;
  }

  function setKaraokeStatus(msg) {
    if (!karaokeBox) return;
    const p = document.createElement('p');
    p.className = 'u476-status';
    p.textContent = msg;
    karaokeBox.replaceChildren(p);
  }

  function paintKaraoke(timeMs) {
    const curAudio = getActiveAudio();
    const dur = currentDurationMs || (curAudio.duration ? curAudio.duration * 1000 : 1);
    const prog = Math.max(0, Math.min(1, timeMs / Math.max(1, dur)));
    ringWraps.forEach((r) => r.style.setProperty('--tts-p', prog.toFixed(3)));

    let nowSpan = null;
    for (const w of currentWords) {
      if (w.offsetMs === undefined) continue;
      const wDur = Math.max(40, w.durationMs || 180);
      const p = Math.max(0, Math.min(1, (timeMs - w.offsetMs) / wDur));
      const isNow = timeMs >= w.offsetMs && timeMs < w.offsetMs + wDur + 30;
      w.span.classList.toggle('is-done', p >= 1 && !isNow);
      w.span.classList.toggle('is-now', isNow);
      if (p > 0 && p < 1) w.span.style.setProperty('--u476-p', p.toFixed(2));
      else w.span.style.removeProperty('--u476-p');
      if (isNow) nowSpan = w.span;
    }
    if (nowSpan && karaokeBox) {
      const br = karaokeBox.getBoundingClientRect();
      const sr = nowSpan.getBoundingClientRect();
      if (sr.bottom > br.bottom - 8 || sr.top < br.top + 8) {
        nowSpan.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function updateLineFill() {
    const total = queue.length;
    const activeAudio = getActiveAudio();
    const overallFrac = total ? (idx + (currentDurationMs > 0 ? Math.min(1, (activeAudio.currentTime * 1000) / currentDurationMs) : 0)) / total : 0;
    if (lineFill) lineFill.style.width = `${Math.round(Math.max(0, Math.min(1, overallFrac)) * 100)}%`;
  }

  function startRafLoop() {
    cancelAnimationFrame(rafId);
    const tick = () => {
      if (!playing || paused || !isPooledAudioEngine()) return;
      paintKaraoke(getActiveAudio().currentTime * 1000);
      updateLineFill();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopRafLoop() {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }

  /* ---- Queue builder ---- */

  async function loadCachedChapterTranslations() {
    const ref = getChapterRef?.();
    if (!ref?.bookId || !ref?.chapterId) return [];
    try {
      return await getTranslationsByChapter(ref.bookId, ref.chapterId);
    } catch (_) {
      return [];
    }
  }

  async function buildQueue() {
    const active = getActiveBook?.();
    if (!active) return [];

    if (active.mode === 'pdf') {
      const txt = await getPdfPageText?.();
      if (prefs.readMode === 'src') {
        if (!txt || txt.trim().length < 5) return [];
        return mergeShortTtsItems(
          splitPdfChunks(txt).map((chunk) => ({ text: chunk, el: null, isDst: false }))
        );
      }
      const cached = await loadCachedChapterTranslations();
      const sourceItems = splitPdfParagraphsForTts(txt).map((text) => ({ text, el: null }));
      const items = buildTtsQueueFromCached({
        readMode: prefs.readMode,
        sourceItems,
        cachedRecords: cached,
        chunkMaxLen: 280
      });
      if (prefs.readMode === 'dst' && !items.length) {
        onToast?.('Trang PDF này chưa có bản dịch — hãy bấm Dịch trước hoặc chuyển sang Chỉ gốc');
      }
      return mergeShortTtsItems(items);
    }

    const ctx = getCurrentDocContext?.();
    const root = ctx?.root;
    if (!root) return [];
    const scope = root.body || root;

    const srcEls = Array.from(scope.querySelectorAll(BLOCK_SELECTOR)).filter((el) => {
      if (el.classList.contains('ttv-bi-dst') || el.closest('.ttv-bi-dst')) return false;
      if (el.tagName === 'LI' && el.querySelector('p')) return false;
      if (el.tagName === 'BLOCKQUOTE' && el.querySelector('p')) return false;
      return (el.textContent || '').replace(/\s+/g, ' ').trim().length >= 2;
    });

    if (prefs.readMode === 'dst') {
      const dstEls = Array.from(scope.querySelectorAll('.ttv-bi-dst'))
        .filter((el) => !el.classList.contains('is-loading') && !el.classList.contains('is-err'));
      if (dstEls.length) {
        const items = [];
        dstEls.forEach((el) => {
          splitLongChunk(el.textContent, 520).forEach((chunk) => items.push({ text: chunk, el, isDst: true }));
        });
        return mergeShortTtsItems(items);
      }
      const cached = await loadCachedChapterTranslations();
      const sourceItems = srcEls.map((el) => ({ text: el.textContent || '', el }));
      const items = buildTtsQueueFromCached({
        readMode: 'dst',
        sourceItems,
        cachedRecords: cached,
        chunkMaxLen: 520
      });
      if (!items.length) {
        onToast?.('Chưa có bản dịch cho chương này — hãy bấm Dịch trước hoặc chuyển sang Chỉ gốc');
      }
      return mergeShortTtsItems(items);
    }

    const hasInlineDst = prefs.readMode === 'both' && srcEls.some((el) => {
      const next = el.nextElementSibling;
      return next?.classList?.contains('ttv-bi-dst') && !next.classList.contains('is-loading') && !next.classList.contains('is-err');
    });

    if (prefs.readMode === 'both' && !hasInlineDst) {
      const cached = await loadCachedChapterTranslations();
      if (cached.length) {
        const sourceItems = srcEls.map((el) => ({ text: el.textContent || '', el }));
        return mergeShortTtsItems(buildTtsQueueFromCached({
          readMode: 'both',
          sourceItems,
          cachedRecords: cached,
          chunkMaxLen: 520
        }));
      }
    }

    const items = [];
    srcEls.forEach((el) => {
      splitLongChunk(el.textContent, 520).forEach((chunk) => items.push({ text: chunk, el, isDst: false }));
      if (prefs.readMode === 'both') {
        const next = el.nextElementSibling;
        if (next?.classList?.contains('ttv-bi-dst') && !next.classList.contains('is-loading') && !next.classList.contains('is-err')) {
          splitLongChunk(next.textContent, 520).forEach((chunk) => items.push({ text: chunk, el: next, isDst: true }));
        }
      }
    });
    return mergeShortTtsItems(items);
  }

  /* ---- Synthesis (edge-tts + lookahead prefetch + dual <audio> handoff) ---- */

  function preloadStandby(nextIdx) {
    if (!playing || paused || !isPooledAudioEngine()) return;
    const task = makeTaskForIndex(nextIdx);
    if (!task) return;
    const apply = (entry) => {
      if (!entry?.url || !playing || paused || !isPooledAudioEngine() || idx + 1 !== nextIdx) return;
      if (standbyKey === task.key) return;
      const idle = getStandbyAudio();
      idle.onloadedmetadata = null;
      idle.onended = null;
      idle.src = entry.url;
      idle.preload = 'auto';
      try { idle.load(); } catch (_) {}
      standbyKey = task.key;
      updateCounterText();
    };
    const cached = prefetch.peek(task.key);
    if (cached) {
      apply(cached);
    } else {
      prefetch.get(task.key, task.params).then(apply).catch(() => {});
    }
  }

  function scheduleLookahead(curIdx) {
    if (!playing || paused || !isPooledAudioEngine()) return;
    const maxLook = (prefs.provider === 'gemini' || prefs.provider === 'openai') ? 2 : 3;
    const tasks = [];
    for (let i = curIdx + 1; i <= curIdx + maxLook && i < queue.length; i++) {
      const t = makeTaskForIndex(i);
      if (t) tasks.push(t);
    }
    if (!tasks.length) {
      updateCounterText();
      return;
    }
    prefetch.warm(tasks);
    preloadStandby(curIdx + 1);
    updateCounterText();
  }

  async function handleChapterFinished() {
    if (prefs.autoNextChapter !== false && typeof goNextChapter === 'function') {
      const prevRef = getChapterRef?.();
      autoResumeOnChapter = true;
      clearTimeout(autoResumeFallbackTimer);
      setKaraokeStatus('Đang chuyển chương tiếp theo…');
      syncUI();
      let moved = false;
      try {
        moved = Boolean(await goNextChapter());
      } catch (_) {
        moved = false;
      }
      if (!moved) {
        autoResumeOnChapter = false;
        playing = false;
        paused = false;
        loading = false;
        ringWraps.forEach((r) => r.style.setProperty('--tts-p', '1'));
        setActiveParagraphEl(null);
        syncUI();
        onToast?.('Đã đọc hết sách');
        return;
      }
      autoResumeFallbackTimer = setTimeout(() => {
        if (!autoResumeOnChapter) return;
        const curRef = getChapterRef?.();
        const changed = (curRef?.chapterId && curRef.chapterId !== prevRef?.chapterId) || !prevRef?.chapterId;
        autoResumeOnChapter = false;
        if (changed) openAndStart({ autoPlay: true });
      }, 900);
      return;
    }
    playing = false;
    paused = false;
    loading = false;
    ringWraps.forEach((r) => r.style.setProperty('--tts-p', '1'));
    setActiveParagraphEl(null);
    syncUI();
    onToast?.('Đã đọc xong chương hiện tại');
  }

  function scheduleNextParagraph(delayMs = 0) {
    clearTimeout(nextItemTimer);
    nextItemTimer = null;
    const wait = (prefs.contextTone !== false && delayMs > 0) ? delayMs : 0;
    const advance = () => {
      nextItemTimer = null;
      if (!playing || paused) return;
      if (idx + 1 < queue.length) {
        idx++;
        playCurrent();
      }
    };
    if (wait > 0) {
      nextItemTimer = setTimeout(advance, wait);
    } else {
      advance();
    }
  }

  /* ---- Android Native TTS ---- */

  const unsubscribeAndroidTts = onAndroidTtsEvent((ev) => {
    if (ev?.type === 'voices_ready') {
      probeVoices();
      return;
    }
    if (!ev || ev.utteranceId !== activeAndroidUtteranceId) return;
    if (!playing || paused || engineUsed !== 'android') return;

    if (ev.type === 'start') {
      loading = false;
      syncUI();
      return;
    }
    if (ev.type === 'range') {
      const ci = Number(ev.start) || 0;
      let activeIdx = 0;
      for (let i = 0; i < currentWords.length; i++) {
        if (currentWords[i].charStart <= ci) activeIdx = i;
        else break;
      }
      currentWords.forEach((w, i) => {
        w.span.classList.toggle('is-done', i < activeIdx);
        w.span.classList.toggle('is-now', i === activeIdx);
      });
      const frac = currentWords.length ? (activeIdx + 1) / currentWords.length : 0;
      ringWraps.forEach((r) => r.style.setProperty('--tts-p', frac.toFixed(3)));
      return;
    }
    if (ev.type === 'done') {
      activeAndroidUtteranceId = '';
      if (idx + 1 < queue.length) {
        scheduleNextParagraph(currentPauseMs);
      } else {
        handleChapterFinished();
      }
      return;
    }
    if (ev.type === 'error') {
      activeAndroidUtteranceId = '';
      playing = false;
      paused = false;
      loading = false;
      syncUI();
      if (ev.error === 'tts_vi_unavailable') {
        if (androidSettingsBtn) androidSettingsBtn.hidden = false;
        onToast?.("Máy chưa có gói giọng tiếng Việt — chạm 'Cài gói giọng Việt (Android)' để bật trong Google Speech Services", 5000);
      } else {
        onToast?.('Không phát được giọng đọc Android TTS (hãy kiểm tra gói giọng tiếng Việt trên máy)');
      }
    }
  });

  function resolveAndroidVoiceParam(item, langTag) {
    const rawVoice = (!item.isDst && prefs.voice && prefs.voice !== 'auto')
      ? prefs.voice
      : (item.isDst && prefs.dstVoice && prefs.dstVoice !== 'auto' ? prefs.dstVoice : 'auto');
    if (rawVoice === 'auto') return 'auto';
    const wantBase = String(langTag || '').toLowerCase().split('-', 1)[0];
    const match = availableVoices.find((v) => v && v.id === rawVoice);
    if (wantBase === 'vi' && (!match || !String(match.lang || '').toLowerCase().startsWith('vi'))) {
      return 'auto';
    }
    return rawVoice;
  }

  function playAndroidTts(item) {
    engineUsed = 'android';
    androidTtsStop();
    androidUttSeq += 1;
    const utteranceId = `ttv_utt_${Date.now()}_${androidUttSeq}`;
    activeAndroidUtteranceId = utteranceId;
    renderKaraokeWords(item.text, []);
    const targetVoice = resolveVoiceForItem(item, prefs);
    const langTag = langCodeFromVoice(targetVoice);
    const voiceName = resolveAndroidVoiceParam(item, langTag);
    const eff = getEffectiveProsody(prefs, item.text);
    currentPauseMs = eff.tone.pauseMs;
    loading = false;
    playing = true;
    paused = false;
    syncUI();
    const ok = androidTtsSpeak({
      utteranceId,
      text: item.text,
      langTag,
      voiceName,
      rate: eff.speed,
      pitch: pitchHzToAndroidMultiplier(eff.pitch)
    });
    if (!ok) {
      activeAndroidUtteranceId = '';
      playWebSpeech(item);
    }
  }

  /* ---- Web Speech Fallback ---- */

  function playWebSpeech(item) {
    if (!('speechSynthesis' in window)) {
      onToast?.('Trình duyệt không hỗ trợ đọc to (Web Speech API)');
      stopPlayback();
      return;
    }
    engineUsed = 'webspeech';
    window.speechSynthesis.cancel();
    renderKaraokeWords(item.text, []);
    const utter = new SpeechSynthesisUtterance(item.text);
    const targetVoice = resolveVoiceForItem(item, prefs);
    utter.lang = langCodeFromVoice(targetVoice);
    const synthVoices = window.speechSynthesis.getVoices?.() || [];
    const matchedVoice = pickWebSpeechVoice(synthVoices, utter.lang);
    if (matchedVoice) {
      utter.voice = matchedVoice;
    } else if (!synthVoices.length && typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', () => {
        if (playing && engineUsed === 'webspeech') {
          const loaded = window.speechSynthesis.getVoices?.() || [];
          const hit = pickWebSpeechVoice(loaded, utter.lang);
          if (hit) utter.voice = hit;
        }
      }, { once: true });
    }
    const eff = getEffectiveProsody(prefs, item.text);
    currentPauseMs = eff.tone.pauseMs;
    utter.rate = eff.speed;
    utter.pitch = pitchHzToAndroidMultiplier(eff.pitch);
    utter.onboundary = (e) => {
      if (e.name !== 'word') return;
      const ci = e.charIndex || 0;
      let activeIdx = 0;
      for (let i = 0; i < currentWords.length; i++) {
        if (currentWords[i].charStart <= ci) activeIdx = i;
        else break;
      }
      currentWords.forEach((w, i) => {
        w.span.classList.toggle('is-done', i < activeIdx);
        w.span.classList.toggle('is-now', i === activeIdx);
      });
      const frac = currentWords.length ? (activeIdx + 1) / currentWords.length : 0;
      ringWraps.forEach((r) => r.style.setProperty('--tts-p', frac.toFixed(3)));
    };
    utter.onend = () => {
      if (!playing || paused) return;
      if (idx + 1 < queue.length) {
        scheduleNextParagraph(eff.tone.pauseMs);
      } else {
        handleChapterFinished();
      }
    };
    utter.onerror = () => {
      if (!playing) return;
      playing = false;
      paused = false;
      syncUI();
    };
    loading = false;
    playing = true;
    paused = false;
    syncUI();
    window.speechSynthesis.speak(utter);
  }

  /* ---- Core Playback ---- */

  async function playCurrent() {
    if (!queue.length || idx < 0 || idx >= queue.length) return;
    clearTimeout(nextItemTimer);
    nextItemTimer = null;
    clearTimeout(autoResumeFallbackTimer);
    autoResumeFallbackTimer = null;
    stopRafLoop();
    try { window.speechSynthesis?.cancel(); } catch (_) {}
    if (isAndroidApp()) {
      activeAndroidUtteranceId = '';
      androidTtsStop();
    }
    const prevAudio = getActiveAudio();
    prevAudio.onloadedmetadata = null;
    prevAudio.onended = null;
    try { prevAudio.pause(); } catch (_) {}

    const item = queue[idx];
    setActiveParagraphEl(item);
    loading = true;
    playing = true;
    paused = false;
    ringWraps.forEach((r) => r.style.setProperty('--tts-p', '0'));
    setKaraokeStatus('Đang tạo giọng đọc…');
    syncUI();

    const activeProvider = prefs.provider || 'edge';
    if (activeProvider === 'device') {
      if (isAndroidApp()) playAndroidTts(item);
      else playWebSpeech(item);
      return;
    }

    const canNetwork = (activeProvider === 'google' || activeProvider === 'gemini' || activeProvider === 'openai')
      ? true
      : await probeVoices();

    if (canNetwork) {
      const task = makeTaskForIndex(idx);
      const eff = getEffectiveProsody(prefs, item.text);
      currentPauseMs = eff.tone.pauseMs;
      try {
        const entry = await prefetch.get(task.key, task.params);
        if (!playing || queue[idx] !== item) return;
        prefetch.setPinned(task.key);
        engineUsed = activeProvider;
        currentDurationMs = 0;
        renderKaraokeWords(item.text, entry.words);

        let curAudio;
        if (standbyKey === task.key && getStandbyAudio().src) {
          activeSlot = 1 - activeSlot;
          standbyKey = '';
          curAudio = getActiveAudio();
        } else {
          curAudio = getActiveAudio();
          curAudio.src = entry.url;
        }
        const syncMeta = () => {
          const dur = syncAudioElementMetadata(curAudio, currentWords);
          if (dur > 0) currentDurationMs = dur;
        };
        curAudio.onloadedmetadata = syncMeta;
        if (curAudio.readyState >= 1 && Number.isFinite(curAudio.duration) && curAudio.duration > 0) {
          syncMeta();
        }
        curAudio.onended = () => {
          stopRafLoop();
          if (!playing || paused) return;
          if (idx + 1 < queue.length) {
            scheduleNextParagraph(eff.tone.pauseMs);
          } else {
            handleChapterFinished();
          }
        };
        try {
          await curAudio.play();
        } catch (playErr) {
          if (playErr?.name === 'NotAllowedError') {
            loading = false;
            playing = true;
            paused = true;
            syncUI();
            onToast?.('Chạm nút ▶ để bật âm thanh');
            return;
          }
          throw playErr;
        }
        loading = false;
        paused = false;
        syncUI();
        startRafLoop();
        scheduleLookahead(idx);
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
        if (err?.code === 'missing_key') {
          loading = false;
          playing = false;
          paused = false;
          syncUI();
          onToast?.(maskTtsErrorMessage(err), 5000);
          return;
        }
        const badge = TTS_PROVIDER_BADGES[activeProvider] || activeProvider;
        const detail = maskTtsErrorMessage(err, [getApiKey('gemini'), getApiKey('openai'), getApiKey('custom')]);
        // Fallback ONLY for this single chunk; keep chosen provider enabled for the next paragraph!
        onToast?.(isAndroidApp()
          ? `${badge} lỗi (${detail}) — tạm đọc bằng Android TTS`
          : `${badge} lỗi (${detail}) — tạm đọc bằng Web Speech`, 4500);
      }
    }
    if (isAndroidApp()) {
      playAndroidTts(item);
      return;
    }
    playWebSpeech(item);
  }

  function pause() {
    if (!playing || paused) return;
    paused = true;
    stopRafLoop();
    if (isPooledAudioEngine()) getActiveAudio().pause();
    else if (engineUsed === 'android') {
      activeAndroidUtteranceId = '';
      androidTtsStop();
    } else try { window.speechSynthesis?.pause(); } catch (_) {}
    syncUI();
  }

  function resume() {
    if (!playing || !paused) return;
    paused = false;
    if (isPooledAudioEngine()) {
      getActiveAudio().play().catch(() => {});
      startRafLoop();
      scheduleLookahead(idx);
    } else if (engineUsed === 'android') {
      playCurrent();
      return;
    } else {
      try { window.speechSynthesis?.resume(); } catch (_) {}
    }
    syncUI();
  }

  function stopPlayback() {
    clearTimeout(nextItemTimer);
    nextItemTimer = null;
    clearTimeout(autoResumeFallbackTimer);
    autoResumeFallbackTimer = null;
    prefetch.cancelBackground();
    stopRafLoop();
    audioPool.forEach(resetAudioEl);
    standbyKey = '';
    if (isAndroidApp()) {
      activeAndroidUtteranceId = '';
      androidTtsStop();
    }
    try { window.speechSynthesis?.cancel(); } catch (_) {}
    playing = false;
    paused = false;
    loading = false;
    setActiveParagraphEl(null);
    ringWraps.forEach((r) => r.style.setProperty('--tts-p', '0'));
    syncUI();
  }

  async function openAndStart({ autoPlay = true } = {}) {
    if (!playerEl) return;
    const active = getActiveBook?.();
    if (!active) {
      onToast?.('Mở một cuốn sách trước khi đọc to');
      return;
    }
    playerEl.hidden = false;
    playerEl.classList.remove('is-mini');
    await probeVoices();

    if (!queue.length) {
      queue = await buildQueue();
      idx = 0;
    }
    if (!queue.length) {
      setKaraokeStatus(active.mode === 'pdf'
        ? 'Trang PDF này chưa có lớp văn bản (PDF scan sẽ OCR ở Bước 5).'
        : 'Chưa có đoạn văn để đọc.');
      syncUI();
      return;
    }
    if (autoPlay) await playCurrent();
    else {
      renderKaraokeWords(queue[idx].text, []);
      syncUI();
    }
  }

  function togglePlayPause() {
    if (!playing) {
      if (!queue.length) {
        openAndStart({ autoPlay: true });
      } else {
        playCurrent();
      }
    } else if (paused) {
      resume();
    } else {
      pause();
    }
  }

  function stepParagraph(delta) {
    if (!queue.length) return;
    const next = Math.max(0, Math.min(queue.length - 1, idx + delta));
    if (next === idx && playing) return;
    idx = next;
    playCurrent();
  }

  async function reloadQueueAndRestart(keepPlaying = true) {
    const wasPlaying = keepPlaying && playing && !paused;
    stopPlayback();
    queue = await buildQueue();
    idx = 0;
    if (!queue.length) {
      setKaraokeStatus('Không có đoạn văn khớp chế độ đọc này.');
      syncUI();
      return;
    }
    if (wasPlaying) await playCurrent();
    else {
      renderKaraokeWords(queue[0].text, []);
      syncUI();
    }
  }

  function collapse(isMini) {
    playerEl?.classList.toggle('is-mini', Boolean(isMini));
    if (!isMini && playerEl && !playerEl.hidden) {
      cancelAnimationFrame(thumbRafId);
      thumbRafId = requestAnimationFrame(() => syncModeThumb(false));
    }
  }

  function close() {
    autoResumeOnChapter = false;
    stopPlayback();
    if (playerEl) playerEl.hidden = true;
    syncUI();
  }

  function clear() {
    autoResumeOnChapter = false;
    stopPlayback();
    prefetch.clear();
    queue = [];
    idx = 0;
    if (playerEl) playerEl.hidden = true;
    document.body.classList.remove('tts-open');
    syncUI();
  }

  function onChapterChanged() {
    clearTimeout(autoResumeFallbackTimer);
    autoResumeFallbackTimer = null;
    if (playerEl && !playerEl.hidden) {
      const shouldAutoPlay = (playing && !paused) || autoResumeOnChapter;
      autoResumeOnChapter = false;
      stopPlayback();
      prefetch.clear();
      queue = [];
      idx = 0;
      if (shouldAutoPlay) openAndStart({ autoPlay: true });
      else {
        setKaraokeStatus('Đã sang chương mới — bấm ▶ để đọc tiếp.');
        syncUI();
      }
    } else {
      autoResumeOnChapter = false;
      queue = [];
      idx = 0;
    }
  }

  // Bind UI controls once
  playBtns.forEach((b) => b.addEventListener('click', togglePlayPause));
  prevBtns.forEach((b) => b.addEventListener('click', () => stepParagraph(-1)));
  nextBtns.forEach((b) => b.addEventListener('click', () => stepParagraph(1)));

  voiceSelect?.addEventListener('change', () => {
    prefs = saveTtsPrefs({ voice: voiceSelect.value });
    syncUI();
    if (playing) playCurrent();
  });

  dstVoiceSelect?.addEventListener('change', () => {
    prefs = saveTtsPrefs({ dstVoice: dstVoiceSelect.value });
    syncUI();
    if (playing) playCurrent();
  });

  androidSettingsBtn?.addEventListener('click', () => {
    const ok = openAndroidTtsSettings();
    if (!ok) onToast?.('Chỉ mở được trực tiếp trên ứng dụng Android APK');
  });

  presetSelect?.addEventListener('change', () => {
    const preset = getStylePreset(presetSelect.value);
    prefs = saveTtsPrefs({
      stylePreset: preset.id,
      speed: preset.speed,
      pitch: preset.pitch
    });
    syncUI();
    if (playing) playCurrent();
    onToast?.(`Phong cách: ${preset.label} (${preset.speed}× · ${pitchToEdgeHz(preset.pitch)})`);
  });

  function stepSpeed(delta) {
    let curIdx = SPEEDS.findIndex((s) => Math.abs(s - prefs.speed) < 1e-6);
    if (curIdx < 0) curIdx = SPEEDS.findIndex((s) => s > prefs.speed);
    if (curIdx < 0) curIdx = SPEEDS.length - 1;
    const nextIdx = curIdx + delta;
    if (nextIdx < 0 || nextIdx >= SPEEDS.length) {
      triggerStepShake(speedStepEl);
      return;
    }
    const nextSpeed = SPEEDS[nextIdx];
    prefs = saveTtsPrefs({ speed: nextSpeed });
    syncUI();
    triggerStepRoll(speedBtn, delta);
    if (playing) playCurrent();
    onToast?.(`Tốc độ đọc: ${nextSpeed}×`);
  }

  speedDecBtn?.addEventListener('click', () => stepSpeed(-1));
  speedIncBtn?.addEventListener('click', () => stepSpeed(1));
  speedBtn?.addEventListener('click', () => {
    const nextSpeed = Math.abs(prefs.speed - 1) > 1e-6 ? 1 : (SPEEDS.find((s) => s > prefs.speed + 1e-6) ?? SPEEDS[0]);
    const dir = nextSpeed >= prefs.speed ? 1 : -1;
    prefs = saveTtsPrefs({ speed: nextSpeed });
    syncUI();
    triggerStepRoll(speedBtn, dir);
    if (playing) playCurrent();
    onToast?.(`Tốc độ đọc: ${nextSpeed}×`);
  });

  function stepPitch(delta) {
    if (!selectedVoiceSupportsPitch()) {
      triggerStepShake(pitchStepEl);
      onToast?.('Giọng vi-VN bản xứ chỉ hỗ trợ 0Hz — chọn giọng Đa ngữ để chỉnh trầm/bổng');
      return;
    }
    const curIdx = PITCH_VALUES.indexOf(prefs.pitch);
    const baseIdx = curIdx >= 0 ? curIdx : PITCH_VALUES.indexOf(0);
    const nextIdx = baseIdx + delta;
    if (nextIdx < 0 || nextIdx >= PITCH_VALUES.length) {
      triggerStepShake(pitchStepEl);
      return;
    }
    const nextPitch = PITCH_VALUES[nextIdx];
    prefs = saveTtsPrefs({ pitch: nextPitch });
    syncUI();
    triggerStepRoll(pitchBtn, delta);
    if (playing) playCurrent();
    onToast?.(`Độ trầm/bổng: ${pitchToEdgeHz(nextPitch)}`);
  }

  pitchDecBtn?.addEventListener('click', () => stepPitch(-1));
  pitchIncBtn?.addEventListener('click', () => stepPitch(1));
  pitchBtn?.addEventListener('click', () => {
    if (!selectedVoiceSupportsPitch()) {
      triggerStepShake(pitchStepEl);
      onToast?.('Giọng vi-VN bản xứ chỉ hỗ trợ 0Hz — chọn giọng Đa ngữ để chỉnh trầm/bổng');
      return;
    }
    const nextPitch = prefs.pitch !== 0 ? 0 : PITCH_VALUES[(PITCH_VALUES.indexOf(0) + 1) % PITCH_VALUES.length];
    const dir = nextPitch >= prefs.pitch ? 1 : -1;
    prefs = saveTtsPrefs({ pitch: nextPitch });
    syncUI();
    triggerStepRoll(pitchBtn, dir);
    if (playing) playCurrent();
    onToast?.(`Độ trầm/bổng: ${pitchToEdgeHz(nextPitch)}`);
  });

  autoNextSwitch?.addEventListener('click', () => {
    const next = !(prefs.autoNextChapter !== false);
    prefs = saveTtsPrefs({ autoNextChapter: next });
    if (!isReducedMotion()) {
      autoNextSwitch.classList.add('is-stretch');
      clearTimeout(autoNextStretchTimer);
      autoNextStretchTimer = setTimeout(() => autoNextSwitch.classList.remove('is-stretch'), 170);
    }
    syncUI();
    onToast?.(next ? 'Đã bật tự động qua chương tiếp theo' : 'Đã tắt tự động qua chương');
  });

  const onResize = () => {
    if (playerEl && !playerEl.hidden && !playerEl.classList.contains('is-mini')) {
      syncModeThumb(false);
    }
  };
  window.addEventListener('resize', onResize, { passive: true });

  providerSelect?.addEventListener('change', () => {
    const nextProvider = TTS_PROVIDERS.includes(providerSelect.value) ? providerSelect.value : 'edge';
    if (playing) stopPlayback();
    prefetch.clear();
    standbyKey = '';
    prefs = saveTtsPrefs({
      provider: nextProvider,
      androidSource: nextProvider === 'device' ? 'native' : 'edge',
      voice: 'auto',
      dstVoice: 'auto'
    });
    populateAndroidEngineSelect();
    populateVoiceSelect();
    probeVoices();
    syncUI();
    onToast?.(`Nguồn TTS: ${TTS_PROVIDER_LABELS[nextProvider] || nextProvider}`);
  });

  androidEngineSelect?.addEventListener('change', () => {
    const pkg = androidEngineSelect.value || 'auto';
    if (playing) stopPlayback();
    prefs = saveTtsPrefs({ provider: 'device', androidSource: 'native', voice: 'auto', dstVoice: 'auto' });
    setAndroidTtsEngine(pkg);
    probeVoices();
    syncUI();
    onToast?.('Đã đổi bộ đọc — đang tải danh sách giọng…');
  });

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && isAndroidApp()) {
      probeVoices();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  contextToneBtn?.addEventListener('click', () => {
    const next = !(prefs.contextTone !== false);
    prefs = saveTtsPrefs({ contextTone: next });
    syncUI();
    onToast?.(next ? 'Đã bật đổi tone theo ngữ cảnh' : 'Đã tắt đổi tone theo ngữ cảnh (cố định)');
  });

  async function applyReadMode(nextMode) {
    if (!READ_MODES.includes(nextMode) || nextMode === prefs.readMode) return;
    prefs = saveTtsPrefs({ readMode: nextMode });
    syncUI();
    onToast?.(`Chế độ đọc: ${READ_MODE_LABELS[nextMode]}`);
    await reloadQueueAndRestart(true);
  }

  modeSegBtns.forEach((b) => {
    b.addEventListener('click', () => applyReadMode(b.dataset.ttsMode));
  });

  modeBtn?.addEventListener('click', async () => {
    const i = READ_MODES.indexOf(prefs.readMode);
    await applyReadMode(READ_MODES[(i + 1) % READ_MODES.length]);
  });

  btnCollapse?.addEventListener('click', () => collapse(true));
  btnExpand?.addEventListener('click', () => collapse(false));
  btnClose?.addEventListener('click', close);
  miniClose?.addEventListener('click', close);

  const unsubscribeMediaAction = onAndroidTtsMediaAction((ev) => {
    handleMediaAction(ev?.action);
  });

  populateProviderSelect();
  populateVoiceSelect();
  syncUI();
  if (isAndroidApp()) probeVoices();

  return {
    openAndStart,
    togglePlayPause,
    pause,
    resume,
    close,
    clear,
    collapse,
    onChapterChanged,
    isOpen: () => Boolean(playerEl && !playerEl.hidden),
    isPlaying: () => playing && !paused,
    destroy: () => {
      autoResumeOnChapter = false;
      stopPlayback();
      prefetch.clear();
      syncMediaSession();
      clearTimeout(autoNextStretchTimer);
      cancelAnimationFrame(thumbRafId);
      document.body.classList.remove('tts-open');
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('resize', onResize);
      unsubscribeAndroidTts();
      unsubscribeMediaAction();
    }
  };
}
