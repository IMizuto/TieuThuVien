/* Tiểu Thư Viện — Multi-Provider TTS Adapters (Phase 20 · Step 20.2)
 * Providers:
 *   - edge:   Microsoft Edge Neural (via server.py /api/tts or NativeEdgeTtsClient.kt)
 *   - google: Google Translate TTS (free, zero-key, via /api/tts/google or NativeHttpBridge)
 *   - gemini: Gemini 3.8 Flash / Flash-Lite TTS (BYOK, Interactions API /v1beta/interactions)
 *   - openai: OpenAI / Custom TTS (/v1/audio/speech — OpenAI, Kokoro-FastAPI, AllTalk, etc.)
 *   - device: Android native TextToSpeech / browser Web Speech API
 * Zero-PII / Local-First (Luật 91/2025/QH15): API keys are NEVER stored in ttv.ttsCustomCfg
 * and are masked out of every error message shown in the UI.
 */

import { detectSourceLang, validateCustomBaseUrl } from './translate.js';
import {
  isAndroidApp,
  hasAndroidGoogleTts,
  androidGoogleTtsSynthesize,
  postLlmViaLocalProxy
} from './android-bridge.js';

export const TTS_PROVIDERS = ['edge', 'google', 'gemini', 'openai', 'device'];

export const TTS_PROVIDER_LABELS = {
  edge: 'Edge Neural (Miễn phí · 22 giọng)',
  google: 'Google Translate TTS (Miễn phí · Nhanh)',
  gemini: 'Gemini 3.8 TTS (BYOK)',
  openai: 'OpenAI / Custom TTS (BYOK · Local)',
  device: 'Giọng máy (Android / Web Speech)'
};

export const TTS_PROVIDER_BADGES = {
  edge: 'Edge Neural',
  google: 'Google TTS',
  gemini: 'Gemini TTS',
  openai: 'OpenAI TTS',
  device: 'Giọng máy'
};

export const GOOGLE_TTS_VOICES = [
  { id: 'vi', lang: 'vi', label: 'Tiếng Việt (Google)', supportsPitch: false },
  { id: 'en', lang: 'en', label: 'English (Google)', supportsPitch: false },
  { id: 'zh-CN', lang: 'zh', label: '中文 Giản thể (Google)', supportsPitch: false },
  { id: 'ja', lang: 'ja', label: '日本語 (Google)', supportsPitch: false },
  { id: 'ko', lang: 'ko', label: '한국어 (Google)', supportsPitch: false },
  { id: 'fr', lang: 'fr', label: 'Français (Google)', supportsPitch: false },
  { id: 'de', lang: 'de', label: 'Deutsch (Google)', supportsPitch: false },
  { id: 'es', lang: 'es', label: 'Español (Google)', supportsPitch: false },
  { id: 'ru', lang: 'ru', label: 'Русский (Google)', supportsPitch: false }
];

export const GEMINI_TTS_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts'
];

export const GEMINI_TTS_VOICES = [
  { id: 'Kore', lang: 'multi', label: 'Kore (Nữ · Rõ ràng · Đa ngữ)', multilingual: true, supportsPitch: false },
  { id: 'Puck', lang: 'multi', label: 'Puck (Nam · Tươi vui · Đa ngữ)', multilingual: true, supportsPitch: false },
  { id: 'Charon', lang: 'multi', label: 'Charon (Nam · Trầm ổn · Kể chuyện)', multilingual: true, supportsPitch: false },
  { id: 'Zephyr', lang: 'multi', label: 'Zephyr (Nữ · Sáng · Tự nhiên)', multilingual: true, supportsPitch: false },
  { id: 'Fenrir', lang: 'multi', label: 'Fenrir (Nam · Mạnh mẽ · Tiên hiệp)', multilingual: true, supportsPitch: false },
  { id: 'Aoede', lang: 'multi', label: 'Aoede (Nữ · Nhẹ nhàng · Ngôn tình)', multilingual: true, supportsPitch: false },
  { id: 'Leda', lang: 'multi', label: 'Leda (Nữ · Trẻ trung · Light Novel)', multilingual: true, supportsPitch: false },
  { id: 'Orus', lang: 'multi', label: 'Orus (Nam · Ấm áp · Audiobook)', multilingual: true, supportsPitch: false }
];

