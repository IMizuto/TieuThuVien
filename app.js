/* Tiểu Thư Viện — Step 2 App Orchestrator (ES Module)
 * Connects Warm Folio shell, Lucian controls (#219, #416, #010, #003, #012, #450),
 * IndexedDB library, and Hybrid Reader (TXT/MD/HTML + lazy foliate-js + lazy pdf.js).
 */

import {
  initJellySegmented,
  initSplitAction,
  initBookmarkRibbon,
  initBackToTop,
  initNotchedTabBar,
  initExpandingSearch,
  initSettingsAccordion
} from './js/ui-buttons.js';
import { createLibrary } from './js/library.js';
import { createReader } from './js/reader.js';
import { createTranslateProfileSheet } from './js/translate-profile.js';
import { createBookStudioController } from './js/book-studio-ui.js';
import { createNovelFinderController } from './js/novel-finder-ui.js';
import { coverToneClass, bindCoverSpotlightTilt } from './js/covers.js';
import {
  PROVIDERS,
  MODEL_SUGGESTIONS,
  MAX_ROUTING_RULES,
  GENRE_PRESETS,
  LANG_LABELS,
  DEFAULT_FALLBACK_MODELS,
  CUSTOM_PROVIDER_PRESETS,
  validateCustomBaseUrl,
  getTranslatePrefs,
  saveTranslatePrefs,
  getApiKey,
  setApiKey,
  testProvider,
  getTranslationCacheCount,
  clearTranslationCache
} from './js/translate.js';
import { getOcrCacheCount, clearOcrCache } from './js/ocr.js';
import {
  loadCustomTtsConfig,
  saveCustomTtsConfig,
  resolveOpenAiTtsEndpoint
} from './js/tts-providers.js';
import { countDictCache, clearDictCache, countGlossary } from './js/db.js';
import {
  buildBackupPayload,
  triggerJsonDownload,
  restoreFromBackupJson,
  initBackupDownloadButton
} from './js/backup.js';
import {
  getWebDavConfig,
  saveWebDavConfig,
  clearWebDavConfig,
  testWebDavConnection,
  syncWebDav,
  scheduleAutoWebDavSync
} from './js/webdav.js';
import {
  isAndroidApp,
  getAndroidVersion,
  hasAndroidEdgeTts,
  getAndroidUpdateState,
  checkAndroidUpdate,
  downloadAndInstallAndroidUpdate,
  onAndroidUpdateStatus
} from './js/android-bridge.js';

const THEME_KEY = 'ttv.theme';
const PREF_KEY = 'ttv.prefs';
const META_COLORS = { light: '#F5EFE1', sepia: '#E9DEC5', dark: '#120D08' };
const reduceMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* Adapted from Lucian UX/UI Prompt #435 · MIT License (c) 2026 Seokwoooo */
const toastEl = document.getElementById('toast');
const toastStack = [];
const MAX_TOASTS = 3;
let toastPaused = false;
const TOAST_ERR_RE = /(lỗi|không thể|chưa có|không hợp lệ|thất bại|vui lòng)/i;

function layoutToasts() {
  const live = toastStack.filter((t) => !t.gone);
  const n = live.length;
  live.forEach((t, idx) => {
    const pos = n - 1 - idx;
    const y = toastPaused ? -pos * 64 : -pos * 8;
    const s = toastPaused ? 1 : Math.max(0.88, 1 - pos * 0.05);
    t.el.style.setProperty('--y', `${y}px`);
    t.el.style.setProperty('--s', s.toFixed(3));
    t.el.style.setProperty('--o', pos < MAX_TOASTS ? '1' : '0');
    t.el.style.zIndex = String(20 - pos);
    t.el.classList.toggle('is-back', !toastPaused && pos > 0);
  });
}

function dismissToastItem(item, dir = 0) {
  if (!item || item.gone) return;
  item.gone = true;
  clearTimeout(item.timer);
  const el = item.el;
  el.style.pointerEvents = 'none';
  const finish = () => {
    el.remove();
    const i = toastStack.indexOf(item);
    if (i >= 0) toastStack.splice(i, 1);
    layoutToasts();
  };
  layoutToasts();
  if (reduceMotion() || !el.animate) {
    finish();
    return;
  }
  const y = el.style.getPropertyValue('--y') || '0px';
  const s = el.style.getPropertyValue('--s') || '1';
  const x = dir ? dir * 280 : (item.dx || 0);
  el.animate(
    [
      { transform: `translate3d(${item.dx || 0}px, ${y}, 0) scale(${s})`, opacity: 1 },
      { transform: `translate3d(${x}px, calc(${y} + ${dir ? 0 : 10}px), 0) scale(${dir ? s : 0.94})`, opacity: 0 }
    ],
    { duration: dir ? 220 : 180, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'forwards' }
  ).onfinish = finish;
}

function scheduleToastTimer(item) {
  clearTimeout(item.timer);
  item.t0 = Date.now();
  if (!toastPaused) {
    item.timer = setTimeout(() => dismissToastItem(item), item.left);
  }
}

function setToastsPaused(paused) {
  if (toastPaused === paused) return;
  toastPaused = paused;
  toastEl?.classList.toggle('is-paused', paused);
  toastStack.forEach((t) => {
    if (t.gone) return;
    if (paused) {
      clearTimeout(t.timer);
      t.left = Math.max(600, t.left - (Date.now() - t.t0));
    } else {
      scheduleToastTimer(t);
    }
  });
  layoutToasts();
}

if (toastEl) {
  toastEl.addEventListener('pointerenter', () => setToastsPaused(true));
  toastEl.addEventListener('pointerleave', () => setToastsPaused(false));
  toastEl.addEventListener('focusin', () => setToastsPaused(true));
  toastEl.addEventListener('focusout', (e) => {
    if (!toastEl.contains(e.relatedTarget)) setToastsPaused(false);
  });
}

function pushToast({ msg, ms = 2800, actionLabel = '', onAction = null }) {
  if (!toastEl) return;
  const text = String(msg ?? '');
  const isError = TOAST_ERR_RE.test(text);
  const el = document.createElement('div');
  el.className = isError ? 'u435-t is-err' : 'u435-t';
  el.setAttribute('role', isError ? 'alert' : 'status');

  const ic = document.createElement('span');
  ic.className = 'u435-ic';
  ic.setAttribute('aria-hidden', 'true');
  ic.innerHTML = isError
    ? '<svg viewBox="0 0 24 24"><path d="M12 7v6M12 17h.01"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="m6 12.5 4 4 8-9"/></svg>';

  const tx = document.createElement('span');
  tx.className = 'u435-tx';
  tx.textContent = text;
  el.append(ic, tx);

  const item = { el, left: ms, t0: Date.now(), timer: null, gone: false, dx: 0 };

  if (actionLabel && typeof onAction === 'function') {
    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'u435-un';
    act.textContent = actionLabel;
    act.addEventListener('click', () => {
      dismissToastItem(item);
      onAction();
    });
    el.append(act);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'u435-x';
  closeBtn.setAttribute('aria-label', 'Đóng thông báo');
  closeBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  closeBtn.addEventListener('click', () => dismissToastItem(item));
  el.append(closeBtn);

  const pb = document.createElement('span');
  pb.className = 'u435-pb';
  pb.setAttribute('aria-hidden', 'true');
  const bar = document.createElement('i');
  bar.style.animationDuration = `${ms}ms`;
  pb.append(bar);
  el.append(pb);

  // Horizontal swipe to dismiss
  let dragging = false;
  let x0 = 0;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button') || item.gone) return;
    dragging = true;
    x0 = e.clientX;
    item.dx = 0;
    el.classList.add('is-drag');
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    item.dx = e.clientX - x0;
    el.style.setProperty('--x', `${item.dx.toFixed(1)}px`);
    el.style.opacity = String(Math.max(0.35, 1 - Math.abs(item.dx) / 260));
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    el.style.opacity = '';
    if (Math.abs(item.dx) > 72) {
      dismissToastItem(item, item.dx > 0 ? 1 : -1);
      return;
    }
    el.classList.remove('is-drag');
    el.style.setProperty('--x', '0px');
    item.dx = 0;
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);

  toastStack.push(item);
  toastEl.append(el);
  if (!reduceMotion()) {
    el.classList.add('is-in');
  }
  const live = toastStack.filter((t) => !t.gone);
  if (live.length > MAX_TOASTS) {
    dismissToastItem(live[0], 0);
  }
  scheduleToastTimer(item);
  layoutToasts();
}

