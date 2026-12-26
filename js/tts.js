/* Tiểu Thư Viện — Hybrid TTS Engine (Step 4B)
 * Prefers server.py edge-tts (Neural MP3 + exact WordBoundary timestamps for #476 karaoke).
 * Gracefully falls back to browser Web Speech API when server.py is offline or fails.
 * Supports: TXT/MD/HTML, foliate-js chapter iframes, and PDF extracted page text.
 * Read modes: 'src' (bản gốc) | 'dst' (bản dịch .ttv-bi-dst) | 'both' (song ngữ xen kẽ).
 * Memory-safe for 8 GB RAM: prefetches at most 1 next paragraph, max 4 blob URLs in RAM.
 */

import { detectSourceLang, hashText } from './translate.js';
import { getTranslationsByChapter, isTransientTranslationText } from './db.js';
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
  onAndroidTtsEvent
} from './android-bridge.js';

const ANDROID_EDGE_ENGINE_ID = '__edge_neural__';

const TTS_PREFS_KEY = 'ttv.ttsPrefs';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, blockquote, li';
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
export const READ_MODES = ['src', 'dst', 'both'];

export function makeTtsChunkKey(text, voice, rate, pitch = '+0Hz') {
  return `${voice}|${rate}|${pitch}|${text.length}|${hashText(text)}`;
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
  const preset = getStylePreset(saved.stylePreset);
  const rawPitch = saved.pitch !== undefined ? Number(saved.pitch) : preset.pitch;
  return {
    voice: saved.voice || 'auto',
    dstVoice: saved.dstVoice || 'auto',
    stylePreset: preset.id,
    pitch: Number.isFinite(rawPitch) ? Math.max(-30, Math.min(30, Math.round(rawPitch))) : 0,
    speed: saved.speed !== undefined ? normalizeTtsSpeed(saved.speed, preset.speed) : preset.speed,
    readMode: READ_MODES.includes(saved.readMode) ? saved.readMode : 'src',
    contextTone: saved.contextTone !== false,
    androidSource: saved.androidSource === 'native' ? 'native' : 'edge'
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
  const text = String(item?.text || '');
  const prefVoice = prefs?.voice || 'auto';
  const prefDstVoice = prefs?.dstVoice || 'auto';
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

function langCodeFromVoice(voice) {
  const m = String(voice || '').match(/^([a-z]{2}-[A-Z]{2})/);
  return m ? m[1] : 'vi-VN';
}

export function createTtsController({
  getActiveBook,
  getCurrentDocContext,
  getChapterRef,
  getPdfPageText,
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

  const androidEngineSelect = document.getElementById('tts-android-engine');
  const voiceSelect = document.getElementById('tts-voice');
  const dstVoiceSelect = document.getElementById('tts-dst-voice');
  const androidSettingsBtn = document.getElementById('tts-android-settings');
  const presetSelect = document.getElementById('tts-preset');
  const speedBtn = document.getElementById('tts-speed');
  const pitchBtn = document.getElementById('tts-pitch');
  const contextToneBtn = document.getElementById('tts-context-tone');
  const modeBtn = document.getElementById('tts-mode');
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

  let queue = []; // [{ text, el, isDst }]
  let idx = 0;
  let playing = false;
  let paused = false;
  let loading = false;
  let engineUsed = 'edge'; // 'edge' | 'android' | 'webspeech'
  let activeEl = null;
  let activeAndroidUtteranceId = '';
  let androidUttSeq = 0;
  let currentPauseMs = 0;
  let nextItemTimer = null;

  const audio = new Audio();
  audio.preload = 'auto';

  let currentWords = []; // [{ text, offsetMs, durationMs, span }]
  let currentDurationMs = 0;
  let rafId = 0;
  let activeAbort = null;
  let prefetchAbort = null;
  let prefetchTimer = null;

  // Tiny blob URL cache (max 4 entries to stay light on 8 GB RAM)
  const blobCache = new Map(); // key -> { url, words }
  function cachePut(key, entry) {
    if (blobCache.has(key)) {
      const old = blobCache.get(key);
      if (old.url !== entry.url) URL.revokeObjectURL(old.url);
      blobCache.delete(key);
    }
    blobCache.set(key, entry);
    while (blobCache.size > 4) {
      const oldestKey = blobCache.keys().next().value;
      const oldest = blobCache.get(oldestKey);
      URL.revokeObjectURL(oldest.url);
      blobCache.delete(oldestKey);
    }
  }
  function cacheClear() {
    blobCache.forEach((v) => URL.revokeObjectURL(v.url));
    blobCache.clear();
  }

  function makeChunkKey(text, voice, rate, pitch = '+0Hz') {
    return makeTtsChunkKey(text, voice, rate, pitch);
  }

  function populateAndroidEngineSelect() {
    if (!androidEngineSelect) return;
    if (!isAndroidApp()) {
      androidEngineSelect.hidden = true;
      return;
    }
    const hasEdge = hasAndroidEdgeTts();
    const engines = getAndroidTtsEngines();
    if (!hasEdge && !engines.length) {
      androidEngineSelect.hidden = true;
      return;
    }
    androidEngineSelect.replaceChildren();
    if (hasEdge) {
      const edgeOpt = document.createElement('option');
      edgeOpt.value = ANDROID_EDGE_ENGINE_ID;
      edgeOpt.textContent = 'Microsoft Edge Neural (Online · 22 giọng)';
      androidEngineSelect.append(edgeOpt);
    }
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
    androidEngineSelect.value = (hasEdge && prefs.androidSource === 'edge')
      ? ANDROID_EDGE_ENGINE_ID
      : activePkg;
    androidEngineSelect.hidden = false;
  }

  async function probeVoices() {
    if (isAndroidApp()) {
      populateAndroidEngineSelect();
      if (hasAndroidEdgeTts() && prefs.androidSource === 'edge') {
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
      if (androidSettingsBtn) androidSettingsBtn.hidden = hasVi;
      availableVoices = nativeVoices;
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

  function populateVoiceSelect() {
    populatePresetSelect();
    if (voiceSelect) {
      fillGroupedVoiceOptions(voiceSelect, availableVoices, 'Tự động (theo ngôn ngữ)');
      voiceSelect.value = prefs.voice;
      if (voiceSelect.value !== prefs.voice) {
        voiceSelect.value = 'auto';
        prefs = saveTtsPrefs({ voice: 'auto' });
      }
    }
    if (dstVoiceSelect) {
      const viVoices = availableVoices.filter((v) => v && (v.lang === 'vi' || v.lang === 'multi' || v.multilingual));
      fillGroupedVoiceOptions(dstVoiceSelect, viVoices.length ? viVoices : availableVoices, 'Giọng dịch: Tự động (Việt)');
      dstVoiceSelect.value = prefs.dstVoice;
      if (dstVoiceSelect.value !== prefs.dstVoice) {
        dstVoiceSelect.value = 'auto';
        prefs = saveTtsPrefs({ dstVoice: 'auto' });
      }
    }
  }

  function selectedVoiceSupportsPitch() {
    const activeVoiceId = prefs.readMode === 'dst'
      ? (prefs.dstVoice !== 'auto' ? prefs.dstVoice : (prefs.voice !== 'auto' ? prefs.voice : 'vi-VN-HoaiMyNeural'))
      : (prefs.voice !== 'auto' ? prefs.voice : '');
    if (!activeVoiceId) return true;
    const hit = availableVoices.find((v) => v.id === activeVoiceId);
    if (hit && hit.supportsPitch === false) return false;
    if (activeVoiceId.startsWith('vi-VN-')) return false;
    return true;
  }

  function syncUI() {
    if (playerEl) {
      playerEl.classList.toggle('is-playing', playing && !paused && !loading);
    }
    if (badgeEl) {
      const isFb = engineUsed === 'webspeech';
      badgeEl.classList.toggle('is-fallback', isFb);
      badgeEl.textContent = engineUsed === 'android'
        ? 'Android TTS'
        : (isFb ? 'Web Speech' : (isAndroidApp() ? 'Edge Neural' : 'edge-tts Neural'));
    }
    const total = queue.length;
    const humanIdx = total ? idx + 1 : 0;
    const modeLabel = READ_MODE_LABELS[prefs.readMode] || 'Chỉ gốc';
    if (counterEl) counterEl.textContent = total ? `Đoạn ${humanIdx} / ${total}` : 'Sẵn sàng';
    if (speedBtn) speedBtn.textContent = `${prefs.speed}×`;
    if (pitchBtn) {
      const canPitch = selectedVoiceSupportsPitch();
      pitchBtn.textContent = canPitch ? pitchToEdgeHz(prefs.pitch) : '0Hz';
      pitchBtn.classList.toggle('is-muted', !canPitch);
      pitchBtn.title = canPitch
        ? 'Độ trầm/bổng (Hz) — bấm để đổi mức'
        : 'Giọng vi-VN bản xứ chỉ hỗ trợ 0Hz; hãy chọn giọng Đa ngữ để chỉnh Pitch';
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
    const overallFrac = total ? (idx + (currentDurationMs > 0 ? Math.min(1, (audio.currentTime * 1000) / currentDurationMs) : 0)) / total : 0;
    if (lineFill) lineFill.style.width = `${Math.round(Math.max(0, Math.min(1, overallFrac)) * 100)}%`;
    const isOpenNow = Boolean(playerEl && !playerEl.hidden);
    document.body.classList.toggle('tts-open', isOpenNow);
    onActiveChange?.(isOpenNow);
  }

  function setActiveParagraphEl(el) {
    if (activeEl && activeEl !== el) {
      try { activeEl.classList.remove('ttv-tts-active'); } catch (_) {}
    }
    activeEl = el || null;
    if (activeEl) {
      try {
        activeEl.classList.add('ttv-tts-active');
        activeEl.scrollIntoView({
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
          if (engineUsed === 'edge' && Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = Math.max(0, w.offsetMs / 1000);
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
          if (engineUsed === 'edge' && wordObj.offsetMs !== undefined && Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = Math.max(0, wordObj.offsetMs / 1000);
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
    const dur = currentDurationMs || (audio.duration ? audio.duration * 1000 : 1);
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

  function startRafLoop() {
    cancelAnimationFrame(rafId);
    const tick = () => {
      if (!playing || paused || engineUsed !== 'edge') return;
      paintKaraoke(audio.currentTime * 1000);
      syncUI();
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
        return splitPdfChunks(txt).map((chunk) => ({ text: chunk, el: null, isDst: false }));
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
      return items;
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
        return items;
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
      return items;
    }

    const hasInlineDst = prefs.readMode === 'both' && srcEls.some((el) => {
      const next = el.nextElementSibling;
      return next?.classList?.contains('ttv-bi-dst') && !next.classList.contains('is-loading') && !next.classList.contains('is-err');
    });

    if (prefs.readMode === 'both' && !hasInlineDst) {
      const cached = await loadCachedChapterTranslations();
      if (cached.length) {
        const sourceItems = srcEls.map((el) => ({ text: el.textContent || '', el }));
        return buildTtsQueueFromCached({
          readMode: 'both',
          sourceItems,
          cachedRecords: cached,
          chunkMaxLen: 520
        });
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
    return items;
  }

  /* ---- Synthesis (edge-tts + prefetch) ---- */

  async function fetchEdgeAudio(text, voice, rate, pitch, signal) {
    const key = makeChunkKey(text, voice, rate, pitch);
    if (blobCache.has(key)) return blobCache.get(key);
    let data;
    if (isAndroidApp() && hasAndroidEdgeTts() && prefs.androidSource === 'edge') {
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
    const entry = { url, words: Array.isArray(data.words) ? data.words : [] };
    cachePut(key, entry);
    return entry;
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

  function prefetchNext(nextIdx) {
    clearTimeout(prefetchTimer);
    if (!serverHasEdge || nextIdx >= queue.length) return;
    prefetchTimer = setTimeout(() => {
      if (!playing || paused || !serverHasEdge || nextIdx >= queue.length) return;
      prefetchAbort?.abort();
      prefetchAbort = new AbortController();
      const item = queue[nextIdx];
      const voice = resolveVoiceForItem(item, prefs);
      const { rateStr, pitchStr } = getEffectiveProsody(prefs, item.text);
      const key = makeChunkKey(item.text, voice, rateStr, pitchStr);
      if (blobCache.has(key)) return;
      fetchEdgeAudio(item.text, voice, rateStr, pitchStr, prefetchAbort.signal).catch(() => {});
    }, 600);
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
        playing = false;
        paused = false;
        ringWraps.forEach((r) => r.style.setProperty('--tts-p', '1'));
        setActiveParagraphEl(null);
        syncUI();
        onToast?.('Đã đọc hết đoạn văn bản');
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
        playing = false;
        paused = false;
        setActiveParagraphEl(null);
        syncUI();
        onToast?.('Đã đọc hết đoạn văn bản');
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
    stopRafLoop();
    activeAbort?.abort();
    activeAbort = null;
    try { window.speechSynthesis?.cancel(); } catch (_) {}
    if (isAndroidApp()) {
      activeAndroidUtteranceId = '';
      androidTtsStop();
    }
    audio.pause();

    const item = queue[idx];
    setActiveParagraphEl(item.el);
    loading = true;
    playing = true;
    paused = false;
    ringWraps.forEach((r) => r.style.setProperty('--tts-p', '0'));
    setKaraokeStatus('Đang tạo giọng đọc…');
    syncUI();

    const canEdge = await probeVoices();
    if (canEdge) {
      const voice = resolveVoiceForItem(item, prefs);
      const eff = getEffectiveProsody(prefs, item.text);
      const { rateStr, pitchStr } = eff;
      currentPauseMs = eff.tone.pauseMs;
      activeAbort = new AbortController();
      try {
        const entry = await fetchEdgeAudio(item.text, voice, rateStr, pitchStr, activeAbort.signal);
        if (!playing || queue[idx] !== item) return;
        engineUsed = 'edge';
        currentDurationMs = 0;
        renderKaraokeWords(item.text, entry.words);
        audio.src = entry.url;
        audio.onloadedmetadata = () => {
          currentDurationMs = Number.isFinite(audio.duration) ? audio.duration * 1000 : 0;
          if (currentDurationMs > 0 && currentWords.length && currentWords[0].offsetMs === undefined) {
            interpolateWordTimings(currentWords, currentDurationMs);
          }
        };
        audio.onended = () => {
          stopRafLoop();
          if (!playing || paused) return;
          if (idx + 1 < queue.length) {
            scheduleNextParagraph(eff.tone.pauseMs);
          } else {
            playing = false;
            paused = false;
            ringWraps.forEach((r) => r.style.setProperty('--tts-p', '1'));
            setActiveParagraphEl(null);
            syncUI();
            onToast?.('Đã đọc xong chương hiện tại');
          }
        };
        try {
          await audio.play();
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
        prefetchNext(idx + 1);
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
        // Fallback ONLY for this single chunk; keep edge-tts enabled for the next paragraph!
        onToast?.(isAndroidApp()
          ? 'Mạng yếu / Edge Neural bận — tạm đọc bằng Android TTS'
          : 'Đoạn này edge-tts bận — tạm đọc bằng Web Speech');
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
    if (engineUsed === 'edge') audio.pause();
    else if (engineUsed === 'android') {
      activeAndroidUtteranceId = '';
      androidTtsStop();
    } else try { window.speechSynthesis?.pause(); } catch (_) {}
    syncUI();
  }

  function resume() {
    if (!playing || !paused) return;
    paused = false;
    if (engineUsed === 'edge') {
      audio.play().catch(() => {});
      startRafLoop();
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
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
    activeAbort?.abort();
    activeAbort = null;
    prefetchAbort?.abort();
    prefetchAbort = null;
    stopRafLoop();
    audio.pause();
    audio.removeAttribute('src');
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
  }

  function close() {
    stopPlayback();
    if (playerEl) playerEl.hidden = true;
    syncUI();
  }

  function clear() {
    stopPlayback();
    cacheClear();
    queue = [];
    idx = 0;
    if (playerEl) playerEl.hidden = true;
    document.body.classList.remove('tts-open');
    syncUI();
  }

  function onChapterChanged() {
    if (playerEl && !playerEl.hidden) {
      const hadPlay = playing && !paused;
      stopPlayback();
      cacheClear();
      queue = [];
      idx = 0;
      if (hadPlay) openAndStart({ autoPlay: true });
      else {
        setKaraokeStatus('Đã sang chương mới — bấm ▶ để đọc tiếp.');
        syncUI();
      }
    } else {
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

  speedBtn?.addEventListener('click', () => {
    const nextSpeed = SPEEDS.find((s) => s > prefs.speed + 1e-6) ?? SPEEDS[0];
    prefs = saveTtsPrefs({ speed: nextSpeed });
    syncUI();
    if (playing) {
      playCurrent();
    }
    onToast?.(`Tốc độ đọc: ${nextSpeed}×`);
  });

  androidEngineSelect?.addEventListener('change', () => {
    const pkg = androidEngineSelect.value || 'auto';
    if (playing) stopPlayback();
    if (pkg === ANDROID_EDGE_ENGINE_ID) {
      prefs = saveTtsPrefs({ androidSource: 'edge', voice: 'auto', dstVoice: 'auto' });
      probeVoices();
      syncUI();
      onToast?.('Đã chọn Microsoft Edge Neural (22 giọng)');
      return;
    }
    prefs = saveTtsPrefs({ androidSource: 'native', voice: 'auto', dstVoice: 'auto' });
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

  pitchBtn?.addEventListener('click', () => {
    if (!selectedVoiceSupportsPitch()) {
      onToast?.('Giọng vi-VN bản xứ chỉ hỗ trợ 0Hz — chọn giọng Đa ngữ để chỉnh trầm/bổng');
      return;
    }
    const i = PITCH_VALUES.indexOf(prefs.pitch);
    const nextPitch = PITCH_VALUES[(i + 1) % PITCH_VALUES.length];
    prefs = saveTtsPrefs({ pitch: nextPitch });
    syncUI();
    if (playing) playCurrent();
    onToast?.(`Độ trầm/bổng: ${pitchToEdgeHz(nextPitch)}`);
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
      stopPlayback();
      document.body.classList.remove('tts-open');
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribeAndroidTts();
    }
  };
}
