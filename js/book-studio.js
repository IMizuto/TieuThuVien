/* Tiểu Thư Viện — Book Studio: TXT/MD to EPUB 3 packager (Phase 18 · Step 18.1)
 * Pure JS module (no top-level DOM) so it runs identically in Web, Android WebView, and Node tests.
 */

import {
  decodeTextBytes,
  splitParagraphsSmart,
  splitTextIntoChapters,
  cleanBookTitle
} from './txt-utils.js';
import { buildPlainEpub, makeSafeEpubFileName } from './epub-export.js';

export const CUSTOM_SPLIT_PRESETS = Object.freeze([
  { id: 'vi', label: 'Chương N', pattern: '^\\s*(?:chương|hồi|phần|quyển)\\s+\\d+' },
  { id: 'en', label: 'Chapter N', pattern: '^\\s*(?:chapter|part|book)\\s+\\d+' },
  { id: 'cjk', label: '第...章', pattern: '^\\s*第[0-9一二三四五六七八九十百千万零〇两兩]+[章回卷节節话話]' },
  { id: 'md', label: '### Tiêu đề', pattern: '^\\s*#{1,3}\\s+.+' }
]);

const MAX_REGEX_LEN = 160;
const MAX_TITLE_LEN = 160;
const MIN_CHUNK_SIZE = 5000;
const MAX_CHUNK_SIZE = 100000;

function hasNestedQuantifier(pattern) {
  // Reject obvious catastrophic backtracking constructs like (.+)+, (a*)*, ([^x]+){2,}
  return /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\s*\d+\s*,)/.test(pattern);
}

export function compileSafeChapterRegex(pattern = '') {
  const raw = String(pattern || '').trim();
  if (!raw) throw new Error('Hãy nhập biểu thức tách chương (regex)');
  if (raw.length > MAX_REGEX_LEN) {
    throw new Error(`Biểu thức tách chương tối đa ${MAX_REGEX_LEN} ký tự`);
  }
  if (hasNestedQuantifier(raw)) {
    throw new Error('Biểu thức tách chương có lặp lồng nhau không an toàn');
  }
  try {
    return new RegExp(raw, 'i');
  } catch (err) {
    throw new Error(`Biểu thức regex không hợp lệ: ${err?.message || raw}`);
  }
}

function makeHeadingBlocks(title, bodyText) {
  const blocks = [];
  if (title) blocks.push({ tag: 'h2', text: title });
  for (const p of splitParagraphsSmart(bodyText)) {
    blocks.push({ tag: 'p', text: p });
  }
  return blocks;
}

export function splitTextWithCustomRegex(rawText = '', regex, fallbackTitle = 'Nội dung') {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n');
  const titleFallback = String(fallbackTitle || 'Nội dung').trim() || 'Nội dung';
  if (!normalized.trim()) {
    return [{ title: titleFallback, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
  }
  const re = regex instanceof RegExp ? regex : compileSafeChapterRegex(regex);
  const lines = normalized.split('\n');
  const sections = [];
  let current = { title: '', hasHeading: false, lines: [] };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= 140 && re.test(trimmed)) {
      const hasBody = current.lines.some((l) => l.trim());
      if (hasBody) {
        sections.push(current);
        current = { title: trimmed, hasHeading: true, lines: [] };
      } else if (!current.hasHeading) {
        current = { title: trimmed, hasHeading: true, lines: [] };
      } else {
        // Adjacent headings without body: treat as body text so we don't emit empty chapters
        current.lines.push(line);
      }
      continue;
    }
    current.lines.push(line);
  }
  if (current.hasHeading || current.lines.some((l) => l.trim())) {
    sections.push(current);
  }

  const nonEmpty = sections.filter((s) => s.lines.some((l) => l.trim()));
  if (nonEmpty.length >= 2) {
    return nonEmpty.map((sec, idx) => {
      const title = (sec.title || (idx === 0 ? 'Mở đầu' : `Phần ${idx + 1}`)).slice(0, MAX_TITLE_LEN);
      return {
        title,
        blocks: makeHeadingBlocks(sec.hasHeading ? title : '', sec.lines.join('\n'))
      };
    });
  }

  const single = nonEmpty[0];
  const singleTitle = (single?.title || titleFallback).slice(0, MAX_TITLE_LEN);
  const body = single ? single.lines.join('\n') : normalized;
  const blocks = makeHeadingBlocks(single?.hasHeading ? singleTitle : '', body);
  if (!blocks.length) blocks.push({ tag: 'p', text: 'Tệp này không có nội dung văn bản.' });
  return [{ title: singleTitle, blocks }];
}

