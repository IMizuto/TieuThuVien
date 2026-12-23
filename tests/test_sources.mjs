// Unit tests for declarative sources engine & ruby filtering (Phase 7 · Step 7.2 + Phase 15)
import assert from 'node:assert/strict';
import {
  BUILTIN_SOURCES,
  MAX_WEB_TOC,
  validateSourceDef,
  parseSourcesJson,
  exportSourcesJson,
  matchSourceByUrl,
  stripRubyFromHtml,
  detectTextLanguage,
  pickChapterNavLinks,
  resolveSafeHttpsUrl,
  buildSourceSearchUrl,
  extractSearchResultsFromHtml,
  mergeWebTocChapters,
  extractParagraphBlocksFromHtml
} from '../js/sources.js';
import { scanMultiPageToc } from '../js/web-reader.js';
import { planSmartMerge, sanitizeSourceRecordForBackup } from '../js/db.js';

// 1. Validate built-in presets (incl. Phase 15 Qidian & Wikisource presets)
assert.ok(BUILTIN_SOURCES.length >= 9, 'Expected at least 9 built-in sources');
const builtinIds = new Set(BUILTIN_SOURCES.map((s) => s.id));
assert.ok(builtinIds.has('builtin-qidian'), 'Expected builtin-qidian preset');
assert.ok(builtinIds.has('builtin-wikisource-zh'), 'Expected builtin-wikisource-zh preset');
assert.ok(builtinIds.has('builtin-wikisource-en'), 'Expected builtin-wikisource-en preset');
for (const src of BUILTIN_SOURCES) {
  const validated = validateSourceDef(src);
  assert.equal(validated.id, src.id);
}

// 2. Reject unsafe executable keys & non-HTTPS URLs
assert.throws(() => validateSourceDef({ name: 'Evil', js: 'alert(1)' }));
assert.throws(() => validateSourceDef({ name: 'Evil2', selectors: { handler: 'x' } }));
assert.throws(() => validateSourceDef({ name: 'Insecure', homeUrl: 'http://example.com/' }));
assert.equal(resolveSafeHttpsUrl('javascript:alert(1)', 'https://example.com'), '');
assert.equal(resolveSafeHttpsUrl('data:text/html,hi', 'https://example.com'), '');
assert.equal(resolveSafeHttpsUrl('/ch/2', 'https://example.com/ch/1'), 'https://example.com/ch/2');
assert.equal(resolveSafeHttpsUrl('http://example.com/ch/2', 'https://example.com/ch/1'), '');

// 2b. Phase 15: Search schema validation & URL builder
assert.throws(() => validateSourceDef({
  name: 'BadSearchProto',
  search: { urlTemplate: 'http://example.com/s?q={query}', items: '.item' }
}));
assert.throws(() => validateSourceDef({
  name: 'BadSearchJs',
  search: { urlTemplate: 'javascript:alert({query})', items: '.item' }
}));
assert.throws(() => validateSourceDef({
  name: 'BadSearchKey',
  search: { urlTemplate: 'https://example.com/s?q={query}', items: '.item', eval: 'x' }
}));
assert.throws(() => validateSourceDef({
  name: 'BadSearchNoPlaceholder',
  search: { urlTemplate: 'https://example.com/s', items: '.item' }
}));
assert.throws(() => validateSourceDef({
  name: 'BadSearchNoItems',
  search: { urlTemplate: 'https://example.com/s?q={query}' }
}));

const qidian = BUILTIN_SOURCES.find((s) => s.id === 'builtin-qidian');
const syosetu = BUILTIN_SOURCES.find((s) => s.id === 'builtin-syosetu');
assert.equal(
  buildSourceSearchUrl(qidian, '诡秘之主'),
  'https://www.qidian.com/so/%E8%AF%A1%E7%A7%98%E4%B9%8B%E4%B8%BB.html'
);
assert.equal(
  buildSourceSearchUrl(syosetu, '転生 スライム'),
  'https://yomou.syosetu.com/search.php?word=%E8%BB%A2%E7%94%9F%20%E3%82%B9%E3%83%A9%E3%82%A4%E3%83%A0'
);
assert.equal(buildSourceSearchUrl(qidian, '   '), '');