export const OPENAI_TTS_VOICES = [
  { id: 'alloy', lang: 'multi', label: 'Alloy (Trung tính · Tự nhiên)', multilingual: true, supportsPitch: false },
  { id: 'ash', lang: 'multi', label: 'Ash (Nam · Ấm áp)', multilingual: true, supportsPitch: false },
  { id: 'ballad', lang: 'multi', label: 'Ballad (Nam · Kể chuyện)', multilingual: true, supportsPitch: false },
  { id: 'coral', lang: 'multi', label: 'Coral (Nữ · Tươi sáng)', multilingual: true, supportsPitch: false },
  { id: 'echo', lang: 'multi', label: 'Echo (Nam · Trầm)', multilingual: true, supportsPitch: false },
  { id: 'fable', lang: 'multi', label: 'Fable (Biểu cảm · Truyện)', multilingual: true, supportsPitch: false },
  { id: 'nova', lang: 'multi', label: 'Nova (Nữ · Năng động)', multilingual: true, supportsPitch: false },
  { id: 'onyx', lang: 'multi', label: 'Onyx (Nam · Uy lực)', multilingual: true, supportsPitch: false },
  { id: 'sage', lang: 'multi', label: 'Sage (Nữ · Điềm tĩnh)', multilingual: true, supportsPitch: false },
  { id: 'shimmer', lang: 'multi', label: 'Shimmer (Nữ · Dịu dàng)', multilingual: true, supportsPitch: false },
  { id: 'verse', lang: 'multi', label: 'Verse (Đa sắc thái)', multilingual: true, supportsPitch: false }
];

const CUSTOM_TTS_CFG_KEY = 'ttv.ttsCustomCfg';
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const DEFAULT_CUSTOM_TTS_CFG = {
  geminiModel: 'gemini-3.8-flash-lite-tts',
  openaiBaseUrl: '',
  openaiModel: 'gpt-4o-mini-tts',
  openaiCustomVoice: ''
};

export function loadCustomTtsConfig() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(CUSTOM_TTS_CFG_KEY) || '{}') || {};
  } catch (_) {}
  const geminiModel = GEMINI_TTS_MODELS.includes(saved.geminiModel)
    ? saved.geminiModel
    : DEFAULT_CUSTOM_TTS_CFG.geminiModel;
  return {
    geminiModel,
    openaiBaseUrl: typeof saved.openaiBaseUrl === 'string' ? saved.openaiBaseUrl.trim() : '',
    openaiModel: (typeof saved.openaiModel === 'string' && saved.openaiModel.trim())
      ? saved.openaiModel.trim()
      : DEFAULT_CUSTOM_TTS_CFG.openaiModel,
    openaiCustomVoice: typeof saved.openaiCustomVoice === 'string' ? saved.openaiCustomVoice.trim() : ''
  };
}

export function saveCustomTtsConfig(patch = {}) {
  const cur = loadCustomTtsConfig();
  const merged = {
    geminiModel: GEMINI_TTS_MODELS.includes(patch.geminiModel)
      ? patch.geminiModel
      : cur.geminiModel,
    openaiBaseUrl: patch.openaiBaseUrl !== undefined
      ? String(patch.openaiBaseUrl || '').trim()
      : cur.openaiBaseUrl,
    openaiModel: patch.openaiModel !== undefined
      ? (String(patch.openaiModel || '').trim() || DEFAULT_CUSTOM_TTS_CFG.openaiModel)
      : cur.openaiModel,
    openaiCustomVoice: patch.openaiCustomVoice !== undefined
      ? String(patch.openaiCustomVoice || '').trim()
      : cur.openaiCustomVoice
  };
  // Never store secrets in ttv.ttsCustomCfg
  try {
    localStorage.setItem(CUSTOM_TTS_CFG_KEY, JSON.stringify(merged));
  } catch (_) {}
  return merged;
}

export function maskTtsErrorMessage(err, secrets = []) {
  let msg = typeof err === 'string' ? err : String(err?.message || err || 'Lỗi tổng hợp âm thanh');
  for (const s of Array.isArray(secrets) ? secrets : []) {
    const clean = String(s || '').trim();
    if (clean.length >= 6) {
      msg = msg.split(clean).join('[REDACTED]');
    }
  }
  msg = msg.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED]');
  msg = msg.replace(/\bsk-[0-9A-Za-z_-]{12,}\b/g, '[REDACTED]');
  return msg.slice(0, 260);
}

