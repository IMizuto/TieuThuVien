/* Tiểu Thư Viện — Pure-JS Bilingual EPUB 3 Exporter (Phase 3 · Step 3)
 *
 * - Builds valid EPUB 3.2 OCF archives (with EPUB 2 NCX fallback for broad reader support).
 * - Uses a tiny pure-JS ZIP writer with native `CompressionStream('deflate-raw')` (STORE fallback),
 *   because bundled `vendor/foliate-js/vendor/fflate.js` only exports `unzlibSync`.
 * - First ZIP entry is uncompressed `mimetype` (`application/epub+zip`) per EPUB OCF spec.
 * - Exports directly from IndexedDB cached translations (`interleave` or `translated-only`).
 *   Untranslated paragraphs always retain their original text.
 */

import { hashText } from './translate.js';
import { saveBinaryFile } from './android-bridge.js';

const ENC = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const resp = new Response(cs.readable);
    const [outBuf] = await Promise.all([resp.arrayBuffer(), writePromise]);
    return new Uint8Array(outBuf);
  } catch (_) {
    return null;
  }
}

function concatUint8(chunks) {
  let total = 0;
  for (const ch of chunks) total += ch.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.length;
  }
  return out;
}

/**
 * Pure-JS ZIP archive builder (IEEE CRC-32, UTF-8 filenames, optional DEFLATE via CompressionStream).
 * @param {Array<{name: string, data: Uint8Array|string, store?: boolean}>} entries
 */
export async function buildZipArchive(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = ENC.encode(entry.name);
    const raw = entry.data instanceof Uint8Array
      ? entry.data
      : ENC.encode(String(entry.data ?? ''));
    const crc = crc32(raw);

    let payload = raw;
    let method = 0; // STORE
    if (!entry.store && raw.length >= 64) {
      const comp = await deflateRaw(raw);
      if (comp && comp.length < raw.length) {
        payload = comp;
        method = 8; // DEFLATE
      }
    }

    // Local File Header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lfh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true); // version needed
    ldv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    ldv.setUint16(8, method, true);
    ldv.setUint16(10, 0, true); // mod time
    ldv.setUint16(12, 0x5421, true); // mod date (2022-01-01)
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, payload.length, true);
    ldv.setUint32(22, raw.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true); // extra length
    lfh.set(nameBytes, 30);

    localParts.push(lfh, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true); // version made by
    cdv.setUint16(6, 20, true); // version needed
    cdv.setUint16(8, 0x0800, true); // UTF-8 flag
    cdv.setUint16(10, method, true);
    cdv.setUint16(12, 0, true);
    cdv.setUint16(14, 0x5421, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, payload.length, true);
    cdv.setUint32(24, raw.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true); // extra length
    cdv.setUint16(32, 0, true); // comment length
    cdv.setUint16(34, 0, true); // disk number
    cdv.setUint16(36, 0, true); // internal attrs
    cdv.setUint32(38, 0, true); // external attrs
    cdv.setUint32(42, offset, true); // local header offset
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);

    offset += lfh.length + payload.length;
  }

  const centralDir = concatUint8(centralParts);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralDir.length, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);

  return concatUint8([...localParts, centralDir, eocd]);
}