function showToast(msg, ms = 2800) {
  pushToast({ msg, ms });
}

function showToastAction(msg, actionLabel, onAction, ms = 5200) {
  pushToast({ msg, ms, actionLabel, onAction });
}

function showToastUndo(msg, onUndo) {
  showToastAction(msg, 'Hoàn tác', onUndo, 5200);
}

function getPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}'); } catch (_) {}
  return {
    theme: document.documentElement.getAttribute('data-theme') || 'light',
    provider: saved.provider || 'free',
    fontSize: saved.fontSize || '18'
  };
}

let reader = null;
let jellyTheme = null;
let notchedTabs = null;
let expandingSearch = null;
let backToTop = null;
let bookmarkRibbon = null;
let currentTab = 'library';

function applyTheme(theme) {
  const valid = ['light', 'sepia', 'dark'].includes(theme) ? theme : 'light';
  document.documentElement.setAttribute('data-theme', valid);
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', META_COLORS[valid]);
  document.querySelectorAll('[data-theme-set]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeSet === valid));
  });
  try { localStorage.setItem(THEME_KEY, valid); } catch (_) {}
  if (reader) reader.applyAppearance({ theme: valid });
}

function switchThemeWithReveal(theme, originBtn) {
  if (reduceMotion() || !document.startViewTransition || !originBtn) {
    applyTheme(theme);
    return;
  }
  const rect = originBtn.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y)
  );
  const transition = document.startViewTransition(() => applyTheme(theme));
  transition.ready.then(() => {
    document.documentElement.animate(
      {
        clipPath: [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${endRadius}px at ${x}px ${y}px)`
        ]
      },
      { duration: 420, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
    );
  }).catch(() => {});
}

function switchTab(tabId) {
  const nextTab = tabId === 'explore' ? 'studio' : tabId;
  currentTab = nextTab;
  if (nextTab !== 'reader') {
    reader?.flushSave?.();
    reader?.exitFullscreen();
  } else if (reader?.getActive()) {
    document.body.classList.add('is-reading');
  }
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('is-active', v.id === `view-${nextTab}`);
  });
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.tab === nextTab));
  });
  notchedTabs?.sync(nextTab);
  if (nextTab === 'library' && library) library.refresh().catch(() => {});
  if (nextTab === 'studio') {
    bookStudio?.refreshBooks().catch(() => {});
  }
  if (nextTab === 'settings') refreshTranslateCacheUI();
  updateBackToTopVisibility();
  window.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' });
}

function updateBackToTopVisibility() {
  if (!backToTop) return;
  const activeBook = reader?.getActive();
  const scrolled = window.scrollY > 220;
  if (currentTab === 'reader' && activeBook) {
    backToTop.setVisible(scrolled || activeBook.currentFraction > 0.05);
    backToTop.setProgress(activeBook.currentFraction || 0);
  } else {
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    backToTop.setVisible(scrolled);
    backToTop.setProgress(window.scrollY / maxScroll);
  }
}

async function refreshTranslateCacheUI() {
  const el = document.getElementById('tr-cache-count');
  if (el) {
    const count = await getTranslationCacheCount();
    el.textContent = count > 0
      ? `Đã lưu cục bộ ${count} đoạn bản dịch (reload không gọi lại API)`
      : 'Chưa có đoạn bản dịch nào trong bộ nhớ đệm';
  }
  const ocrEl = document.getElementById('ocr-cache-count');
  if (ocrEl) {
    const ocrCount = await getOcrCacheCount();
    ocrEl.textContent = ocrCount > 0
      ? `Đã lưu cục bộ ${ocrCount} trang PDF scan đã OCR`
      : 'Chưa có trang PDF OCR nào trong bộ nhớ đệm';
  }
  const dictEl = document.getElementById('dict-cache-count');
  if (dictEl) {
    const [dictCount, glCount] = await Promise.all([
      countDictCache().catch(() => 0),
      countGlossary().catch(() => 0)
    ]);
    dictEl.textContent = dictCount > 0
      ? `Đã lưu ${dictCount} mục tra từ online · ${glCount} thuật ngữ glossary`
      : `Chưa có mục tra từ online · ${glCount} thuật ngữ glossary`;
  }
}

function initPrefs() {
  const saved = getPrefs();
  const trPrefs = getTranslatePrefs();
  const provider = document.getElementById('pref-provider');
  const fontSize = document.getElementById('pref-fontsize');
  const srcLang = document.getElementById('pref-src-lang');
  const dstLang = document.getElementById('pref-dst-lang');
  const byokPanel = document.getElementById('byok-panel');
  const byokOllamaRow = document.getElementById('byok-ollama-row');
  const byokCustomRow = document.getElementById('byok-custom-row');
  const customUrlInput = document.getElementById('pref-custom-url');
  const customUrlMsg = document.getElementById('pref-custom-url-msg');
  const customPresetChips = Array.from(document.querySelectorAll('.custom-preset-chip[data-custom-preset]'));
  const byokKeyCards = Array.from(document.querySelectorAll('.byok-key-card[data-key-provider]'));
  const modelInput = document.getElementById('pref-model');
  const prefModelChips = document.getElementById('pref-model-chips');
  const modelHint = document.getElementById('pref-model-hint');
  const routingListEl = document.getElementById('tr-routing-list');
  const routingEmptyEl = document.getElementById('tr-routing-empty');
  const ruleSrcSel = document.getElementById('tr-rule-src');
  const ruleGenreSel = document.getElementById('tr-rule-genre');
  const ruleProviderSel = document.getElementById('tr-rule-provider');
  const ruleModelInput = document.getElementById('tr-rule-model');
  const btnRuleAdd = document.getElementById('btn-tr-rule-add');
  const defaultModelHint = modelHint?.textContent || '';
  const fallbackInput = document.getElementById('pref-fallback-models');
  const batchDelayInput = document.getElementById('pref-batch-delay');
  const autoGlossaryInput = document.getElementById('pref-auto-glossary');
  const disableNewTermsInput = document.getElementById('pref-disable-new-terms');
  const autoUpdateSummaryInput = document.getElementById('pref-auto-update-summary');
  const ollamaUrlInput = document.getElementById('pref-ollama-url');
  const btnTest = document.getElementById('btn-test-translate');
  const testResult = document.getElementById('tr-test-result');
  const btnClearCache = document.getElementById('btn-clear-tr-cache');

  if (provider) provider.value = trPrefs.provider || saved.provider;
  if (fontSize) fontSize.value = saved.fontSize;
  if (srcLang) srcLang.value = trPrefs.sourceLang;
  if (dstLang) dstLang.value = trPrefs.targetLang;
  if (ollamaUrlInput) ollamaUrlInput.value = trPrefs.ollamaUrl;

  const getCustomPreset = (id) => {
    if (Array.isArray(CUSTOM_PROVIDER_PRESETS)) {
      return CUSTOM_PROVIDER_PRESETS.find((item) => (item.id ?? item.key) === id);
    }
    return CUSTOM_PROVIDER_PRESETS[id];
  };

  const syncCustomPresetChips = (baseUrl = '') => {
    const url = String(baseUrl || '').trim().replace(/\/+$/, '');
    customPresetChips.forEach((chip) => {
      const preset = getCustomPreset(chip.dataset.customPreset);
      const presetUrl = String(preset?.baseUrl || '').trim().replace(/\/+$/, '');
      const active = Boolean(url && presetUrl === url);
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
  };

  const setCustomUrlError = (message = '') => {
    const hasError = Boolean(message);
    customUrlInput?.setAttribute('aria-invalid', String(hasError));
    if (!customUrlMsg) return;
    customUrlMsg.textContent = message;
    customUrlMsg.classList.toggle('is-error', hasError);
    customUrlMsg.hidden = !hasError;
  };

  const getCustomUrlError = (v) => {
    return v.error || v.message || 'Địa chỉ API không hợp lệ. Hãy dùng HTTPS hoặc HTTP cho localhost.';
  };

  const runProviderTest = async (pid, triggerBtn = null) => {
    const info = PROVIDERS[pid] || PROVIDERS.free;
    let customBaseUrl;
    if (pid === 'custom') {
      const v = validateCustomBaseUrl(customUrlInput?.value || getTranslatePrefs().customBaseUrl || '');
      if (!v.ok || !v.baseUrl) {
        const message = getCustomUrlError(v);
        setCustomUrlError(message);
        syncCustomPresetChips('');
        if (testResult) {
          testResult.hidden = false;
          testResult.classList.add('is-error');
          testResult.textContent = `[${info.label}] ${message}`;
        }
        if (provider?.value !== 'custom') {
          showToast('Chọn nguồn Custom OpenAI-compatible để nhập hoặc sửa địa chỉ API.');
        }
        return;
      }
      customBaseUrl = v.baseUrl;
      saveTranslatePrefs({ customBaseUrl });
      if (customUrlInput) customUrlInput.value = customBaseUrl;
      setCustomUrlError();
      syncCustomPresetChips(customBaseUrl);
    }
    const keyEl = document.querySelector(`[data-api-key-input="${pid}"]`);
    if (info.needsKey && keyEl) {
      setApiKey(pid, keyEl.value);
      syncApiKeysUI(provider?.value || 'free');
    }
    if (pid === (provider?.value || 'free')) {
      if (info.isLLM && modelInput && modelInput.value.trim()) {
        saveTranslatePrefs({ models: { [pid]: modelInput.value.trim() } });
      }
      if (pid === 'ollama' && ollamaUrlInput) saveTranslatePrefs({ ollamaUrl: ollamaUrlInput.value });
    }

    const origLabel = triggerBtn?.textContent || '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Đang thử…';
    }
    if (testResult) {
      testResult.hidden = false;
      testResult.classList.remove('is-error');
      testResult.textContent = `Đang gửi câu mẫu ngắn tới ${info.label}…`;
    }
    const res = await testProvider({
      provider: pid,
      targetLang: dstLang?.value || 'vi',
      ...(pid === 'custom' ? { customBaseUrl } : {})
    });
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origLabel;
    }
    if (!testResult) return;
    if (res.ok) {
      const fb = res.fallbackUsed ? ' · fallback MyMemory' : '';
      testResult.classList.remove('is-error');
      testResult.textContent = `[${info.label}] OK (${res.latencyMs} ms${fb}): "${res.sample}"`;
    } else {
      testResult.classList.add('is-error');
      testResult.textContent = `[${info.label}] Lỗi (${res.latencyMs} ms): ${res.error}`;
    }
  };

  const syncApiKeysUI = (activeProvider = 'free') => {
    byokKeyCards.forEach((card) => {
      const pid = card.dataset.keyProvider;
      if (!pid) return;
      const savedKey = getApiKey(pid);
      const hasKey = Boolean(savedKey);
      const isDefault = pid === activeProvider;
      card.classList.toggle('is-active', isDefault);
      const inputEl = card.querySelector(`[data-api-key-input="${pid}"]`);
      if (inputEl && document.activeElement !== inputEl) {
        inputEl.value = savedKey;
      }
      const badgeEl = card.querySelector(`[data-key-status="${pid}"]`);
      if (badgeEl) {
        badgeEl.textContent = hasKey ? 'Đã lưu' : 'Chưa có';
        badgeEl.classList.toggle('is-saved', hasKey);
      }
      const defEl = card.querySelector(`[data-key-default="${pid}"]`);
      if (defEl) defEl.hidden = !isDefault;
      const clearBtn = card.querySelector(`[data-key-clear="${pid}"]`);
      if (clearBtn) clearBtn.disabled = !hasKey;
    });
  };

  const renderPrefModelChips = (providerId, currentModel = '') => {
    if (!prefModelChips) return;
    const info = PROVIDERS[providerId];
    const list = info?.isLLM ? (MODEL_SUGGESTIONS[providerId] || []) : [];
    prefModelChips.hidden = !list.length;
    prefModelChips.replaceChildren();
    if (!list.length) return;
    const activeModel = (currentModel || info.defaultModel || '').trim();
    list.forEach((m) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'u029-sg';
      const active = activeModel === m;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', String(active));
      chip.textContent = m;
      chip.addEventListener('click', () => {
        saveTranslatePrefs({ models: { [providerId]: m } });
        if (modelInput) modelInput.value = m;
        renderPrefModelChips(providerId, m);
        showToast(`Đã chọn model: ${m}`);
      });
      prefModelChips.append(chip);
    });
  };

  const syncRuleModelInput = () => {
    if (!ruleModelInput || !ruleProviderSel) return;
    const info = PROVIDERS[ruleProviderSel.value] || PROVIDERS.free;
    ruleModelInput.disabled = !info.isLLM;
    if (!info.isLLM) {
      ruleModelInput.value = '';
      ruleModelInput.placeholder = 'Không dùng model';
    } else {
      ruleModelInput.placeholder = info.defaultModel || 'Model (tùy chọn)';
    }
  };

  const renderRoutingRules = () => {
    if (!routingListEl) return;
    const rules = getTranslatePrefs().routingRules || [];
    if (routingEmptyEl) routingEmptyEl.hidden = rules.length > 0;
    routingListEl.replaceChildren();
    rules.forEach((r) => {
      const li = document.createElement('li');
      li.className = 'tr-routing-item';
      const meta = document.createElement('span');
      meta.className = 'tr-routing-desc';
      const srcTxt = r.sourceLang === '*' ? 'Mọi ngôn ngữ' : (LANG_LABELS[r.sourceLang] || r.sourceLang);
      const genTxt = r.genre === '*' ? 'Mọi thể loại' : (GENRE_PRESETS[r.genre]?.shortLabel || r.genre);
      const pInfo = PROVIDERS[r.provider] || PROVIDERS.free;
      const pTxt = pInfo.label.replace(/\s*\(BYOK\)\s*$/i, '').replace(/^Google\s+/i, '');
      const mTxt = pInfo.isLLM && r.model ? ` · ${r.model}` : '';
      meta.textContent = `${srcTxt} + ${genTxt} → ${pTxt}${mTxt}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-mini tr-routing-del';
      del.textContent = 'Xóa';
      del.setAttribute('aria-label', `Xóa quy tắc ${srcTxt} + ${genTxt}`);
      del.addEventListener('click', () => {
        const next = (getTranslatePrefs().routingRules || []).filter((x) => !(x.sourceLang === r.sourceLang && x.genre === r.genre));
        saveTranslatePrefs({ routingRules: next });
        renderRoutingRules();
        const active = reader?.getActive?.();
        if (active?.meta) reader?.syncTranslateContext?.({ kind: 'book', id: active.meta.id, record: active.meta });
        showToast('Đã xóa quy tắc định tuyến AI');
      });
      li.append(meta, del);
      routingListEl.append(li);
    });
  };

  ruleProviderSel?.addEventListener('change', syncRuleModelInput);
  btnRuleAdd?.addEventListener('click', () => {
    const src = ruleSrcSel?.value || '*';
    const gen = ruleGenreSel?.value || '*';
    const prov = ruleProviderSel?.value || 'gemini';
    const mdl = PROVIDERS[prov]?.isLLM ? (ruleModelInput?.value?.trim() || '') : '';
    if (src === '*' && gen === '*') {
      showToast('Vui lòng chọn ít nhất Ngôn ngữ nguồn hoặc Thể loại');
      return;
    }
    const existing = getTranslatePrefs().routingRules || [];
    const isUpdate = existing.some((r) => r.sourceLang === src && r.genre === gen);
    if (!isUpdate && existing.length >= MAX_ROUTING_RULES) {
      showToast(`Tối đa ${MAX_ROUTING_RULES} quy tắc định tuyến`);
      return;
    }
    const next = [...existing, { sourceLang: src, genre: gen, provider: prov, model: mdl }];
    saveTranslatePrefs({ routingRules: next });
    if (ruleModelInput) ruleModelInput.value = '';
    renderRoutingRules();
    const active = reader?.getActive?.();
    if (active?.meta) reader?.syncTranslateContext?.({ kind: 'book', id: active.meta.id, record: active.meta });
    showToast(isUpdate ? 'Đã cập nhật quy tắc định tuyến AI' : 'Đã lưu quy tắc định tuyến AI');
  });

  const syncByokUI = () => {
    const p = provider?.value || 'free';
    const info = PROVIDERS[p] || PROVIDERS.free;
    const curTr = getTranslatePrefs();
    if (byokPanel) byokPanel.hidden = p === 'free';
    if (byokOllamaRow) byokOllamaRow.hidden = p !== 'ollama';
    if (byokCustomRow) byokCustomRow.hidden = p !== 'custom';
    if (customUrlInput) customUrlInput.value = curTr.customBaseUrl || '';
    setCustomUrlError();
    syncCustomPresetChips(curTr.customBaseUrl || '');
    syncApiKeysUI(p);
    if (modelInput) {
      modelInput.placeholder = info.defaultModel || 'Mặc định theo nguồn';
      modelInput.value = curTr.models?.[p] || '';
    }
    renderPrefModelChips(p, curTr.models?.[p] || '');
    syncRuleModelInput();
    renderRoutingRules();
    if (modelHint) {
      if (p === 'custom') {
        modelHint.textContent = 'Nhập tên model theo nhà cung cấp OpenAI-compatible (vd: llama-3.3-70b-versatile).';
      } else {
        modelHint.textContent = info.defaultModel ? `Mặc định: ${info.defaultModel}` : defaultModelHint;
      }
    }
    if (fallbackInput) {
      const defFb = DEFAULT_FALLBACK_MODELS[p] || [];
      fallbackInput.placeholder = defFb.length ? defFb.join(', ') : 'vd: model-du-phong-1, model-du-phong-2';
      fallbackInput.value = (curTr.fallbackModels?.[p] || []).join(', ');
    }
    if (batchDelayInput) {
      batchDelayInput.value = String(Number(((curTr.batchDelayMs ?? 6000) / 1000).toFixed(1)));
    }
    if (autoGlossaryInput) {
      autoGlossaryInput.checked = curTr.autoLearnGlossary !== false;
    }
    if (disableNewTermsInput) {
      disableNewTermsInput.checked = Boolean(curTr.disableNewTerms);
    }
    if (autoUpdateSummaryInput) {
      autoUpdateSummaryInput.checked = curTr.autoUpdateSummary !== false;
    }
  };

  const persist = () => {
    const p = provider ? provider.value : 'free';
    const next = {
      provider: p,
      fontSize: fontSize ? fontSize.value : '18'
    };
    try { localStorage.setItem(PREF_KEY, JSON.stringify(next)); } catch (_) {}
    saveTranslatePrefs({
      provider: p,
      sourceLang: srcLang?.value || 'auto',
      targetLang: dstLang?.value || 'vi'
    });
    if (reader) reader.applyAppearance({ fontSize: next.fontSize });
  };

  provider?.addEventListener('change', () => {
    persist();
    syncByokUI();
    if (testResult) testResult.hidden = true;
    showToast(`Đã chọn nguồn: ${(PROVIDERS[provider.value] || PROVIDERS.free).label}`);
  });
  fontSize?.addEventListener('change', () => { persist(); showToast('Đã lưu cỡ chữ'); });
  srcLang?.addEventListener('change', () => { persist(); showToast('Đã lưu ngôn ngữ nguồn'); });
  dstLang?.addEventListener('change', () => { persist(); showToast('Đã lưu ngôn ngữ đích'); });

  // Advanced TTS provider config (non-secret; keys stay in ttv.apiKeys)
  const ttsGeminiModelSel = document.getElementById('pref-tts-gemini-model');
  const ttsOpenAiUrlInput = document.getElementById('pref-tts-openai-url');
  const ttsOpenAiModelInput = document.getElementById('pref-tts-openai-model');
  const ttsOpenAiVoiceInput = document.getElementById('pref-tts-openai-voice');
  const ttsCfg = loadCustomTtsConfig();
  if (ttsGeminiModelSel) ttsGeminiModelSel.value = ttsCfg.geminiModel;
  if (ttsOpenAiUrlInput) ttsOpenAiUrlInput.value = ttsCfg.openaiBaseUrl;
  if (ttsOpenAiModelInput) ttsOpenAiModelInput.value = ttsCfg.openaiModel;
  if (ttsOpenAiVoiceInput) ttsOpenAiVoiceInput.value = ttsCfg.openaiCustomVoice;
  ttsGeminiModelSel?.addEventListener('change', () => {
    saveCustomTtsConfig({ geminiModel: ttsGeminiModelSel.value });
    showToast(`Đã lưu model Gemini TTS: ${ttsGeminiModelSel.value}`);
  });
  ttsOpenAiUrlInput?.addEventListener('change', () => {
    const val = ttsOpenAiUrlInput.value.trim();
    const check = resolveOpenAiTtsEndpoint(val);
    if (!check.ok) {
      showToast(check.error || 'URL TTS không hợp lệ');
      return;
    }
    saveCustomTtsConfig({ openaiBaseUrl: val });
    showToast(val ? 'Đã lưu URL OpenAI / Custom TTS' : 'Đã đặt về OpenAI TTS mặc định');
  });
  ttsOpenAiModelInput?.addEventListener('change', () => {
    const savedCfg = saveCustomTtsConfig({ openaiModel: ttsOpenAiModelInput.value });
    ttsOpenAiModelInput.value = savedCfg.openaiModel;
    showToast(`Đã lưu model TTS: ${savedCfg.openaiModel}`);
  });
  ttsOpenAiVoiceInput?.addEventListener('change', () => {
    saveCustomTtsConfig({ openaiCustomVoice: ttsOpenAiVoiceInput.value });
    showToast(ttsOpenAiVoiceInput.value.trim() ? 'Đã lưu giọng tùy chỉnh TTS' : 'Đã xóa giọng tùy chỉnh TTS');
  });

  byokKeyCards.forEach((card) => {
    const pid = card.dataset.keyProvider;
    const info = PROVIDERS[pid];
    if (!pid || !info?.needsKey) return;
    const inputEl = card.querySelector(`[data-api-key-input="${pid}"]`);
    const toggleBtn = card.querySelector(`[data-key-toggle="${pid}"]`);
    const clearBtn = card.querySelector(`[data-key-clear="${pid}"]`);
    const testBtn = card.querySelector(`[data-key-test="${pid}"]`);

    inputEl?.addEventListener('change', () => {
      setApiKey(pid, inputEl.value);
      syncApiKeysUI(provider?.value || 'free');
      showToast(inputEl.value.trim() ? `Đã lưu API key ${info.label}` : `Đã xóa API key ${info.label}`);
    });
    toggleBtn?.addEventListener('click', () => {
      if (!inputEl) return;
      const show = inputEl.type === 'password';
      inputEl.type = show ? 'text' : 'password';
      toggleBtn.textContent = show ? 'Ẩn' : 'Hiện';
      toggleBtn.setAttribute('aria-pressed', String(show));
    });
    clearBtn?.addEventListener('click', () => {
      setApiKey(pid, '');
      if (inputEl) {
        inputEl.value = '';
        inputEl.type = 'password';
      }
      if (toggleBtn) {
        toggleBtn.textContent = 'Hiện';
        toggleBtn.setAttribute('aria-pressed', 'false');
      }
      syncApiKeysUI(provider?.value || 'free');
      showToast(`Đã xóa API key ${info.label}`);
    });
    testBtn?.addEventListener('click', () => runProviderTest(pid, testBtn));
  });

  customPresetChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const preset = getCustomPreset(chip.dataset.customPreset);
      if (!preset?.baseUrl || !preset.defaultModel) {
        showToast('Không tìm thấy cấu hình nhà cung cấp.');
        return;
      }
      if (customUrlInput) customUrlInput.value = preset.baseUrl;
      if (modelInput) modelInput.value = preset.defaultModel;
      saveTranslatePrefs({
        customBaseUrl: preset.baseUrl,
        models: { custom: preset.defaultModel }
      });
      setCustomUrlError();
      syncCustomPresetChips(preset.baseUrl);
      if (testResult) testResult.hidden = true;
      showToast(`Đã chọn ${chip.textContent.trim()} · ${preset.defaultModel}`);
    });
  });

  customUrlInput?.addEventListener('input', () => {
    setCustomUrlError();
    syncCustomPresetChips(customUrlInput.value);
    if (testResult) testResult.hidden = true;
  });

  customUrlInput?.addEventListener('change', () => {
    const val = customUrlInput.value.trim();
    if (!val) {
      customUrlInput.value = '';
      saveTranslatePrefs({ customBaseUrl: '' });
      setCustomUrlError();
      syncCustomPresetChips('');
      return;
    }
    const v = validateCustomBaseUrl(val);
    if (!v.ok || !v.baseUrl) {
      setCustomUrlError(getCustomUrlError(v));
      syncCustomPresetChips('');
      return;
    }
    customUrlInput.value = v.baseUrl;
    saveTranslatePrefs({ customBaseUrl: v.baseUrl });
    setCustomUrlError();
    syncCustomPresetChips(v.baseUrl);
  });

  modelInput?.addEventListener('change', () => {
    const p = provider?.value || 'free';
    if (!PROVIDERS[p]?.isLLM) return;
    const val = modelInput.value.trim() || PROVIDERS[p].defaultModel;
    saveTranslatePrefs({ models: { [p]: val } });
    renderPrefModelChips(p, val);
    showToast('Đã lưu model dịch');
  });

  fallbackInput?.addEventListener('change', () => {
    const p = provider?.value || 'free';
    if (!PROVIDERS[p]?.isLLM) return;
    saveTranslatePrefs({ fallbackModels: { [p]: fallbackInput.value } });
    showToast('Đã lưu chuỗi model dự phòng');
  });

  batchDelayInput?.addEventListener('change', () => {
    const raw = Number(batchDelayInput.value);
    const sec = Number.isFinite(raw) ? Math.max(0, Math.min(15, raw)) : 6;
    batchDelayInput.value = String(sec);
    saveTranslatePrefs({ batchDelayMs: Math.round(sec * 1000) });
    showToast(`Đã lưu giãn cách lô: ${sec} giây`);
  });

  autoGlossaryInput?.addEventListener('change', () => {
    saveTranslatePrefs({ autoLearnGlossary: Boolean(autoGlossaryInput.checked) });
    showToast(autoGlossaryInput.checked ? 'Đã bật AI tự học Glossary' : 'Đã tắt AI tự học Glossary');
  });

  disableNewTermsInput?.addEventListener('change', () => {
    const disabled = Boolean(disableNewTermsInput.checked);
    saveTranslatePrefs({ disableNewTerms: disabled });
    showToast(disabled ? 'Đã tắt trích xuất new_terms' : 'Đã bật trích xuất new_terms');
  });

  autoUpdateSummaryInput?.addEventListener('change', () => {
    const enabled = Boolean(autoUpdateSummaryInput.checked);
    saveTranslatePrefs({ autoUpdateSummary: enabled });
    showToast(enabled ? 'Đã bật tự cập nhật tóm tắt bối cảnh' : 'Đã tắt tự cập nhật tóm tắt bối cảnh');
  });

  ollamaUrlInput?.addEventListener('change', () => {
    saveTranslatePrefs({ ollamaUrl: ollamaUrlInput.value });
    showToast('Đã lưu địa chỉ Ollama');
  });

  btnTest?.addEventListener('click', () => runProviderTest(provider?.value || 'free', btnTest));

  btnClearCache?.addEventListener('click', async () => {
    const count = await getTranslationCacheCount();
    if (!count) {
      showToast('Bộ nhớ đệm bản dịch đang trống');
      return;
    }
    await clearTranslationCache();
    await refreshTranslateCacheUI();
    showToast(`Đã xóa ${count} đoạn bản dịch khỏi cache`);
  });

  // OCR cache clear (Step 6)
  document.getElementById('btn-clear-ocr-cache')?.addEventListener('click', async () => {
    const count = await getOcrCacheCount();
    if (!count) {
      showToast('Bộ nhớ đệm OCR đang trống');
      return;
    }
    await clearOcrCache();
    await refreshTranslateCacheUI();
    showToast(`Đã xóa ${count} trang OCR khỏi cache`);
  });

  // Dict cache clear (Phase 2 · Step 6)
  document.getElementById('btn-clear-dict-cache')?.addEventListener('click', async () => {
    const count = await countDictCache().catch(() => 0);
    if (!count) {
      showToast('Bộ nhớ đệm từ điển đang trống');
      return;
    }
    await clearDictCache();
    await refreshTranslateCacheUI();
    showToast(`Đã xóa ${count} mục từ điển khỏi cache`);
  });

  // Backup Export (#004) & Restore JSON v2 (Step 6)
  const includeKeysEl = document.getElementById('backup-include-keys');
  const includeDictEl = document.getElementById('backup-include-dict');
  initBackupDownloadButton(document.getElementById('btn-export-backup-wrap'), async (setProgress) => {
    const includeApiKeys = Boolean(includeKeysEl?.checked);
    const includeDictCache = Boolean(includeDictEl?.checked);
    const payload = await buildBackupPayload({ includeApiKeys, includeDictCache, onProgress: setProgress });
    const { fileName, bytes, cancelled } = await triggerJsonDownload(payload);
    if (cancelled) {
      showToast('Đã hủy lưu bản sao lưu');
      return;
    }
    const kb = Math.max(1, Math.round(bytes / 1024));
    showToast(`Đã xuất ${fileName} (${kb} KB)${includeApiKeys ? ' — CÓ kèm API key' : ''}`);
  });

  const btnImportBackup = document.getElementById('btn-import-backup');
  const backupInput = document.getElementById('backup-file-input');
  btnImportBackup?.addEventListener('click', () => backupInput?.click());
  backupInput?.addEventListener('change', async () => {
    const file = backupInput.files?.[0];
    backupInput.value = '';
    if (!file) return;
    try {
      const raw = await file.text();
      const res = await restoreFromBackupJson(raw);
      await library.refresh().catch(() => {});
      await refreshTranslateCacheUI();
      let nextTheme = 'light';
      try { nextTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch (_) {}
      applyTheme(nextTheme);
      jellyTheme?.sync(nextTheme, true);
      syncByokUI();
      showToast(`Đã khôi phục: ${res.counts.books} sách, ${res.counts.bookmarks} dấu trang, ${res.counts.glossary || 0} glossary, ${res.counts.translations} bản dịch, ${res.counts.ocrCache} OCR${res.counts.dictCache ? `, ${res.counts.dictCache} từ điển` : ''}${res.restoredKeys ? ' (+ API key)' : ''}`, 4600);
    } catch (err) {
      showToast(`Lỗi nhập sao lưu: ${err?.message || err}`, 3600);
    }
  });

  // WebDAV Hybrid Sync + E2EE controls (Phase 3 · Step 4)
  const wdUrl = document.getElementById('wd-url');
  const wdUser = document.getElementById('wd-user');
  const wdPass = document.getElementById('wd-pass');
  const wdPath = document.getElementById('wd-path');
  const wdE2ee = document.getElementById('wd-e2ee');
  const wdE2eePassWrap = document.getElementById('wd-e2ee-pass-wrap');
  const wdE2eePass = document.getElementById('wd-e2ee-pass');
  const wdIncTr = document.getElementById('wd-inc-tr');
  const wdIncOcr = document.getElementById('wd-inc-ocr');
  const wdAuto = document.getElementById('wd-auto');
  const wdStatus = document.getElementById('wd-status');
  const btnWdTest = document.getElementById('btn-wd-test');
  const btnWdPush = document.getElementById('btn-wd-push');
  const btnWdPull = document.getElementById('btn-wd-pull');
  const btnWdClear = document.getElementById('btn-wd-clear');

  const renderWdStatus = (text) => {
    if (wdStatus) wdStatus.textContent = text;
  };
  const syncWdFormFromCfg = () => {
    const cfg = getWebDavConfig();
    if (wdUrl) wdUrl.value = cfg.url || '';
    if (wdUser) wdUser.value = cfg.username || '';
    if (wdPass) wdPass.value = cfg.password || '';
    if (wdPath) wdPath.value = cfg.remotePath || '/TieuThuVien/sync-v1.json';
    if (wdE2ee) wdE2ee.checked = Boolean(cfg.e2eeEnabled);
    if (wdE2eePassWrap) wdE2eePassWrap.hidden = !cfg.e2eeEnabled;
    if (wdE2eePass) wdE2eePass.value = cfg.e2eePassphrase || '';
    if (wdIncTr) wdIncTr.checked = cfg.includeTranslations !== false;
    if (wdIncOcr) wdIncOcr.checked = cfg.includeOcr !== false;
    if (wdAuto) wdAuto.checked = Boolean(cfg.autoSync);
    if (cfg.lastSyncAt) {
      const t = new Date(cfg.lastSyncAt).toLocaleString('vi-VN');
      renderWdStatus(`Lần gần nhất: ${t}${cfg.lastSyncMsg ? ` — ${cfg.lastSyncMsg}` : ''}`);
    } else {
      renderWdStatus('Chưa đồng bộ lần nào.');
    }
  };
  const persistWdForm = () => {
    const cfg = saveWebDavConfig({
      url: wdUrl?.value.trim() || '',
      username: wdUser?.value.trim() || '',
      password: wdPass?.value || '',
      remotePath: wdPath?.value.trim() || '/TieuThuVien/sync-v1.json',
      e2eeEnabled: Boolean(wdE2ee?.checked),
      e2eePassphrase: wdE2eePass?.value || '',
      includeTranslations: Boolean(wdIncTr?.checked),
      includeOcr: Boolean(wdIncOcr?.checked),
      autoSync: Boolean(wdAuto?.checked)
    });
    if (wdE2eePassWrap) wdE2eePassWrap.hidden = !cfg.e2eeEnabled;
    return cfg;
  };
  const afterWdMergeRefresh = async (res) => {
    await library.refresh().catch(() => {});
    await refreshTranslateCacheUI();
    let nextTheme = 'light';
    try { nextTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch (_) {}
    applyTheme(nextTheme);
    jellyTheme?.sync(nextTheme, true);
    const kb = res.bytes ? ` · ${Math.max(1, Math.round(res.bytes / 1024))} KB` : '';
    const extra = res.counts
      ? ` (${res.counts.books || 0} sách, ${res.counts.glossary || 0} glossary, ${res.counts.translations || 0} dịch)`
      : '';
    renderWdStatus(`Đã ${res.direction === 'push' ? 'đẩy lên' : res.direction === 'pull' ? 'kéo xuống' : 'đồng bộ 2 chiều'}${res.encrypted ? ' [E2EE]' : ''}${kb}${extra}.`);
  };

  [wdUrl, wdUser, wdPass, wdPath, wdE2eePass].forEach((el) => {
    el?.addEventListener('change', persistWdForm);
    el?.addEventListener('blur', persistWdForm);
  });
  [wdE2ee, wdIncTr, wdIncOcr, wdAuto].forEach((el) => {
    el?.addEventListener('change', persistWdForm);
  });

  btnWdTest?.addEventListener('click', async () => {
    const cfg = persistWdForm();
    renderWdStatus('Đang kiểm tra kết nối WebDAV…');
    try {
      const r = await testWebDavConnection(cfg);
      const msg = `Kết nối thành công (HTTP ${r.status} · ${r.via === 'proxy' ? 'proxy cục bộ' : 'trực tiếp'})`;
      renderWdStatus(msg);
      showToast(msg);
    } catch (err) {
      const msg = `Lỗi kết nối: ${err?.message || err}`;
      renderWdStatus(msg);
      showToast(msg, 4200);
    }
  });

  initBackupDownloadButton(document.getElementById('btn-wd-sync-wrap'), async (setProgress) => {
    const cfg = persistWdForm();
    renderWdStatus('Đang đồng bộ 2 chiều…');
    try {
      const res = await syncWebDav(cfg, { direction: 'merge', onProgress: setProgress });
      await afterWdMergeRefresh(res);
      showToast(`Đồng bộ WebDAV xong${res.encrypted ? ' (E2EE)' : ''}`);
    } catch (err) {
      const msg = `Lỗi đồng bộ: ${err?.message || err}`;
      renderWdStatus(msg);
      showToast(msg, 4500);
      throw err;
    }
  });

  btnWdPush?.addEventListener('click', async () => {
    const cfg = persistWdForm();
    renderWdStatus('Đang đẩy dữ liệu lên WebDAV…');
    try {
      const res = await syncWebDav(cfg, { direction: 'push' });
      await afterWdMergeRefresh(res);
      showToast('Đã đẩy bản đồng bộ lên WebDAV');
    } catch (err) {
      const msg = `Lỗi đẩy lên: ${err?.message || err}`;
      renderWdStatus(msg);
      showToast(msg, 4500);
    }
  });

  btnWdPull?.addEventListener('click', async () => {
    const cfg = persistWdForm();
    renderWdStatus('Đang kéo dữ liệu từ WebDAV…');
    try {
      const res = await syncWebDav(cfg, { direction: 'pull' });
      await afterWdMergeRefresh(res);
      showToast('Đã kéo và gộp dữ liệu từ WebDAV');
    } catch (err) {
      const msg = `Lỗi kéo xuống: ${err?.message || err}`;
      renderWdStatus(msg);
      showToast(msg, 4500);
    }
  });

  btnWdClear?.addEventListener('click', () => {
    clearWebDavConfig();
    syncWdFormFromCfg();
    showToast('Đã xóa cấu hình WebDAV khỏi máy này');
  });

  syncWdFormFromCfg();
  syncByokUI();
  refreshTranslateCacheUI();
}

// Initialize Reader & Library
const readerShell = document.getElementById('reader-shell');
const readerPlaceholder = document.getElementById('reader-placeholder');

bookmarkRibbon = initBookmarkRibbon(document.getElementById('reader-bookmark'), async () => {
  return reader ? reader.toggleBookmark() : null;
});

backToTop = initBackToTop(document.getElementById('btn-back-top'));

reader = createReader({
  stageEl: document.getElementById('reader-stage'),
  titleEl: document.getElementById('reader-title'),
  metaEl: document.getElementById('reader-meta'),
  progressEl: document.getElementById('reader-progress'),
  tocPanelEl: document.getElementById('reader-toc-panel'),
  bookmarksPanelEl: document.getElementById('reader-bm-panel'),
  ocrBannerEl: document.getElementById('reader-ocr-banner'),
  onProgressChange: (frac) => {
    if (backToTop && currentTab === 'reader') backToTop.setProgress(frac);
  },
  onBookmarkState: (active, count) => {
    if (bookmarkRibbon) bookmarkRibbon.setState(active, count);
  },
  onThemeChange: (theme) => {
    applyTheme(theme);
    jellyTheme?.sync(theme, true);
  },
  onFontSizeChange: (fs) => {
    const sel = document.getElementById('pref-fontsize');
    if (sel) sel.value = String(fs);
    try {
      const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      localStorage.setItem(PREF_KEY, JSON.stringify({ ...saved, fontSize: String(fs) }));
    } catch (_) {}
  },
  onBack: () => {
    switchTab('library');
    scheduleAutoWebDavSync({
      onSynced: () => {
        library.refresh().catch(() => {});
        refreshTranslateCacheUI();
      }
    });
  },
  onOpenTranslateProfile: (opts) => translateProfileSheet?.open(opts),
  onToast: showToast
});

const translateProfileSheet = createTranslateProfileSheet({
  onSaved: ({ kind, id, record }) => {
    reader?.syncTranslateContext?.({ kind, id, record });
    library?.refresh?.().catch(() => {});
  },
  onToast: showToast
});

async function openBookInReader(meta, blob) {
  if (reader?.getActive?.()?.meta?.id === meta?.id && readerShell && !readerShell.hidden) {
    if (readerPlaceholder) readerPlaceholder.hidden = true;
    switchTab('reader');
    reader.resumeFullscreen?.();
    updateBackToTopVisibility();
    return;
  }
  if (readerShell) readerShell.hidden = false;
  if (readerPlaceholder) readerPlaceholder.hidden = true;
  switchTab('reader');
  await reader.open(meta, blob, getPrefs());
  updateBackToTopVisibility();
}

const bookStudio = createBookStudioController({
  onOpenBook: (meta, blob) => openBookInReader(meta, blob),
  onLibraryChanged: () => library?.refresh?.().catch(() => {}),
  onToast: showToast,
  onOpenSettings: () => switchTab('settings')
});

const novelFinder = createNovelFinderController({
  onOpenStudio: () => switchTab('studio'),
  onSendToStudio: (payload) => {
    switchTab('studio');
    bookStudio?.loadExternalFiles?.(payload);
  },
  onOpenBook: (meta, blob) => openBookInReader(meta, blob),
  onLibraryChanged: () => library?.refresh?.().catch(() => {}),
  onOpenSettings: () => switchTab('settings'),
  onToast: showToast
});

const folioStageEl = document.getElementById('folio-stage');
const dropZoneEl = document.getElementById('drop-zone');
const heroIntroEl = document.getElementById('hero-intro');
const heroResumeEl = document.getElementById('hero-resume');
const heroCoverBtn = document.getElementById('hero-cover-btn');
const heroResumeTitle = document.getElementById('hero-resume-title');
const heroResumeMeta = document.getElementById('hero-resume-meta');
const heroResumeChap = document.getElementById('hero-resume-chap');
const heroProgressFill = document.getElementById('hero-progress-fill');
const heroProgressPct = document.getElementById('hero-progress-pct');
const btnHeroResume = document.getElementById('btn-hero-resume');
const btnHeroJump = document.querySelector('[data-tab-jump="reader"]');

let recentBookId = null;

function renderHeroContinue(books = []) {
  const recent = books[0] || null;
  const hasBook = Boolean(recent);
  if (folioStageEl) folioStageEl.classList.toggle('is-compact', hasBook);
  if (dropZoneEl) dropZoneEl.classList.toggle('is-compact', hasBook);
  if (heroIntroEl) heroIntroEl.hidden = hasBook;
  if (heroResumeEl) heroResumeEl.hidden = !hasBook;
  if (btnHeroResume) btnHeroResume.hidden = !hasBook;
  if (btnHeroJump) btnHeroJump.hidden = hasBook;
  if (!recent) {
    recentBookId = null;
    return;
  }

  recentBookId = recent.id;
  const pct = Math.round((Number(recent.progress) || 0) * 100);
  if (heroResumeTitle) heroResumeTitle.textContent = recent.title;
  const fmt = (recent.format || 'TXT').toUpperCase();
  if (heroResumeMeta) heroResumeMeta.textContent = `${recent.author ? recent.author + ' · ' : ''}${fmt}`;
  if (heroResumeChap) {
    heroResumeChap.textContent = recent.lastChapter && recent.lastChapter !== recent.title
      ? recent.lastChapter
      : (pct > 0 ? 'Đang đọc dở' : 'Chưa bắt đầu đọc');
  }
  if (heroProgressFill) heroProgressFill.style.width = `${pct}%`;
  if (heroProgressPct) heroProgressPct.textContent = `${pct}%`;

  if (heroCoverBtn) {
    heroCoverBtn.replaceChildren();
    if (recent.coverDataUrl) {
      const img = document.createElement('img');
      img.src = recent.coverDataUrl;
      img.alt = `Bìa ${recent.title}`;
      heroCoverBtn.append(img);
    } else {
      const fb = document.createElement('span');
      fb.className = `hero-cover-fallback ${coverToneClass(recent.format)}`;
      const fmtSpan = document.createElement('span');
      fmtSpan.className = 'hero-cover-fmt';
      fmtSpan.textContent = fmt;
      const tSpan = document.createElement('span');
      tSpan.className = 'hero-cover-title';
      tSpan.textContent = recent.title;
      fb.append(fmtSpan, tSpan);
      heroCoverBtn.append(fb);
    }
    bindCoverSpotlightTilt(heroCoverBtn);
  }
}

btnHeroResume?.addEventListener('click', () => {
  if (recentBookId) library.openById(recentBookId);
});
heroCoverBtn?.addEventListener('click', () => {
  if (recentBookId) library.openById(recentBookId);
});

const library = createLibrary({
  listEl: document.getElementById('library-list'),
  countEl: document.getElementById('library-count'),
  emptyEl: document.getElementById('library-empty'),
  shelfTabsEl: document.getElementById('shelf-tabs'),
  shelfTabsWrapEl: document.getElementById('shelf-tabs-wrap'),
  shelfLineEl: document.getElementById('shelf-tabs-line'),
  stickyBarEl: document.getElementById('lib-sticky-bar'),
  sortGroupEl: document.getElementById('lib-sort-group'),
  viewGroupEl: document.getElementById('lib-view-group'),
  selectModeBtn: document.getElementById('btn-lib-select-mode'),
  filterEmptyEl: document.getElementById('library-filter-empty'),
  emptyTitleEl: document.getElementById('lib-empty-title'),
  emptySubEl: document.getElementById('lib-empty-sub'),
  emptySuggestionsEl: document.getElementById('lib-empty-suggestions'),
  bulkDockEl: document.getElementById('bulk-dock'),
  bulkCountEl: document.getElementById('bulk-count'),
  suggestBarEl: document.getElementById('series-suggest-bar'),
  onOpenBook: openBookInReader,
  onOpenGlossary: (opts) => reader?.openGlossary(opts),
  onOpenTranslateProfile: (opts) => translateProfileSheet?.open(opts),
  onBooksChange: renderHeroContinue,
  onToast: showToast,
  onToastUndo: showToastUndo,
  onSearchSync: (q) => expandingSearch?.setValue(q, true)
});

document.getElementById('btn-reader-back')?.addEventListener('click', () => {
  reader?.flushSave?.();
  reader?.exitFullscreen();
  switchTab('library');
});

// File import + Split action (#010) + Quick Paste Modal
const fileInput = document.getElementById('file-input');
const pickedInfo = document.getElementById('picked-info');
const pasteModal = document.getElementById('paste-modal');
const pasteTitle = document.getElementById('paste-title');
const pasteContent = document.getElementById('paste-content');

let splitCtrl = null;

async function handleFiles(files) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const f = list[0];
  splitCtrl?.flashState('busy', 'Đang lưu…');
  try {
    const meta = await library.importFile(f);
    if (meta) {
      if (pickedInfo) {
        pickedInfo.textContent = `Đã lưu vào tủ sách: ${meta.title} (${meta.format.toUpperCase()}). Bấm mở để đọc ngay.`;
      }
      splitCtrl?.flashState('done', 'Đã thêm sách');
      showToast(`Đã thêm "${meta.title}"`);
      // Auto-open immediately for smooth UX
      await library.openById(meta.id);
    } else {
      splitCtrl?.flashState('idle');
    }
  } catch (err) {
    splitCtrl?.flashState('idle');
    showToast(`Lỗi lưu tệp: ${err?.message || err}`);
  }
}