// 3. JSON Import / Export round-trip (incl. tocNext & search)
const exported = exportSourcesJson([
  {
    id: 'my-src',
    name: 'My Source',
    lang: 'en',
    charset: 'utf-8',
    homeUrl: 'https://example.org/',
    selectors: { content: 'article', tocNext: 'a.next', cover: 'meta[property="og:image"]' },
    search: { urlTemplate: 'https://example.org/search?q={query}', items: '.card', title: 'h3 a', url: 'h3 a' }
  }
]);
const imported = parseSourcesJson(exported);
assert.equal(imported.length, 1);
assert.equal(imported[0].name, 'My Source');
assert.equal(imported[0].builtin, false);
assert.equal(imported[0].selectors.tocNext, 'a.next');
assert.equal(imported[0].search?.items, '.card');

// 4. Host matching
assert.equal(matchSourceByUrl('https://ncode.syosetu.com/n1234ab/1/')?.id, 'builtin-syosetu');
assert.equal(matchSourceByUrl('https://yomou.syosetu.com/search.php?word=test')?.id, 'builtin-syosetu');
assert.equal(matchSourceByUrl('https://kakuyomu.jp/works/123/episodes/456')?.id, 'builtin-kakuyomu');
assert.equal(matchSourceByUrl('https://book.qidian.com/info/1010868264/')?.id, 'builtin-qidian');
assert.equal(matchSourceByUrl('https://zh.wikisource.org/wiki/%E8%A5%BF%E9%81%8A%E8%A8%98')?.id, 'builtin-wikisource-zh');
assert.equal(matchSourceByUrl('https://en.wikisource.org/wiki/Pride_and_Prejudice')?.id, 'builtin-wikisource-en');
assert.equal(matchSourceByUrl('https://www.royalroad.com/fiction/123/test')?.id, 'builtin-royalroad');
assert.equal(matchSourceByUrl('https://www.gutenberg.org/files/1342/1342-h/1342-h.htm')?.id, 'builtin-gutenberg');
assert.equal(matchSourceByUrl('https://archiveofourown.org/works/123')?.id, 'builtin-ao3');
assert.equal(matchSourceByUrl('https://unknown-blog.example.com/post/1'), null);

// 5. Japanese <ruby> / <rt> / <rp> stripping for clean translation text
const rubyHtml = '<p><ruby>吾輩<rp>(</rp><rt>わがはい</rt><rp>)</rp></ruby>は<ruby>猫<rt>ねこ</rt></ruby>である。</p><script>bad()</script>';
assert.equal(stripRubyFromHtml(rubyHtml), '吾輩は猫である。');

// 6. Language detection
assert.equal(detectTextLanguage('吾輩は猫である。名前はまだ無い。'), 'ja');
assert.equal(detectTextLanguage('凡人修仙传，第一章山边小村，二愣子韩立走在山路上。'), 'zh');
assert.equal(detectTextLanguage('Chào mừng bạn đến với Tiểu Thư Viện đọc truyện song ngữ.'), 'vi');
assert.equal(detectTextLanguage('It was a bright cold day in April, and the clocks were striking thirteen.'), 'en');

// 7. Chapter prev/next detection (VI/EN/JA/ZH)
const nav1 = pickChapterNavLinks([
  { href: '/n1/1/', text: '前へ' },
  { href: '/n1/3/', text: '次へ' }
], 'https://ncode.syosetu.com/n1/2/');
assert.equal(nav1.prevUrl, 'https://ncode.syosetu.com/n1/1/');
assert.equal(nav1.nextUrl, 'https://ncode.syosetu.com/n1/3/');

const nav2 = pickChapterNavLinks([
  { href: '/ch/4', text: '← Chương trước' },
  { href: '/ch/6', text: 'Chương sau →' }
], 'https://example.com/ch/5');
assert.equal(nav2.prevUrl, 'https://example.com/ch/4');
assert.equal(nav2.nextUrl, 'https://example.com/ch/6');

const nav3 = pickChapterNavLinks([
  { href: '/p/9', text: '上一章' },
  { href: '/p/11', text: '下一章' }
], 'https://example.com/p/10');
assert.equal(nav3.prevUrl, 'https://example.com/p/9');
assert.equal(nav3.nextUrl, 'https://example.com/p/11');

// 8. Export blocks extraction
const blocks = extractParagraphBlocksFromHtml('<p>Hello world.</p><p><ruby>漢字<rt>かんじ</rt></ruby>テスト</p>');
assert.equal(blocks.length, 2);
assert.equal(blocks[1].text, '漢字テスト');

