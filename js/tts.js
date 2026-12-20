/* Tiểu Thư Viện — Hybrid TTS Engine (Step 4B)
 * Prefers server.py edge-tts (Neural MP3 + exact WordBoundary timestamps for #476 karaoke).
 * Gracefully falls back to browser Web Speech API when server.py is offline or fails.
 * Supports: TXT/MD/HTML, foliate-js chapter iframes, and PDF extracted page text.
 * Read modes: 'src' (bản gốc) | 'dst' (bản dịch .ttv-bi-dst) | 'both' (song ngữ xen kẽ).
 * Memory-safe for 8 GB RAM: prefetches at most 1 next paragraph, max 4 blob URLs in RAM.
 */

import { detectSourceLang } from './translate.js';
import {
  isAndroidApp,
  getAndroidTtsVoices,
  androidTtsSpeak,
  androidTtsStop,
  onAndroidTtsEvent
} from './android-bridge.js';

const TTS_PREFS_KEY = 'ttv.ttsPrefs';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const READ_MODES = ['src', 'dst', 'both'];
const READ_MODE_LABELS = {
  src: 'Gốc',
  dst: 'Dịch',
  both: 'Song ngữ'
};

const DEFAULT_VOICES = {
  vi: 'vi-VN-HoaiMyNeural',
  en: 'en-US-AriaNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural'
};

const FALLBACK_VOICES = [
  { id: 'vi-VN-HoaiMyNeural', lang: 'vi', label: 'Hoài My (Nữ · Việt)' },
  { id: 'vi-VN-NamMinhNeural', lang: 'vi', label: 'Nam Minh (Nam · Việt)' },
  { id: 'en-US-AriaNeural', lang: 'en', label: 'Aria (Nữ · Anh-Mỹ)' },
  { id: 'en-US-GuyNeural', lang: 'en', label: 'Guy (Nam · Anh-Mỹ)' },
  { id: 'en-GB-SoniaNeural', lang: 'en', label: 'Sonia (Nữ · Anh-Anh)' }
];

const isReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function loadTtsPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(TTS_PREFS_KEY) || '{}'); } catch (_) {}
  return {
    voice: saved.voice || 'auto',
    speed: SPEEDS.includes(Number(saved.speed)) ? Number(saved.speed) : 1,
    readMode: READ_MODES.includes(saved.readMode) ? saved.readMode : 'src'
  };
}

