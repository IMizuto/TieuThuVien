import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeFinderQuery,
  detectScriptLang,
  foldDiacritics,
  stripWikiTitleSuffix,
  isRelevantWikiTitleMatch,
  findLocalTitleMatch,
  parseWikipediaLanglinksJson,
  parseWikidataEntitiesJson,
  lookupOriginalTitlesFree,
  resolveOriginalTitleForSearch,
  parseSuggestedTitlesJson,
  buildDownloadSearchQuery,
  buildExternalSearchLinks,
  classifyCandidateUrl,
  unwrapDuckDuckGoUrl,
  parseDuckDuckGoHtml,
  extractDownloadLinksFromHtml,
  suggestOriginalTitles,
  searchDownloadSources,
  inspectDirectSourceUrl,
  detectDownloadedFileKind,
  extractNovelEntriesFromZip,
  downloadAndPrepareNovel,
  saveNovelBundleToLibrary,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES
} from '../js/novel-finder.js';

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.data instanceof Uint8Array ? e.data : enc.encode(e.data);
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    locals.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + data.length;
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

test('normalizeFinderQuery strips control chars and caps length', () => {
  assert.equal(normalizeFinderQuery('  诡秘之主\n\t 第一卷  '), '诡秘之主 第一卷');
  assert.equal(normalizeFinderQuery('a'.repeat(200)).length, 140);
});

test('detectScriptLang identifies ja, ko, zh, vi, and en', () => {
  assert.equal(detectScriptLang('転生したらスライムだった件'), 'ja');
  assert.equal(detectScriptLang('전지적 독자 시점'), 'ko');
  assert.equal(detectScriptLang('诡秘之主'), 'zh');
  assert.equal(detectScriptLang('Quỷ Bí Chi Chủ'), 'vi');
  assert.equal(detectScriptLang('Dune'), 'en');
});

test('parseSuggestedTitlesJson strips code fences, deduplicates, and validates lang', () => {
  const raw = '```json\n{"items":[{"title":"诡秘之主","lang":"zh","author":"爱潜水的乌贼","viTitle":"Quỷ Bí Chi Chủ","note":"Lord of the Mysteries"},{"title":"诡秘之主","lang":"zh"},{"title":"Lord of the Mysteries","lang":"xx","author":"Cuttlefish"}]}\n```';
  const items = parseSuggestedTitlesJson(raw);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, '诡秘之主');
  assert.equal(items[0].lang, 'zh');
  assert.equal(items[1].title, 'Lord of the Mysteries');
  assert.equal(items[1].lang, 'en');
});

test('buildDownloadSearchQuery and buildExternalSearchLinks generate HTTPS links with Baidu for zh', () => {
  assert.equal(buildDownloadSearchQuery('诡秘之主', { lang: 'auto', format: 'txt' }), '"诡秘之主" txt 下载');
  assert.equal(buildDownloadSearchQuery('Re:ゼロ', { lang: 'ja', format: 'txt' }), '"Re:ゼロ" txt OR epub');
  assert.equal(buildDownloadSearchQuery('Dune', { lang: 'en', format: 'epub' }), '"Dune" epub download');

  const zhLinks = buildExternalSearchLinks('诡秘之主', { lang: 'auto', format: 'txt' });
  assert.ok(zhLinks.every((l) => l.url.startsWith('https://')));
  assert.ok(zhLinks.some((l) => l.id === 'baidu'));

  const enLinks = buildExternalSearchLinks('Dune', { lang: 'en', format: 'txt' });
  assert.ok(!enLinks.some((l) => l.id === 'baidu'));
});

test('classifyCandidateUrl rejects non-HTTPS and classifies direct files', () => {
  assert.equal(classifyCandidateUrl('http://example.com/a.txt'), null);
  assert.equal(classifyCandidateUrl('javascript:alert(1)'), null);

  const txt = classifyCandidateUrl('https://example.org/books/%E8%AF%A1%E7%A7%98.txt?dl=1');
  assert.equal(txt.kind, 'direct-txt');
  assert.equal(txt.isDirectFile, true);
  assert.equal(txt.fileName, '诡秘.txt');

  const zip = classifyCandidateUrl('https://example.org/novel.zip');
  assert.equal(zip.kind, 'direct-zip');

  const epub = classifyCandidateUrl('https://example.org/novel.epub');
  assert.equal(epub.kind, 'direct-epub');
});

