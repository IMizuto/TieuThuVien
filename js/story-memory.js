// Pure timeline logic. Ordinals and block positions are zero-based; an end is exclusive.
const clean = (v, n = 100) => typeof v === 'string' ? v.trim().slice(0, n) : '';
const index = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const key = v => clean(v).normalize('NFC').toLowerCase();

export function memoryKey({ bookId, targetLang, chapterId, slot }) {
  return JSON.stringify([bookId, targetLang, chapterId, slot]);
}

// The same allowlist applies to local edits, AI output and imported backups.
export function normalizeMemory(raw) {
  const kind = raw?.kind;
  if (!['summary', 'draft', 'event', 'settings', 'source'].includes(kind)) return null;
  const bookId = clean(raw.bookId, 240);
  const targetLang = clean(raw.targetLang, 20);
  const chapterId = kind === 'settings' ? '*' : clean(raw.chapterId, 480);
  const order = kind === 'settings' ? 0 : index(raw.order);
  const slot = kind === 'event' ? clean(raw.slot, 160) : kind;
  if (!bookId || !targetLang || !chapterId || order === null || !slot
      || (kind === 'event' && !slot.startsWith('event:'))) return null;
  const row = {
    kind, bookId, targetLang, chapterId, order, slot,
    updatedAt: index(raw.updatedAt) ?? 0,
    deleted: raw.deleted === true
  };
  row.key = memoryKey(row);
  if (row.deleted) {
    if (kind === 'event' && raw.pending === true) row.pending = true;
    return row;
  }
  if (kind === 'source') {
    row.sourceHash = clean(raw.sourceHash, 64);
    return row.sourceHash ? row : null;
  }
  if (kind === 'settings') {
    return { ...row, inherit: raw.inherit === true, suggest: raw.suggest !== false,
      useNotes: raw.useNotes === true, usePairs: raw.usePairs === true };
  }
  row.sourceHash = clean(raw.sourceHash, 64);
  row.manual = raw.manual === true;
  row.text = clean(raw.text, kind === 'event' ? 240 : 500);
  if (kind !== 'event') {
    if (!row.text) return null;
    if (kind === 'draft') {
      row.next = index(raw.next);
      if (!row.next) return null;
    }
    return row;
  }
  row.start = index(raw.start);
  row.end = index(raw.end);
  if (row.start === null || (raw.end != null && (row.end === null || row.end <= row.start))) return null;
  row.from = clean(raw.from, 60);
  row.to = clean(raw.to, 60);
  row.self = clean(raw.self, 30);
  row.call = clean(raw.call, 30);
  row.flashback = raw.flashback === true;
  row.pending = raw.pending === true;
  row.evidence = index(raw.evidence);
  if (row.flashback && row.end === null) return null;
  if (!row.text && !(row.from && (row.self || row.call)) && !row.flashback) return null;
  return row;
}

export function orderOf(chapterId, webOrder) {
  if (chapterId?.startsWith('web:')) return index(webOrder?.get(chapterId));
  const m = /^(sec:|docx:|txt:|pdf:p)(\d+)$/.exec(chapterId || '');
  return m ? index(Number(m[2]) - (m[1] === 'pdf:p' ? 1 : 0)) : null;
}

