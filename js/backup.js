/* Tiểu Thư Viện — Local-First JSON Backup & Restore (Step 6)
 * Compliance (Luật 91/2025/QH15):
 *  - Excludes API keys (`ttv.apiKeys`) by DEFAULT. Only included if the user explicitly opts in.
 *  - Keeps JSON compact by exporting book metadata/progress/bookmarks/highlights/translations/ocrCache
 *    (binary ebook Blobs remain safely on the user's device).
 *  - Includes Lucian UX/UI Prompt #004 progress download button controller (MIT License (c) 2026 Seokwoooo).
 */

import { dumpBackupData, ensureBookFingerprints, smartMergeSyncData } from './db.js';
import { TR_PREFS_KEY, LEGACY_PREF_KEY, API_KEYS_STORAGE, validateCustomBaseUrl } from './translate.js';
import { saveTextFile } from './android-bridge.js';

const BACKUP_FORMAT = 'tieu-thu-vien-backup';
const BACKUP_VERSION = 2;
const SAFE_LS_KEYS = [
  'ttv.theme',
  LEGACY_PREF_KEY,
  TR_PREFS_KEY,
  'ttv.readerFlow',
  'ttv.bilingualMode',
  'ttv.ttsPrefs',
  'ttv.ttsCustomCfg',
  'ttv.comicPrefs',
  'ttv.libraryPrefs'
];
const JSON_PREF_KEYS = new Set([
  LEGACY_PREF_KEY,
  TR_PREFS_KEY,
  'ttv.ttsPrefs',
  'ttv.ttsCustomCfg',
  'ttv.comicPrefs',
  'ttv.libraryPrefs'
]);
const ENUM_PREF_VALUES = {
  'ttv.theme': new Set(['light', 'sepia', 'dark']),
  'ttv.readerFlow': new Set(['paginated', 'scrolled']),
  'ttv.bilingualMode': new Set(['off', 'tap', 'interleave', 'parallel'])
};

function sanitizePrefValue(key, rawVal) {
  if (typeof rawVal !== 'string') return null;
  const enumSet = ENUM_PREF_VALUES[key];
  if (enumSet) return enumSet.has(rawVal) ? rawVal : null;
  if (JSON_PREF_KEYS.has(key)) {
    let obj;
    try {
      obj = JSON.parse(rawVal);
    } catch (_) {
      return null;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (key === TR_PREFS_KEY && typeof obj.customBaseUrl === 'string' && obj.customBaseUrl.trim()) {
      const checked = validateCustomBaseUrl(obj.customBaseUrl);
      if (!checked.ok) {
        obj.customBaseUrl = '';
        return JSON.stringify(obj);
      }
    }
    if (key === 'ttv.ttsCustomCfg') {
      const clean = {
        geminiModel: typeof obj.geminiModel === 'string' ? obj.geminiModel.trim() : '',
        openaiBaseUrl: '',
        openaiModel: typeof obj.openaiModel === 'string' ? obj.openaiModel.trim() : '',
        openaiCustomVoice: typeof obj.openaiCustomVoice === 'string' ? obj.openaiCustomVoice.trim() : ''
      };
      if (typeof obj.openaiBaseUrl === 'string' && obj.openaiBaseUrl.trim()) {
        const checked = validateCustomBaseUrl(obj.openaiBaseUrl);
        clean.openaiBaseUrl = checked.ok ? checked.baseUrl : '';
      }
      return JSON.stringify(clean);
    }
    return rawVal;
  }
  return rawVal;
}

export async function buildBackupPayload({
  includeApiKeys = false,
  includeDictCache = false,
  includeTranslations = true,
  includeOcr = true,
  onProgress
} = {}) {
  onProgress?.(0.15);
  await ensureBookFingerprints().catch(() => {});
  onProgress?.(0.3);
  const dbData = await dumpBackupData({ includeDictCache });
  if (!includeTranslations) dbData.translations = [];
  if (!includeOcr) dbData.ocrCache = [];
  onProgress?.(0.6);

  const prefs = {};
  for (const k of SAFE_LS_KEYS) {
    try {
      const val = localStorage.getItem(k);
      if (val !== null) prefs[k] = val;
    } catch (_) {}
  }

  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    includesApiKeys: Boolean(includeApiKeys),
    includesDictCache: Boolean(includeDictCache),
    prefs,
    data: dbData
  };

  if (includeApiKeys) {
    try {
      const raw = localStorage.getItem(API_KEYS_STORAGE);
      if (raw) payload.apiKeys = JSON.parse(raw);
    } catch (_) {}
  }

  onProgress?.(0.9);
  return payload;
}

