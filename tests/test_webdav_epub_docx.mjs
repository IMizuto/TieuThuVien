/* Node tests for Phase 14D.2: WebDAV E2EE, EPUB 3 ZIP writer, DOCX sanitizer,
 * backup prefs validation/recency, and collision-free TTS chunk keys.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';

// Provide minimal in-memory localStorage for modules that touch it
const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => { memStorage.set(String(k), String(v)); },
  removeItem: (k) => { memStorage.delete(String(k)); },
  clear: () => { memStorage.clear(); }
};

import {
  isEncryptedEnvelope,
  encryptSyncPayload,
  decryptSyncPayload,
  packSyncPayload,
  unpackSyncPayload
} from '../js/webdav.js';
import {
  buildZipArchive,
  buildBilingualEpub,
  escapeXml,
  extractBlocksFromDocument,
  buildTranslationIndex,
  buildChapterTitleIndex,
  normalizeTocHref,
  flattenTocItems,
  resolveTranslatedTocLabel,
  resolveExportChapterTitle
} from '../js/epub-export.js';
import { extractCleanSourceText } from '../js/bilingual.js';
import { hashText } from '../js/translate.js';
import { buildDocxChapters, escapeHtml } from '../js/docx.js';
import { makeTtsChunkKey } from '../js/tts.js';
import { restoreFromBackupObject, applyBackupPrefs } from '../js/backup.js';

function el(tag, attrs = {}, children = [], text = null) {
  const node = {
    nodeType: 1,
    tagName: tag,
    localName: tag.includes(':') ? tag.split(':').pop() : tag,
    nodeName: tag,
    attributes: Object.entries(attrs).map(([name, value]) => ({
      name,
      localName: name.includes(':') ? name.split(':').pop() : name,
      value
    })),
    childNodes: children
  };
  Object.defineProperty(node, 'textContent', {
    get() {
      if (text !== null) return text;
      return children.map((c) => c.textContent || '').join('');
    }
  });
  return node;
}

test('WebDAV E2EE encrypt/decrypt round-trip and wrong passphrase rejection', async () => {
  const sample = { books: [{ id: 'b1', title: 'Truyện thử nghiệm' }], count: 1 };
  const raw = await encryptSyncPayload(sample, 'secret-1234');
  assert.equal(isEncryptedEnvelope(raw), true);
  assert.equal(isEncryptedEnvelope(JSON.stringify(sample)), false);

  const decrypted = await decryptSyncPayload(raw, 'secret-1234');
  assert.deepEqual(decrypted, sample);

  await assert.rejects(() => decryptSyncPayload(raw, 'wrong-pass'), /Sai mật khẩu/);
  await assert.rejects(() => decryptSyncPayload(raw, ''), /đang được mã hóa E2EE/);
  await assert.rejects(() => encryptSyncPayload(sample, '12'), /tối thiểu 4 ký tự/);
});

test('EPUB 3 ZIP builder writes valid uncompressed mimetype first and escapes XML', async () => {
  const zip = await buildZipArchive([
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'OEBPS/ch1.xhtml', data: `<p>${escapeXml('A & B <script>alert(1)</script>')}</p>` }
  ]);
  assert.equal(zip[0], 0x50); // P
  assert.equal(zip[1], 0x4b); // K
  assert.equal(zip[2], 0x03);
  assert.equal(zip[3], 0x04);
  // Compression method at offset 8 must be 0 (STORE)
  assert.equal(zip[8], 0);
  assert.equal(zip[9], 0);
  const decoder = new TextDecoder();
  const headerName = decoder.decode(zip.subarray(30, 38));
  assert.equal(headerName, 'mimetype');
  const mimeContent = decoder.decode(zip.subarray(38, 58));
  assert.equal(mimeContent, 'application/epub+zip');

  const idx = buildTranslationIndex([
    { srcHash: 'h1', dst: 'Cũ', targetLang: 'vi', createdAt: 10 },
    { srcHash: 'h1', dst: 'Mới', targetLang: 'vi', createdAt: 20 }
  ], { preferredTargetLang: 'vi' });
  assert.equal(idx.get('h1')?.dst, 'Mới');
});

test('DOCX converter escapes scripts and blocks javascript: links', () => {
  const relsXml = {
    documentElement: el('Relationships', {}, [
      el('Relationship', { Id: 'r1', Target: 'javascript:alert(1)', Type: 'hyperlink', TargetMode: 'External' }),
      el('Relationship', { Id: 'r2', Target: 'https://example.com', Type: 'hyperlink', TargetMode: 'External' })
    ])
  };
  const docXml = {
    documentElement: el('w:document', {}, [
      el('w:body', {}, [
        el('w:p', {}, [
          el('w:r', {}, [el('w:t', {}, [], '<script>evil()</script>')]),
          el('w:hyperlink', { 'r:id': 'r1' }, [el('w:r', {}, [el('w:t', {}, [], 'bad')])]),
          el('w:hyperlink', { 'r:id': 'r2' }, [el('w:r', {}, [el('w:t', {}, [], 'good')])])
        ])
      ])
    ])
  };
  const result = buildDocxChapters({ documentXml: docXml, relsXml, fallbackTitle: 'Doc' });
  const html = result.chapters[0].html;
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes(escapeHtml('<script>evil()</script>')), true);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('https://example.com'), true);
});

test('makeTtsChunkKey differentiates identical prefixes of equal length', () => {
  const prefix = 'Anh ấy nói với cô ấy rằng ngày mai chúng ta sẽ cùng nhau đi xem ';
  const a = `${prefix}biển.`;
  const b = `${prefix}sông.`;
  assert.equal(a.length, b.length);
  const k1 = makeTtsChunkKey(a, 'vi-VN-HoaiMyNeural', '+0%', '+0Hz');
  const k2 = makeTtsChunkKey(b, 'vi-VN-HoaiMyNeural', '+0%', '+0Hz');
  assert.notEqual(k1, k2);
});

function readZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map();
  let off = 0;
  while (off + 30 <= bytes.length && view.getUint32(off, true) === 0x04034b50) {
    const method = view.getUint16(off + 8, true);
    const compSize = view.getUint32(off + 18, true);
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name = decoder.decode(bytes.subarray(off + 30, off + 30 + nameLen));
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    const plain = method === 8 ? new Uint8Array(inflateRawSync(raw)) : raw;
    entries.set(name, decoder.decode(plain));
    off = dataStart + compSize;
  }
  return entries;
}

test('normalizeTocHref and flattenTocItems handle nested subitems and URL encoding', () => {
  assert.equal(normalizeTocHref('./OEBPS/Ch%201.xhtml#sec1'), 'OEBPS/Ch 1.xhtml#sec1');
  assert.equal(normalizeTocHref('OEBPS\\sub\\part.xhtml'), 'OEBPS/sub/part.xhtml');
  const flat = flattenTocItems([
    {
      label: 'Volume 1',
      href: 'v1.xhtml',
      subitems: [
        { label: 'Chapter 1', href: 'c1.xhtml' },
        { label: 'Chapter 2', href: 'c2.xhtml', subitems: [{ label: 'Scene A', href: 'c2.xhtml#a' }] }
      ]
    }
  ]);
  assert.deepEqual(
    flat.map((x) => [x.depth, x.label]),
    [[0, 'Volume 1'], [1, 'Chapter 1'], [1, 'Chapter 2'], [2, 'Scene A']]
  );
});

test('buildBilingualEpub translates TOC titles in nav.xhtml/toc.ncx and aligns links with spine', async () => {
  const ch1Title = 'Chapter 1: Morning';
  const ch2Title = 'Chapter 2: Departure';
  const trIndex = buildTranslationIndex([
    { srcHash: hashText(ch1Title), dst: 'Chương 1: Buổi sáng', targetLang: 'vi', createdAt: 10 },
    { srcHash: hashText('Hello world.'), dst: 'Xin chào thế giới.', targetLang: 'vi', createdAt: 10 }
  ], { preferredTargetLang: 'vi' });
  const translatedTitles = new Map([[ch2Title, 'Chương 2: Lên đường']]);

  assert.equal(
    resolveExportChapterTitle(ch1Title, { translationIndex: trIndex, layout: 'translated-only' }),
    'Chương 1: Buổi sáng'
  );
  assert.equal(
    resolveExportChapterTitle(ch1Title, { translationIndex: trIndex, layout: 'interleave' }),
    'Chương 1: Buổi sáng — Chapter 1: Morning'
  );

  const chapters = [
    { title: ch1Title, blocks: [{ tag: 'p', text: 'Hello world.' }] },
    { title: ch2Title, blocks: [{ tag: 'p', text: 'Time to go.' }] }
  ];

  // translated-only layout
  const onlyRes = await buildBilingualEpub({
    title: 'Test Novel',
    layout: 'translated-only',
    chapters,
    translationIndex: trIndex,
    translatedTitles
  });
  assert.equal(onlyRes.stats.translatedTitlesCount, 2);
  const onlyZip = readZipEntries(onlyRes.bytes);
  const onlyNav = onlyZip.get('OEBPS/nav.xhtml') || '';
  const onlyNcx = onlyZip.get('OEBPS/toc.ncx') || '';
  const onlyOpf = onlyZip.get('OEBPS/content.opf') || '';
  assert.ok(onlyNav.includes('<a href="ch001.xhtml">Chương 1: Buổi sáng</a>'));
  assert.ok(onlyNav.includes('<a href="ch002.xhtml">Chương 2: Lên đường</a>'));
  assert.ok(onlyNcx.includes('<text>Chương 1: Buổi sáng</text>'));
  assert.ok(onlyNcx.includes('<content src="ch002.xhtml"/>'));
  assert.ok(onlyOpf.includes('<item id="ch001" href="ch001.xhtml"'));
  assert.ok(onlyOpf.includes('<itemref idref="ch001"/>'));
  assert.ok(onlyOpf.includes('<itemref idref="ch002"/>'));

  // interleave layout
  const biRes = await buildBilingualEpub({
    title: 'Test Novel',
    layout: 'interleave',
    chapters,
    translationIndex: trIndex,
    translatedTitles
  });
  const biZip = readZipEntries(biRes.bytes);
  const biNav = biZip.get('OEBPS/nav.xhtml') || '';
  assert.ok(biNav.includes('Chương 1: Buổi sáng — Chapter 1: Morning'));
  assert.ok(biNav.includes('Chương 2: Lên đường — Chapter 2: Departure'));
});

test('buildChapterTitleIndex & resolveTranslatedTocLabel reuse only already-translated book titles', async () => {
  const longProse = 'Đây là một đoạn văn mở đầu rất dài nhằm kiểm tra việc không lấy nhầm thân chương làm tiêu đề mục lục. '.repeat(3);
  const records = [
    { key: 'b1::sec:0::0', srcHash: hashText('Chapter 1: Dawn'), dst: 'Chương 1: Bình minh', targetLang: 'vi', createdAt: 10 },
    { key: 'b1::txt:1::0', srcHash: hashText('Chapter 2'), dst: longProse, targetLang: 'vi', createdAt: 10 },
    { key: 'b1::txt:2::0', srcHash: hashText('First line'), dst: 'Chương 3: Khởi hành', targetLang: 'vi', createdAt: 10 }
  ];
  const { translationIndex, chapterFirstDstMap } = buildChapterTitleIndex(records, { preferredTargetLang: 'vi' });
  assert.equal(chapterFirstDstMap.get('sec:0'), 'Chương 1: Bình minh');
  assert.equal(chapterFirstDstMap.has('txt:1'), false);
  assert.equal(chapterFirstDstMap.get('txt:2'), 'Chương 3: Khởi hành');

  // Resolves from chapterFirstDstMap even when raw TOC label differs from heading text
  assert.equal(
    resolveTranslatedTocLabel('Part 1', { translationIndex, chapterFirstDstMap, chapterId: 'sec:0' }),
    'Chương 1: Bình minh'
  );
  // Resolves from translated first block <p> when short & title-like
  assert.equal(
    resolveTranslatedTocLabel('Chapter 3 raw', {
      blocks: [{ tag: 'p', text: 'First line' }],
      translationIndex
    }),
    'Chương 3: Khởi hành'
  );
  // Keeps original label when chapter has not been translated
  assert.equal(
    resolveTranslatedTocLabel('Chapter 9: Untranslated', { translationIndex, chapterFirstDstMap, chapterId: 'sec:9' }),
    'Chapter 9: Untranslated'
  );
  // buildBilingualEpub picks chapterFirstDstMap automatically without separate AI translatedTitles Map
  const epub = await buildBilingualEpub({
    title: 'Local Titles Only',
    layout: 'translated-only',
    chapters: [{ chapterId: 'sec:0', title: 'Part 1', blocks: [{ tag: 'p', text: 'Chapter 1: Dawn' }] }],
    translationIndex,
    chapterFirstDstMap
  });
  const nav = readZipEntries(epub.bytes).get('OEBPS/nav.xhtml') || '';
  assert.ok(nav.includes('<a href="ch001.xhtml">Chương 1: Bình minh</a>'));
});

test('backup prefs validator rejects invalid/stale prefs without touching newer local prefs', async () => {
  globalThis.localStorage.clear();
  globalThis.localStorage.setItem('ttv.theme', 'dark');
  globalThis.localStorage.setItem('ttv.bilingualMode', 'parallel');

  // Stale remote snapshot must not overwrite newer local prefs
  const appliedStale = applyBackupPrefs(
    { 'ttv.theme': 'light', 'ttv.bilingualMode': 'off' },
    { exportedAt: '2026-12-20T00:00:00.000Z', localPrefsUpdatedAt: '2026-12-22T00:00:00.000Z' }
  );
  assert.equal(appliedStale, false);
  assert.equal(globalThis.localStorage.getItem('ttv.theme'), 'dark');
  assert.equal(globalThis.localStorage.getItem('ttv.bilingualMode'), 'parallel');

  // Newer remote snapshot applies valid keys and drops corrupt JSON / invalid enum / unsafe customBaseUrl
  const appliedNew = applyBackupPrefs(
    {
      'ttv.theme': 'bogus-theme',
      'ttv.bilingualMode': 'interleave',
      'ttv.ttsPrefs': '{not-json',
      'ttv.translatePrefs': JSON.stringify({ provider: 'custom', customBaseUrl: 'http://evil.example/v1' }),
      'ttv.ttsCustomCfg': JSON.stringify({
        geminiModel: 'gemini-3.8-flash-lite-tts',
        openaiBaseUrl: 'http://evil.example/v1',
        openaiModel: 'gpt-4o-mini-tts',
        openaiCustomVoice: 'alloy',
        apiKey: 'sk-should-be-dropped'
      })
    },
    { exportedAt: '2026-12-23T00:00:00.000Z', localPrefsUpdatedAt: '2026-12-22T00:00:00.000Z' }
  );
  assert.equal(appliedNew, true);
  assert.equal(globalThis.localStorage.getItem('ttv.theme'), 'dark'); // invalid enum ignored
  assert.equal(globalThis.localStorage.getItem('ttv.bilingualMode'), 'interleave');
  assert.equal(globalThis.localStorage.getItem('ttv.ttsPrefs'), null); // invalid JSON ignored
  const trPrefs = JSON.parse(globalThis.localStorage.getItem('ttv.translatePrefs') || '{}');
  assert.equal(trPrefs.customBaseUrl, ''); // insecure HTTP remote base URL cleared
  const ttsCustom = JSON.parse(globalThis.localStorage.getItem('ttv.ttsCustomCfg') || '{}');
  assert.equal(ttsCustom.geminiModel, 'gemini-3.8-flash-lite-tts');
  assert.equal(ttsCustom.openaiBaseUrl, '');
  assert.equal(ttsCustom.openaiModel, 'gpt-4o-mini-tts');
  assert.equal(ttsCustom.openaiCustomVoice, 'alloy');
  assert.equal('apiKey' in ttsCustom, false);

  await assert.rejects(
    () => restoreFromBackupObject({ format: 'bad-format', data: {} }),
    /Không đúng định dạng/
  );
});

test('extractBlocksFromDocument strips <rt>/<rp> and .ttv-bi-edit matching extractCleanSourceText', () => {
  const mkText = (v) => ({ nodeType: 3, nodeValue: v });
  const mkEl = (tag, children = [], classes = []) => {
    const clsSet = new Set(classes);
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      classList: { contains: (c) => clsSet.has(c) },
      closest: () => null,
      querySelector: () => null,
      childNodes: children
    };
  };
  const h5 = mkEl('h5', [mkText('Chương phụ')], []);
  const rubyP = mkEl('p', [
    mkEl('ruby', [
      mkText('漢字'),
      mkEl('rp', [mkText('(')]),
      mkEl('rt', [mkText('かんじ')]),
      mkEl('rp', [mkText(')')])
    ]),
    mkText('テスト'),
    mkEl('span', [mkText('Sửa')], ['ttv-bi-edit']),
    mkEl('span', [mkText('Bản dịch cũ')], ['ttv-bi-dst'])
  ]);
  const doc = {
    body: {
      querySelectorAll: () => [h5, rubyP]
    }
  };
  const blocks = extractBlocksFromDocument(doc);
  assert.deepEqual(blocks, [
    { tag: 'h5', text: 'Chương phụ' },
    { tag: 'p', text: '漢字テスト' }
  ]);
  assert.equal(blocks[1].text, extractCleanSourceText(rubyP));
});

test('WebDAV gzip pack/unpack and E2EE gzip round-trip with legacy compatibility', async () => {
  const bigPayload = {
    format: 'tieu-thu-vien-backup',
    version: 2,
    data: {
      translations: Array.from({ length: 120 }, (_, i) => ({
        key: `book1::sec:${i}::0`,
        dst: 'Đây là một đoạn văn bản dịch song ngữ tiếng Việt lặp lại để kiểm thử nén gzip trên WebDAV.'
      }))
    }
  };
  const rawJson = JSON.stringify(bigPayload);
  const packed = await packSyncPayload(bigPayload);
  assert.ok(packed.length < rawJson.length * 0.5, `Expected >50% compression, got ${packed.length}/${rawJson.length}`);
  assert.deepEqual(await unpackSyncPayload(packed), bigPayload);
  // Legacy uncompressed JSON remains readable
  assert.deepEqual(await unpackSyncPayload(rawJson), bigPayload);

  // E2EE gzip compression & round-trip
  const enc = await encryptSyncPayload(bigPayload, 'pass-9876');
  const envObj = JSON.parse(enc);
  assert.equal(envObj.comp, 'gzip');
  assert.ok(enc.length < rawJson.length * 0.5, `Expected E2EE+gzip <50% raw, got ${enc.length}/${rawJson.length}`);
  assert.deepEqual(await decryptSyncPayload(enc, 'pass-9876'), bigPayload);

  // Legacy uncompressed E2EE envelope (no `comp` field) still decrypts cleanly
  const subtle = globalThis.crypto.subtle;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encUtf8 = new TextEncoder();
  const baseKey = await subtle.importKey('raw', encUtf8.encode('legacy-pass'), { name: 'PBKDF2' }, false, ['deriveKey']);
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 10000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const legacyObj = { ok: true, msg: 'legacy' };
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encUtf8.encode(JSON.stringify(legacyObj)));
  const b64 = (arr) => Buffer.from(arr).toString('base64');
  const legacyEnv = JSON.stringify({
    format: 'tieu-thu-vien-e2ee',
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iter: 10000,
    alg: 'AES-256-GCM',
    salt: b64(salt),
    iv: b64(iv),
    ct: b64(new Uint8Array(ct))
  });
  assert.deepEqual(await decryptSyncPayload(legacyEnv, 'legacy-pass'), legacyObj);
});