export function splitGoogleTtsChunks(text, maxLen = 180) {
  const cap = Math.max(20, Math.min(200, Math.floor(Number(maxLen) || 180)));
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= cap) return [clean];

  const hardSplit = (str) => {
    const parts = [];
    for (let i = 0; i < str.length; i += cap) {
      const piece = str.slice(i, i + cap).trim();
      if (piece) parts.push(piece);
    }
    return parts;
  };

  const splitByDelims = (str, re) => {
    const out = [];
    const tokens = str.split(re).filter((t) => t && t.trim());
    let cur = '';
    for (const raw of tokens) {
      const tok = raw.trim();
      if (!tok) continue;
      if (tok.length > cap) {
        if (cur) { out.push(cur); cur = ''; }
        out.push(...hardSplit(tok));
        continue;
      }
      const joined = cur ? `${cur} ${tok}` : tok;
      if (joined.length <= cap) {
        cur = joined;
      } else {
        if (cur) out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);
    return out;
  };

  // Pass 1: sentence boundaries
  const sentenceParts = clean.match(/[^.?!。！？；;]+[.?!。！？；;]?/g) || [clean];
  const chunks = [];
  let buf = '';
  for (const raw of sentenceParts) {
    const s = raw.trim();
    if (!s) continue;
    if (s.length > cap) {
      if (buf) { chunks.push(buf); buf = ''; }
      // Pass 2: commas / spaces
      const subParts = splitByDelims(s, /(?<=[,，、:：;；])\s*|\s+/);
      chunks.push(...subParts);
      continue;
    }
    const next = buf ? `${buf} ${s}` : s;
    if (next.length <= cap) {
      buf = next;
    } else {
      if (buf) chunks.push(buf);
      buf = s;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.filter(Boolean);
}

export function stripId3v2Header(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 10) return bytes;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return bytes; // 'ID3'
  const syncsafe =
    ((bytes[6] & 0x7f) << 21) |
    ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) |
    (bytes[9] & 0x7f);
  const offset = 10 + syncsafe;
  return offset < bytes.length ? bytes.subarray(offset) : new Uint8Array(0);
}

export function concatMp3Chunks(chunkByteArrays = []) {
  const cleaned = [];
  let total = 0;
  for (let i = 0; i < chunkByteArrays.length; i++) {
    const raw = chunkByteArrays[i];
    if (!(raw instanceof Uint8Array) || raw.length === 0) continue;
    const part = i === 0 ? raw : stripId3v2Header(raw);
    if (part.length === 0) continue;
    cleaned.push(part);
    total += part.length;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of cleaned) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

export function pcm16ToWavBytes(pcmBytes, sampleRate = 24000, channels = 1) {
  const src = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(0);
  // Return verbatim if already a RIFF/WAVE container
  if (
    src.length >= 12 &&
    src[0] === 0x52 && src[1] === 0x49 && src[2] === 0x46 && src[3] === 0x46 &&
    src[8] === 0x57 && src[9] === 0x41 && src[10] === 0x56 && src[11] === 0x45
  ) {
    return src;
  }
  const dataSize = src.length;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const out = new Uint8Array(44 + dataSize);
  const dv = new DataView(out.buffer);
  const writeAscii = (off, s) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  dv.setUint32(16, 16, true); // PCM chunk size
  dv.setUint16(20, 1, true);  // AudioFormat = PCM
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  dv.setUint32(40, dataSize, true);
  out.set(src, 44);
  return out;
}

export function extractGeminiAudioFromResponse(json) {
  if (!json || typeof json !== 'object') return null;
  // 1. Official Interactions API: steps[].content[] where step.type === 'model_output'
  if (Array.isArray(json.steps)) {
    for (let i = json.steps.length - 1; i >= 0; i--) {
      const step = json.steps[i];
      if (!step || step.type !== 'model_output' || !Array.isArray(step.content)) continue;
      for (let j = step.content.length - 1; j >= 0; j--) {
        const item = step.content[j];
        if (item?.type === 'audio' && typeof item.data === 'string' && item.data) {
          return { data: item.data, mimeType: String(item.mime_type || item.mimeType || 'audio/wav') };
        }
      }
    }
  }
  // 2. Compact Interactions shape: outputs[] / output_audio
  if (json.output_audio?.data) {
    return {
      data: String(json.output_audio.data),
      mimeType: String(json.output_audio.mime_type || json.output_audio.mimeType || 'audio/wav')
    };
  }
  if (Array.isArray(json.outputs)) {
    for (let i = json.outputs.length - 1; i >= 0; i--) {
      const item = json.outputs[i];
      if (item?.type === 'audio' && typeof item.data === 'string' && item.data) {
        return { data: item.data, mimeType: String(item.mime_type || item.mimeType || 'audio/wav') };
      }
    }
  }
  // 3. Legacy generateContent shape fallback: candidates[0].content.parts[].inlineData
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline?.data && typeof inline.data === 'string') {
        return {
          data: inline.data,
          mimeType: String(inline.mimeType || inline.mime_type || 'audio/l16;rate=24000')
        };
      }
    }
  }
  return null;
}

