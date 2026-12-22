/* Tiểu Thư Viện — Pure-JS DOCX Reader Converter (Phase 2 · Step 5)
 *
 * Reuses bundled `vendor/foliate-js/vendor/zip.js` (zero extra deps, light on 8 GB RAM).
 * Parses OOXML (`word/document.xml`, `styles.xml`, `footnotes.xml`, `_rels`, `word/media/*`)
 * into safe HTML chapters split by Heading 1 / Heading 2 with TOC, bold/italic/underline/strike,
 * lists, tables, embedded images (Blob URLs revoked on destroy), and footnotes.
 *
 * Security: escapes every text node & blocks unsafe hyperlink schemes (`javascript:`, `data:`).
 */

export function escapeHtml(str = '') {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeHref(url = '') {
  const s = String(url || '').trim();
  if (!s) return false;
  if (s.startsWith('#')) return true;
  try {
    const u = new URL(s, 'https://example.invalid');
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch (_) {
    return false;
  }
}

function localName(el) {
  return el?.localName || String(el?.nodeName || '').split(':').pop();
}

function getAttr(el, local) {
  if (!el?.attributes) return '';
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i];
    if (localName(a) === local) return a.value;
  }
  return '';
}

function findChild(el, name) {
  if (!el?.childNodes) return null;
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i];
    if (n.nodeType === 1 && localName(n) === name) return n;
  }
  return null;
}

function findChildren(el, name) {
  const out = [];
  if (!el?.childNodes) return out;
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i];
    if (n.nodeType === 1 && localName(n) === name) out.push(n);
  }
  return out;
}

function getValFlag(propEl) {
  if (!propEl) return false;
  const val = getAttr(propEl, 'val').toLowerCase();
  if (val === '0' || val === 'false' || val === 'off' || val === 'none') return false;
  return true;
}

