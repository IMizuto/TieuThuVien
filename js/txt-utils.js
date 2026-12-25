/* Tiểu Thư Viện — Pure TXT/MD import, encoding detection & chapter splitting helpers.
 * No DOM dependencies so it runs identically in Web, Android WebView, and Node unit tests.
 */

export const SUPPORTED_BOOK_EXTS = new Set([
  'epub', 'mobi', 'azw3', 'kf8', 'fb2', 'fbz', 'cbz', 'cbr', 'docx', 'txt', 'md', 'html', 'htm', 'pdf'
]);

const MIME_TO_EXT = {
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/x-cbz': 'cbz',
  'application/vnd.comicbook+zip': 'cbz',
  'application/x-cbr': 'cbr',
  'application/vnd.comicbook-rar': 'cbr',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/plain': 'txt'
};

function extractBaseName(fileName = '') {
  let raw = String(fileName || '').trim();
  if (!raw) return '';
  raw = raw.split(/[?#]/, 1)[0];
  try {
    raw = decodeURIComponent(raw);
  } catch (_) {}
  raw = raw.split(/[?#]/, 1)[0];
  const lastSlash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  if (lastSlash >= 0) raw = raw.slice(lastSlash + 1);
  const lastColon = raw.lastIndexOf(':');
  if (lastColon >= 0) raw = raw.slice(lastColon + 1);
  return raw.trim();
}

function toUint8Array(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function asciiFromBytes(bytes) {
  let out = '';
  const limit = Math.min(bytes.length, 4096);
  for (let i = 0; i < limit; i++) {
    const b = bytes[i];
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ' ';
  }
  return out;
}

function hasUtf16Bom(bytes) {
  if (bytes.length < 2) return false;
  return (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}

function hasUtf8Bom(bytes) {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function looksLikePlainText(bytes) {
  if (!bytes || !bytes.length) return false;
  if (hasUtf16Bom(bytes) || hasUtf8Bom(bytes)) return true;
  let weirdCtrl = 0;
  const limit = Math.min(bytes.length, 4096);
  for (let i = 0; i < limit; i++) {
    const b = bytes[i];
    if (b === 0x00) return false;
    if (b < 0x09 || (b >= 0x0e && b <= 0x1f && b !== 0x1b)) weirdCtrl++;
  }
  return (weirdCtrl / limit) < 0.02;
}

function sniffFormatFromBytes(bytes) {
  if (!bytes || !bytes.length) return '';
  // %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
  ) {
    return 'pdf';
  }
  // Rar!
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21
  ) {
    return 'cbr';
  }
  // ZIP local file header: PK\x03\x04
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
  ) {
    const ascii = asciiFromBytes(bytes);
    const compact = ascii.replace(/\s+/g, '');
    if (compact.includes('mimetypeapplication/epub+zip')) return 'epub';
    if (ascii.includes('word/') || ascii.includes('[Content_Types].xml')) return 'docx';
    if (/\.fb2\b/i.test(ascii)) return 'fbz';
    return '';
  }
  if (hasUtf16Bom(bytes) || hasUtf8Bom(bytes)) return 'txt';
  if (looksLikePlainText(bytes)) {
    const head = asciiFromBytes(bytes).trimStart().toLowerCase();
    if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
    return 'txt';
  }
  return '';
}

function isLikelyFileExtension(ext = '') {
  return /^[a-z0-9]{1,6}$/.test(ext) && !/^[0-9]+$/.test(ext);
}

/**
 * Detect book format from filename/SAF URI, MIME type, and optional header bytes.
 */
export function detectBookFormat(fileName = '', mime = '', headBytes = null) {
  const baseName = extractBaseName(fileName);
  const lower = baseName.toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fbz';

  const dot = lower.lastIndexOf('.');
  const rawExt = dot > 0 ? lower.slice(dot + 1) : '';
  if (rawExt && SUPPORTED_BOOK_EXTS.has(rawExt)) return rawExt;

  const cleanMime = String(mime || '').split(';', 1)[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];

  const bytes = toUint8Array(headBytes);
  if (bytes && bytes.length) {
    const sniffed = sniffFormatFromBytes(bytes);
    if (sniffed) return sniffed;
  }

  // Only treat ambiguous names without a clear non-book extension as txt
  const hasRealExt = Boolean(rawExt) && isLikelyFileExtension(rawExt);
  if (!hasRealExt && (!cleanMime || cleanMime === 'application/octet-stream' || cleanMime.startsWith('text/'))) {
    return 'txt';
  }

  return rawExt || 'txt';
}

/**
 * Clean a display title from a filename or Android SAF URI without stripping numeric dots like "1.2".
 */
export function cleanBookTitle(fileName = '') {
  const baseName = extractBaseName(fileName);
  if (!baseName) return 'Tài liệu mới';
  let stem = baseName;
  if (/\.fb2\.zip$/i.test(stem)) {
    stem = stem.slice(0, -'.fb2.zip'.length);
  } else {
    const dot = stem.lastIndexOf('.');
    if (dot > 0) {
      const ext = stem.slice(dot + 1).toLowerCase();
      if (SUPPORTED_BOOK_EXTS.has(ext)) {
        stem = stem.slice(0, dot);
      }
    }
  }
  return stem.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Tài liệu mới';
}

function tryCreateDecoder(encoding, fatal = false) {
  try {
    return new TextDecoder(encoding, fatal ? { fatal: true } : undefined);
  } catch (_) {
    return null;
  }
}

function scoreDecodedSample(text = '', enc = '') {
  if (!text) return -1e9;
  let score = 0;
  let cjkCount = 0;
  let kanaCount = 0;
  let halfKanaCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) {
      score -= 12;
    } else if (code < 0x09 || (code >= 0x0e && code <= 0x1f)) {
      score -= 8;
    } else if (code >= 0x4e00 && code <= 0x9fff) { // CJK Unified
      cjkCount++;
      score += 5;
    } else if (code >= 0x3040 && code <= 0x30ff) { // Hiragana & Katakana
      kanaCount++;
      score += 6;
    } else if (code >= 0x3000 && code <= 0x303f) { // CJK punctuation
      score += 3;
    } else if (code >= 0xff01 && code <= 0xff5e) { // Fullwidth ASCII/punct
      score += 2;
    } else if (code >= 0xac00 && code <= 0xd7af) { // Hangul
      score += 5;
    } else if (code >= 0xff61 && code <= 0xff9f) { // Halfwidth Katakana (often GBK mojibake in Shift_JIS)
      halfKanaCount++;
      score -= 1;
    } else if ((code >= 0x00c0 && code <= 0x024f) || (code >= 0x1ea0 && code <= 0x1ef9)) {
      // Latin Extended: typical for windows-1252, suspicious if mixed with CJK mojibake symbols
      score += enc === 'windows-1252' ? 1 : 0.5;
    } else if (code >= 0x20 && code <= 0x7e) {
      score += 0.5;
    } else if (code >= 0x80 && code <= 0xbf) {
      score -= 2;
    }
  }
  if (enc === 'shift_jis' && kanaCount > 0 && halfKanaCount === 0) score += 6;
  if (enc === 'shift_jis' && kanaCount === 0 && halfKanaCount > cjkCount) score -= 8;
  return score;
}

/**
 * Decode text bytes with BOM detection, strict UTF-8 check, and GB18030/Shift_JIS/Windows-1252 fallback.
 */
export function decodeTextBytes(input) {
  const bytes = toUint8Array(input);
  if (!bytes || !bytes.length) return '';

  let decoded = '';
  if (hasUtf8Bom(bytes)) {
    const dec = tryCreateDecoder('utf-8');
    decoded = dec ? dec.decode(bytes.subarray(3)) : '';
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const dec = tryCreateDecoder('utf-16le');
    decoded = dec ? dec.decode(bytes.subarray(2)) : '';
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const dec = tryCreateDecoder('utf-16be');
    decoded = dec ? dec.decode(bytes.subarray(2)) : '';
  } else {
    const strictUtf8 = tryCreateDecoder('utf-8', true);
    if (strictUtf8) {
      try {
        decoded = strictUtf8.decode(bytes);
        return decoded.replace(/^\uFEFF/, '');
      } catch (_) {}
    }

    const isSampled = bytes.length > 16384;
    const sampleBytes = isSampled ? bytes.subarray(0, 16384) : bytes;
    const candidates = ['gb18030'];
    if (!tryCreateDecoder('gb18030')) candidates.push('gbk');
    candidates.push('shift_jis', 'windows-1252');

    let bestEnc = null;
    let bestScore = -Infinity;
    for (const enc of candidates) {
      const dec = tryCreateDecoder(enc, !isSampled);
      const fallbackDec = dec || tryCreateDecoder(enc, false);
      if (!fallbackDec) continue;
      let sampleText = '';
      let strictBonus = 0;
      try {
        sampleText = fallbackDec.decode(sampleBytes, { stream: isSampled });
        if (dec) strictBonus = enc === 'windows-1252' ? 0 : 2;
      } catch (_) {
        const lenient = tryCreateDecoder(enc, false);
        if (!lenient) continue;
        try {
          sampleText = lenient.decode(sampleBytes, { stream: isSampled });
        } catch (__) {
          continue;
        }
      }
      const sc = scoreDecodedSample(sampleText, enc) + strictBonus;
      if (sc > bestScore) {
        bestScore = sc;
        bestEnc = enc;
      }
    }

    const winner = (bestEnc && tryCreateDecoder(bestEnc)) || tryCreateDecoder('utf-8');
    decoded = winner ? winner.decode(bytes) : '';
  }

  return decoded.replace(/^\uFEFF/, '');
}

/**
 * Smart paragraph splitting supporting both blank-line (`\n\n`) and single-newline (`\n`) novels.
 */
export function splitParagraphsSmart(text = '') {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const doubleBlocks = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const singleLines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (singleLines.length <= 1) return doubleBlocks;

  const hasHugeBlock = doubleBlocks.some((b) => b.length > 600 && b.includes('\n'));
  const totalBreaks = singleLines.length - 1;
  const blankBreaks = Math.max(0, doubleBlocks.length - 1);
  const singleBreakRatio = totalBreaks > 0 ? (totalBreaks - blankBreaks) / totalBreaks : 0;

  if (hasHugeBlock || (singleLines.length >= 4 && singleBreakRatio > 0.7)) {
    return singleLines;
  }

  return doubleBlocks;
}

const VI_CHAP_RE = /^(?:(?:quyển|tập|phần)\s+(?:[0-9]+|[ivxlcdm]{1,7})\s*[-:–—·.]\s*)?(?:chương|hồi|phần|quyển|mục|tiết|đoạn|tập)\s+(?:[0-9]+|[ivxlcdm]{1,7}|một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)(?:\s*[:.\-–—·\s].*)?$/i;
const VI_SPECIAL_RE = /^(?:mở đầu|lời mở đầu|lời nói đầu|giới thiệu|văn án|ngoại truyện|phiên ngoại|hậu ký|vĩ thanh|kết thúc|đại kết cục)(?:\s*[:.\-–—]\s*.*)?$/i;
const EN_CHAP_RE = /^(?:chapter|chap\.?|part|book|volume|vol\.?|act|scene)\s+(?:[0-9]+|[ivxlcdm]{1,7}|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*[:.\-–—·\s].*)?$/i;
const EN_SPECIAL_RE = /^(?:prologue|epilogue|interlude|preface|foreword|afterword)(?:\s*[:.\-–—]\s*.*)?$/i;
const CJK_CHAP_RE = /^第\s*[0-9０-９一二三四五六七八九十百千万零〇两兩]+\s*[章回卷节節话話集幕部篇](?:[\s:：.\-—·、].*)?$/;
const CJK_SPECIAL_RE = /^(?:序章|楔子|引子|终章|終章|尾声|尾聲|番外|後記|后记|プロローグ|エピローグ)(?:[\s:：.\-—].*)?$/;
const KO_CHAP_RE = /^제?\s*[0-9]+\s*[장화편부](?:[\s:.\-—].*)?$/;

const EXPLICIT_PREFIX_RE = /^(?:(?:quyển|tập|phần)\s+(?:[0-9]+|[ivxlcdm]{1,7})\s*[-:–—·.]\s*)?(?:chương|hồi|phần|quyển|mục|tiết|đoạn|tập|chapter|chap\.?|part|book|volume|vol\.?|act|scene)\s+(?:[0-9]+|[ivxlcdm]{1,7})|^第\s*[0-9０-９一二三四五六七八九十百千万零〇两兩]+\s*[章回卷节節话話集幕部篇]|^제?\s*[0-9]+\s*[장화편부]/i;

/**
 * Detect whether a plain-text line is likely a chapter heading (VI/EN/ZH/JA/KO).
 */
export function isTxtChapterHeading(line = '') {
  const s = String(line || '').trim();
  if (!s || s.length > 110) return false;
  if (/[,;”"]$/.test(s) && !EXPLICIT_PREFIX_RE.test(s)) return false;
  return (
    VI_CHAP_RE.test(s) ||
    VI_SPECIAL_RE.test(s) ||
    EN_CHAP_RE.test(s) ||
    EN_SPECIAL_RE.test(s) ||
    CJK_CHAP_RE.test(s) ||
    CJK_SPECIAL_RE.test(s) ||
    KO_CHAP_RE.test(s)
  );
}

function paragraphsToBlocks(text, headingTitle = '') {
  const blocks = [];
  if (headingTitle) blocks.push({ tag: 'h2', text: headingTitle });
  splitParagraphsSmart(text).forEach((p) => blocks.push({ tag: 'p', text: p }));
  return blocks;
}

function splitMarkdownIntoChapters(normalized, fallbackTitle) {
  const lines = normalized.split('\n');
  const rawSections = [];
  let current = { title: '', hasHeading: false, lines: [] };
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const m = line.match(/^(#{1,2})\s+(.+?)\s*$/);
      if (m) {
        if (current.hasHeading || current.lines.some((l) => l.trim())) {
          rawSections.push(current);
        }
        current = { title: m[2].trim(), hasHeading: true, level: m[1].length, lines: [] };
        continue;
      }
    }
    current.lines.push(line);
  }
  if (current.hasHeading || current.lines.some((l) => l.trim())) {
    rawSections.push(current);
  }

  const chapters = [];
  for (const sec of rawSections) {
    const blocks = [];
    if (sec.hasHeading && sec.title) {
      blocks.push({ tag: sec.level === 1 ? 'h2' : 'h3', text: sec.title });
    }
    let buf = [];
    let fence = false;
    const flushBuf = () => {
      if (!buf.length) return;
      splitParagraphsSmart(buf.join('\n')).forEach((p) => blocks.push({ tag: 'p', text: p }));
      buf = [];
    };
    for (const line of sec.lines) {
      if (/^\s*```/.test(line)) {
        fence = !fence;
        buf.push(line);
        continue;
      }
      if (!fence) {
        const sub = line.match(/^#{1,3}\s+(.+?)\s*$/);
        if (sub) {
          flushBuf();
          blocks.push({ tag: 'h3', text: sub[1].trim() });
          continue;
        }
      }
      buf.push(line);
    }
    flushBuf();
    if (blocks.length) {
      chapters.push({
        title: sec.title || (rawSections.length > 1 ? 'Mở đầu' : fallbackTitle),
        blocks
      });
    }
  }

  if (!chapters.length) {
    return [{ title: fallbackTitle, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
  }
  return chapters;
}

function chunkLongPlainText(normalized, fallbackTitle, chunkSize = 30000) {
  const paragraphs = splitParagraphsSmart(normalized);
  if (!paragraphs.length) {
    return [{ title: fallbackTitle, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
  }
  const chapters = [];
  let currentBlocks = [];
  let currentLen = 0;
  for (const p of paragraphs) {
    if (currentBlocks.length > 0 && currentLen + p.length > chunkSize) {
      chapters.push({ title: `Phần ${chapters.length + 1}`, blocks: currentBlocks });
      currentBlocks = [];
      currentLen = 0;
    }
    currentBlocks.push({ tag: 'p', text: p });
    currentLen += p.length + 1;
  }
  if (currentBlocks.length) {
    chapters.push({ title: `Phần ${chapters.length + 1}`, blocks: currentBlocks });
  }
  return chapters;
}

/**
 * Split TXT or Markdown content into clean chapter objects `{ title, blocks }`.
 * Falls back to ~30,000-char chunks for heading-less texts > 80,000 chars.
 */
export function splitTextIntoChapters(rawText = '', { format = 'txt', fallbackTitle = 'Nội dung' } = {}) {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n');
  const titleFallback = String(fallbackTitle || 'Nội dung').trim() || 'Nội dung';

  if (!normalized.trim()) {
    return [{ title: titleFallback, blocks: [{ tag: 'p', text: 'Tệp này không có nội dung văn bản.' }] }];
  }

  if (String(format || '').toLowerCase() === 'md') {
    return splitMarkdownIntoChapters(normalized, titleFallback);
  }

  const lines = normalized.split('\n');
  const rawSections = [];
  let current = { title: '', hasHeading: false, lines: [] };

  for (const line of lines) {
    if (isTxtChapterHeading(line)) {
      const heading = line.trim();
      const hasBody = current.lines.some((l) => l.trim());
      if (hasBody) {
        rawSections.push(current);
        current = { title: heading, hasHeading: true, lines: [] };
      } else if (!current.hasHeading) {
        current = { title: heading, hasHeading: true, lines: [] };
      } else {
        // Two headings with no body between them (e.g. TOC block): keep inside current body
        current.lines.push(line);
      }
      continue;
    }
    current.lines.push(line);
  }
  if (current.hasHeading || current.lines.some((l) => l.trim())) {
    rawSections.push(current);
  }

  const contentSections = rawSections.filter((s) => s.lines.some((l) => l.trim()));
  if (contentSections.length >= 2) {
    return contentSections.map((sec, idx) => {
      const title = sec.title || (idx === 0 ? 'Mở đầu' : `Phần ${idx + 1}`);
      return {
        title,
        blocks: paragraphsToBlocks(sec.lines.join('\n'), sec.hasHeading ? sec.title : '')
      };
    });
  }

  if (normalized.length > 80000) {
    return chunkLongPlainText(normalized, titleFallback, 30000);
  }

  const blocks = paragraphsToBlocks(normalized);
  if (!blocks.length) {
    blocks.push({ tag: 'p', text: 'Tệp này không có nội dung văn bản.' });
  }
  return [{ title: titleFallback, blocks }];
}
