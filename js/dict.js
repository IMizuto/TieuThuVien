/* Tiểu Thư Viện — Hybrid Hán-Việt & Multilingual Dictionary (Phase 2 · Step 3)
 *
 * Strategy (light on 8 GB RAM, Zero-PII Luật 91/2025/QH15):
 *  - Lazy-loads `data/hanviet-core.json` (Unicode Unihan kVietnamese, Unicode License v3)
 *    ONLY on first CJK lookup; never bloats startup or SW precache.
 *  - Online free APIs (Free Dictionary API, Wiktionary REST, Jisho) run ONLY on explicit
 *    user tap with 6s timeout and cache results in IndexedDB `dictCache`.
 */

import { getDictCache, putDictCache } from './db.js';
import { fetchExternalSource } from './android-bridge.js';

export const MAX_DICT_LEN = 80;
const HAN_RE = /\p{Script=Han}/u;
const KANA_RE = /[\u3040-\u30ff]/;
const HANGUL_RE = /[\uac00-\ud7af]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;
const EN_WORD_RE = /^[A-Za-z][A-Za-z'’-]*$/;

let hanvietPromise = null;
let hanvietMap = null;

/** Detect dominant language/script of a selected lookup term. */
export function detectDictLang(raw = '') {
  const s = String(raw || '').trim();
  if (KANA_RE.test(s)) return 'ja';
  if (HAN_RE.test(s)) return 'zh';
  if (HANGUL_RE.test(s)) return 'ko';
  if (CYRILLIC_RE.test(s)) return 'ru';
  if (/[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9áàãéèíìóòõúùýỳ]/.test(s)) return 'vi';
  if (EN_WORD_RE.test(s)) return 'en';
  return 'auto';
}

export function cleanDictTerm(raw = '') {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,;:!?()[\]{}"'“”‘’《》〈〉「」『』、。，；：！？—–-]+|[\s.,;:!?()[\]{}"'“”‘’《》〈〉「」『』、。，；：！？—–-]+$/g, '')
    .trim()
    .slice(0, MAX_DICT_LEN);
}

/** Lazy-load compact Hán-Việt table once per session (cached by SW runtime `ttv-dict-v1`). */
export async function loadHanVietMap() {
  if (hanvietMap) return hanvietMap;
  if (!hanvietPromise) {
    hanvietPromise = fetch('./data/hanviet-core.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        hanvietMap = (json && typeof json.c === 'object') ? json.c : {};
        return hanvietMap;
      })
      .catch((err) => {
        hanvietPromise = null;
        throw err;
      });
  }
  return hanvietPromise;
}

/** Pure helper: decompose a string of CJK characters against a provided `hvMap`. */
export function lookupHanVietLocal(rawText, hvMap) {
  const chars = Array.from(String(rawText || ''));
  const breakdown = [];
  const joinedParts = [];
  for (const ch of chars) {
    if (!HAN_RE.test(ch)) continue;
    const rec = hvMap?.[ch];
    if (!rec) {
      breakdown.push({ ch, hv: '?', pinyin: '', gloss: '' });
      joinedParts.push('?');
      continue;
    }
    const hvRaw = Array.isArray(rec) ? (rec[0] || '') : String(rec || '');
    const pinyin = Array.isArray(rec) ? (rec[1] || '') : '';
    const gloss = Array.isArray(rec) ? (rec[2] || '') : '';
    const primary = hvRaw.split('/')[0].trim();
    breakdown.push({ ch, hv: hvRaw, pinyin, gloss });
    joinedParts.push(primary || '?');
  }
  if (!breakdown.length) return null;
  const joined = joinedParts.join(' ').trim();
  const display = joined ? joined.charAt(0).toUpperCase() + joined.slice(1) : '';
  return { hanviet: display, chars: breakdown };
}

function withTimeout(parentSignal, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onParent = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener('abort', onParent, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParent);
    }
  };
}

