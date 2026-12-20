/* Tiểu Thư Viện — Local-First JSON Backup & Restore (Step 6)
 * Compliance (Luật 91/2025/QH15):
 *  - Excludes API keys (`ttv.apiKeys`) by DEFAULT. Only included if the user explicitly opts in.
 *  - Keeps JSON compact by exporting book metadata/progress/bookmarks/highlights/translations/ocrCache
 *    (binary ebook Blobs remain safely on the user's device).
 *  - Includes Lucian UX/UI Prompt #004 progress download button controller (MIT License (c) 2026 Seokwoooo).
 */

import { dumpBackupData, ensureBookFingerprints, smartMergeSyncData } from './db.js';
import { TR_PREFS_KEY, LEGACY_PREF_KEY, API_KEYS_STORAGE } from './translate.js';

const BACKUP_FORMAT = 'tieu-thu-vien-backup';
const BACKUP_VERSION = 2;
const SAFE_LS_KEYS = [
  'ttv.theme',
  LEGACY_PREF_KEY,
  TR_PREFS_KEY,
  'ttv.readerFlow',
  'ttv.bilingualMode',
  'ttv.ttsPrefs',
  'ttv.comicPrefs'
];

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

export function triggerJsonDownload(payload) {
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const dateTag = new Date().toISOString().slice(0, 10);
  const fileName = `tieu-thu-vien-backup-${dateTag}.json`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { fileName, bytes: blob.size };
}

export async function restoreFromBackupObject(parsed, { allowApiKeys = true } = {}) {
  if (!parsed || parsed.format !== BACKUP_FORMAT || typeof parsed.data !== 'object') {
    throw new Error('Không đúng định dạng sao lưu của Tiểu Thư Viện');
  }

  // Restore non-secret local preferences
  if (parsed.prefs && typeof parsed.prefs === 'object') {
    for (const k of SAFE_LS_KEYS) {
      if (typeof parsed.prefs[k] === 'string') {
        try { localStorage.setItem(k, parsed.prefs[k]); } catch (_) {}
      }
    }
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