splitCtrl = initSplitAction(document.getElementById('split-add-book'), async (action) => {
  if (action === 'pick') {
    fileInput?.click();
  } else if (action === 'paste') {
    if (pasteModal) {
      pasteModal.hidden = false;
      pasteTitle?.focus();
    }
  } else if (action === 'recent') {
    await library.openMostRecent();
  }
});

fileInput?.addEventListener('change', () => {
  const picked = Array.from(fileInput.files || []);
  fileInput.value = '';
  if (picked.length) handleFiles(picked);
});

const dropZone = document.getElementById('drop-zone');
if (dropZone) {
  ['dragenter', 'dragover'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.add('is-drag'); });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.remove('is-drag'); });
  });
  dropZone.addEventListener('drop', (e) => handleFiles(e.dataTransfer && e.dataTransfer.files));
  dropZone.addEventListener('click', () => fileInput?.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput?.click();
    }
  });
}

// Allow dropping files anywhere over Library view when drop-zone is compacted
const libViewEl = document.getElementById('view-library');
if (libViewEl) {
  let dragDepth = 0;
  libViewEl.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    libViewEl.classList.add('is-drag-over');
  });
  libViewEl.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });
  libViewEl.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) libViewEl.classList.remove('is-drag-over');
  });
  libViewEl.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    dragDepth = 0;
    libViewEl.classList.remove('is-drag-over');
    if (e.target.closest?.('#drop-zone')) return;
    handleFiles(e.dataTransfer.files);
  });
}

