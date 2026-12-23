import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeBookMeta,
  normalizeReadAnchor,
  pickNewerReadAnchor
} from '../js/db.js';

test('normalizeReadAnchor enforces allowlist, clamps ratios and strips unsafe fields', () => {
  assert.equal(normalizeReadAnchor(null), null);
  assert.equal(normalizeReadAnchor({ mode: 'unknown', blockIndex: 1 }), null);
  assert.equal(normalizeReadAnchor({ mode: 'web', url: 'javascript:alert(1)' }).url, undefined);

  const clean = normalizeReadAnchor({
    mode: 'web',
    url: 'https://example.com/ch1',
    blockIndex: 12,
    blockOffset: 1.8,
    scrollRatio: -0.3,
    pageNum: 0,
    cfi: '  epubcfi(/6/4!/4/2)  ',
    savedAt: 1700000000000.9,
    snippet: 'SHOULD_BE_STRIPPED_ZERO_PII',
    text: 'SECRET_CONTENT'
  });

  assert.deepEqual(clean, {
    mode: 'web',
    cfi: 'epubcfi(/6/4!/4/2)',
    url: 'https://example.com/ch1',
    blockIndex: 12,
    blockOffset: 1,
    scrollRatio: 0,
    savedAt: 1700000000000
  });
  assert.equal('snippet' in clean, false);
  assert.equal('text' in clean, false);
});

test('pickNewerReadAnchor selects latest valid savedAt', () => {
  const older = { mode: 'docx', chapterIdx: 2, blockIndex: 5, savedAt: 1000 };
  const newer = { mode: 'docx', chapterIdx: 2, blockIndex: 14, savedAt: 2000 };
  assert.equal(pickNewerReadAnchor(older, newer).blockIndex, 14);
  assert.equal(pickNewerReadAnchor(newer, older).blockIndex, 14);
  assert.equal(pickNewerReadAnchor(null, older).blockIndex, 5);
  assert.equal(pickNewerReadAnchor({ mode: 'bad' }, null), null);
});

test('normalizeBookMeta preserves valid readAnchor and clears invalid ones', () => {
  const kept = normalizeBookMeta({
    id: 'b1',
    title: 'Test',
    progress: 0.4,
    readAnchor: { mode: 'text', blockIndex: 7, blockOffset: 0.25, scrollRatio: 0.41234, savedAt: 500 }
  });
  assert.deepEqual(kept.readAnchor, {
    mode: 'text',
    blockIndex: 7,
    blockOffset: 0.25,
    scrollRatio: 0.4123,
    savedAt: 500
  });

  const cleared = normalizeBookMeta({
    id: 'b2',
    title: 'Test 2',
    progress: 0,
    readAnchor: { mode: 'evil' }
  });
  assert.equal(cleared.readAnchor, null);
});