// 9. Phase 15: MAX_WEB_TOC = 2000 & mergeWebTocChapters (keeps order/progress, updates placeholder titles, caps at 2000)
assert.equal(MAX_WEB_TOC, 2000);
const existingToc = Array.from({ length: 1200 }, (_, i) => ({
  index: i,
  title: i === 5 ? 'Chương 6' : `Old Ch ${i + 1}`,
  url: `https://example.com/ch/${i + 1}`
}));
const fetchedToc = [
  { title: 'Real Title 6', url: 'https://example.com/ch/6' },
  ...Array.from({ length: 50 }, (_, i) => ({
    title: `New Ch ${1201 + i}`,
    url: `https://example.com/ch/${1201 + i}`
  })),
  { title: 'Bad Proto', url: 'http://example.com/ch/9999' }
];
const merged = mergeWebTocChapters(existingToc, fetchedToc, MAX_WEB_TOC);
assert.equal(merged.addedCount, 50);
assert.equal(merged.totalCount, 1250);
assert.equal(merged.chapters[5].title, 'Real Title 6');
assert.equal(merged.chapters[0].url, 'https://example.com/ch/1');
assert.equal(merged.chapters[1249].url, 'https://example.com/ch/1250');

// Cap strictly at 2000
const overExisting = Array.from({ length: 1995 }, (_, i) => ({
  index: i,
  title: `Ch ${i + 1}`,
  url: `https://example.com/c/${i + 1}`
}));
const overFetched = Array.from({ length: 20 }, (_, i) => ({
  title: `Ch ${1996 + i}`,
  url: `https://example.com/c/${1996 + i}`
}));
const capped = mergeWebTocChapters(overExisting, overFetched, MAX_WEB_TOC);
assert.equal(capped.totalCount, 2000);
assert.equal(capped.addedCount, 5);

// 10. Phase 15: Multi-page TOC scanning (`tocNext`, loop guard, block guard, page cap)
const pagesMap = new Map([
  ['https://example.com/toc?p=1', {
    title: 'Sample Novel',
    author: 'Tester',
    chapters: [{ title: 'C1', url: 'https://example.com/c/1' }, { title: 'C2', url: 'https://example.com/c/2' }],
    nextPageUrl: 'https://example.com/toc?p=2'
  }],
  ['https://example.com/toc?p=2', {
    chapters: [{ title: 'C2 dup', url: 'https://example.com/c/2' }, { title: 'C3', url: 'https://example.com/c/3' }],
    nextPageUrl: 'https://example.com/toc?p=1' // loop back!
  }]
]);
const multiRes = await scanMultiPageToc({
  startUrl: 'https://example.com/toc?p=1',
  delayMs: 0,
  fetchPage: async (u) => ({ status: 200, finalUrl: u, body: u, charset: 'utf-8', blocked: false }),
  extractPage: (u) => pagesMap.get(u)
});
assert.equal(multiRes.pagesScanned, 2);
assert.equal(multiRes.chapters.length, 3);
assert.equal(multiRes.blockedInfo, null);

const blockedRes = await scanMultiPageToc({
  startUrl: 'https://example.com/toc?p=1',
  delayMs: 0,
  fetchPage: async (u) => u.endsWith('p=2')
    ? { status: 403, finalUrl: u, body: '', blocked: true, blockedKind: 'cloudflare', blockedMessage: 'CF' }
    : { status: 200, finalUrl: u, body: u, charset: 'utf-8', blocked: false },
  extractPage: (u) => pagesMap.get(u)
});
assert.equal(blockedRes.pagesScanned, 1);
assert.equal(blockedRes.chapters.length, 2);
assert.equal(blockedRes.blockedInfo?.kind, 'cloudflare');