document.getElementById('paste-cancel')?.addEventListener('click', () => {
  if (pasteModal) pasteModal.hidden = true;
});
pasteModal?.addEventListener('click', (e) => {
  if (e.target === pasteModal) pasteModal.hidden = true;
});
document.getElementById('paste-save')?.addEventListener('click', async () => {
  const title = pasteTitle?.value || '';
  const body = pasteContent?.value || '';
  if (!body.trim()) {
    showToast('Vui lòng dán ít nhất một đoạn văn bản');
    return;
  }
  const meta = await library.importTextSnippet(title, body);
  if (pasteModal) pasteModal.hidden = true;
  if (pasteTitle) pasteTitle.value = '';
  if (pasteContent) pasteContent.value = '';
  if (meta) {
    showToast(`Đã lưu "${meta.title}"`);
    await library.openById(meta.id);
  }
});

// System health check
function setChip(id, text, ok) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('chip--ok', Boolean(ok));
}

async function checkHealth() {
  const mode = document.getElementById('backend-mode');
  const sysSummary = document.getElementById('settings-sys-summary');
  const hServer = document.getElementById('health-server');
  const hTts = document.getElementById('health-tts');
  const hOcr = document.getElementById('health-ocr');
  if (isAndroidApp()) {
    const ver = getAndroidVersion();
    const label = `Android v${ver?.versionName || '1.0.0'}`;
    if (mode) mode.textContent = label;
    if (sysSummary) sysSummary.textContent = `${label} · Offline-First`;
    if (hServer) hServer.textContent = 'Ứng dụng Android (Offline-First · Lưu file SAF & WebDAV gốc)';
    setChip('chip-server', 'Android', true);
    if (hasAndroidEdgeTts()) {
      if (hTts) hTts.textContent = 'Edge Neural (22 giọng) + Android TTS offline';
      setChip('chip-tts', 'Edge + TTS', true);
    } else {
      if (hTts) hTts.textContent = 'Android TextToSpeech (giọng đọc offline trên máy)';
      setChip('chip-tts', 'Android TTS', true);
    }
    if (hOcr) hOcr.textContent = 'Tesseract.js chạy cục bộ trên máy';
    setChip('chip-ocr', 'Tesseract', true);
    return;
  }
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (mode) mode.textContent = `Python ${data.python}`;
    if (sysSummary) sysSummary.textContent = `Online · Python ${data.python} · ${data.edge_tts ? 'edge-tts' : 'Web Speech'} · ${data.rapidocr ? 'RapidOCR' : 'Tesseract'}`;
    const cbrNote = data.cbr_tool ? ` · CBR (${data.cbr_tool})` : ' · thiếu tool CBR';
    if (hServer) hServer.textContent = `Sẵn sàng tại ${location.host}${cbrNote}`;
    setChip('chip-server', 'Online', true);
    if (hTts) hTts.textContent = data.edge_tts ? 'edge-tts sẵn sàng (giọng Neural)' : 'Chưa cài edge-tts — dùng Web Speech API';
    setChip('chip-tts', data.edge_tts ? 'Neural' : 'Fallback', data.edge_tts);
    if (hOcr) hOcr.textContent = data.rapidocr ? 'RapidOCR (ONNX CPU) sẵn sàng' : 'Chưa cài RapidOCR — fallback Tesseract.js';
    setChip('chip-ocr', data.rapidocr ? 'ONNX' : 'Browser', data.rapidocr);
  } catch (_) {
    if (mode) mode.textContent = 'Chế độ tĩnh';
    if (sysSummary) sysSummary.textContent = 'Chế độ tĩnh (offline) · Web Speech & Tesseract';
    if (hServer) hServer.textContent = 'Chưa bật server.py (vẫn đọc offline bình thường)';
    setChip('chip-server', 'Tĩnh', false);
    setChip('chip-tts', 'Web Speech', false);
    setChip('chip-ocr', 'Tesseract', false);
  }
}

