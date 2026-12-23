import { listBooks, listMemory, saveMemory } from './db.js';
import { buildTimeline, orderOf, previousVolume } from './story-memory.js';

const chapterLabel = (chapterId, order) =>
  `${String(chapterId || '').startsWith('pdf:') ? 'Trang' : 'Chương'} ${order + 1}`;

export function countPendingMemory(rows, chapterId) {
  let chapter = 0;
  let other = 0;
  const otherMap = new Map();
  for (const r of rows || []) {
    if (r?.kind !== 'event' || !r.pending || r.deleted) continue;
    if (r.chapterId === chapterId) {
      chapter += 1;
    } else {
      other += 1;
      const ord = Number.isSafeInteger(r.order) ? r.order : 0;
      const label = chapterLabel(r.chapterId, ord);
      otherMap.set(r.chapterId, { chapterId: r.chapterId, order: ord, label });
    }
  }
  const otherChapters = Array.from(otherMap.values()).sort((a, b) => a.order - b.order);
  return { chapter, other, total: chapter + other, otherChapters };
}

export async function readTimeline(book, targetLang, chapterId, sourceHash, length, webOrder) {
  const cleanHash = typeof sourceHash === 'string' ? sourceHash.trim().slice(0, 64) : '';
  const base = { bookId: book.id, targetLang, chapterId, sourceHash: cleanHash, order: orderOf(chapterId, webOrder) };
  let rows = await listMemory(book.id, targetLang);
  if (base.order !== null && chapterId && cleanHash) {
    const storedSource = rows.find(r => r.kind === 'source' && !r.deleted && r.chapterId === chapterId);
    const hasMismatch = rows.some(r => r.chapterId === chapterId && r.kind !== 'source' && r.kind !== 'settings'
      && !r.deleted && r.sourceHash && r.sourceHash !== cleanHash);
    if ((hasMismatch && storedSource?.sourceHash !== cleanHash)
        || (storedSource && storedSource.sourceHash !== cleanHash)) {
      const saved = await saveMemory({ ...base, kind: 'source', slot: 'source', sourceHash: cleanHash }, {
        expected: storedSource?.updatedAt ?? 0
      });
      if (saved) rows = await listMemory(book.id, targetLang);
    }
  }
  const memory = buildTimeline(rows, { ...base, webOrder });
  const settings = memory.settings;
  memory.length = length;
  memory.base = base;
  memory.pending = countPendingMemory(rows, chapterId);
  if (settings.inherit && book.seriesId && base.order !== null && !memory.previous) {
    const prior = previousVolume(await listBooks(), book);
    if (prior) {
      const earlier = await listMemory(prior.id, targetLang);
      const priorSources = new Map(earlier
        .filter(r => r.kind === 'source' && !r.deleted && r.sourceHash)
        .map(r => [r.chapterId, r.sourceHash]));
      const last = earlier.filter(r => r.kind === 'summary' && !r.deleted
        && !(priorSources.has(r.chapterId) && r.sourceHash && r.sourceHash !== priorSources.get(r.chapterId)))
        .sort((a, b) => b.order - a.order)[0];
      if (last && (last.manual || !earlier.some(r => r.order <= last.order && !r.pending
          && (r.kind === 'event' || r.kind === 'summary') && r.updatedAt > last.updatedAt))) {
        memory.previous = { ...last, volume: prior.volumeOrder };
      }
    }
  }
  return memory;
}

export function translationMemory(memory, { signal, isCurrent, warn, onSuggestionSaved }) {
  const revisions = new Map(memory.current.map(r => [r.slot, r.updatedAt]));
  const write = async patch => {
    if (signal?.aborted || !isCurrent()) return null;
    const slot = patch.slot || patch.kind;
    try {
      const saved = await saveMemory({ ...memory.base, ...patch }, {
        automatic: true, expected: revisions.get(slot) ?? 0, signal
      });
      if (saved) {
        revisions.set(slot, saved.updatedAt);
        return saved;
      }
      if (!signal?.aborted && isCurrent()) warn?.('Bộ nhớ đã thay đổi. Giữ nguyên mốc đã lưu.');
      return null;
    } catch {
      warn?.('Không lưu được bộ nhớ. Bản dịch vẫn được giữ.');
      return null;
    }
  };
  return {
    memory,
    storySummary: memory.previous?.text || '',
    updateStorySummary: memory.order !== null && !!memory.length && !memory.summary?.manual,
    onMemoryProgress: (text, next) => write({
      kind: next === memory.length ? 'summary' : 'draft', text, next
    }),
    onMemorySuggestion: async event => {
      if (memory.order === null || !memory.settings.suggest) return;
      const slot = `event:ai:${event.evidence}:${event.from}:${event.to}`;
      if (!revisions.has(slot)) {
        const saved = await write({ ...event, kind: 'event', slot, pending: true });
        if (saved) onSuggestionSaved?.(saved);
      }
    }
  };
}
