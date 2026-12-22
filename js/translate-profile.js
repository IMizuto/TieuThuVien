/* Tiểu Thư Viện — 3-Tier Per-Book / Per-Series AI Translation Profile Sheet (Phase 9 · Step 9.3)
 *
 * Non-secret metadata only (Luật 91/2025/QH15):
 *  - Edits `translatePrefs` on a book or series (`provider`, `model`, `sourceLang`, `targetLang`, `genre`, `styleNote`).
 *  - Never reads/writes API keys into book/series metadata or backup payloads.
 *  - Supports live inheritance preview (`Sách → Bộ truyện → Mặc định toàn app`) and 1-tap reset.
 */

import { getSeries, updateBook, updateSeries } from './db.js';
import {
  PROVIDERS,
  LANG_LABELS,
  GENRE_PRESETS,
  MAX_STYLE_NOTE_LEN,
  getApiKey,
  getTranslatePrefs,
  getGenrePreset,
  normalizeBookTranslatePrefs,
  resolveEffectiveTranslatePrefs
} from './translate.js';

const SOURCE_LABELS = {
  book: 'Sách',
  series: 'Bộ',
  global: 'Mặc định'
};

/** Short human-readable summary of an effective translation profile. */
export function formatTranslateSummary(effective, { includeOrigin = true } = {}) {
  if (!effective) return '';
  const pInfo = PROVIDERS[effective.provider] || PROVIDERS.free;
  const pShort = pInfo.label.replace(/\s*\(BYOK\)\s*$/i, '').replace(/^Google\s+/i, '');
  const gInfo = getGenrePreset(effective.genre);
  const parts = [pShort];
  if (pInfo.isLLM && effective.model) parts.push(effective.model);
  if (effective.genre && effective.genre !== 'default') parts.push(gInfo.shortLabel || gInfo.label);
  if (!includeOrigin) return parts.join(' · ');

  let origin = 'Mặc định';
  if (effective.hasBookOverride || effective.sources?.provider === 'book' || effective.sources?.model === 'book' || effective.sources?.genre === 'book' || effective.sources?.styleNote === 'book') {
    origin = 'Tùy chỉnh';
  } else if (effective.hasSeriesOverride || effective.sources?.provider === 'series' || effective.sources?.model === 'series' || effective.sources?.genre === 'series' || effective.sources?.styleNote === 'series') {
    origin = 'Kế thừa Bộ';
  }
  return `${origin}: ${parts.join(' · ')}`;
}

/** Compact chip label shown on Detail Sheet (returns empty string if purely global default). */
export function formatTranslateChipLabel(effective) {
  if (!effective) return '';
  if (!effective.hasBookOverride && !effective.hasSeriesOverride) return '';
  const pInfo = PROVIDERS[effective.provider] || PROVIDERS.free;
  const pShort = pInfo.label.replace(/\s*\(BYOK\)\s*$/i, '').replace(/^Google\s+/i, '');
  const gInfo = getGenrePreset(effective.genre);
  const prefix = effective.hasBookOverride ? 'AI' : 'AI Bộ';
  return effective.genre && effective.genre !== 'default'
    ? `${prefix}: ${pShort} · ${gInfo.shortLabel}`
    : `${prefix}: ${pShort}`;
}