export async function triggerJsonDownload(payload) {
  const json = JSON.stringify(payload, null, 2);
  const dateTag = new Date().toISOString().slice(0, 10);
  const fileName = `tieu-thu-vien-backup-${dateTag}.json`;
  return saveTextFile(json, fileName, 'application/json;charset=utf-8');
}

export function applyBackupPrefs(prefs, { exportedAt = '', localPrefsUpdatedAt = '' } = {}) {
  if (!prefs || typeof prefs !== 'object') return false;
  if (localPrefsUpdatedAt) {
    const localTs = Date.parse(localPrefsUpdatedAt);
    const remoteTs = Date.parse(exportedAt || '');
    if (Number.isFinite(localTs) && (!Number.isFinite(remoteTs) || remoteTs <= localTs)) {
      return false;
    }
  }
  for (const k of SAFE_LS_KEYS) {
    const cleanVal = sanitizePrefValue(k, prefs[k]);
    if (cleanVal !== null) {
      try { localStorage.setItem(k, cleanVal); } catch (_) {}
    }
  }
  return true;
}

export async function restoreFromBackupObject(parsed, {
  allowApiKeys = true,
  applyPrefs = true,
  localPrefsUpdatedAt = ''
} = {}) {
  if (!parsed || parsed.format !== BACKUP_FORMAT || typeof parsed.data !== 'object') {
    throw new Error('Không đúng định dạng sao lưu của Tiểu Thư Viện');
  }

  // Restore non-secret local preferences only when valid and newer than local sync marker
  if (applyPrefs) {
    applyBackupPrefs(parsed.prefs, { exportedAt: parsed.exportedAt, localPrefsUpdatedAt });
  }

  // Only restore API keys if explicitly allowed & bundled in the backup file
  let restoredKeys = false;
  if (allowApiKeys && parsed.includesApiKeys && parsed.apiKeys && typeof parsed.apiKeys === 'object') {
    try {
      localStorage.setItem(API_KEYS_STORAGE, JSON.stringify(parsed.apiKeys));
      restoredKeys = true;
    } catch (_) {}
  }

  const counts = await smartMergeSyncData(parsed.data);
  return {
    counts,
    restoredKeys,
    exportedAt: parsed.exportedAt || ''
  };
}

export async function restoreFromBackupJson(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (_) {
    throw new Error('Tệp JSON không hợp lệ hoặc bị hỏng');
  }
  return restoreFromBackupObject(parsed, { allowApiKeys: true });
}

/** Lucian #004 progress download button controller */
export function initBackupDownloadButton(rootEl, onRun) {
  if (!rootEl) return null;
  const btn = rootEl.querySelector('.u004-btn');
  const pctEl = rootEl.querySelector('.u004-pct');
  if (!btn) return null;

  let busy = false;
  let resetTimer = null;

  const setProgress = (p) => {
    const clamped = Math.max(0, Math.min(1, Number(p) || 0));
    btn.style.setProperty('--p', clamped.toFixed(3));
    if (pctEl) pctEl.textContent = `${Math.round(clamped * 100)}%`;
  };

  btn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    clearTimeout(resetTimer);
    rootEl.dataset.state = 'run';
    setProgress(0.08);
    try {
      await onRun?.(setProgress);
      setProgress(1);
      rootEl.dataset.state = 'ok';
      resetTimer = setTimeout(() => {
        rootEl.dataset.state = 'idle';
        setProgress(0);
      }, 1900);
    } catch (_) {
      rootEl.dataset.state = 'idle';
      setProgress(0);
    } finally {
      busy = false;
    }
  });

  return { setProgress };
}