export function splitTextByChunkSize(rawText = '', fallbackTitle = 'Nội dung', chunkSize = 30000) {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n');
  const titleFallback = String(fallbackTitle || 'Nội dung').trim() || 'Nội dung';
  const size = Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Number(chunkSize) || 30000));
  const paras = splitParagraphsSmart(normalized);
  if (!paras.length) {
    return [{ title: titleFallback, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
  }
  const chapters = [];
  let buf = [];
  let len = 0;
  for (const p of paras) {
    if (buf.length > 0 && len + p.length > size) {
      const title = `Phần ${chapters.length + 1}`;
      chapters.push({ title, blocks: [{ tag: 'h2', text: title }, ...buf] });
      buf = [];
      len = 0;
    }
    buf.push({ tag: 'p', text: p });
    len += p.length + 1;
  }
  if (buf.length) {
    const title = chapters.length === 0 ? titleFallback : `Phần ${chapters.length + 1}`;
    chapters.push({ title, blocks: [{ tag: 'h2', text: title }, ...buf] });
  }
  return chapters;
}

export function parseTxtSourceChapters(rawText = '', {
  fileName = '',
  format = 'txt',
  splitMode = 'auto',
  customRegex = '',
  chunkSize = 30000
} = {}) {
  const fallbackTitle = cleanBookTitle(fileName || 'Nội dung');
  const mode = String(splitMode || 'auto').toLowerCase();

  if (mode === 'file') {
    const blocks = makeHeadingBlocks(fallbackTitle, rawText);
    if (!blocks.length) blocks.push({ tag: 'p', text: 'Tệp này không có nội dung văn bản.' });
    return [{ title: fallbackTitle, blocks }];
  }
  if (mode === 'custom') {
    const re = compileSafeChapterRegex(customRegex);
    return splitTextWithCustomRegex(rawText, re, fallbackTitle);
  }
  if (mode === 'chunk') {
    return splitTextByChunkSize(rawText, fallbackTitle, chunkSize);
  }
  const lowerFmt = String(format || '').toLowerCase() === 'md' || /\.md$/i.test(fileName) ? 'md' : 'txt';
  return splitTextIntoChapters(rawText, { format: lowerFmt, fallbackTitle });
}

export function parseTxtFilesToChapters(filesData = [], options = {}) {
  const list = Array.isArray(filesData) ? filesData : [];
  const chapters = [];
  let totalParagraphs = 0;
  let totalChars = 0;

  for (const item of list) {
    if (!item) continue;
    const name = String(item.name || 'tep.txt');
    const rawText = item.bytes != null
      ? decodeTextBytes(item.bytes)
      : String(item.text || '');
    const fmt = item.format || (/\.md$/i.test(name) ? 'md' : 'txt');
    const parsed = parseTxtSourceChapters(rawText, {
      ...options,
      fileName: name,
      format: fmt
    });
    for (const ch of parsed) {
      const blocks = Array.isArray(ch?.blocks) ? ch.blocks : [];
      if (!blocks.length) continue;
      let charCount = 0;
      for (const b of blocks) charCount += String(b?.text || '').length;
      totalParagraphs += blocks.length;
      totalChars += charCount;
      chapters.push({
        id: `ch-${chapters.length + 1}`,
        title: String(ch?.title || `Chương ${chapters.length + 1}`).trim().slice(0, MAX_TITLE_LEN) || `Chương ${chapters.length + 1}`,
        blocks,
        sourceFile: name,
        enabled: true,
        charCount
      });
    }
  }

  return {
    chapters,
    stats: {
      files: list.length,
      chapters: chapters.length,
      paragraphs: totalParagraphs,
      totalChars
    }
  };
}

export function applyChapterEdits(chapters = [], edits = []) {
  const editById = new Map();
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (e && e.id != null) editById.set(String(e.id), e);
    }
  }

  const out = [];
  for (let i = 0; i < (Array.isArray(chapters) ? chapters.length : 0); i++) {
    const ch = chapters[i];
    if (!ch) continue;
    const edit = editById.get(String(ch.id)) || null;
    const enabled = edit && typeof edit.enabled === 'boolean' ? edit.enabled : ch.enabled !== false;
    if (!enabled) continue;

    const rawTitle = edit && edit.title != null ? edit.title : ch.title;
    const title = String(rawTitle || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LEN) || `Chương ${out.length + 1}`;
    const blocks = (Array.isArray(ch.blocks) ? ch.blocks : []).map((b) => ({ tag: b.tag, text: b.text }));
    if (blocks.length && /^h[1-3]$/i.test(String(blocks[0].tag || ''))) {
      blocks[0].text = title;
    }
    out.push({ ...ch, title, blocks, enabled: true });
  }
  return out;
}