export function createTranslateProfileSheet({ onSaved, onToast } = {}) {
  if (typeof document === 'undefined') {
    return { open: () => {}, close: () => {}, isOpen: () => false };
  }

  const sheet = document.getElementById('translate-profile-sheet');
  const backdrop = document.getElementById('tr-profile-backdrop');
  const titleEl = document.getElementById('tr-profile-title');
  const subEl = document.getElementById('tr-profile-sub');
  const inheritNote = document.getElementById('tr-profile-inherit-note');
  const keyWarn = document.getElementById('tr-profile-key-warn');
  const providerSel = document.getElementById('tr-profile-provider');
  const modelInput = document.getElementById('tr-profile-model');
  const modelHint = document.getElementById('tr-profile-model-hint');
  const srcSel = document.getElementById('tr-profile-src');
  const dstSel = document.getElementById('tr-profile-dst');
  const genreSel = document.getElementById('tr-profile-genre');
  const styleInput = document.getElementById('tr-profile-style');
  const styleCount = document.getElementById('tr-profile-style-count');
  const btnReset = document.getElementById('btn-tr-profile-reset');
  const btnClose = document.getElementById('btn-tr-profile-close');
  const form = document.getElementById('tr-profile-form');

  if (!sheet || !form) {
    return { open: () => {}, close: () => {}, isOpen: () => false };
  }

  let state = null; // { kind: 'book'|'series', id, bookMeta, seriesMeta }

  const close = () => {
    sheet.classList.remove('is-open');
    backdrop?.classList.remove('is-open');
    state = null;
  };

  const isOpen = () => sheet.classList.contains('is-open');

  const fillStaticOptions = (inheritTargetLabel) => {
    if (providerSel) {
      providerSel.replaceChildren();
      const optDef = document.createElement('option');
      optDef.value = '';
      optDef.textContent = `Kế thừa (${inheritTargetLabel})`;
      providerSel.append(optDef);
      Object.values(PROVIDERS).forEach((p) => {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.label;
        providerSel.append(o);
      });
    }
    if (srcSel) {
      srcSel.replaceChildren();
      const optDef = document.createElement('option');
      optDef.value = '';
      optDef.textContent = `Kế thừa (${inheritTargetLabel})`;
      srcSel.append(optDef);
      Object.entries(LANG_LABELS).forEach(([k, label]) => {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = label;
        srcSel.append(o);
      });
    }
    if (dstSel) {
      dstSel.replaceChildren();
      const optDef = document.createElement('option');
      optDef.value = '';
      optDef.textContent = `Kế thừa (${inheritTargetLabel})`;
      dstSel.append(optDef);
      ['vi', 'en'].forEach((k) => {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = LANG_LABELS[k] || k;
        dstSel.append(o);
      });
    }
    if (genreSel) {
      genreSel.replaceChildren();
      const optDef = document.createElement('option');
      optDef.value = '';
      optDef.textContent = `Kế thừa (${inheritTargetLabel})`;
      genreSel.append(optDef);
      Object.values(GENRE_PRESETS).forEach((g) => {
        const o = document.createElement('option');
        o.value = g.id;
        o.textContent = g.label;
        genreSel.append(o);
      });
    }
  };

  const readDraftPrefs = () => {
    const raw = {
      provider: providerSel?.value || undefined,
      model: modelInput?.value?.trim() || undefined,
      sourceLang: srcSel?.value || undefined,
      targetLang: dstSel?.value || undefined,
      genre: genreSel?.value || undefined,
      styleNote: styleInput?.value || undefined
    };
    return normalizeBookTranslatePrefs(raw);
  };

  const updatePreview = () => {
    if (!state) return;
    const globalPrefs = getTranslatePrefs();
    const draft = readDraftPrefs();
    const previewSeries = state.kind === 'series'
      ? { ...(state.seriesMeta || {}), translatePrefs: draft }
      : (state.seriesMeta || null);
    const previewBook = state.kind === 'book'
      ? { ...(state.bookMeta || {}), translatePrefs: draft }
      : null;

    const eff = resolveEffectiveTranslatePrefs({
      globalPrefs,
      seriesMeta: previewSeries,
      bookMeta: previewBook
    });
    const pInfo = PROVIDERS[eff.provider] || PROVIDERS.free;
    const gInfo = getGenrePreset(eff.genre);

    if (styleCount) {
      const len = (styleInput?.value || '').length;
      styleCount.textContent = `${len}/${MAX_STYLE_NOTE_LEN}`;
    }

    if (modelInput) {
      modelInput.disabled = !pInfo.isLLM;
      modelInput.placeholder = pInfo.isLLM
        ? (globalPrefs.models?.[eff.provider] || pInfo.defaultModel || 'Mặc định theo nguồn')
        : 'Không dùng model (nguồn miễn phí)';
    }
    if (modelHint) {
      if (!pInfo.isLLM) {
        modelHint.textContent = 'Nguồn miễn phí không dùng model tùy chỉnh.';
      } else {
        const srcTag = SOURCE_LABELS[eff.sources?.model] || 'Mặc định';
        modelHint.textContent = `Model hiệu lực (${srcTag}): ${eff.model || pInfo.defaultModel}`;
      }
    }

    if (inheritNote) {
      const modelTxt = pInfo.isLLM && eff.model ? ` · ${eff.model}` : '';
      const srcLabel = SOURCE_LABELS[eff.sources?.provider] || 'Mặc định';
      inheritNote.textContent = `Đang áp dụng: ${pInfo.label}${modelTxt} · ${gInfo.shortLabel} (${srcLabel})`;
    }

    if (keyWarn) {
      const missingKey = Boolean(pInfo.needsKey && !getApiKey(eff.provider));
      keyWarn.hidden = !missingKey;
      if (missingKey) {
        keyWarn.textContent = `Chưa có API key cho ${pInfo.label}. Mở tab Cài đặt → Khóa API theo từng hãng để nhập (không tự chuyển sang hãng khác).`;
      }
    }

    if (btnReset) {
      btnReset.disabled = !draft;
    }
  };

  const open = async ({ kind = 'book', id = '', bookMeta = null, seriesMeta = null } = {}) => {
    if (!id) return;
    let resolvedSeries = seriesMeta;
    if (kind === 'book' && !resolvedSeries && bookMeta?.seriesId) {
      resolvedSeries = await getSeries(bookMeta.seriesId).catch(() => null);
    }
    state = { kind, id, bookMeta, seriesMeta: resolvedSeries };

    const isSeries = kind === 'series';
    const hasSeriesParent = !isSeries && Boolean(resolvedSeries?.id);
    const inheritLabel = hasSeriesParent
      ? `Bộ: ${resolvedSeries.title || 'Bộ truyện'}`
      : 'Mặc định app';

    if (titleEl) {
      titleEl.textContent = isSeries ? 'Cấu hình dịch cho Bộ truyện' : 'Cấu hình dịch cho Sách';
    }
    if (subEl) {
      const targetName = isSeries
        ? (resolvedSeries?.title || 'Bộ truyện')
        : (bookMeta?.title || 'Sách hiện tại');
      subEl.textContent = isSeries
        ? `${targetName} · Áp dụng mặc định cho các tập trong bộ (tập nào chỉnh riêng sẽ ưu tiên riêng).`
        : `${targetName} · Để trống mục nào sẽ tự kế thừa từ ${hasSeriesParent ? 'Bộ truyện rồi Mặc định app' : 'Mặc định app'}.`;
    }

    fillStaticOptions(inheritLabel);

    const saved = normalizeBookTranslatePrefs(
      isSeries ? resolvedSeries?.translatePrefs : bookMeta?.translatePrefs
    ) || {};

    if (providerSel) providerSel.value = saved.provider || '';
    if (modelInput) modelInput.value = saved.model || '';
    if (srcSel) srcSel.value = saved.sourceLang || '';
    if (dstSel) dstSel.value = saved.targetLang || '';
    if (genreSel) genreSel.value = saved.genre || '';
    if (styleInput) styleInput.value = saved.styleNote || '';

    updatePreview();
    backdrop?.classList.add('is-open');
    sheet.classList.add('is-open');
  };

  [providerSel, srcSel, dstSel, genreSel].forEach((el) => el?.addEventListener('change', updatePreview));
  modelInput?.addEventListener('input', updatePreview);
  styleInput?.addEventListener('input', updatePreview);
  btnClose?.addEventListener('click', close);
  backdrop?.addEventListener('click', close);

  btnReset?.addEventListener('click', async () => {
    if (!state) return;
    const { kind, id } = state;
    const updated = kind === 'series'
      ? await updateSeries(id, { translatePrefs: null })
      : await updateBook(id, { translatePrefs: null });
    if (updated) {
      onSaved?.({ kind, id, record: updated });
      onToast?.(kind === 'series' ? 'Đã đặt lại Bộ về mặc định app' : 'Đã đặt lại Sách về kế thừa');
    }
    close();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state) return;
    const { kind, id } = state;
    const prefs = readDraftPrefs();
    const updated = kind === 'series'
      ? await updateSeries(id, { translatePrefs: prefs })
      : await updateBook(id, { translatePrefs: prefs });
    if (updated) {
      onSaved?.({ kind, id, record: updated });
      onToast?.(prefs ? 'Đã lưu cấu hình dịch (không ảnh hưởng cache cũ)' : 'Đã đặt lại về kế thừa');
    }
    close();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) {
      e.stopPropagation();
      close();
    }
  });

  return { open, close, isOpen };
}