test('unwrapDuckDuckGoUrl extracts uddg target and ignores ads and http targets', () => {
  assert.equal(
    unwrapDuckDuckGoUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fnovel.txt&rut=abc'),
    'https://example.org/novel.txt'
  );
  assert.equal(unwrapDuckDuckGoUrl('https://duckduckgo.com/y.js?ad=1'), '');
  assert.equal(unwrapDuckDuckGoUrl('/l/?uddg=http%3A%2F%2Finsecure.example%2Fa.txt'), '');
});

test('parseDuckDuckGoHtml parses results, ranks direct files first, and detects bot challenges', () => {
  const challenge = parseDuckDuckGoHtml('<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>');
  assert.equal(challenge.blocked, true);
  assert.equal(challenge.blockedKind, 'captcha');
  assert.equal(challenge.results.length, 0);

  const html = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fblog.example.org%2Freview">Review page</a>
      <a class="result__snippet">A review snippet &amp; info.</a>
    </div>
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Farchive.org%2Fdownload%2Fbook%2Fstory.txt">Full TXT</a>
      <a class="result__snippet">Direct text archive.</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(html);
  assert.equal(parsed.blocked, false);
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.results[0].url, 'https://archive.org/download/book/story.txt');
  assert.equal(parsed.results[0].isDirectFile, true);
  assert.equal(parsed.results[1].snippet, 'A review snippet & info.');
});

test('extractDownloadLinksFromHtml extracts unique relative and absolute direct links', () => {
  const html = `
    <a href="/files/ch1.txt">Download TXT</a>
    <a href="https://mirror.example.org/book.zip">Mirror ZIP</a>
    <a href="/files/ch1.txt">Duplicate TXT</a>
    <a href="javascript:void(0)">Ignore JS</a>
    <a href="http://plain.example.org/bad.txt">Ignore HTTP</a>
  `;
  const links = extractDownloadLinksFromHtml(html, 'https://source.example.org/book/index.html');
  assert.equal(links.length, 2);
  assert.equal(links[0].url, 'https://source.example.org/files/ch1.txt');
  assert.equal(links[1].url, 'https://mirror.example.org/book.zip');
});

test('suggestOriginalTitles, searchDownloadSources, and inspectDirectSourceUrl work with mocked IO', async () => {
  const aiRes = await suggestOriginalTitles('Quỷ Bí Chi Chủ', {
    suggestAiImpl: async () => ({
      text: '{"items":[{"title":"诡秘之主","lang":"zh","viTitle":"Quỷ Bí Chi Chủ"}]}',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite'
    })
  });
  assert.equal(aiRes.items.length, 1);
  assert.equal(aiRes.items[0].title, '诡秘之主');

  const blockedSearch = await searchDownloadSources('诡秘之主', {
    fetchSourceImpl: async () => ({ blocked: true, blockedKind: 'captcha', blockedMessage: 'Blocked' })
  });
  assert.equal(blockedSearch.blocked, true);
  assert.ok(blockedSearch.externalLinks.length >= 3);

  const direct = await inspectDirectSourceUrl('https://example.org/book.zip', {
    fetchSourceImpl: async () => { throw new Error('Should not fetch direct file URL'); }
  });
  assert.equal(direct.isDirectFile, true);
  assert.equal(direct.kind, 'direct-zip');

  const page = await inspectDirectSourceUrl('https://example.org/book', {
    fetchSourceImpl: async () => ({
      blocked: false,
      finalUrl: 'https://example.org/book/',
      body: '<a href="full.epub">EPUB</a>'
    })
  });
  assert.equal(page.isDirectFile, false);
  assert.equal(page.links.length, 1);
  assert.equal(page.links[0].url, 'https://example.org/book/full.epub');
});