export async function packageChaptersToEpub({
  title = 'Sách mới',
  author = '',
  language = 'vi',
  coverDataUrl = '',
  chapters = [],
  onProgress
} = {}) {
  const cleanTitle = String(title || 'Sách mới').trim() || 'Sách mới';
  const enabledChapters = applyChapterEdits(chapters);
  if (!enabledChapters.length) {
    throw new Error('Hãy chọn ít nhất 1 chương có nội dung để đóng gói EPUB');
  }
  const { bytes, stats } = await buildPlainEpub({
    title: cleanTitle,
    author: String(author || '').trim(),
    language: String(language || 'vi').trim() || 'vi',
    coverDataUrl,
    chapters: enabledChapters,
    onProgress
  });
  return {
    bytes,
    fileName: makeSafeEpubFileName(cleanTitle, 'plain'),
    stats
  };
}

export async function savePackagedEpubToLibrary(
  { bytes, title = 'Sách mới', author = '', language = '', coverDataUrl = '' } = {},
  deps = null
) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) {
    throw new Error('Dữ liệu EPUB rỗng, không thể lưu vào thư viện');
  }
  const resolved = deps || await import('./db.js');
  const { saveBook, computeBookFingerprint, uid } = resolved;
  const cleanTitle = String(title || 'Sách mới').trim().slice(0, 140) || 'Sách mới';
  const blob = new Blob([bytes], { type: 'application/epub+zip' });
  const fingerprint = typeof computeBookFingerprint === 'function'
    ? await computeBookFingerprint(blob).catch(() => '')
    : '';
  const now = Date.now();
  const meta = {
    id: uid('book'),
    title: cleanTitle,
    author: String(author || '').trim().slice(0, 80),
    fileName: makeSafeEpubFileName(cleanTitle, 'plain'),
    format: 'epub',
    mime: 'application/epub+zip',
    size: blob.size,
    fingerprint,
    sourceLang: String(language || '').trim(),
    coverDataUrl: typeof coverDataUrl === 'string' && coverDataUrl.startsWith('data:image/') ? coverDataUrl : '',
    addedAt: now,
    lastOpenedAt: now,
    updatedAt: now,
    progress: 0,
    location: null,
    bookmarkCount: 0,
    shelfIds: [],
    seriesId: null,
    volumeOrder: null,
    favorite: false,
    status: 'unread'
  };
  await saveBook(meta, blob);
  return { meta, blob };
}