// Boot
let savedTheme = 'light';
try { savedTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch (_) {}
applyTheme(savedTheme);

jellyTheme = initJellySegmented(document.getElementById('theme-seg'), (theme, btn) => {
  switchThemeWithReveal(theme, btn);
});
jellyTheme.sync(savedTheme, true);

notchedTabs = initNotchedTabBar(document.getElementById('tab-capsule'), (tabId) => {
  switchTab(tabId);
});
notchedTabs.sync(currentTab, true);

expandingSearch = initExpandingSearch(document.getElementById('lib-search-box'), {
  onQueryChange: (q) => library.setQuery(q)
});

initSettingsAccordion(document.getElementById('settings-accordion'));

document.querySelectorAll('[data-tab-jump]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tabJump));
});
function syncTopbarHeightVar() {
  const tb = document.querySelector('.topbar');
  if (tb) {
    document.documentElement.style.setProperty('--topbar-h', `${Math.ceil(tb.getBoundingClientRect().height)}px`);
  }
}

window.addEventListener('scroll', updateBackToTopVisibility, { passive: true });
window.addEventListener('resize', syncTopbarHeightVar, { passive: true });
requestAnimationFrame(syncTopbarHeightVar);

initPrefs();
initAndroidUpdaterUI();
library.refresh().catch(() => {});
checkHealth();
setTimeout(() => {
  scheduleAutoWebDavSync({
    onSynced: () => {
      library.refresh().catch(() => {});
      refreshTranslateCacheUI();
    }
  });
}, 3000);

