import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import {
  CUSTOM_SPLIT_PRESETS,
  compileSafeChapterRegex,
  parseTxtSourceChapters,
  parseTxtFilesToChapters,
  applyChapterEdits,
  packageChaptersToEpub,
  savePackagedEpubToLibrary
} from '../js/book-studio.js';
import { makeSafeEpubFileName } from '../js/epub-export.js';

function readZipEntries(bytes) {
  const buf = Buffer.from(bytes);
  const out = [];
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(rawPayload) : rawPayload;
    out.push({ name, method, data });
    off = dataStart + compSize;
  }
  return out;
}

// 1. Filename helper supports plain mode without breaking legacy suffixes
assert.equal(makeSafeEpubFileName('Kiếm Lai', 'plain'), 'Kiếm Lai.epub');
assert.equal(makeSafeEpubFileName('Kiếm Lai', 'interleave'), 'Kiếm Lai-song-ngu.epub');
assert.equal(makeSafeEpubFileName('Kiếm Lai', 'translated-only'), 'Kiếm Lai-ban-dich.epub');

// 2. Custom regex validation & ReDoS guard
assert.equal(CUSTOM_SPLIT_PRESETS.length, 4);
assert.throws(() => compileSafeChapterRegex(''), /nhập/i);
assert.throws(() => compileSafeChapterRegex('[unclosed'), /không hợp lệ/i);
assert.throws(() => compileSafeChapterRegex('(.+)+$'), /không an toàn/i);
assert.ok(compileSafeChapterRegex('^===\\s*\\d+').test('=== 12 Mở đầu'));

// 3. Multi-file TXT parsing with UTF-8 BOM + Shift_JIS bytes
const bomUtf8 = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from('Chương 1: Khởi đầu\n\nNgày xửa ngày xưa có một ngôi làng nhỏ bên núi.\n\nChương 2: Lên đường\n\nNhân vật chính mang kiếm bước ra khỏi cổng làng.', 'utf8')
]);
// Valid Shift_JIS bytes for "序章\n\nこんにちは世界"
const sjisBytes = Buffer.from([0x8f, 0x98, 0x8f, 0xcd, 0x0a, 0x0a, 0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd, 0x90, 0xa2, 0x8a, 0x45]);

const parsedAuto = parseTxtFilesToChapters([
  { name: '01_phan_mot.txt', bytes: new Uint8Array(bomUtf8) },
  { name: '02_ngoai_truyen.txt', bytes: new Uint8Array(sjisBytes) }
], { splitMode: 'auto' });

assert.equal(parsedAuto.stats.files, 2);
assert.equal(parsedAuto.chapters.length, 3);
assert.equal(parsedAuto.chapters[0].title, 'Chương 1: Khởi đầu');
assert.equal(parsedAuto.chapters[1].title, 'Chương 2: Lên đường');
assert.match(parsedAuto.chapters[2].blocks.map((b) => b.text).join(' '), /こんにちは世界/);

// 4. Split modes: file, custom, chunk
const byFile = parseTxtSourceChapters('Đoạn một.\n\nĐoạn hai.', { fileName: 'tap_01.txt', splitMode: 'file' });
assert.equal(byFile.length, 1);
assert.equal(byFile[0].title, 'tap 01');

const byCustom = parseTxtSourceChapters(
  '=== 1\nNội dung phần một.\n=== 2\nNội dung phần hai.\n=== 3\n=== 4\nNội dung phần bốn.',
  { fileName: 'custom.txt', splitMode: 'custom', customRegex: '^===\\s*\\d+' }
);
assert.equal(byCustom.length, 3);
assert.equal(byCustom[0].title, '=== 1');
assert.equal(byCustom[2].title, '=== 3');

const bigPara = 'A'.repeat(2800) + '\n\n';
const byChunk = parseTxtSourceChapters(bigPara.repeat(6), { fileName: 'long.txt', splitMode: 'chunk', chunkSize: 6000 });
assert.ok(byChunk.length >= 2);
assert.equal(byChunk[0].title, 'Phần 1');

// 5. Edit titles & disable chapter syncs heading blocks[0]
const edited = applyChapterEdits(parsedAuto.chapters, [
  { id: parsedAuto.chapters[0].id, title: 'Hồi 1: Bắt đầu mới' },
  { id: parsedAuto.chapters[1].id, enabled: false }
]);
assert.equal(edited.length, 2);
assert.equal(edited[0].title, 'Hồi 1: Bắt đầu mới');
assert.equal(edited[0].blocks[0].text, 'Hồi 1: Bắt đầu mới');

// 6. Package valid EPUB 3 archive with cover image
const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const packaged = await packageChaptersToEpub({
  title: 'Truyện Kiểm Thử',
  author: 'Tác giả A',
  language: 'vi',
  coverDataUrl: tinyPng,
  chapters: edited
});
assert.equal(packaged.fileName, 'Truyện Kiểm Thử.epub');
assert.equal(packaged.stats.chapters, 2);

const entries = readZipEntries(packaged.bytes);
assert.equal(entries[0].name, 'mimetype');
assert.equal(entries[0].method, 0);
assert.equal(entries[0].data.toString('utf8'), 'application/epub+zip');

const names = new Set(entries.map((e) => e.name));
assert.ok(names.has('OEBPS/content.opf'));
assert.ok(names.has('OEBPS/nav.xhtml'));
assert.ok(names.has('OEBPS/toc.ncx'));
assert.ok(names.has('OEBPS/cover.xhtml'));
assert.ok(names.has('OEBPS/ch001.xhtml'));
assert.ok(names.has('OEBPS/ch002.xhtml'));

const navXml = entries.find((e) => e.name === 'OEBPS/nav.xhtml').data.toString('utf8');
assert.ok(navXml.includes('Hồi 1: Bắt đầu mới'));
const ch1Xml = entries.find((e) => e.name === 'OEBPS/ch001.xhtml').data.toString('utf8');
assert.ok(ch1Xml.includes('<h2>Hồi 1: Bắt đầu mới</h2>'));

// 7. Save packaged EPUB to Library with mock DB deps
let savedMeta = null;
let savedBlob = null;
const resSave = await savePackagedEpubToLibrary(
  { bytes: packaged.bytes, title: 'Truyện Kiểm Thử', author: 'Tác giả A', language: 'vi', coverDataUrl: tinyPng },
  {
    saveBook: async (meta, blob) => { savedMeta = meta; savedBlob = blob; },
    computeBookFingerprint: async () => 'fp-test-123',
    uid: (p) => `${p}-001`
  }
);
assert.equal(savedMeta.id, 'book-001');
assert.equal(savedMeta.format, 'epub');
assert.equal(savedMeta.fileName, 'Truyện Kiểm Thử.epub');
assert.equal(savedMeta.fingerprint, 'fp-test-123');
assert.equal(savedMeta.coverDataUrl, tinyPng);
assert.equal(savedBlob.size, packaged.bytes.length);
assert.equal(resSave.meta.id, 'book-001');

console.log('TEST_BOOK_STUDIO_OK');