// 11. Phase 15: Search result HTML extraction (using lightweight mock DOMParser)
function makeMockEl(fields = {}) {
  const attrs = fields.attrs || {};
  return {
    tagName: fields.tagName || 'DIV',
    textContent: fields.textContent || '',
    getAttribute: (name) => attrs[name] ?? null,
    querySelector: (sel) => fields.map?.[sel] || null
  };
}
const origDOMParser = globalThis.DOMParser;
globalThis.DOMParser = class MockDOMParser {
  parseFromString() {
    const cards = [
      makeMockEl({
        map: {
          '.title': makeMockEl({ textContent: 'Lord of the Mysteries' }),
          '.link': makeMockEl({ tagName: 'A', attrs: { href: '/book/101' }, textContent: 'Lord of the Mysteries' }),
          '.author': makeMockEl({ textContent: 'Cuttlefish' }),
          '.desc': makeMockEl({ textContent: 'Steampunk fantasy.' }),
          '.cover': makeMockEl({ tagName: 'IMG', attrs: { src: '//cdn.example.com/c.jpg' } })
        }
      }),
      makeMockEl({
        map: {
          '.title': makeMockEl({ textContent: 'Evil JS Link' }),
          '.link': makeMockEl({ tagName: 'A', attrs: { href: 'javascript:alert(1)' }, textContent: 'Evil' })
        }
      }),
      makeMockEl({
        map: {
          '.title': makeMockEl({ textContent: 'HTTP Link' }),
          '.link': makeMockEl({ tagName: 'A', attrs: { href: 'http://example.com/bad' }, textContent: 'HTTP' })
        }
      })
    ];
    return {
      querySelectorAll: (sel) => (sel === '.item' ? cards : []),
      querySelector: () => null
    };
  }
};
try {
  const found = extractSearchResultsFromHtml('<ignored/>', 'https://example.com/search', {
    search: {
      urlTemplate: 'https://example.com/s?q={query}',
      items: '.item',
      title: '.title',
      url: '.link',
      author: '.author',
      desc: '.desc',
      cover: '.cover'
    }
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].title, 'Lord of the Mysteries');
  assert.equal(found[0].url, 'https://example.com/book/101');
  assert.equal(found[0].author, 'Cuttlefish');
  assert.equal(found[0].coverUrl, 'https://cdn.example.com/c.jpg');
} finally {
  if (origDOMParser === undefined) delete globalThis.DOMParser;
  else globalThis.DOMParser = origDOMParser;
}

// 12. Phase 15: Custom sources backup/smart-merge (backward compat, timestamps, security filter)
assert.equal(sanitizeSourceRecordForBackup({ id: 'builtin-fake', name: 'Bad' }), null);
assert.equal(sanitizeSourceRecordForBackup({ id: 'evil', name: 'Evil', js: 'alert(1)' }), null);
assert.equal(sanitizeSourceRecordForBackup({ id: 'http-bad', name: 'Bad', homeUrl: 'http://x.com' }), null);
assert.equal(
  sanitizeSourceRecordForBackup({ id: 'bad-search', name: 'Bad', search: { urlTemplate: 'https://x.com/{query}', items: '.a', exec: '1' } }),
  null
);

// Old backup without `sources` stays 100% compatible
const oldBackupMerge = planSmartMerge({ books: [], sources: [] }, { books: [] });
assert.equal(oldBackupMerge.stats.sources, 0);

const mergePlan = planSmartMerge(
  {
    sources: [
      { id: 'keep-local', name: 'Local Newer', lang: 'zh', charset: 'utf-8', updatedAt: 2000 },
      { id: 'take-remote', name: 'Local Older', lang: 'en', charset: 'utf-8', updatedAt: 1000 }
    ]
  },
  {
    sources: [
      { id: 'keep-local', name: 'Remote Older', lang: 'zh', charset: 'utf-8', updatedAt: 1500 },
      { id: 'take-remote', name: 'Remote Newer', lang: 'en', charset: 'utf-8', updatedAt: 3000 },
      { id: 'brand-new', name: 'New Custom', lang: 'ja', charset: 'utf-8', updatedAt: 500, selectors: { content: 'article' } },
      { id: 'builtin-spoof', name: 'Spoof', builtin: true, updatedAt: 9999 },
      { id: 'evil-src', name: 'Evil', js: 'bad()', updatedAt: 9999 }
    ]
  }
);
assert.equal(mergePlan.stats.sources, 2);
const mergedById = new Map(mergePlan.sourcesToPut.map((s) => [s.id, s]));
assert.equal(mergedById.has('keep-local'), false);
assert.equal(mergedById.get('take-remote')?.name, 'Remote Newer');
assert.equal(mergedById.get('brand-new')?.name, 'New Custom');
assert.equal(mergedById.has('builtin-spoof'), false);
assert.equal(mergedById.has('evil-src'), false);

console.log('SOURCES_TEST_OK');