export function escapeXml(str = '') {
  return String(str ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeBlockText(str = '') {
  return String(str ?? '').replace(/\s+/g, ' ').trim();
}

export function splitPdfExportParagraphs(rawText = '') {
  const clean = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const rawParas = clean
    .split(/\n{2,}/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 2);
  if (rawParas.length > 1 || clean.length <= 450) {
    return rawParas.length ? rawParas : [clean.replace(/\s+/g, ' ').trim()];
  }
  const sentences = clean.replace(/\s+/g, ' ').match(/[^.!?。！？]+[.!?。！？]*/g) || [clean];
  const grouped = [];
  let buf = '';
  for (const s of sentences) {
    const part = s.trim();
    if (!part) continue;
    if ((buf + ' ' + part).trim().length > 420 && buf.length > 0) {
      grouped.push(buf.trim());
      buf = part;
    } else {
      buf = buf ? `${buf} ${part}` : part;
    }
  }
  if (buf.trim()) grouped.push(buf.trim());
  return grouped;
}

export const READABLE_BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, blockquote, li';
const SKIP_SOURCE_TAGS = new Set(['RT', 'RP', 'SCRIPT', 'STYLE']);

/**
 * Pure source-text extractor: strips Japanese furigana (`<rt>`, `<rp>`), scripts/styles,
 * and injected bilingual UI nodes while leaving `<ruby>` intact in the rendered DOM.
 */
export function extractCleanSourceText(el) {
  if (!el) return '';
  let buf = '';
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      buf += String(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_SOURCE_TAGS.has(tag)) return;
    const cls = node.classList;
    if (cls?.contains?.('ttv-bi-dst') || cls?.contains?.('ttv-bi-edit')) return;
    const children = node.childNodes;
    if (children && children.length) {
      for (let i = 0; i < children.length; i++) walk(children[i]);
    } else if (typeof node.textContent === 'string' && (!children || !children.length)) {
      buf += node.textContent;
    }
  };
  walk(el);
  return buf.replace(/\s+/g, ' ').trim();
}

export function extractBlocksFromDocument(doc) {
  if (!doc) return [];
  const scope = doc.body || doc;
  if (typeof scope.querySelectorAll !== 'function') return [];
  const els = Array.from(scope.querySelectorAll(READABLE_BLOCK_SELECTOR));
  const out = [];
  for (const el of els) {
    if (el.classList?.contains('ttv-bi-dst') || el.closest?.('.ttv-bi-dst')) continue;
    const tag = String(el.tagName || 'p').toLowerCase();
    if (tag === 'li' && el.querySelector?.('p')) continue;
    if (tag === 'blockquote' && el.querySelector?.('p')) continue;
    const text = extractCleanSourceText(el);
    if (text.length < 2) continue;
    out.push({ tag, text });
  }
  return out;
}

/**
 * Index cached translations by `srcHash` for fast lookup during EPUB export.
 * Prefers `preferredTargetLang` when specified, then newest `createdAt`.
 */
export function buildTranslationIndex(records = [], { preferredTargetLang = '' } = {}) {
  const index = new Map();
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec.dst !== 'string' || !rec.dst.trim()) continue;
    const srcHash = rec.srcHash || String(rec.key || '').split('|')[5] || '';
    if (!srcHash) continue;
    const existing = index.get(srcHash);
    if (!existing) {
      index.set(srcHash, rec);
      continue;
    }
    const wantLang = String(preferredTargetLang || '').trim();
    const recPref = wantLang ? rec.targetLang === wantLang : false;
    const exPref = wantLang ? existing.targetLang === wantLang : false;
    if (recPref && !exPref) {
      index.set(srcHash, rec);
    } else if (recPref === exPref && (Number(rec.createdAt) || 0) > (Number(existing.createdAt) || 0)) {
      index.set(srcHash, rec);
    }
  }
  return index;
}

function decodeBase64Bytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  return null;
}

function parseCoverDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:(image\/(jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  const bytes = decodeBase64Bytes(m[3].replace(/\s+/g, ''));
  if (!bytes || !bytes.length) return null;
  return { mime, ext, bytes };
}

function mapExportTag(tag) {
  const t = String(tag || 'p').toLowerCase();
  if (t === 'h1' || t === 'h2' || t === 'h3' || t === 'h4' || t === 'h5' || t === 'h6') return t;
  if (t === 'blockquote') return 'blockquote';
  return 'p';
}

const EPUB_STYLES_CSS = `/* Tiểu Thư Viện — Warm Folio Bilingual EPUB Styles */
body {
  font-family: Georgia, "Noto Serif", "Times New Roman", serif;
  line-height: 1.72;
  margin: 0;
  padding: 0 4%;
  orphans: 2;
  widows: 2;
}
h1, h2, h3, h4, h5, h6 {
  line-height: 1.3;
  margin: 1.3em 0 0.55em;
  page-break-after: avoid;
  break-after: avoid;
}
.ttv-chapter-title {
  margin-top: 0.6em;
  padding-bottom: 0.45em;
  border-bottom: 1px solid rgba(47, 93, 70, 0.25);
}
p, blockquote {
  margin: 0 0 0.72em;
  text-align: left;
}
blockquote {
  padding-left: 0.9em;
  border-left: 2px solid rgba(47, 93, 70, 0.3);
}
.ttv-src {
  margin-bottom: 0.35em;
}
.ttv-dst {
  margin: 0 0 1.05em;
  padding-left: 0.8em;
  border-left: 2.5px solid #2F5D46;
  opacity: 0.92;
}
.ttv-dst--heading {
  font-style: italic;
  margin-top: -0.25em;
  margin-bottom: 0.95em;
}
.ttv-cover {
  margin: 0;
  padding: 0;
  text-align: center;
}
.ttv-cover img {
  max-width: 100%;
  max-height: 100vh;
  height: auto;
}
`;

export function normalizeTocHref(href) {
  if (href === null || href === undefined) return '';
  if (typeof href === 'number') return String(href);
  let s = String(href).trim().replace(/\\/g, '/');
  if (!s) return '';
  try {
    s = decodeURIComponent(s);
  } catch (_) {}
  return s.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/');
}

export function flattenTocItems(items = [], depth = 0, maxDepth = 6, out = []) {
  if (!Array.isArray(items) || depth > maxDepth) return out;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    out.push({ ...item, depth });
    if (Array.isArray(item.subitems) && item.subitems.length) {
      flattenTocItems(item.subitems, depth + 1, maxDepth, out);
    }
  }
  return out;
}

