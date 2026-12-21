// Unit tests for declarative sources engine & ruby filtering (Phase 7 · Step 7.2)
import assert from 'node:assert/strict';
import {
  BUILTIN_SOURCES,
  validateSourceDef,
  parseSourcesJson,
  exportSourcesJson,
  matchSourceByUrl,
  stripRubyFromHtml,
  detectTextLanguage,
  pickChapterNavLinks,
  resolveSafeHttpsUrl,
  extractParagraphBlocksFromHtml
} from '../js/sources.js';

// 1. Validate built-in presets
assert.ok(BUILTIN_SOURCES.length >= 5, 'Expected at least 5 built-in sources');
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

// 3. JSON Import / Export round-trip
const exported = exportSourcesJson([
  { id: 'my-src', name: 'My Source', lang: 'en', charset: 'utf-8', homeUrl: 'https://example.org/', selectors: { content: 'article' } }
]);
const imported = parseSourcesJson(exported);
assert.equal(imported.length, 1);
assert.equal(imported[0].name, 'My Source');
assert.equal(imported[0].builtin, false);

// 4. Host matching
assert.equal(matchSourceByUrl('https://ncode.syosetu.com/n1234ab/1/')?.id, 'builtin-syosetu');
assert.equal(matchSourceByUrl('https://kakuyomu.jp/works/123/episodes/456')?.id, 'builtin-kakuyomu');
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

console.log('SOURCES_TEST_OK');