const GB18030_SAMPLE = new Uint8Array([
  181, 218, 210, 187, 213, 194, 32, 179, 245, 211, 246, 10, 10,
  208, 161, 191, 203, 192, 179, 182, 247, 212, 218, 202, 233, 215, 192, 199, 176, 208, 209, 192, 180, 161, 163, 10, 10,
  181, 218, 182, 254, 213, 194, 32, 208, 194, 181, 196, 191, 170, 202, 188, 10, 10,
  210, 185, 201, 171, 189, 165, 201, 238, 161, 163
]);

test('detectDownloadedFileKind recognizes epub, zip, html, md, and txt', () => {
  const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  assert.equal(detectDownloadedFileKind(zipMagic, 'novel.epub', 'application/octet-stream'), 'epub');
  assert.equal(detectDownloadedFileKind(zipMagic, 'archive.bin', 'application/epub+zip'), 'epub');
  assert.equal(detectDownloadedFileKind(zipMagic, 'pack.zip', 'application/zip'), 'zip');
  assert.equal(detectDownloadedFileKind(new TextEncoder().encode('<!DOCTYPE html><html>'), 'book.txt', 'text/plain'), 'html');
  assert.equal(detectDownloadedFileKind(new TextEncoder().encode('# Chapter 1'), 'notes.md', 'text/plain'), 'md');
  assert.equal(detectDownloadedFileKind(GB18030_SAMPLE, 'raw.txt', 'text/plain'), 'txt');
});

test('extractNovelEntriesFromZip extracts TXT/MD, skips __MACOSX, detects EPUB and blocks zip bombs', async () => {
  const zipBytes = buildZipStore([
    { name: '__MACOSX/._novel.txt', data: new TextEncoder().encode('junk') },
    { name: 'novel/01.txt', data: GB18030_SAMPLE },
    { name: 'novel/02.md', data: new TextEncoder().encode('# 第三章\n\nEnding.') }
  ]);
  const extracted = await extractNovelEntriesFromZip(zipBytes);
  assert.equal(extracted.kind, 'txt-files');
  assert.equal(extracted.files.length, 2);
  assert.equal(extracted.files[0].name, '01.txt');
  assert.equal(extracted.files[1].name, '02.md');

  const epubLike = buildZipStore([
    { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
    { name: 'META-INF/container.xml', data: new TextEncoder().encode('<container/>') }
  ]);
  const epubRes = await extractNovelEntriesFromZip(epubLike);
  assert.equal(epubRes.kind, 'epub');

  const bombLoader = async () => ({
    ZipReader: class {
      async getEntries() {
        return [{ filename: 'huge.txt', directory: false, uncompressedSize: MAX_ZIP_UNCOMPRESSED_BYTES + 10 }];
      }
      async close() {}
    },
    BlobReader: class {},
    BlobWriter: class {}
  });
  await assert.rejects(() => extractNovelEntriesFromZip(zipBytes, { zipModuleLoader: bombLoader }), /40 MB|zip bomb/i);

  const manyLoader = async () => ({
    ZipReader: class {
      async getEntries() {
        return Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
          filename: `c${i}.txt`,
          directory: false,
          uncompressedSize: 100
        }));
      }
      async close() {}
    },
    BlobReader: class {},
    BlobWriter: class {}
  });
  await assert.rejects(() => extractNovelEntriesFromZip(zipBytes, { zipModuleLoader: manyLoader }), /quá nhiều tệp/i);
});