export function looksLikeChapterTitle(text) {
  const s = normalizeBlockText(text);
  if (s.length < 2 || s.length > 140) return false;
  if (/[.!?。！？]\s+\S.*[.!?。！？]/.test(s)) return false;
  return true;
}

/**
 * Build both `srcHash -> rec` index and `chapterId -> first translated title` map
 * strictly from translations already stored for the book (zero extra AI calls).
 */
export function buildChapterTitleIndex(records = [], { preferredTargetLang = 'vi' } = {}) {
  const translationIndex = buildTranslationIndex(records, { preferredTargetLang });
  const bestByChapter = new Map(); // chapterId -> { score, dst }
  const wantLang = String(preferredTargetLang || '').trim();

  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec.dst !== 'string') continue;
    const dst = normalizeBlockText(rec.dst);
    if (!dst || !looksLikeChapterTitle(dst)) continue;
    const key = String(rec.key || '');
    const firstSep = key.indexOf('::');
    const lastSep = key.lastIndexOf('::');
    if (firstSep < 0 || lastSep <= firstSep) continue;
    const chapterId = key.slice(firstSep + 2, lastSep).trim();
    const segId = key.slice(lastSep + 2).trim();
    if (!chapterId || chapterId === 'toc:titles') continue;
    if (!/^\d+$/.test(segId)) continue;
    const segNum = Number(segId);
    if (segNum !== 0 && segNum !== 1) continue;

    const score = (segNum === 0 ? 10 : 0)
      + (rec.manual ? 4 : 0)
      + (wantLang && rec.targetLang === wantLang ? 2 : 0);
    const prev = bestByChapter.get(chapterId);
    if (!prev || score > prev.score || (score === prev.score && (Number(rec.createdAt) || 0) > (Number(prev.createdAt) || 0))) {
      bestByChapter.set(chapterId, { score, dst, createdAt: Number(rec.createdAt) || 0 });
    }
  }

  const chapterFirstDstMap = new Map();
  for (const [chapterId, entry] of bestByChapter.entries()) {
    chapterFirstDstMap.set(chapterId, entry.dst);
  }
  return { translationIndex, chapterFirstDstMap };
}

/**
 * Resolve display TOC label from already-translated book content (never calls AI).
 */
export function resolveTranslatedTocLabel(
  rawTitle,
  { blocks = [], translationIndex = null, chapterFirstDstMap = null, chapterId = '', translatedTitlesMap = null } = {}
) {
  const base = String(rawTitle || '').trim();
  if (!base) return '';
  const normBase = normalizeBlockText(base);

  let dst = '';
  if (translatedTitlesMap instanceof Map) {
    dst = translatedTitlesMap.get(base) || translatedTitlesMap.get(normBase) || '';
  } else if (translatedTitlesMap && typeof translatedTitlesMap === 'object') {
    dst = translatedTitlesMap[base] || translatedTitlesMap[normBase] || '';
  }
  if (!dst && translationIndex?.get) {
    const direct = translationIndex.get(hashText(normBase))?.dst;
    if (direct) dst = direct;
  }
  if (!dst && translationIndex?.get && Array.isArray(blocks) && blocks.length) {
    const limit = Math.min(3, blocks.length);
    for (let i = 0; i < limit; i++) {
      const blk = blocks[i];
      if (!blk?.text) continue;
      const isHeading = String(blk.tag || '').toLowerCase().startsWith('h');
      if (!isHeading && !(i === 0 && looksLikeChapterTitle(blk.text))) continue;
      const hHit = translationIndex.get(hashText(normalizeBlockText(blk.text)))?.dst;
      if (hHit && looksLikeChapterTitle(hHit)) {
        dst = hHit;
        break;
      }
    }
  }
  if (!dst && chapterId && chapterFirstDstMap?.get) {
    const byChap = chapterFirstDstMap.get(chapterId);
    if (byChap && looksLikeChapterTitle(byChap)) dst = byChap;
  }

  return normalizeBlockText(dst) || base;
}

