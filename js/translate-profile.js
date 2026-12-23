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
  MODEL_SUGGESTIONS,
  LANG_LABELS,
  GENRE_PRESETS,
  MAX_STYLE_NOTE_LEN,
  MAX_NARRATOR_PRONOUN_LEN,
  MAX_PRONOUN_PAIRS,
  MAX_STORY_SUMMARY_LEN,
  normalizePronounPairs,
  getApiKey,
  getTranslatePrefs,
  getGenrePreset,
  normalizeBookTranslatePrefs,
  resolveEffectiveTranslatePrefs
} from './translate.js';

const SOURCE_LABELS = {
  book: 'Sách',
  series: 'Bộ',
  rule: 'Quy tắc',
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
  if (effective.sources?.provider === 'book' || effective.sources?.model === 'book') {
    origin = 'Tùy chỉnh';
  } else if (effective.sources?.provider === 'series' || effective.sources?.model === 'series') {
    origin = 'Kế thừa Bộ';
  } else if (effective.sources?.provider === 'rule' || effective.sources?.model === 'rule') {
    origin = 'Quy tắc';
  } else if (effective.hasBookOverride || effective.sources?.genre === 'book' || effective.sources?.styleNote === 'book') {
    origin = 'Tùy chỉnh';
  } else if (effective.hasSeriesOverride || effective.sources?.genre === 'series' || effective.sources?.styleNote === 'series') {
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
  const modelChipsEl = document.getElementById('tr-profile-model-chips');
  const modelHint = document.getElementById('tr-profile-model-hint');
  const srcSel = document.getElementById('tr-profile-src');
  const dstSel = document.getElementById('tr-profile-dst');
  const genreSel = document.getElementById('tr-profile-genre');
  const styleInput = document.getElementById('tr-profile-style');
  const styleCount = document.getElementById('tr-profile-style-count');
  const narratorInput = document.getElementById('tr-profile-narrator');
  const narratorHint = document.getElementById('tr-profile-narrator-hint');
  const pronounsCount = document.getElementById('tr-profile-pronouns-count');
  const pronounsInherit = document.getElementById('tr-profile-pronouns-inherit');
  const pronounsList = document.getElementById('tr-profile-pronouns-list');
  const prFrom = document.getElementById('tr-pr-from');
  const prTo = document.getElementById('tr-pr-to');
  const prSelf = document.getElementById('tr-pr-self');
  const prCall = document.getElementById('tr-pr-call');
  const btnPrAdd = document.getElementById('btn-tr-pr-add');
  const summaryInput = document.getElementById('tr-profile-summary');
  const summaryCount = document.getElementById('tr-profile-summary-count');
  const summaryHint = document.getElementById('tr-profile-summary-hint');
  const btnSummaryClear = document.getElementById('btn-tr-summary-clear');
  const btnReset = document.getElementById('btn-tr-profile-reset');
  const btnClose = document.getElementById('btn-tr-profile-close');
  const form = document.getElementById('tr-profile-form');

  if (!sheet || !form) {
    return { open: () => {}, close: () => {}, isOpen: () => false };
  }

  let state = null; // { kind: 'book'|'series', id, bookMeta, seriesMeta, parentPrefs }
  let draftPronounPairs = [];

  const pronounInputs = [prFrom, prTo, prSelf, prCall];
  const narratorPlaceholder = narratorInput?.placeholder || '';
  const summaryPlaceholder = summaryInput?.placeholder || '';

  if (narratorInput) narratorInput.maxLength = MAX_NARRATOR_PRONOUN_LEN;
  if (summaryInput) summaryInput.maxLength = MAX_STORY_SUMMARY_LEN;

  const formatPronounPair = ({ from, to, self, call }) =>
    `${from} → ${to || '*'}: ${self || '—'} / ${call || '—'}`;

  const clearPronounInputs = () => {
    pronounInputs.forEach((input) => {
      if (input) input.value = '';
    });
  };

  const renderPronounPairs = () => {
    if (pronounsCount) {
      pronounsCount.textContent = `${draftPronounPairs.length}/${MAX_PRONOUN_PAIRS}`;
    }

    if (!pronounsList) return;
    pronounsList.replaceChildren();

    draftPronounPairs.forEach((pair, index) => {
      const row = document.createElement('li');
      row.className = 'tr-pronoun-row';

      const label = document.createElement('span');
      label.textContent = formatPronounPair(pair);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn-mini';
      remove.textContent = 'Xóa';
      remove.setAttribute('aria-label', `Xóa cặp ${pair.from} → ${pair.to || '*'}`);

      remove.addEventListener('click', () => {
        draftPronounPairs.splice(index, 1);
        renderPronounPairs();
        updatePreview();
      });

      row.append(label, remove);
      pronounsList.append(row);
    });
  };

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
      styleNote: styleInput?.value || undefined,
      narratorPronoun: narratorInput?.value?.trim() || undefined,
      pronounPairs: draftPronounPairs.length
        ? draftPronounPairs.map((pair) => ({ ...pair }))
        : undefined,
      storySummary: summaryInput?.value?.trim() || undefined
    };
    return normalizeBookTranslatePrefs(raw);
  };

  const renderModelChips = (providerId, effectiveModel, isLLM) => {
    if (!modelChipsEl) return;
    const list = isLLM ? (MODEL_SUGGESTIONS[providerId] || []) : [];
    modelChipsEl.hidden = !list.length;
    modelChipsEl.replaceChildren();
    if (!list.length) return;
    const current = (modelInput?.value?.trim() || effectiveModel || '').trim();
    list.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'u029-sg';
      const active = current === m;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.textContent = m;
      btn.addEventListener('click', () => {
        if (modelInput) modelInput.value = m;
        updatePreview();
      });
      modelChipsEl.append(btn);
    });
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

    if (summaryCount) {
      const len = (summaryInput?.value || '').length;
      summaryCount.textContent = `${len}/${MAX_STORY_SUMMARY_LEN}`;
    }

    const parent = state.parentPrefs;
    const inheritedPairs = parent?.pronounPairs || [];

    if (narratorHint) {
      narratorHint.hidden = !parent?.narratorPronoun;
      narratorHint.textContent = !parent?.narratorPronoun
        ? ''
        : eff.sources?.narratorPronoun === 'series'
          ? `Đang kế thừa từ Bộ: ${parent.narratorPronoun}`
          : `Để trống để kế thừa từ Bộ: ${parent.narratorPronoun}`;
    }

    if (pronounsInherit) {
      pronounsInherit.hidden = !inheritedPairs.length;
      const heading = eff.sources?.pronounPairs === 'series'
        ? `Đang kế thừa từ Bộ (${inheritedPairs.length} cặp):`
        : `Bảng xưng hô của Bộ (${inheritedPairs.length} cặp):`;
      const note = inheritedPairs.length
        ? [heading, ...inheritedPairs.map(formatPronounPair)].join('\n')
        : '';
      if (pronounsInherit.textContent !== note) {
        pronounsInherit.textContent = note;
      }
    }

    if (summaryHint) {
      summaryHint.hidden = !parent?.storySummary;
      summaryHint.textContent = !parent?.storySummary
        ? ''
        : eff.sources?.storySummary === 'series'
          ? 'Tóm tắt chưa gắn mốc lấy từ Bộ.'
          : 'Để trống để hiển thị bản chưa gắn mốc của Bộ.';
    }

    if (modelInput) {
      modelInput.disabled = !pInfo.isLLM;
      modelInput.placeholder = pInfo.isLLM
        ? (globalPrefs.models?.[eff.provider] || pInfo.defaultModel || 'Mặc định theo nguồn')
        : 'Không dùng model (nguồn miễn phí)';
    }
    renderModelChips(eff.provider, eff.model, pInfo.isLLM);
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

  const addPronounPair = () => {
    if (!state) return;

    const from = prFrom?.value?.trim() || '';
    const to = prTo?.value?.trim() || '';
    const self = prSelf?.value?.trim() || '';
    const call = prCall?.value?.trim() || '';

    if (!from || (!self && !call)) {
      onToast?.('Vui lòng nhập Ai nói và ít nhất Xưng hoặc Gọi');
      if (!from) prFrom?.focus();
      else prSelf?.focus();
      return;
    }

    const normTo = to || '*';
    const pairKey = JSON.stringify([from.toLowerCase(), normTo.toLowerCase()]);
    const isUpdate = draftPronounPairs.some(
      (p) => JSON.stringify([p.from.toLowerCase(), (p.to || '*').toLowerCase()]) === pairKey
    );

    if (!isUpdate && draftPronounPairs.length >= MAX_PRONOUN_PAIRS) {
      onToast?.(`Tối đa ${MAX_PRONOUN_PAIRS} cặp xưng hô`);
      return;
    }

    const next = normalizePronounPairs([
      ...draftPronounPairs,
      { from, to: normTo, self, call }
    ]) || [];

    draftPronounPairs = next;
    clearPronounInputs();
    renderPronounPairs();
    updatePreview();
    if (isUpdate) onToast?.(`Đã cập nhật xưng hô ${from} → ${normTo}`);
    prFrom?.focus();
  };

  const open = async ({ kind = 'book', id = '', bookMeta = null, seriesMeta = null } = {}) => {
    if (!id) return;
    let resolvedSeries = seriesMeta;
    if (kind === 'book' && !resolvedSeries && bookMeta?.seriesId) {
      resolvedSeries = await getSeries(bookMeta.seriesId).catch(() => null);
    }
    const isSeries = kind === 'series';
    const hasSeriesParent = !isSeries && Boolean(resolvedSeries?.id);
    const parentPrefs = hasSeriesParent
      ? normalizeBookTranslatePrefs(resolvedSeries.translatePrefs)
      : null;

    state = { kind, id, bookMeta, seriesMeta: resolvedSeries, parentPrefs };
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

    if (narratorInput) {
      narratorInput.value = saved.narratorPronoun || '';
      narratorInput.placeholder = parentPrefs?.narratorPronoun || narratorPlaceholder;
    }

    if (summaryInput) {
      summaryInput.value = saved.storySummary || '';
      summaryInput.placeholder = parentPrefs?.storySummary || summaryPlaceholder;
    }

    draftPronounPairs = (saved.pronounPairs || []).map((pair) => ({ ...pair }));
    clearPronounInputs();
    renderPronounPairs();

    form.querySelectorAll('.tr-profile-details').forEach((details) => {
      details.open = false;
    });

    updatePreview();
    backdrop?.classList.add('is-open');
    sheet.classList.add('is-open');
  };

  [providerSel, srcSel, dstSel, genreSel].forEach((el) => el?.addEventListener('change', updatePreview));
  modelInput?.addEventListener('input', updatePreview);
  styleInput?.addEventListener('input', updatePreview);
  narratorInput?.addEventListener('input', updatePreview);
  summaryInput?.addEventListener('input', updatePreview);

  btnPrAdd?.addEventListener('click', addPronounPair);

  pronounInputs.forEach((input) => {
    input?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) addPronounPair();
    });
  });

  btnSummaryClear?.addEventListener('click', () => {
    if (!state || !summaryInput) return;
    summaryInput.value = '';
    updatePreview();
    summaryInput.focus();
  });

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