async function fetchJsonSafe(url, signal) {
  const t = withTimeout(signal, 6000);
  try {
    const res = await fetch(url, { signal: t.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    t.cleanup();
  }
}

async function fetchFreeDictionary(word, signal) {
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`;
  const data = await fetchJsonSafe(url, signal);
  const first = Array.isArray(data) ? data[0] : null;
  if (!first) return null;
  const phonetic = first.phonetic || (first.phonetics || []).find((p) => p?.text)?.text || '';
  const entries = [];
  for (const m of (first.meanings || []).slice(0, 3)) {
    const defs = (m.definitions || []).slice(0, 2).map((d) => ({
      def: String(d.definition || '').trim(),
      example: String(d.example || '').trim()
    })).filter((d) => d.def);
    if (defs.length) {
      entries.push({ pos: String(m.partOfSpeech || '').trim(), defs });
    }
  }
  return entries.length ? { phonetic, entries, source: 'Free Dictionary API' } : null;
}

async function fetchWiktionarySummary(word, langHost = 'vi', signal) {
  const slug = encodeURIComponent(word.replace(/\s+/g, '_'));
  const url = `https://${langHost}.wiktionary.org/api/rest_v1/page/summary/${slug}`;
  const data = await fetchJsonSafe(url, signal);
  const extract = String(data?.extract || '').replace(/\s+/g, ' ').trim();
  if (!extract) return null;
  return {
    phonetic: '',
    entries: [{ pos: data?.description || 'Wiktionary', defs: [{ def: extract.slice(0, 320), example: '' }] }],
    source: `${langHost}.wiktionary.org`
  };
}

async function fetchJisho(word, signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const url = `https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(word)}`;
  const resp = await fetchExternalSource({ url, accept: 'application/json', charset: 'utf-8' });
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!resp || resp.blocked || Number(resp.status) >= 400 || !resp.body) return null;
  let data = null;
  try {
    data = JSON.parse(resp.body);
  } catch (_) {
    return null;
  }
  const item = Array.isArray(data?.data) ? data.data[0] : null;
  if (!item) return null;
  const jp = item.japanese?.[0] || {};
  const reading = jp.reading || '';
  const entries = (item.senses || []).slice(0, 3).map((s) => ({
    pos: (s.parts_of_speech || []).slice(0, 2).join(', '),
    defs: [{ def: (s.english_definitions || []).join('; '), example: '' }]
  })).filter((e) => e.defs[0].def);
  return entries.length ? { phonetic: reading, entries, source: 'Jisho' } : null;
}

/**
 * Main hybrid lookup entry point.
 * Returns { word, lang, hanviet, chars, phonetic, entries, source, fromCache, onlineError }.
 */
export async function lookupTerm(rawText, { signal, includeOnline = true } = {}) {
  const word = cleanDictTerm(rawText);
  if (!word) return null;

  const lang = detectDictLang(word);
  const cacheKey = `${lang}:${word.toLowerCase()}`;
  const result = {
    word,
    lang,
    hanviet: '',
    chars: [],
    phonetic: '',
    entries: [],
    source: '',
    fromCache: false,
    onlineError: ''
  };

  // 1) Offline Hán-Việt instant path for CJK / Japanese Kanji
  if (lang === 'zh' || lang === 'ja' || HAN_RE.test(word)) {
    try {
      const hvMap = await loadHanVietMap();
      const hv = lookupHanVietLocal(word, hvMap);
      if (hv) {
        result.hanviet = hv.hanviet;
        result.chars = hv.chars;
        result.source = 'Hán-Việt (Unihan offline)';
      }
    } catch (_) {
      result.onlineError = 'Không tải được bảng Hán-Việt cục bộ';
    }
  }

  // 2) Check IndexedDB dictCache before hitting online APIs
  let cached = null;
  try {
    cached = await getDictCache(cacheKey);
  } catch (_) {}
  if (cached && Array.isArray(cached.entries) && cached.entries.length) {
    result.phonetic = cached.phonetic || '';
    result.entries = cached.entries;
    result.source = result.hanviet ? `${result.source} + ${cached.source || 'Cache'}` : (cached.source || 'Cache cục bộ');
    result.fromCache = true;
    return result;
  }

  if (!includeOnline) return result;

  // 3) Online enrichment (only on explicit user tap; graceful offline fallback)
  let online = null;
  try {
    if (lang === 'en') {
      online = await fetchFreeDictionary(word, signal);
      if (!online) online = await fetchWiktionarySummary(word, 'vi', signal).catch(() => null);
    } else if (lang === 'ja') {
      online = await fetchJisho(word, signal).catch(() => null);
      if (!online) online = await fetchWiktionarySummary(word, 'en', signal).catch(() => null);
    } else if (lang === 'vi') {
      online = await fetchWiktionarySummary(word, 'vi', signal).catch(() => null);
    } else {
      online = await fetchWiktionarySummary(word, 'vi', signal).catch(() => null);
      if (!online) online = await fetchWiktionarySummary(word, 'en', signal).catch(() => null);
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    result.onlineError = navigator.onLine === false
      ? 'Đang offline (hiển thị kết quả cục bộ nếu có)'
      : 'Không kết nối được từ điển online';
  }

  if (online && online.entries?.length) {
    result.phonetic = online.phonetic || '';
    result.entries = online.entries;
    result.source = result.hanviet ? `${result.source} + ${online.source}` : online.source;
    putDictCache({
      key: cacheKey,
      word,
      lang,
      hanviet: result.hanviet,
      phonetic: result.phonetic,
      entries: result.entries,
      source: online.source
    }).catch(() => {});
  } else if (!result.hanviet && !result.onlineError) {
    result.onlineError = 'Chưa tìm thấy mục từ phù hợp. Bạn có thể bấm Dịch hoặc Giải thích AI.';
  }

  return result;
}