export function resolveExportChapterTitle(
  rawTitle,
  { blocks = [], translationIndex = null, chapterFirstDstMap = null, chapterId = '', translatedTitlesMap = null, layout = 'interleave' } = {}
) {
  const base = String(rawTitle || '').trim();
  if (!base) return '';
  const normBase = normalizeBlockText(base);
  const cleanDst = resolveTranslatedTocLabel(base, {
    blocks,
    translationIndex,
    chapterFirstDstMap,
    chapterId,
    translatedTitlesMap
  });
  if (!cleanDst || cleanDst === base) return base;
  if (layout === 'translated-only') return cleanDst;
  if (cleanDst.toLowerCase() === normBase.toLowerCase()) return cleanDst;
  return `${cleanDst} — ${base}`;
}

export async function buildBilingualEpub({
  title = 'Tiểu Thư Viện',
  author = '',
  language = 'vi',
  targetLang = 'vi',
  layout = 'interleave',
  coverDataUrl = '',
  chapters = [],
  translationIndex = new Map(),
  chapterFirstDstMap = null,
  translatedTitles = null,
  onProgress
} = {}) {
  const cleanLayout = layout === 'translated-only' ? 'translated-only' : 'interleave';
  const cleanTitle = String(title || 'Tiểu Thư Viện').trim() || 'Tiểu Thư Viện';
  const cleanAuthor = String(author || '').trim();
  const cleanLang = String(language || targetLang || 'vi').trim() || 'vi';

  const chapList = [];
  for (const ch of Array.isArray(chapters) ? chapters : []) {
    const blocks = (Array.isArray(ch?.blocks) ? ch.blocks : [])
      .map((b) => ({ tag: mapExportTag(b?.tag), text: normalizeBlockText(b?.text || '') }))
      .filter((b) => b.text.length >= 2);
    if (!blocks.length) continue;
    chapList.push({
      chapterId: String(ch?.chapterId || '').trim(),
      title: String(ch?.title || `Phần ${chapList.length + 1}`).trim() || `Phần ${chapList.length + 1}`,
      blocks
    });
  }
  if (!chapList.length) {
    throw new Error('Không tìm thấy nội dung văn bản để xuất EPUB');
  }

  const cover = parseCoverDataUrl(coverDataUrl);
  const bookUid = `urn:uuid:ttv-${hashText(cleanTitle + '|' + cleanAuthor + '|' + chapList.length)}`;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  let totalBlocks = 0;
  let translatedBlocks = 0;
  let translatedTitlesCount = 0;

  const entries = [
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    {
      name: 'META-INF/container.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
    },
    { name: 'OEBPS/styles.css', data: EPUB_STYLES_CSS }
  ];

  const manifestItems = [
    '<item id="css" href="styles.css" media-type="text/css"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
  ];
  const spineItems = [];

  if (cover) {
    const coverHref = `cover.${cover.ext}`;
    entries.push({ name: `OEBPS/${coverHref}`, data: cover.bytes, store: true });
    manifestItems.push(`<item id="cover-image" href="${coverHref}" media-type="${cover.mime}" properties="cover-image"/>`);
    manifestItems.push('<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>');
    spineItems.push('<itemref idref="cover-page"/>');
    entries.push({
      name: 'OEBPS/cover.xhtml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(cleanLang)}" lang="${escapeXml(cleanLang)}">
<head>
  <meta charset="utf-8"/>
  <title>Bìa sách</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body class="ttv-cover">
  <img src="${coverHref}" alt="${escapeXml(cleanTitle)}"/>
</body>
</html>`
    });
  }

  const navLinks = [];
  const ncxPoints = [];

  for (let i = 0; i < chapList.length; i++) {
    const ch = chapList[i];
    const num = String(i + 1).padStart(3, '0');
    const id = `ch${num}`;
    const href = `${id}.xhtml`;
    const displayTitle = resolveExportChapterTitle(ch.title, {
      blocks: ch.blocks,
      translationIndex,
      chapterFirstDstMap,
      chapterId: ch.chapterId,
      translatedTitlesMap: translatedTitles,
      layout: cleanLayout
    });
    if (displayTitle && displayTitle !== ch.title) translatedTitlesCount++;

    const bodyParts = [];
    const firstTag = ch.blocks[0]?.tag || '';
    if (!firstTag.startsWith('h')) {
      bodyParts.push(`<h1 class="ttv-chapter-title">${escapeXml(displayTitle)}</h1>`);
    }

    for (const blk of ch.blocks) {
      totalBlocks++;
      const hit = translationIndex?.get?.(hashText(blk.text)) || null;
      const dstText = hit?.dst ? normalizeBlockText(hit.dst) : '';
      if (dstText) translatedBlocks++;

      if (cleanLayout === 'translated-only') {
        const chosen = dstText || blk.text;
        bodyParts.push(`<${blk.tag}>${escapeXml(chosen)}</${blk.tag}>`);
      } else {
        bodyParts.push(`<${blk.tag} class="ttv-src">${escapeXml(blk.text)}</${blk.tag}>`);
        if (dstText) {
          const isHead = blk.tag === 'h1' || blk.tag === 'h2' || blk.tag === 'h3';
          const cls = isHead ? 'ttv-dst ttv-dst--heading' : 'ttv-dst';
          bodyParts.push(`<p class="${cls}">${escapeXml(dstText)}</p>`);
        }
      }
    }

    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(cleanLang)}" lang="${escapeXml(cleanLang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(displayTitle)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  ${bodyParts.join('\n  ')}
</body>
</html>`;

    entries.push({ name: `OEBPS/${href}`, data: xhtml });
    manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${id}"/>`);
    navLinks.push(`<li><a href="${href}">${escapeXml(displayTitle)}</a></li>`);
    ncxPoints.push(`    <navPoint id="np-${num}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(displayTitle)}</text></navLabel>
      <content src="${href}"/>
    </navPoint>`);

    onProgress?.(Math.min(0.85, (i + 1) / chapList.length * 0.85));
  }

  entries.push({
    name: 'OEBPS/nav.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(cleanLang)}" lang="${escapeXml(cleanLang)}">
<head>
  <meta charset="utf-8"/>
  <title>Mục lục</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Mục lục</h1>
    <ol>
      ${navLinks.join('\n      ')}
    </ol>
  </nav>
</body>
</html>`
  });

  entries.push({
    name: 'OEBPS/toc.ncx',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookUid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(cleanTitle)}</text></docTitle>
  <navMap>
${ncxPoints.join('\n')}
  </navMap>
</ncx>`
  });

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(bookUid)}</dc:identifier>
    <dc:title>${escapeXml(cleanTitle)}</dc:title>
    ${cleanAuthor ? `<dc:creator>${escapeXml(cleanAuthor)}</dc:creator>` : ''}
    <dc:language>${escapeXml(cleanLang)}</dc:language>
    <meta property="dcterms:modified">${modifiedIso}</meta>
    ${cover ? '<meta name="cover" content="cover-image"/>' : ''}
  </metadata>
  <manifest>
    ${manifestItems.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    ${spineItems.join('\n    ')}
  </spine>
</package>`;

  entries.push({ name: 'OEBPS/content.opf', data: opf });

  const bytes = await buildZipArchive(entries);
  onProgress?.(1);

  return {
    bytes,
    stats: {
      chapters: chapList.length,
      totalBlocks,
      translatedBlocks,
      translatedTitlesCount,
      layout: cleanLayout
    }
  };
}

export async function buildPlainEpub({
  title = 'Tiểu Thư Viện',
  author = '',
  language = 'vi',
  coverDataUrl = '',
  chapters = [],
  onProgress
} = {}) {
  const cleanLang = String(language || 'vi').trim() || 'vi';
  return buildBilingualEpub({
    title,
    author,
    language: cleanLang,
    targetLang: cleanLang,
    layout: 'translated-only',
    coverDataUrl,
    chapters,
    translationIndex: new Map(),
    translatedTitles: null,
    onProgress
  });
}

export function makeSafeEpubFileName(title = 'tieu-thu-vien', layout = 'interleave') {
  const base = String(title || 'tieu-thu-vien')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'tieu-thu-vien';
  const suffix = layout === 'plain'
    ? '.epub'
    : (layout === 'translated-only' ? '-ban-dich.epub' : '-song-ngu.epub');
  return `${base}${suffix}`;
}

export async function triggerEpubDownload(bytes, title, layout = 'interleave') {
  const fileName = makeSafeEpubFileName(title, layout);
  return saveBinaryFile(bytes, fileName, 'application/epub+zip');
}