test('downloadAndPrepareNovel decodes GB18030 zip and saveNovelBundleToLibrary builds valid EPUB 3', async () => {
  const zipBytes = buildZipStore([{ name: 'story.txt', data: GB18030_SAMPLE }]);
  const bundle = await downloadAndPrepareNovel('https://example.org/story.zip', {
    preferredTitle: 'Quỷ Bí Test',
    fetchFileImpl: async () => ({
      ok: true,
      blocked: false,
      isHtmlPage: false,
      url: 'https://example.org/story.zip',
      fileName: 'story.zip',
      contentType: 'application/zip',
      bytes: zipBytes
    })
  });
  assert.equal(bundle.ok, true);
  assert.equal(bundle.mode, 'txt-files');
  assert.equal(bundle.chapters.length, 2);
  assert.ok(bundle.chapters[0].title.includes('第一章'));
  assert.equal(bundle.lang, 'zh');

  let savedMeta = null;
  let savedBlob = null;
  const saved = await saveNovelBundleToLibrary(bundle, {
    deps: {
      uid: () => 'book_test_1',
      computeBookFingerprint: async () => 'fp_test',
      saveBook: async (meta, blob) => {
        savedMeta = meta;
        savedBlob = blob;
      }
    }
  });
  assert.equal(saved.meta.id, 'book_test_1');
  assert.equal(savedMeta.format, 'epub');
  const epubBytes = new Uint8Array(await savedBlob.arrayBuffer());
  assert.equal(epubBytes[0], 0x50);
  assert.equal(epubBytes[1], 0x4b);
  assert.equal(epubBytes[2], 0x03);
  assert.equal(epubBytes[3], 0x04);
});

test('findLocalTitleMatch matches diacritic-folded Vietnamese and respects langHint', () => {
  assert.equal(foldDiacritics('Đấu Phá Thương Khung'), 'dau pha thuong khung');
  const hit1 = findLocalTitleMatch('dau pha thuong khung', { langHint: 'zh' });
  assert.equal(hit1.title, '斗破苍穹');
  assert.equal(hit1.lang, 'zh');

  const hit2 = findLocalTitleMatch('Quỷ Bí Chi Chủ', { langHint: 'auto' });
  assert.equal(hit2.title, '诡秘之主');

  assert.equal(findLocalTitleMatch('Đấu Phá Thương Khung', { langHint: 'ja' }), null);
});

test('Wikipedia langlinks and Wikidata parsers extract Simplified Chinese and strip suffixes', async () => {
  assert.equal(stripWikiTitleSuffix('Đấu phá thương khung (tiểu thuyết)'), 'Đấu phá thương khung');
  assert.equal(stripWikiTitleSuffix('斗破苍穹 (小说)'), '斗破苍穹');
  assert.equal(stripWikiTitleSuffix('盜墓筆記 (電視劇)'), '盜墓筆記');

  const wp = parseWikipediaLanglinksJson({
    query: {
      pages: {
        1: {
          index: 1,
          title: 'Toàn chức cao thủ (tiểu thuyết)',
          pageprops: { wikibase_item: 'Q12345' },
          langlinks: [
            { lang: 'en', '*': 'The King\'s Avatar (novel)' },
            { lang: 'zh', '*': '全职高手 (小说)' }
          ]
        }
      }
    }
  }, { langHint: 'zh', query: 'Toàn Chức Cao Thủ' });
  assert.equal(wp.length, 1);
  assert.equal(wp[0].title, '全职高手');
  assert.equal(wp[0].lang, 'zh');

  const wd = parseWikidataEntitiesJson({
    entities: {
      Q12345: {
        labels: {
          vi: { value: 'Toàn chức cao thủ' },
          'zh-hans': { value: '全职高手' },
          'zh-hant': { value: '全職高手' }
        }
      }
    }
  }, { langHint: 'zh' });
  assert.equal(wd.length, 1);
  assert.equal(wd[0].title, '全职高手');

  const freeDedup = await lookupOriginalTitlesFree('Đạo Mộ Bút Ký', {
    langHint: 'zh',
    fetchSourceImpl: async ({ url }) => {
      if (url.includes('vi.wikipedia.org')) {
        return {
          blocked: false,
          body: JSON.stringify({
            query: {
              pages: {
                1: {
                  index: 1,
                  title: 'Đạo mộ bút ký',
                  pageprops: { wikibase_item: 'Q70001' },
                  langlinks: [{ lang: 'zh', '*': '盜墓筆記 (電視劇)' }]
                }
              }
            }
          })
        };
      }
      if (url.includes('wbgetentities')) {
        return {
          blocked: false,
          body: JSON.stringify({
            entities: {
              Q70001: {
                labels: {
                  vi: { value: 'Đạo mộ bút ký' },
                  'zh-hans': { value: '盗墓笔记' },
                  'zh-hant': { value: '盜墓筆記' }
                }
              }
            }
          })
        };
      }
      return { blocked: false, body: '{}' };
    }
  });
  assert.equal(freeDedup.items.length, 1);
  assert.equal(freeDedup.items[0].title, '盗墓笔记');

  assert.equal(isRelevantWikiTitleMatch('Toàn Chức Pháp Sư', 'Pháp'), false);
  assert.equal(isRelevantWikiTitleMatch('Toàn Chức Pháp Sư', 'Việt Nam'), false);
  assert.equal(isRelevantWikiTitleMatch('Đạo Mộ Bút Ký', 'Chung cực bút ký'), false);
  assert.equal(isRelevantWikiTitleMatch('Đạo Mộ Bút Ký', 'Đạo mộ bút ký'), true);

  const filteredOut = parseWikipediaLanglinksJson({
    query: {
      pages: {
        1: { index: 1, title: 'Pháp', langlinks: [{ lang: 'zh', '*': '法国' }] },
        2: { index: 2, title: 'Việt Nam', langlinks: [{ lang: 'zh', '*': '越南' }] },
        3: { index: 3, title: 'Hồ Chí Minh', langlinks: [{ lang: 'zh', '*': '胡志明' }] }
      }
    }
  }, { langHint: 'zh', query: 'Pháp Sư Không Tồn Tại' });
  assert.equal(filteredOut.length, 0);
});