const PRESET_STYLE_HINTS = {
  natural: 'natural clear reading voice',
  story: 'warm calm audiobook narration',
  xianxia: 'calm epic storytelling voice',
  romance: 'warm gentle expressive voice',
  lightnovel: 'lively friendly expressive voice',
  mystery: 'low suspenseful deliberate voice',
  night: 'soft calm late-night whisper',
  study: 'crisp clear steady pace'
};

const TONE_STYLE_HINTS = {
  heading: 'measured chapter title',
  'dialogue-intense': 'expressive urgent dialogue',
  'dialogue-question': 'curious questioning dialogue',
  'dialogue-soft': 'soft hesitant dialogue',
  dialogue: 'natural character dialogue',
  exclaim: 'energetic emphatic',
  question: 'rising curious tone',
  pensive: 'slow thoughtful reflective'
};

export function buildGeminiTtsStylePrompt(presetId = 'natural', toneKind = 'narration') {
  const base = PRESET_STYLE_HINTS[presetId] || PRESET_STYLE_HINTS.natural;
  const tone = TONE_STYLE_HINTS[toneKind] || '';
  return tone ? `${base}, ${tone}` : base;
}

export function resolveOpenAiTtsEndpoint(rawBaseUrl = '') {
  const clean = String(rawBaseUrl || '').trim();
  if (!clean) {
    return { ok: true, url: 'https://api.openai.com/v1/audio/speech', isLocal: false, error: '' };
  }
  const check = validateCustomBaseUrl(clean);
  if (!check.ok) {
    return { ok: false, url: '', isLocal: false, error: check.error };
  }
  const parsed = new URL(check.baseUrl);
  const host = parsed.hostname.toLowerCase();
  const isLocal = parsed.protocol === 'http:' || ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host);
  const base = check.baseUrl.replace(/\/+$/, '');
  const url = base.endsWith('/audio/speech') ? base : `${base}/audio/speech`;
  return { ok: true, url, isLocal, error: '' };
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function normalizeGoogleLangFromDetect(detected) {
  const d = String(detected || '').toLowerCase();
  if (d.startsWith('zh')) return 'zh-CN';
  if (d.startsWith('ja')) return 'ja';
  if (d.startsWith('ko')) return 'ko';
  if (d.startsWith('en')) return 'en';
  return 'vi';
}

