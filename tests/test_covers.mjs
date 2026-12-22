// Unit tests for DOCX & Web cover extraction helpers (Phase 8 · Step 8.2)
import assert from 'node:assert/strict';
import { isRasterDocxImage, pickDocxCoverEntryName } from '../js/docx.js';
import { extractCoverUrlFromDoc, validateSourceDef } from '../js/sources.js';

function makeEl(nodeName, attrs = {}, childNodes = []) {
  const localName = nodeName.includes(':') ? nodeName.split(':').pop() : nodeName;
  const attrList = Object.entries(attrs).map(([k, v]) => ({
    nodeName: k,
    localName: k.includes(':') ? k.split(':').pop() : k,
    value: String(v)
  }));
  return {
    nodeType: 1,
    tagName: localName.toUpperCase(),
    nodeName,
    localName,
    attributes: attrList,
    childNodes,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null;
    }
  };
}

// 1. Raster extension allowlist
assert.equal(isRasterDocxImage('word/media/image1.png'), true);
assert.equal(isRasterDocxImage('docProps/Thumbnail.JPEG'), true);
assert.equal(isRasterDocxImage('word/media/photo.webp'), true);
assert.equal(isRasterDocxImage('word/media/vector.emf'), false);
assert.equal(isRasterDocxImage('word/media/old.wmf'), false);
assert.equal(isRasterDocxImage('word/media/icon.svg'), false);

// 2. Priority 1: docProps/thumbnail.* beats body & larger media
const docWithEmbed = {
  documentElement: makeEl('w:document', {}, [
    makeEl('w:body', {}, [
      makeEl('a:blip', { 'r:embed': 'rId1' })
    ])
  ])
};
const relsMap = new Map([
  ['rId1', { id: 'rId1', external: false, zipPath: 'word/media/cover.jpg' }],
  ['rIdEmf', { id: 'rIdEmf', external: false, zipPath: 'word/media/logo.emf' }]
]);
assert.equal(
  pickDocxCoverEntryName({
    entryNames: ['word/media/cover.jpg', 'word/media/big.png', 'docProps/thumbnail.jpeg'],
    entrySizes: new Map([
      ['word/media/cover.jpg', 50000],
      ['word/media/big.png', 200000],
      ['docProps/thumbnail.jpeg', 12000]
    ]),
    documentXml: docWithEmbed,
    relsMap
  }),
  'docProps/thumbnail.jpeg'
);

// 3. Priority 2: First referenced valid raster image in document.xml beats larger unreferenced image
assert.equal(
  pickDocxCoverEntryName({
    entryNames: ['word/media/logo.emf', 'word/media/cover.jpg', 'word/media/big.png'],
    entrySizes: new Map([
      ['word/media/logo.emf', 900000],
      ['word/media/cover.jpg', 35000],
      ['word/media/big.png', 250000]
    ]),
    documentXml: {
      documentElement: makeEl('w:document', {}, [
        makeEl('a:blip', { 'r:embed': 'rIdEmf' }),
        makeEl('a:blip', { 'r:embed': 'rId1' })
      ])
    },
    relsMap
  }),
  'word/media/cover.jpg'
);

// 4. Priority 3: Largest raster image in word/media/* (skips .emf/.wmf/.svg)
assert.equal(
  pickDocxCoverEntryName({
    entryNames: ['word/media/huge.emf', 'word/media/vector.svg', 'word/media/icon.png', 'word/media/hero.jpeg'],
    entrySizes: new Map([
      ['word/media/huge.emf', 999999],
      ['word/media/vector.svg', 888888],
      ['word/media/icon.png', 2048],
      ['word/media/hero.jpeg', 180000]
    ])
  }),
  'word/media/hero.jpeg'
);

// 5. No raster images -> empty string
assert.equal(
  pickDocxCoverEntryName({
    entryNames: ['word/document.xml', 'word/media/chart.wmf'],
    entrySizes: new Map([['word/media/chart.wmf', 40000]])
  }),
  ''
);

// 6. Web source cover selector validation
const srcWithCover = validateSourceDef({
  id: 'cover-src',
  name: 'Test Cover Source',
  lang: 'en',
  homeUrl: 'https://example.org/',
  selectors: { cover: '.book-cover img', content: 'article' }
});
assert.equal(srcWithCover.selectors.cover, '.book-cover img');

// 7. Web cover URL extraction (safe HTTPS only, selector priority, fallback chain)
function makeFakeDoc(map) {
  return {
    querySelector(sel) {
      return map[sel] || null;
    },
    querySelectorAll(sel) {
      return map[sel] ? [map[sel]] : [];
    }
  };
}
const imgSelEl = makeEl('img', { src: '/covers/vol1.jpg' });
const ogEl = makeEl('meta', { content: 'https://cdn.example.org/og.jpg' });
assert.equal(
  extractCoverUrlFromDoc(
    makeFakeDoc({
      '.book-cover img': imgSelEl,
      'meta[property="og:image"]': ogEl
    }),
    'https://example.org/novel/123/',
    srcWithCover
  ),
  'https://example.org/covers/vol1.jpg'
);

// Reject insecure http:// og:image and fall back to twitter:image https://
const insecureOg = makeEl('meta', { content: 'http://cdn.example.org/insecure.jpg' });
const twEl = makeEl('meta', { content: 'https://cdn.example.org/tw.webp' });
assert.equal(
  extractCoverUrlFromDoc(
    makeFakeDoc({
      'meta[property="og:image"]': insecureOg,
      'meta[name="twitter:image"]': twEl
    }),
    'https://example.org/novel/123/'
  ),
  'https://cdn.example.org/tw.webp'
);

// Reject javascript:/data: schemes completely
assert.equal(
  extractCoverUrlFromDoc(
    makeFakeDoc({
      'meta[property="og:image"]': makeEl('meta', { content: 'javascript:alert(1)' }),
      'meta[name="twitter:image"]': makeEl('meta', { content: 'data:image/svg+xml,<svg/>' })
    }),
    'https://example.org/'
  ),
  ''
);

console.log('COVERS_TEST_OK');
