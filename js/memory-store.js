import { listBooks, listMemory, saveMemory } from './db.js';
import { buildTimeline, orderOf, previousVolume } from './story-memory.js';

export async function readTimeline(book, targetLang, chapterId, sourceHash, length, webOrder) {
  const base = { bookId: book.id, targetLang, chapterId, sourceHash, order: orderOf(chapterId, webOrder) };
  const rows = await listMemory(book.id, targetLang);
  const memory = buildTimeline(rows, { ...base, webOrder });
  const settings = memory.settings;
  memory.length = length;
  memory.base = base;
  if (settings.inherit && book.seriesId && base.order !== null && !memory.previous) {
    const prior = previousVolume(await listBooks(), book);
    if (prior) {
      const earlier = await listMemory(prior.id, targetLang);
      const last = earlier.filter(r => r.kind === 'summary' && !r.deleted)
        .sort((a, b) => b.order - a.order)[0];
      if (last && (last.manual || !earlier.some(r => r.order <= last.order && !r.pending
          && (r.kind === 'event' || r.kind === 'summary') && r.updatedAt > last.updatedAt))) {
        memory.previous = { ...last, volume: prior.volumeOrder };
      }
    }
  }
  return memory;
}

export function translationMemory(memory, { signal, isCurrent, warn }) {
  const revisions = new Map(memory.current.map(r => [r.slot, r.updatedAt]));
  const write = async patch => {
    if (signal?.aborted || !isCurrent()) return;
    const slot = patch.slot || patch.kind;
    try {
      const saved = await saveMemory({ ...memory.base, ...patch }, {
        automatic: true, expected: revisions.get(slot) ?? 0, signal
      });
      if (saved) revisions.set(slot, saved.updatedAt);
      else if (!signal?.aborted && isCurrent()) warn?.('Bộ nhớ đã thay đổi. Giữ nguyên mốc đã lưu.');
    } catch {
      warn?.('Không lưu được bộ nhớ. Bản dịch vẫn được giữ.');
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
      if (!revisions.has(slot)) await write({ ...event, kind: 'event', slot, pending: true });
    }
  };
}
