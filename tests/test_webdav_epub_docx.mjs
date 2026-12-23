/* Node tests for Phase 14D.2: WebDAV E2EE, EPUB 3 ZIP writer, DOCX sanitizer,
 * backup prefs validation/recency, and collision-free TTS chunk keys.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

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
  decryptSyncPayload
} from '../js/webdav.js';
import {
  buildZipArchive,
  escapeXml,
  buildTranslationIndex
} from '../js/epub-export.js';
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
      'ttv.translatePrefs': JSON.stringify({ provider: 'custom', customBaseUrl: 'http://evil.example/v1' })
    },
    { exportedAt: '2026-12-23T00:00:00.000Z', localPrefsUpdatedAt: '2026-12-22T00:00:00.000Z' }
  );
  assert.equal(appliedNew, true);
  assert.equal(globalThis.localStorage.getItem('ttv.theme'), 'dark'); // invalid enum ignored
  assert.equal(globalThis.localStorage.getItem('ttv.bilingualMode'), 'interleave');
  assert.equal(globalThis.localStorage.getItem('ttv.ttsPrefs'), null); // invalid JSON ignored
  const trPrefs = JSON.parse(globalThis.localStorage.getItem('ttv.translatePrefs') || '{}');
  assert.equal(trPrefs.customBaseUrl, ''); // insecure HTTP remote base URL cleared

  await assert.rejects(
    () => restoreFromBackupObject({ format: 'bad-format', data: {} }),
    /Không đúng định dạng/
  );
});
