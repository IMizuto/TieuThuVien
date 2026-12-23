import { listBooks, listMemory, saveMemory } from './db.js';
import { buildTimeline, orderOf, previousVolume } from './story-memory.js';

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

export function translationMemory(memory, { signal, isCurrent, warn, onMemoryUpdated } = {}) {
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
    onMemoryUpdate: async event => {
      if (memory.order === null || memory.settings?.suggest === false) return null;
      const norm = s => String(s || '').trim().normalize('NFC').toLowerCase().slice(0, 40);
      const fromKey = norm(event.from);
      const toKey = norm(event.to);
      if (!fromKey || !toKey || (!event.self && !event.call)) return null;
      const slot = `event:auto:${event.evidence}:${fromKey}:${toKey}`;
      if (revisions.has(slot)) return null;
      const saved = await write({
        ...event,
        kind: 'event',
        slot,
        manual: false,
        pending: false
      });
      if (saved) onMemoryUpdated?.(saved);
      return saved;
    }
  };
}
