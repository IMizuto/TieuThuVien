import { clearAutoMemory, saveMemory, uid } from './db.js';
import { eventsAt } from './story-memory.js';

const label = row => `${row.chapterId.startsWith('pdf:') ? 'Trang' : 'Chương'} ${row.order + 1}`;
const describe = r => [[r.from, r.to].filter(Boolean).join(' → '),
  [r.self, r.call].filter(Boolean).join(' / '), r.text].filter(Boolean).join(' · ');

export function showMemoryPanel({
  memory, load, blocks, unplaced, selected, visible, isCurrent
}) {
  const dlg = document.getElementById('story-memory');
  if (!dlg || dlg.open) return;
  const el = name => dlg.querySelector(`#mem-${name}`);
  const status = msg => { el('status').textContent = msg; };
  const fields = ['from', 'to', 'self', 'call', 'text'];
  const options = ['suggest', 'inherit', 'useNotes', 'usePairs'];
  let editing = null;
  let undo = null;
  let busy = false;
  let summaries = [];
  const max = blocks.length;
  const preview = () => {
    const start = el('start').valueAsNumber - 1;
    const sample = blocks[start]?.text?.slice(0, 120);
    el('sample').textContent = start === max ? 'Có hiệu lực từ chương kế tiếp.' : sample || '';
    el('end').min = String(start + 1);
    el('end').required = el('flashback').checked;
  };
  const edit = row => {
    editing = row;
    el('form').reset();
    fields.forEach(k => { el(k).value = row?.[k] || ''; });
    el('flashback').checked = !!row?.flashback;
    el('start').value = String((row?.start ?? (selected >= 0 ? selected + 1 : visible)) + 1);
    el('end').value = row?.end ?? '';
    el('submit').textContent = (row && !row.manual) ? 'Lưu & Khóa mốc' : 'Lưu mốc';
    el('editor-title').textContent = row
      ? (row.manual ? 'Chỉnh mốc đã khóa' : 'Sửa & Khóa mục AI')
      : 'Ghi chú theo đoạn';
    preview();
  };
  const summaryRow = () => summaries[el('history').selectedIndex];
  function displaySummary() {
    const r = summaryRow();
    el('summary').value = r?.text || '';
    el('remove').disabled = !r || r.deleted;
    el('import').hidden = !unplaced;
  }
  function action(parent, title, fn, cls = 'btn-mini') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = title;
    b.onclick = fn;
    parent.append(b);
  }
  function renderRow(container, row, m) {
    const item = document.createElement('section');
    const title = document.createElement('strong');
    const range = row.start === max ? 'Từ chương sau'
      : `Đoạn ${row.start + 1}${row.end ? '–' + row.end : ' trở đi'}`;
    title.textContent = [range, row.flashback && 'Hồi tưởng',
      m.stale.includes(row) && 'Cần gắn lại'].filter(Boolean).join(' · ') + ' ';
    const badge = document.createElement('span');
    badge.className = row.manual ? 'mem-badge-lock' : 'mem-badge-ai';
    badge.textContent = row.manual ? 'Đã khóa' : 'AI tự học';
    title.append(badge);
    const desc = document.createElement('p');
    desc.textContent = describe(row);
    item.append(title, desc);
    if (row.evidence != null && blocks[row.evidence]) {
      const source = document.createElement('small');
      source.textContent = `Đoạn ${row.evidence + 1} · ${blocks[row.evidence].text.slice(0, 160)}`;
      item.append(source);
    }
    const controls = document.createElement('div');
    controls.className = 'mem-actions';
    action(controls, row.manual ? 'Sửa' : 'Sửa & Khóa', () => {
      edit(row);
      el('editor').open = true;
      el('editor').scrollIntoView({ block: 'nearest' });
    });
    action(controls, 'Xóa', () => commit({ ...row, deleted: true }, row));
    item.append(controls);
    container.append(item);
  }
  function draw() {
    const m = memory;
    const prev = m.previous;
    el('position').textContent = `${label(m)} · ${max} đoạn · ${m.targetLang.toUpperCase()}`;
    el('source').textContent = prev
      ? `Ngữ cảnh từ ${prev.volume != null ? 'tập ' + prev.volume + ' · ' : ''}${label(prev).toLowerCase()}`
      : 'Chưa có tóm tắt trước chương này';
    el('context').textContent = prev?.text || 'Khi dịch, AI dựa vào nguyên văn và các mốc phù hợp.';
    const warnings = [];
    if (prev && prev.volume == null && m.order > prev.order + 1) warnings.push('Có chương ở giữa chưa có tóm tắt.');
    if (m.stale.length) warnings.push(`${m.stale.length} mốc cần xem lại do nội dung hoặc ngữ cảnh đã đổi.`);
    if (m.draft && !m.summary) warnings.push(`Bản nháp đến đoạn ${m.draft.next}.`);
    el('warning').textContent = warnings.join(' ');
    const current = m.current.find(r => r.kind === 'summary');
    summaries = [current, ...m.history.slice().reverse()];
    el('history').replaceChildren(...summaries.map((r, i) => new Option(
      `${label(r || m)}${i ? '' : ' · hiện tại'}${r && !r.deleted ? (r.manual ? ' · thủ công' : ' · AI') : ''}`, String(i))));
    el('history').selectedIndex = 0;
    displaySummary();
    el('suggest').checked = m.settings.suggest !== false;
    el('inherit').checked = !!m.settings.inherit;
    el('useNotes').checked = !!m.settings.useNotes;
    el('usePairs').checked = !!m.settings.usePairs;
    const list = el('list');
    list.replaceChildren();
    const active = eventsAt(m, selected >= 0 ? selected : visible);
    const rows = m.current
      .filter(r => r.kind === 'event' && !r.deleted && !r.pending)
      .sort((a, b) => a.start - b.start);
    const manualRows = rows.filter(r => r.manual);
    const autoRows = rows.filter(r => !r.manual);
    el('count').textContent = `Mốc của bạn (${manualRows.length}) · AI tự học (${autoRows.length})`;
    const heading = document.createElement('p');
    heading.textContent = `Đang áp dụng ở đoạn ${(selected >= 0 ? selected : visible) + 1} · ${active.map(describe).join(' / ') || 'Chưa có mốc riêng'}`;
    list.append(heading);

    const manualTitle = document.createElement('h3');
    manualTitle.className = 'mem-group-title';
    manualTitle.textContent = 'Mốc của bạn (đã khóa)';
    list.append(manualTitle);
    if (!manualRows.length) {
      const empty = document.createElement('p');
      empty.className = 'mem-empty';
      empty.textContent = 'Chưa có mốc thủ công trong chương này.';
      list.append(empty);
    } else {
      for (const row of manualRows) renderRow(list, row, m);
    }

    const aiHead = document.createElement('div');
    aiHead.className = 'mem-group-head';
    const aiTitle = document.createElement('h3');
    aiTitle.className = 'mem-group-title';
    aiTitle.textContent = 'Bộ nhớ AI đã tự học';
    aiHead.append(aiTitle);
    if (autoRows.length) {
      action(aiHead, 'Xóa hết mục AI', async () => {
        if (busy) return;
        if (!isCurrent()) return status('Đã đổi chương. Hãy mở lại bộ nhớ.');
        busy = true;
        try {
          const res = await clearAutoMemory(m.bookId, m.targetLang, { chapterId: m.chapterId });
          undo = null;
          memory = await load();
          if (!dlg.open || !isCurrent()) return;
          draw();
          edit(null);
          status(`Đã xóa ${res.cleared} mục AI tự học (giữ nguyên mốc thủ công).`);
        } catch (err) {
          status(err.message || 'Không xóa được mục AI.');
        } finally { busy = false; }
      }, 'btn-mini mem-btn-danger');
    }
    list.append(aiHead);
    if (!autoRows.length) {
      const empty = document.createElement('p');
      empty.className = 'mem-empty';
      empty.textContent = 'AI sẽ tự ghi nhận thay đổi xưng hô khi dịch chương này.';
      list.append(empty);
    } else {
      for (const row of autoRows) renderRow(list, row, m);
    }
    el('undo').hidden = !undo;
  }
  async function commit(changes, old, reverting = false) {
    if (busy) return;
    if (!isCurrent()) return status('Đã đổi chương. Hãy mở lại bộ nhớ.');
    busy = true;
    try {
      const result = await saveMemory(changes, { expected: old?.updatedAt ?? 0 });
      if (!result) throw new Error('Mốc đã thay đổi. Đóng rồi mở lại để xem bản mới.');
      undo = reverting ? null : { before: old || { ...result, deleted: true }, after: result };
      memory = await load();
      if (!dlg.open || !isCurrent()) return;
      const keepSummary = changes.kind !== 'summary';
      const draftText = el('summary').value;
      const selectedId = summaryRow()?.chapterId;
      draw();
      if (keepSummary) {
        el('history').selectedIndex = Math.max(0, summaries.findIndex(r => r?.chapterId === selectedId));
        displaySummary();
        el('summary').value = draftText;
      }
      if (changes.kind === 'event') edit(null);
      status(reverting ? 'Đã hoàn tác.' : 'Đã lưu trên thiết bị.');
    } catch (err) {
      status(err.message || 'Không lưu được mốc.');
    } finally { busy = false; }
  }
  el('start').max = String(max + 1);
  el('end').max = String(max);
  el('start').oninput = el('flashback').onchange = preview;
  el('new').onclick = () => edit(null);
  el('history').onchange = displaySummary;
  el('import').onclick = () => {
    el('summary').value = unplaced;
    status('Kiểm tra đúng chương trước khi lưu.');
  };
  el('save').onclick = () => {
    const row = summaryRow();
    const text = el('summary').value.trim();
    if (!text) return status('Nhập tóm tắt hoặc chọn Xóa mốc.');
    commit({ ...(el('history').selectedIndex ? row : memory.base),
      kind: 'summary', text, manual: true, deleted: false }, row);
  };
  el('remove').onclick = () => {
    const row = summaryRow();
    if (row) commit({ ...row, deleted: true }, row);
  };
  el('form').onsubmit = e => {
    e.preventDefault();
    const event = { ...memory.base, slot: editing?.slot || uid('event:'), kind: 'event',
      start: el('start').valueAsNumber - 1, end: el('end').valueAsNumber || null,
      manual: true, pending: false, evidence: editing?.evidence ?? (selected >= 0 ? selected : null),
      flashback: el('flashback').checked };
    fields.forEach(k => { event[k] = el(k).value.trim(); });
    if ((event.call || event.self) && (!event.from || !event.to)) return status('Điền cả người nói và người nghe.');
    if (!event.text && !event.call && !event.self && !event.flashback) return status('Nhập ghi chú hoặc cách xưng hô.');
    commit(event, editing);
  };
  options.forEach(k => {
    el(k).onchange = () => commit({
      ...memory.base,
      kind: 'settings',
      deleted: false,
      suggest: el('suggest').checked,
      inherit: el('inherit').checked,
      useNotes: el('useNotes').checked,
      usePairs: el('usePairs').checked
    }, memory.settings.key ? memory.settings : null);
  });
  el('undo').onclick = () => { if (undo) commit(undo.before, undo.after, true); };
  dlg.onclose = null;
  el('close').onclick = () => dlg.close();
  dlg.querySelectorAll('details').forEach(d => { d.open = false; });
  el('editor').open = selected >= 0;
  el('summaries').open = selected < 0;
  draw();
  edit(null);
  status(selected >= 0 ? `Mốc bắt đầu sau đoạn ${selected + 1}.` : '');
  dlg.showModal();
  dlg.querySelector('.mem-body').scrollTop = 0;
}