function saveTtsPrefs(patch) {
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

function resolveVoiceForText(text, prefVoice) {
  if (prefVoice && prefVoice !== 'auto') return prefVoice;
  const lang = detectSourceLang(text);
  return DEFAULT_VOICES[lang] || DEFAULT_VOICES.en;
}

function langCodeFromVoice(voice) {
  const m = String(voice || '').match(/^([a-z]{2}-[A-Z]{2})/);
  return m ? m[1] : 'vi-VN';
}

export function createTtsController({
  getActiveBook,
  getCurrentDocContext,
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

  const voiceSelect = document.getElementById('tts-voice');
  const speedBtn = document.getElementById('tts-speed');
  const modeBtn = document.getElementById('tts-mode');
  const btnCollapse = document.getElementById('tts-collapse');
  const btnExpand = document.getElementById('tts-expand');
  const btnClose = document.getElementById('tts-close');
  const miniClose = document.getElementById('tts-mini-close');
  const miniTitle = document.getElementById('tts-mini-title');
  const miniSub = document.getElementById('tts-mini-sub');

  let prefs = loadTtsPrefs();
  let serverHasEdge = null; // null = unchecked, true/false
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

  function makeChunkKey(text, voice, rate) {
    return `${voice}|${rate}|${text.length}|${text.slice(0, 48)}`;
  }

  async function probeVoices() {
    if (isAndroidApp()) {
      serverHasEdge = false;
      const nativeVoices = getAndroidTtsVoices();
      availableVoices = nativeVoices.length ? nativeVoices : FALLBACK_VOICES;
      populateVoiceSelect();
      return false;
    }
    if (serverHasEdge !== null) return serverHasEdge;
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

  function populateVoiceSelect() {
    if (!voiceSelect) return;
    voiceSelect.replaceChildren();
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = 'Tự động (Việt / Anh)';
    voiceSelect.append(autoOpt);
    availableVoices.forEach((v) => {
      const o = document.createElement('option');
      o.value = v.id;
      o.textContent = v.label;
      voiceSelect.append(o);
    });
    voiceSelect.value = prefs.voice;
    if (voiceSelect.value !== prefs.voice) {
      voiceSelect.value = 'auto';
      prefs = saveTtsPrefs({ voice: 'auto' });
    }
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
        : (isFb ? 'Web Speech' : 'edge-tts Neural');
    }
    const total = queue.length;
    const humanIdx = total ? idx + 1 : 0;
    if (counterEl) counterEl.textContent = total ? `Đoạn ${humanIdx} / ${total}` : 'Sẵn sàng';
    if (speedBtn) speedBtn.textContent = `${prefs.speed}×`;
    if (modeBtn) modeBtn.textContent = READ_MODE_LABELS[prefs.readMode] || 'Gốc';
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
        miniSub.textContent = `${humanIdx}/${total} · ${prefs.speed}× · ${engLabel}`;
      }
      else miniSub.textContent = 'Sẵn sàng';
    }
    const overallFrac = total ? (idx + (currentDurationMs > 0 ? Math.min(1, (audio.currentTime * 1000) / currentDurationMs) : 0)) / total : 0;
    if (lineFill) lineFill.style.width = `${Math.round(Math.max(0, Math.min(1, overallFrac)) * 100)}%`;
    onActiveChange?.(Boolean(playerEl && !playerEl.hidden));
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
          block: 'center'
        });
      } catch (_) {}
    }
  }

  function renderKaraokeWords(text, words = []) {
    if (!karaokeBox) return;
    currentWords = [];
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

  async function buildQueue() {
    const active = getActiveBook?.();
    if (!active) return [];

    if (active.mode === 'pdf') {
      const txt = await getPdfPageText?.();
      if (!txt || txt.trim().length < 5) return [];
      return splitPdfChunks(txt).map((chunk) => ({ text: chunk, el: null, isDst: false }));
    }

    const ctx = getCurrentDocContext?.();
    const root = ctx?.root;
    if (!root) return [];
    const scope = root.body || root;

    if (prefs.readMode === 'dst') {
      const dstEls = Array.from(scope.querySelectorAll('.ttv-bi-dst'))
        .filter((el) => !el.classList.contains('is-loading') && !el.classList.contains('is-err'));
      if (!dstEls.length) {
        onToast?.('Chưa có bản dịch xen kẽ — hãy bấm Dịch trước hoặc chuyển sang đọc Gốc');
        return [];
      }
      const items = [];
      dstEls.forEach((el) => {
        splitLongChunk(el.textContent).forEach((chunk) => items.push({ text: chunk, el, isDst: true }));
      });
      return items;
    }

    const srcEls = Array.from(scope.querySelectorAll(BLOCK_SELECTOR)).filter((el) => {
      if (el.classList.contains('ttv-bi-dst') || el.closest('.ttv-bi-dst')) return false;
      if (el.tagName === 'LI' && el.querySelector('p')) return false;
      if (el.tagName === 'BLOCKQUOTE' && el.querySelector('p')) return false;
      return (el.textContent || '').replace(/\s+/g, ' ').trim().length >= 2;
    });

    const items = [];
    srcEls.forEach((el) => {
      splitLongChunk(el.textContent).forEach((chunk) => items.push({ text: chunk, el, isDst: false }));
      if (prefs.readMode === 'both') {
        const next = el.nextElementSibling;
        if (next?.classList?.contains('ttv-bi-dst') && !next.classList.contains('is-loading') && !next.classList.contains('is-err')) {
          splitLongChunk(next.textContent).forEach((chunk) => items.push({ text: chunk, el: next, isDst: true }));
        }
      }
    });
    return items;
  }

  /* ---- Synthesis (edge-tts + prefetch) ---- */

  async function fetchEdgeAudio(text, voice, rate, signal) {
    const key = makeChunkKey(text, voice, rate);
    if (blobCache.has(key)) return blobCache.get(key);
    const res = await fetch('./api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ text, voice, rate })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.ok || !data.audioBase64) throw new Error(data.error || 'Lỗi audio rỗng');
    const url = base64ToBlobUrl(data.audioBase64, data.mime || 'audio/mpeg');
    const entry = { url, words: Array.isArray(data.words) ? data.words : [] };
    cachePut(key, entry);
    return entry;
  }

  function prefetchNext(nextIdx) {
    clearTimeout(prefetchTimer);
    if (!serverHasEdge || nextIdx >= queue.length) return;
    prefetchTimer = setTimeout(() => {
      if (!playing || paused || !serverHasEdge || nextIdx >= queue.length) return;
      prefetchAbort?.abort();
      prefetchAbort = new AbortController();
      const item = queue[nextIdx];
      const voice = resolveVoiceForText(item.text, prefs.voice);
      const rate = speedToEdgeRate(prefs.speed);
      const key = makeChunkKey(item.text, voice, rate);
      if (blobCache.has(key)) return;
      fetchEdgeAudio(item.text, voice, rate, prefetchAbort.signal).catch(() => {});
    }, 600);
  }

  /* ---- Android Native TTS ---- */

  const unsubscribeAndroidTts = onAndroidTtsEvent((ev) => {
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
        idx++;
        playCurrent();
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
      onToast?.('Không phát được giọng đọc Android TTS (hãy kiểm tra gói giọng tiếng Việt trên máy)');
    }
  });

  function playAndroidTts(item) {
    engineUsed = 'android';
    androidTtsStop();
    androidUttSeq += 1;
    const utteranceId = `ttv_utt_${Date.now()}_${androidUttSeq}`;
    activeAndroidUtteranceId = utteranceId;
    renderKaraokeWords(item.text, []);
    const targetVoice = resolveVoiceForText(item.text, prefs.voice);
    const langTag = langCodeFromVoice(targetVoice);
    const voiceName = (prefs.voice && prefs.voice !== 'auto') ? prefs.voice : 'auto';
    loading = false;
    playing = true;
    paused = false;
    syncUI();
    const ok = androidTtsSpeak({
      utteranceId,
      text: item.text,
      langTag,
      voiceName,
      rate: prefs.speed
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
    const targetVoice = resolveVoiceForText(item.text, prefs.voice);
    utter.lang = langCodeFromVoice(targetVoice);
    utter.rate = prefs.speed;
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
        idx++;
        playCurrent();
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
      const voice = resolveVoiceForText(item.text, prefs.voice);
      const rate = speedToEdgeRate(prefs.speed);
      activeAbort = new AbortController();
      try {
        const entry = await fetchEdgeAudio(item.text, voice, rate, activeAbort.signal);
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
            idx++;
            playCurrent();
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
        onToast?.('Đoạn này edge-tts bận — tạm đọc bằng Web Speech');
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
    if (playing) playCurrent();
  });

  speedBtn?.addEventListener('click', () => {
    const i = SPEEDS.indexOf(prefs.speed);
    const nextSpeed = SPEEDS[(i + 1) % SPEEDS.length];
    prefs = saveTtsPrefs({ speed: nextSpeed });
    syncUI();
    if (playing) {
      playCurrent();
    }
    onToast?.(`Tốc độ đọc: ${nextSpeed}×`);
  });

  modeBtn?.addEventListener('click', async () => {
    const i = READ_MODES.indexOf(prefs.readMode);
    const nextMode = READ_MODES[(i + 1) % READ_MODES.length];
    prefs = saveTtsPrefs({ readMode: nextMode });
    syncUI();
    onToast?.(`Chế độ đọc: ${READ_MODE_LABELS[nextMode]}`);
    await reloadQueueAndRestart(true);
  });

  btnCollapse?.addEventListener('click', () => collapse(true));
  btnExpand?.addEventListener('click', () => collapse(false));
  btnClose?.addEventListener('click', close);
  miniClose?.addEventListener('click', close);

  populateVoiceSelect();
  syncUI();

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
      unsubscribeAndroidTts();
    }
  };
}