test('resolveOriginalTitleForSearch follows local -> wiki -> ai -> fallback without calling AI when no key', async () => {
  let aiCalls = 0;
  const rLocal = await resolveOriginalTitleForSearch('Đấu Phá Thương Khung', {
    langHint: 'zh',
    hasAiKey: true,
    suggestAiImpl: async () => { aiCalls++; return { text: '[]' }; }
  });
  assert.equal(rLocal.converted, true);
  assert.equal(rLocal.source, 'local');
  assert.equal(rLocal.resolvedTitle, '斗破苍穹');
  assert.equal(aiCalls, 0);

  const rWiki = await resolveOriginalTitleForSearch('Truyện Lạ Test', {
    langHint: 'zh',
    hasAiKey: false,
    fetchSourceImpl: async ({ url }) => {
      if (url.includes('vi.wikipedia.org')) {
        return {
          blocked: false,
          body: JSON.stringify({
            query: {
              pages: {
                10: {
                  index: 1,
                  title: 'Truyện Lạ Test',
                  langlinks: [{ lang: 'zh', '*': '测试小说 (小说)' }]
                }
              }
            }
          })
        };
      }
      return { blocked: false, body: '{}' };
    }
  });
  assert.equal(rWiki.converted, true);
  assert.equal(rWiki.source, 'wiki');
  assert.equal(rWiki.resolvedTitle, '测试小说');

  const rNoKey = await resolveOriginalTitleForSearch('Khong Co O Dau', {
    langHint: 'zh',
    hasAiKey: false,
    fetchSourceImpl: async () => ({ blocked: false, body: '{}' }),
    suggestAiImpl: async () => { aiCalls++; return { text: '[]' }; }
  });
  assert.equal(rNoKey.converted, false);
  assert.equal(rNoKey.source, 'fallback');
  assert.equal(aiCalls, 0);

  const rAi = await resolveOriginalTitleForSearch('Khong Co O Dau', {
    langHint: 'zh',
    hasAiKey: true,
    fetchSourceImpl: async () => ({ blocked: false, body: '{}' }),
    suggestAiImpl: async () => {
      aiCalls++;
      return { text: JSON.stringify({ items: [{ title: '未知之书', lang: 'zh' }] }) };
    }
  });
  assert.equal(rAi.converted, true);
  assert.equal(rAi.source, 'ai');
  assert.equal(rAi.resolvedTitle, '未知之书');
  assert.equal(aiCalls, 1);
});