export async function synthesizeGoogleTts({ text, lang = 'auto', signal, fetchImpl = fetch } = {}) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('Thiếu nội dung chữ đọc được');
  const tl = (!lang || lang === 'auto')
    ? normalizeGoogleLangFromDetect(detectSourceLang(clean))
    : String(lang);
  const chunks = splitGoogleTtsChunks(clean, 180);
  const byteParts = [];
  for (const chunk of chunks) {
    if (signal?.aborted) {
      const err = new Error('Đã hủy');
      err.name = 'AbortError';
      throw err;
    }
    let data;
    if (isAndroidApp() && hasAndroidGoogleTts()) {
      data = await androidGoogleTtsSynthesize({ text: chunk, lang: tl, signal });
    } else {
      const res = await fetchImpl('./api/tts/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ text: chunk, lang: tl })
      });
      if (!res.ok) {
        let msg = `Google TTS HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch (_) {}
        throw new Error(msg);
      }
      data = await res.json();
    }
    if (!data?.ok || !data?.audioBase64) throw new Error(data?.error || 'Google TTS trả audio rỗng');
    byteParts.push(base64ToBytes(data.audioBase64));
  }
  const merged = concatMp3Chunks(byteParts);
  const blob = new Blob([merged], { type: 'audio/mpeg' });
  return { url: URL.createObjectURL(blob), words: [] };
}

export async function synthesizeGeminiTts({
  text,
  voice = 'Kore',
  model = 'gemini-3.8-flash-lite-tts',
  style = '',
  apiKey = '',
  signal,
  fetchImpl = fetch
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) {
    const err = new Error('Chưa nhập Gemini API key — vào Cài đặt → Dịch AI & Ngôn ngữ để nhập khóa.');
    err.code = 'missing_key';
    throw err;
  }
  const contentBlock = { type: 'text', text: String(text || '').trim() };
  if (style && String(style).trim()) {
    contentBlock.annotations = [{ type: 'speech_metadata', style: String(style).trim() }];
  }
  const bodyObj = {
    model: GEMINI_TTS_MODELS.includes(model) ? model : DEFAULT_CUSTOM_TTS_CFG.geminiModel,
    input: [{ type: 'user_input', content: [contentBlock] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: String(voice || 'Kore') }] }
  };
  const headers = { 'x-goog-api-key': key, 'Content-Type': 'application/json' };
  const bodyStr = JSON.stringify(bodyObj);

  let res = null;
  if (isAndroidApp()) {
    res = await postLlmViaLocalProxy({ url: GEMINI_INTERACTIONS_URL, headers, body: bodyStr, signal, fetchImpl });
  }
  if (!res) {
    try {
      res = await fetchImpl(GEMINI_INTERACTIONS_URL, { method: 'POST', headers, body: bodyStr, signal });
    } catch (netErr) {
      if (netErr?.name === 'AbortError') throw netErr;
      const proxied = await postLlmViaLocalProxy({ url: GEMINI_INTERACTIONS_URL, headers, body: bodyStr, signal, fetchImpl });
      if (!proxied) throw new Error(maskTtsErrorMessage(netErr, [key]));
      res = proxied;
    }
  }
  if (!res.ok) {
    let errText = '';
    try { errText = await res.text(); } catch (_) {}
    throw new Error(maskTtsErrorMessage(`Gemini TTS HTTP ${res.status}: ${errText}`, [key]));
  }
  const json = await res.json();
  const audio = extractGeminiAudioFromResponse(json);
  if (!audio?.data) {
    throw new Error('Gemini TTS không trả dữ liệu âm thanh');
  }
  const rawBytes = base64ToBytes(audio.data);
  const lowMime = String(audio.mimeType || '').toLowerCase();
  const isPcm = lowMime.includes('l16') || lowMime.includes('pcm');
  const rateMatch = lowMime.match(/rate=(\d+)/);
  const sampleRate = rateMatch ? Math.max(8000, Math.min(48000, Number(rateMatch[1]) || 24000)) : 24000;
  const finalBytes = isPcm ? pcm16ToWavBytes(rawBytes, sampleRate, 1) : rawBytes;
  const finalMime = isPcm ? 'audio/wav' : (lowMime.split(';')[0] || 'audio/wav');
  const blob = new Blob([finalBytes], { type: finalMime });
  return { url: URL.createObjectURL(blob), words: [] };
}

export async function synthesizeOpenAiTts({
  text,
  voice = 'alloy',
  model = 'gpt-4o-mini-tts',
  speed = 1,
  baseUrl = '',
  apiKey = '',
  signal,
  fetchImpl = fetch
} = {}) {
  const target = resolveOpenAiTtsEndpoint(baseUrl);
  if (!target.ok) {
    throw new Error(target.error || 'URL nguồn OpenAI / Custom TTS không hợp lệ');
  }
  const key = String(apiKey || '').trim();
  if (!target.isLocal && !key) {
    const err = new Error('Chưa nhập OpenAI / Custom API key — vào Cài đặt → Dịch AI & Ngôn ngữ để nhập khóa.');
    err.code = 'missing_key';
    throw err;
  }
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const bodyStr = JSON.stringify({
    model: String(model || 'gpt-4o-mini-tts').trim() || 'gpt-4o-mini-tts',
    input: String(text || '').trim(),
    voice: String(voice || 'alloy').trim() || 'alloy',
    speed: Math.max(0.25, Math.min(4, Number(speed) || 1)),
    response_format: 'mp3'
  });

  let res = null;
  if (!target.isLocal && isAndroidApp()) {
    res = await postLlmViaLocalProxy({
      url: target.url,
      headers,
      body: bodyStr,
      responseMode: 'base64',
      signal,
      fetchImpl
    });
  }
  if (!res) {
    try {
      res = await fetchImpl(target.url, { method: 'POST', headers, body: bodyStr, signal });
    } catch (netErr) {
      if (netErr?.name === 'AbortError') throw netErr;
      if (!target.isLocal) {
        const proxied = await postLlmViaLocalProxy({
          url: target.url,
          headers,
          body: bodyStr,
          responseMode: 'base64',
          signal,
          fetchImpl
        });
        if (proxied) res = proxied;
      }
      if (!res) throw new Error(maskTtsErrorMessage(netErr, [key]));
    }
  }
  if (!res.ok) {
    let errText = '';
    try { errText = await res.text(); } catch (_) {}
    throw new Error(maskTtsErrorMessage(`OpenAI/Custom TTS HTTP ${res.status}: ${errText}`, [key]));
  }
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength < 64) {
    throw new Error('OpenAI / Custom TTS trả audio rỗng');
  }
  const mime = (res.headers?.get?.('content-type') || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg';
  const blob = new Blob([buf], { type: mime });
  return { url: URL.createObjectURL(blob), words: [] };
}