function normalizeZipTarget(target = '') {
  let clean = String(target || '').replace(/^\/+/, '');
  if (!clean.startsWith('word/')) clean = `word/${clean}`;
  const parts = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function parseRelsXml(xmlDoc) {
  const map = new Map();
  if (!xmlDoc?.documentElement) return map;
  for (const rel of findChildren(xmlDoc.documentElement, 'Relationship')) {
    const id = getAttr(rel, 'Id');
    const target = getAttr(rel, 'Target');
    const type = getAttr(rel, 'Type');
    const mode = getAttr(rel, 'TargetMode');
    if (id && target) {
      map.set(id, {
        id,
        target,
        type,
        external: mode.toLowerCase() === 'external',
        zipPath: mode.toLowerCase() === 'external' ? '' : normalizeZipTarget(target)
      });
    }
  }
  return map;
}

function parseStylesHeadingLevels(xmlDoc) {
  const levels = new Map(); // styleId -> 1..6
  if (!xmlDoc?.documentElement) return levels;
  for (const st of findChildren(xmlDoc.documentElement, 'style')) {
    if (getAttr(st, 'type') !== 'paragraph') continue;
    const sid = getAttr(st, 'styleId');
    if (!sid) continue;
    const nameEl = findChild(st, 'name');
    const name = getAttr(nameEl, 'val').trim();
    const pPr = findChild(st, 'pPr');
    const outLvlEl = findChild(pPr, 'outlineLvl');
    const outLvlVal = outLvlEl ? parseInt(getAttr(outLvlEl, 'val'), 10) : NaN;
    if (!Number.isNaN(outLvlVal) && outLvlVal >= 0 && outLvlVal <= 5) {
      levels.set(sid, outLvlVal + 1);
    } else if (/^heading\s*([1-6])$/i.test(name)) {
      levels.set(sid, parseInt(RegExp.$1, 10));
    } else if (/^heading([1-6])$/i.test(sid)) {
      levels.set(sid, parseInt(RegExp.$1, 10));
    } else if (/^title$/i.test(name) || /^title$/i.test(sid)) {
      levels.set(sid, 1);
    } else if (/^subtitle$/i.test(name) || /^subtitle$/i.test(sid)) {
      levels.set(sid, 2);
    }
  }
  return levels;
}

function detectParagraphHeadingLevel(pEl, styleLevels) {
  const pPr = findChild(pEl, 'pPr');
  if (!pPr) return 0;
  const outLvlEl = findChild(pPr, 'outlineLvl');
  if (outLvlEl) {
    const n = parseInt(getAttr(outLvlEl, 'val'), 10);
    if (!Number.isNaN(n) && n >= 0 && n <= 5) return n + 1;
  }
  const pStyle = findChild(pPr, 'pStyle');
  const sid = getAttr(pStyle, 'val');
  if (sid) {
    if (styleLevels.has(sid)) return styleLevels.get(sid);
    if (/^Heading([1-6])$/i.test(sid)) return parseInt(RegExp.$1, 10);
    if (/^Title$/i.test(sid)) return 1;
  }
  return 0;
}

function isListParagraph(pEl) {
  const pPr = findChild(pEl, 'pPr');
  return Boolean(findChild(pPr, 'numPr'));
}

function isQuoteParagraph(pEl) {
  const pPr = findChild(pEl, 'pPr');
  const sid = getAttr(findChild(pPr, 'pStyle'), 'val');
  return /quote/i.test(sid);
}

const RASTER_COVER_EXT_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

export function isRasterDocxImage(path = '') {
  return RASTER_COVER_EXT_RE.test(String(path || ''));
}

function guessImageMime(path = '') {
  const l = path.toLowerCase();
  if (l.endsWith('.png')) return 'image/png';
  if (l.endsWith('.gif')) return 'image/gif';
  if (l.endsWith('.webp')) return 'image/webp';
  if (l.endsWith('.svg')) return 'image/svg+xml';
  if (l.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

function collectFirstEmbeddedImagePaths(xmlDoc, relsMap) {
  const paths = [];
  if (!xmlDoc?.documentElement || !relsMap?.size) return paths;
  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const tag = localName(node);
    if (tag === 'blip') {
      const rId = getAttr(node, 'embed');
      const rel = rId ? relsMap.get(rId) : null;
      if (rel && !rel.external && rel.zipPath) paths.push(rel.zipPath);
    } else if (tag === 'imagedata') {
      const rId = getAttr(node, 'id');
      const rel = rId ? relsMap.get(rId) : null;
      if (rel && !rel.external && rel.zipPath) paths.push(rel.zipPath);
    }
    for (let i = 0; i < (node.childNodes?.length || 0); i++) {
      walk(node.childNodes[i]);
    }
  };
  walk(xmlDoc.documentElement);
  return paths;
}

/**
 * Pure helper: choose the best raster cover entry inside a `.docx` zip archive.
 * Priority:
 *  1) `docProps/thumbnail.(jpg|jpeg|png|webp|gif|bmp)`
 *  2) First valid raster image referenced in `word/document.xml`
 *  3) Largest raster image inside `word/media/*` (skips `.emf`/`.wmf`/`.svg`)
 */
export function pickDocxCoverEntryName({ entryNames = [], entrySizes = new Map(), documentXml = null, relsMap = new Map() } = {}) {
  const names = Array.from(entryNames || []).filter(Boolean);
  if (!names.length) return '';
  const byLower = new Map(names.map((n) => [String(n).toLowerCase(), n]));

  // 1) Package thumbnail
  for (const [lower, original] of byLower.entries()) {
    if (lower.startsWith('docprops/thumbnail.') && isRasterDocxImage(lower)) {
      return original;
    }
  }

  // 2) First referenced raster image in document body order
  const embedded = collectFirstEmbeddedImagePaths(documentXml, relsMap);
  for (const zipPath of embedded) {
    const hit = byLower.get(String(zipPath).toLowerCase());
    if (hit && isRasterDocxImage(hit)) return hit;
  }

  // 3) Largest raster image in word/media/*
  const sizeOf = (name) => {
    if (entrySizes instanceof Map) return Number(entrySizes.get(name)) || 0;
    return Number(entrySizes?.[name]) || 0;
  };
  let bestName = '';
  let bestSize = -1;
  for (const name of names) {
    const lower = name.toLowerCase();
    if (!lower.startsWith('word/media/') || !isRasterDocxImage(lower)) continue;
    const sz = sizeOf(name);
    if (sz > bestSize) {
      bestSize = sz;
      bestName = name;
    }
  }
  return bestName;
}

function parseDocxMeta(coreXmlDoc) {
  const meta = { title: '', author: '' };
  if (!coreXmlDoc?.documentElement) return meta;
  for (const n of coreXmlDoc.documentElement.childNodes) {
    if (n.nodeType !== 1) continue;
    const tag = localName(n);
    if (tag === 'title' && n.textContent?.trim()) meta.title = n.textContent.trim();
    if (tag === 'creator' && n.textContent?.trim()) meta.author = n.textContent.trim();
  }
  return meta;
}

/**
 * Pure converter: takes parsed XML DOM documents (works in browser DOMParser or XML test stub)
 * plus a `mediaUrls` Map<zipPath, objectUrl>. Returns `{ metadata, chapters, toc }`.
 */
export function buildDocxChapters({
  documentXml,
  relsXml = null,
  stylesXml = null,
  footnotesXml = null,
  coreXml = null,
  mediaUrls = new Map(),
  fallbackTitle = 'Tài liệu DOCX'
}) {
  const rels = parseRelsXml(relsXml);
  const styleLevels = parseStylesHeadingLevels(stylesXml);
  const meta = parseDocxMeta(coreXml);
  if (!meta.title) meta.title = fallbackTitle;

  // Map footnotes by id
  const footnotesMap = new Map();
  if (footnotesXml?.documentElement) {
    for (const fn of findChildren(footnotesXml.documentElement, 'footnote')) {
      const id = getAttr(fn, 'id');
      const fnType = getAttr(fn, 'type');
      if (!id || fnType === 'separator' || fnType === 'continuationSeparator') continue;
      const parts = [];
      for (const p of findChildren(fn, 'p')) {
        const txt = (p.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt) parts.push(txt);
      }
      if (parts.length) footnotesMap.set(id, parts.join(' '));
    }
  }

  function renderRun(rEl, chapterNotes) {
    const rPr = findChild(rEl, 'rPr');
    const bold = getValFlag(findChild(rPr, 'b'));
    const italic = getValFlag(findChild(rPr, 'i'));
    const underline = getValFlag(findChild(rPr, 'u'));
    const strike = getValFlag(findChild(rPr, 'strike'));
    const vertAlign = getAttr(findChild(rPr, 'vertAlign'), 'val').toLowerCase();

    let inner = '';
    for (const n of rEl.childNodes || []) {
      if (n.nodeType !== 1) continue;
      const tag = localName(n);
      if (tag === 't') {
        inner += escapeHtml(n.textContent || '');
      } else if (tag === 'tab') {
        inner += ' ';
      } else if (tag === 'br') {
        inner += '<br>';
      } else if (tag === 'footnoteReference') {
        const fnId = getAttr(n, 'id');
        if (fnId && footnotesMap.has(fnId)) {
          chapterNotes.push({ id: fnId, text: footnotesMap.get(fnId) });
          inner += `<sup class="docx-fn-ref">[${escapeHtml(String(chapterNotes.length))}]</sup>`;
        }
      } else if (tag === 'drawing' || tag === 'pict') {
        // Locate embedded image relationship id (`r:embed` or `r:id`)
        const rid = findEmbeddedImageRid(n);
        if (rid && rels.has(rid)) {
          const url = mediaUrls.get(rels.get(rid).zipPath);
          if (url) inner += `<img class="docx-img" src="${escapeHtml(url)}" alt="Ảnh minh họa" loading="lazy">`;
        }
      }
    }

    if (!inner) return '';
    if (bold) inner = `<strong>${inner}</strong>`;
    if (italic) inner = `<em>${inner}</em>`;
    if (underline) inner = `<u>${inner}</u>`;
    if (strike) inner = `<s>${inner}</s>`;
    if (vertAlign === 'superscript') inner = `<sup>${inner}</sup>`;
    else if (vertAlign === 'subscript') inner = `<sub>${inner}</sub>`;
    return inner;
  }

  function findEmbeddedImageRid(node) {
    if (!node || node.nodeType !== 1) return '';
    const tag = localName(node);
    if (tag === 'blip') {
      return getAttr(node, 'embed') || getAttr(node, 'link');
    }
    if (tag === 'imagedata') {
      return getAttr(node, 'id');
    }
    for (const c of node.childNodes || []) {
      const hit = findEmbeddedImageRid(c);
      if (hit) return hit;
    }
    return '';
  }

  function renderParagraphInner(pEl, chapterNotes) {
    let out = '';
    for (const n of pEl.childNodes || []) {
      if (n.nodeType !== 1) continue;
      const tag = localName(n);
      if (tag === 'r') {
        out += renderRun(n, chapterNotes);
      } else if (tag === 'hyperlink') {
        const rid = getAttr(n, 'id');
        const href = rid && rels.has(rid) ? rels.get(rid).target : '';
        let linkHtml = '';
        for (const r of findChildren(n, 'r')) linkHtml += renderRun(r, chapterNotes);
        if (linkHtml) {
          out += isSafeHref(href)
            ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${linkHtml}</a>`
            : linkHtml;
        }
      }
    }
    return out;
  }

  function renderTable(tblEl, chapterNotes) {
    const rows = findChildren(tblEl, 'tr');
    if (!rows.length) return '';
    let html = '<div class="docx-table-wrap"><table class="docx-table">';
    rows.forEach((tr, rIdx) => {
      html += '<tr>';
      for (const tc of findChildren(tr, 'tc')) {
        const tcPr = findChild(tc, 'tcPr');
        const spanEl = findChild(tcPr, 'gridSpan');
        const colspan = spanEl ? Math.max(1, parseInt(getAttr(spanEl, 'val'), 10) || 1) : 1;
        const cellTag = rIdx === 0 ? 'th' : 'td';
        const spanAttr = colspan > 1 ? ` colspan="${colspan}"` : '';
        const paras = findChildren(tc, 'p')
          .map((p) => renderParagraphInner(p, chapterNotes))
          .filter(Boolean);
        html += `<${cellTag}${spanAttr}>${paras.join('<br>')}</${cellTag}>`;
      }
      html += '</tr>';
    });
    html += '</table></div>';
    return html;
  }

  const body = findChild(documentXml?.documentElement, 'body');
  if (!body) {
    return {
      metadata: meta,
      chapters: [{ title: meta.title, html: '<p>Tệp DOCX không có nội dung.</p>' }],
      toc: [{ label: meta.title, href: 0 }]
    };
  }

  const chapters = [];
  let cur = { title: meta.title, parts: [], notes: [], inList: false };

  const flushList = () => {
    if (cur.inList) {
      cur.parts.push('</ul>');
      cur.inList = false;
    }
  };

  const commitChapter = () => {
    flushList();
    if (!cur.parts.length) return;
    let html = cur.parts.join('\n');
    if (cur.notes.length) {
      const items = cur.notes
        .map((n, i) => `<li><strong>[${i + 1}]</strong> ${escapeHtml(n.text)}</li>`)
        .join('');
      html += `\n<aside class="docx-footnotes"><h4>Chú thích</h4><ol>${items}</ol></aside>`;
    }
    chapters.push({ title: cur.title, html });
  };

  for (const child of body.childNodes || []) {
    if (child.nodeType !== 1) continue;
    const tag = localName(child);
    if (tag === 'p') {
      const hLevel = detectParagraphHeadingLevel(child, styleLevels);
      const plain = (child.textContent || '').replace(/\s+/g, ' ').trim();
      const inner = renderParagraphInner(child, cur.notes);
      if (!inner && !plain) continue;

      if (hLevel >= 1 && hLevel <= 2 && plain) {
        // Split new chapter on Heading 1 or Heading 2 when current chapter already has content
        if (cur.parts.length > 0) {
          commitChapter();
          cur = { title: plain, parts: [], notes: [], inList: false };
        } else {
          cur.title = plain;
        }
        cur.parts.push(`<h${hLevel + 1}>${inner || escapeHtml(plain)}</h${hLevel + 1}>`);
      } else if (hLevel >= 3) {
        flushList();
        cur.parts.push(`<h${Math.min(5, hLevel + 1)}>${inner}</h${Math.min(5, hLevel + 1)}>`);
      } else if (isListParagraph(child)) {
        if (!cur.inList) {
          cur.parts.push('<ul>');
          cur.inList = true;
        }
        cur.parts.push(`<li>${inner}</li>`);
      } else if (isQuoteParagraph(child)) {
        flushList();
        cur.parts.push(`<blockquote><p>${inner}</p></blockquote>`);
      } else {
        flushList();
        cur.parts.push(`<p>${inner}</p>`);
      }
    } else if (tag === 'tbl') {
      flushList();
      const tblHtml = renderTable(child, cur.notes);
      if (tblHtml) cur.parts.push(tblHtml);
    }
  }
  commitChapter();

  if (!chapters.length) {
    chapters.push({ title: meta.title, html: '<p>Tệp DOCX không có nội dung văn bản đọc được.</p>' });
  }

  return {
    metadata: meta,
    chapters,
    toc: chapters.map((ch, idx) => ({ label: ch.title, href: idx }))
  };
}

/** Open a `.docx` Blob 100% locally in the browser using bundled `zip.js`. */
export async function openDocxBlob(blob, fallbackTitle = 'Tài liệu DOCX') {
  const zipMod = await import('../vendor/foliate-js/vendor/zip.js');
  const reader = new zipMod.ZipReader(new zipMod.BlobReader(blob), { useWebWorkers: false });
  const mediaUrls = new Map();
  const parser = new DOMParser();
  const parseXml = (txt) => (txt ? parser.parseFromString(txt, 'application/xml') : null);

  try {
    const entries = await reader.getEntries();
    const byName = new Map(entries.filter((e) => !e.directory).map((e) => [e.filename, e]));
    const entrySizes = new Map(entries.filter((e) => !e.directory).map((e) => [e.filename, Number(e.uncompressedSize) || 0]));
    const docEntry = byName.get('word/document.xml');
    if (!docEntry) {
      throw new Error('Tệp DOCX thiếu word/document.xml (có thể là định dạng .doc cũ hoặc tệp hỏng).');
    }

    const readText = async (name) => {
      const e = byName.get(name);
      if (!e) return '';
      return e.getData(new zipMod.TextWriter());
    };

    const [docStr, relsStr, stylesStr, fnStr, coreStr] = await Promise.all([
      readText('word/document.xml'),
      readText('word/_rels/document.xml.rels'),
      readText('word/styles.xml'),
      readText('word/footnotes.xml'),
      readText('docProps/core.xml')
    ]);

    const documentXml = parseXml(docStr);
    const relsXml = parseXml(relsStr);
    const relsMap = parseRelsXml(relsXml);
    const coverName = pickDocxCoverEntryName({
      entryNames: Array.from(byName.keys()),
      entrySizes,
      documentXml,
      relsMap
    });
    let coverBlob = null;

    // Extract embedded images only if present in word/media/
    for (const [name, entry] of byName.entries()) {
      if (!name.startsWith('word/media/')) continue;
      const imgBlob = await entry.getData(new zipMod.BlobWriter(guessImageMime(name)));
      if (name === coverName) coverBlob = imgBlob;
      mediaUrls.set(name, URL.createObjectURL(imgBlob));
    }
    if (!coverBlob && coverName && byName.has(coverName)) {
      coverBlob = await byName.get(coverName).getData(new zipMod.BlobWriter(guessImageMime(coverName)));
    }

    const parsed = buildDocxChapters({
      documentXml,
      relsXml,
      stylesXml: parseXml(stylesStr),
      footnotesXml: parseXml(fnStr),
      coreXml: parseXml(coreStr),
      mediaUrls,
      fallbackTitle
    });

    return {
      ...parsed,
      coverBlob,
      destroy: () => {
        for (const url of mediaUrls.values()) URL.revokeObjectURL(url);
        mediaUrls.clear();
      }
    };
  } finally {
    await reader.close().catch(() => {});
  }
}

/** Lightweight cover-only extractor for `.docx` (avoids creating Blob URLs for every embedded image). */
export async function extractDocxCoverBlob(blob) {
  if (!blob || !blob.size) return null;
  const zipMod = await import('../vendor/foliate-js/vendor/zip.js');
  const reader = new zipMod.ZipReader(new zipMod.BlobReader(blob), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    const byName = new Map(entries.filter((e) => !e.directory).map((e) => [e.filename, e]));
    const entrySizes = new Map(entries.filter((e) => !e.directory).map((e) => [e.filename, Number(e.uncompressedSize) || 0]));
    const readText = async (name) => {
      const e = byName.get(name);
      if (!e) return '';
      return e.getData(new zipMod.TextWriter());
    };
    const parser = new DOMParser();
    const parseXml = (txt) => (txt ? parser.parseFromString(txt, 'application/xml') : null);
    const [docStr, relsStr] = await Promise.all([
      readText('word/document.xml'),
      readText('word/_rels/document.xml.rels')
    ]);
    const relsMap = parseRelsXml(parseXml(relsStr));
    const coverName = pickDocxCoverEntryName({
      entryNames: Array.from(byName.keys()),
      entrySizes,
      documentXml: parseXml(docStr),
      relsMap
    });
    if (!coverName || !byName.has(coverName)) return null;
    return await byName.get(coverName).getData(new zipMod.BlobWriter(guessImageMime(coverName)));
  } catch (_) {
    return null;
  } finally {
    await reader.close().catch(() => {});
  }
}