test('buildDownloadSearchQuery avoids OR for zh all and parseDuckDuckGoHtml prioritizes zh results', () => {
  assert.equal(buildDownloadSearchQuery('诡秘之主', { lang: 'zh', format: 'all' }), '"诡秘之主" 全本 txt 下载');
  const html = `
    <div class="result">
      <a class="result__a" href="https://vn.example.com/truyen">Đọc truyện Quỷ Bí</a>
      <a class="result__snippet">Bản tiếng Việt đầy đủ</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://zh.example.com/book">诡秘之主 全本小说</a>
      <a class="result__snippet">无错精校版下载</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(html, 10, { targetLang: 'zh' });
  assert.equal(parsed.results[0].host, 'zh.example.com');
  assert.equal(parsed.results[1].host, 'vn.example.com');
});

test('extractNovelEntriesFromZip aborts zip bomb via onprogress even when header lies', async () => {
  const zipBytes = buildZipStore([{ name: 'a.txt', data: GB18030_SAMPLE }]);
  let aborted = false;
  const lyingBombLoader = async () => ({
    ZipReader: class {
      async getEntries() {
        return [{
          filename: 'lie.txt',
          directory: false,
          uncompressedSize: 100,
          async getData(_writer, opts) {
            opts?.onprogress?.(MAX_ZIP_UNCOMPRESSED_BYTES + 1024);
            if (opts?.signal?.aborted) {
              aborted = true;
              throw new DOMException('Aborted', 'AbortError');
            }
            return new Blob([new Uint8Array(10)]);
          }
        }];
      }
      async close() {}
    },
    BlobReader: class {},
    BlobWriter: class {}
  });
  await assert.rejects(() => extractNovelEntriesFromZip(zipBytes, { zipModuleLoader: lyingBombLoader }), /40 MB|zip bomb/i);
  assert.equal(aborted, true);
});

test('fetchExternalSourceFile reads staged fileUrl on Android, falls back to base64, and honors AbortSignal', async () => {
  const { fetchExternalSourceFile } = await import('../js/android-bridge.js');
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const listeners = new Map();
  const fakeWin = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    TtvAndroid: {
      isAndroidApp: () => true,
      sourceFetchFile: () => {}
    }
  };
  globalThis.window = fakeWin;
  try {
    // 1. fileUrl path (no base64 through evaluateJavascript)
    const sampleBytes = new TextEncoder().encode('hello staged');
    fakeWin.TtvAndroid.sourceFetchFile = (reqId) => {
      queueMicrotask(() => fakeWin.dispatchEvent({
        type: 'ttv-native-source-file-result',
        detail: {
          requestId: reqId,
          ok: true,
          fileUrl: 'https://appassets.androidplatform.net/_ttv_dl/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          finalUrl: 'https://example.org/book.txt',
          fileName: 'book.txt',
          contentType: 'text/plain'
        }
      }));
    };
    globalThis.fetch = async (url) => {
      assert.ok(String(url).includes('/_ttv_dl/'));
      return new Response(sampleBytes, { status: 200 });
    };
    const r1 = await fetchExternalSourceFile({ url: 'https://example.org/book.txt' });
    assert.deepEqual(Array.from(r1.bytes), Array.from(sampleBytes));

    // 2. Legacy base64 fallback
    fakeWin.TtvAndroid.sourceFetchFile = (reqId) => {
      queueMicrotask(() => fakeWin.dispatchEvent({
        type: 'ttv-native-source-file-result',
        detail: {
          requestId: reqId,
          ok: true,
          base64: Buffer.from('legacy').toString('base64'),
          finalUrl: 'https://example.org/legacy.txt',
          fileName: 'legacy.txt',
          contentType: 'text/plain'
        }
      }));
    };
    const r2 = await fetchExternalSourceFile({ url: 'https://example.org/legacy.txt' });
    assert.equal(new TextDecoder().decode(r2.bytes), 'legacy');

    // 3. AbortSignal cancels cleanly
    fakeWin.TtvAndroid.sourceFetchFile = () => {};
    const ctrl = new AbortController();
    const p = fetchExternalSourceFile({ url: 'https://example.org/slow.txt', signal: ctrl.signal });
    ctrl.abort();
    await assert.rejects(() => p, (err) => err?.name === 'AbortError');
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});