export function buildTimeline(rows, position) {
  const { bookId, targetLang, chapterId, order, sourceHash, webOrder } = position;
  const records = rows.filter(r => r.bookId === bookId && r.targetLang === targetLang);
  const savedSettings = records.find(r => r.kind === 'settings');
  const settings = savedSettings || { suggest: true, inherit: false, useNotes: false, usePairs: false };
  const base = { bookId, targetLang, chapterId, order, sourceHash };
  const current = records.filter(r => r.chapterId === chapterId);
  const boundaries = new Set();
  const timeline = { ...base, settings, current, boundaries, events: [], history: [], stale: [],
    previous: null, draft: null, summary: current.find(r => r.kind === 'summary' && !r.deleted) };
  if (index(order) === null || !chapterId) return timeline;

  // Resolve web chapter hashes against the live TOC. Never sort identifiers lexically.
  const knownSources = new Map();
  const sourceTimes = new Map();
  for (const row of records) {
    if (row.kind !== 'source' || row.deleted || !row.sourceHash) continue;
    if (row.chapterId.split(':')[0] !== chapterId.split(':')[0]) continue;
    const at = orderOf(row.chapterId, webOrder);
    if (at === null || at > order) continue;
    if (row.updatedAt >= (sourceTimes.get(row.chapterId) ?? -1)) {
      sourceTimes.set(row.chapterId, row.updatedAt);
      knownSources.set(row.chapterId, row.sourceHash);
    }
  }
  const currentHash = clean(sourceHash, 64);
  if (currentHash) knownSources.set(chapterId, currentHash);

  const eligible = [];
  for (const row of records) {
    if (row.kind === 'settings' || row.kind === 'source' || row.pending) continue;
    if (row.chapterId.split(':')[0] !== chapterId.split(':')[0]) continue;
    const at = orderOf(row.chapterId, webOrder);
    if (at === null || at > order || (at === order && row.chapterId !== chapterId)) continue;
    if (at !== row.order) {
      if (!row.deleted) timeline.stale.push(row);
      continue;
    }
    const known = knownSources.get(row.chapterId);
    if (known && row.sourceHash && row.sourceHash !== known) {
      if (!row.deleted) timeline.stale.push(row);
      continue;
    }
    eligible.push(row);
  }
  eligible.sort((a, b) => a.order - b.order || (a.start ?? Infinity) - (b.start ?? Infinity)
    || a.updatedAt - b.updatedAt);
  // A correction upstream retires dependent automatic summaries. Manual snapshots win.
  let changed = 0;
  for (const row of eligible) {
    if (row.kind === 'event') {
      changed = Math.max(changed, row.updatedAt);
      if (row.deleted || (row.order < order && row.end !== null)) continue;
      timeline.events.push(row);
      if (row.order === order) {
        boundaries.add(row.start);
        if (row.end !== null) boundaries.add(row.end);
      }
    } else if (row.kind === 'summary') {
      if (!row.deleted) {
        if (!row.manual && row.updatedAt < changed) timeline.stale.push(row);
        else if (row.order < order) {
          timeline.previous = row;
          timeline.history.push(row);
        }
      }
      if (row.order < order) changed = Math.max(changed, row.updatedAt);
    } else if (row.kind === 'draft' && !row.deleted && row.order === order
        && row.sourceHash === sourceHash && row.updatedAt >= changed) {
      timeline.draft = row;
    }
  }
  return timeline;
}

export function eventsAt(memory, block) {
  if (!memory || index(block) === null) return [];
  const active = memory.events.filter(e => e.order < memory.order ||
    (e.start <= block && (e.end === null || block < e.end)));
  const flashback = active.some(e => e.flashback);
  const latest = new Map();
  for (const e of active) {
    if (flashback && !e.flashback) continue;
    // A later change replaces the same direction only. Manual locked notes always beat AI auto-learned ones.
    const pair = e.from && e.to ? JSON.stringify([key(e.from), key(e.to)]) : e.slot;
    const existing = latest.get(pair);
    if (existing?.manual && !e.manual) continue;
    latest.delete(pair);
    latest.set(pair, e);
  }
  return Array.from(latest.values());
}

export function sceneContext(memory, block, text, pairs, summary) {
  if (!memory) return { pairs, summary };
  const active = eventsAt(memory, block);
  const flashback = active.some(e => e.flashback);
  const rules = flashback || !memory.settings.usePairs ? [] : pairs.filter(p =>
    !active.some(e => e.from && (p.from === '*' || key(e.from) === key(p.from))
      && (!e.to || p.to === '*' || key(e.to) === key(p.to))));
  const names = text.normalize('NFC').toLowerCase();
  const notes = active.filter(e => e.flashback || !e.from
    || names.includes(key(e.from)) || (e.to && names.includes(key(e.to))));
  return {
    pairs: rules,
    summary: flashback ? '' : summary,
    scene: {
      ...(flashback ? { flashback: true } : {}),
      notes: notes.slice(-12).map(({ from, to, self, call, text }) => ({ from, to, self, call, text }))
    }
  };
}

export function previousVolume(books, book) {
  if (!book?.seriesId || !Number.isFinite(book.volumeOrder)) return null;
  const ordered = books.filter(b => b.seriesId === book.seriesId && Number.isFinite(b.volumeOrder)
    && b.volumeOrder <= book.volumeOrder).sort((a, b) => b.volumeOrder - a.volumeOrder);
  if (ordered[0]?.id !== book.id || !ordered[1] || ordered[1].volumeOrder === book.volumeOrder
      || ordered[1].volumeOrder === ordered[2]?.volumeOrder) return null;
  return ordered[1];
}