function initAndroidUpdaterUI() {
  if (!isAndroidApp()) return;
  const card = document.getElementById('android-update-card');
  const verChip = document.getElementById('android-ver-chip');
  const statusEl = document.getElementById('android-update-status');
  const notesEl = document.getElementById('android-update-notes');
  const barEl = document.getElementById('android-update-bar');
  const fillEl = document.getElementById('android-update-fill');
  const btnCheck = document.getElementById('btn-android-check-update');
  const btnInstall = document.getElementById('btn-android-install-update');
  if (!card) return;

  card.hidden = false;
  const ver = getAndroidVersion();
  if (verChip && ver) verChip.textContent = `v${ver.versionName}`;

  const renderState = (state) => {
    if (!state) return;
    if (verChip && state.currentVersionName) {
      verChip.textContent = `v${state.currentVersionName}`;
    }
    const status = String(state.status || 'idle');
    if (statusEl) {
      statusEl.classList.toggle('is-error', status === 'error');
      statusEl.textContent = state.message || (
        status === 'available' ? `Có bản mới v${state.remoteVersionName}.` :
        status === 'ready' ? `Bản v${state.remoteVersionName} đã sẵn sàng cài đặt.` :
        'Sẵn sàng kiểm tra bản cập nhật.'
      );
    }
    if (notesEl) {
      const notes = String(state.notes || '').trim();
      notesEl.hidden = !notes;
      notesEl.textContent = notes;
    }
    const busy = status === 'checking' || status === 'downloading';
    if (btnCheck) {
      btnCheck.disabled = busy;
      btnCheck.textContent = status === 'checking' ? 'Đang kiểm tra…' : 'Kiểm tra cập nhật';
    }
    if (barEl && fillEl) {
      const showBar = status === 'downloading';
      barEl.hidden = !showBar;
      if (showBar) {
        const pct = Number(state.progress);
        fillEl.style.width = `${pct >= 0 ? Math.min(100, pct) : 35}%`;
      }
    }
    if (btnInstall) {
      const canInstall = status === 'available' || status === 'ready' || status === 'need_permission';
      btnInstall.hidden = !canInstall;
      btnInstall.disabled = busy;
      btnInstall.textContent = (status === 'ready' || status === 'need_permission')
        ? 'Cài đặt bản cập nhật'
        : 'Tải & cài đặt ngay';
    }
  };

  btnCheck?.addEventListener('click', () => {
    checkAndroidUpdate();
  });
  btnInstall?.addEventListener('click', () => {
    downloadAndInstallAndroidUpdate();
  });

  onAndroidUpdateStatus(renderState);
  renderState(getAndroidUpdateState());
}

window.__ttvHandleBack = () => {
  const memoryDialog = document.getElementById('story-memory');
  if (memoryDialog?.open) {
    memoryDialog.close();
    return true;
  }
  if (translateProfileSheet?.isOpen?.()) {
    translateProfileSheet.close();
    return true;
  }
  if (novelFinder?.handleBack?.()) return true;
  if (bookStudio?.handleBack?.()) return true;
  if (pasteModal && !pasteModal.hidden) {
    pasteModal.hidden = true;
    return true;
  }
  if (currentTab === 'reader') {
    if (reader?.handleBack?.()) return true;
    switchTab('library');
    return true;
  }
  if (currentTab !== 'library') {
    switchTab('library');
    return true;
  }
  return false;
};

const isNativeAndroidWebView = isAndroidApp() || location.hostname === 'appassets.androidplatform.net';
if (!isNativeAndroidWebView && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !swReloaded && !document.body.classList.contains('is-reading')) {
      swReloaded = true;
      location.reload();
    }
  });
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.update().catch(() => {});
  }).catch(() => {});
}
