import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SUPPORTED_BOOK_EXTS,
  detectBookFormat,
  cleanBookTitle,
  decodeTextBytes,
  splitParagraphsSmart,
  isTxtChapterHeading,
  splitTextIntoChapters
} from '../js/txt-utils.js';

function encodeUtf16(str, littleEndian = true, withBom = true) {
  const offset = withBom ? 2 : 0;
  const buf = new ArrayBuffer(offset + str.length * 2);
  const view = new DataView(buf);
  if (withBom) {
    view.setUint8(0, littleEndian ? 0xff : 0xfe);
    view.setUint8(1, littleEndian ? 0xfe : 0xff);
  }
  for (let i = 0; i < str.length; i++) {
    view.setUint16(offset + i * 2, str.charCodeAt(i), littleEndian);
  }
  return new Uint8Array(buf);
}

test('detectBookFormat handles extensions, dots in name, SAF URIs, MIME, and header bytes', () => {
  assert.equal(SUPPORTED_BOOK_EXTS.has('txt'), true);
  assert.equal(detectBookFormat('Truyen_hay.txt', ''), 'txt');
  assert.equal(detectBookFormat('Ghi_chu.MD', ''), 'md');
  assert.equal(detectBookFormat('Sach.fb2.zip', ''), 'fbz');
  assert.equal(detectBookFormat('Novel.EPUB', ''), 'epub');

  // Numeric dot in name without extension
  assert.equal(detectBookFormat('Chuong 1.2 - Khoi dau', 'text/plain; charset=utf-8'), 'txt');
  assert.equal(detectBookFormat('Chuong 1.2 - Khoi dau', 'application/octet-stream'), 'txt');

  // Android SAF URI without file extension
  const safUri = 'content://com.android.providers.downloads.documents/document/raw%3A%2Fstorage%2Femulated%2F0%2FDownload%2Ftruyen_hay';
  assert.equal(detectBookFormat(safUri, 'text/plain; charset=utf-8'), 'txt');
  const safPlainBytes = new TextEncoder().encode('Chuong 1: Bat dau cuoc phieu luu\nNoi dung.');
  assert.equal(detectBookFormat(safUri, 'application/octet-stream', safPlainBytes), 'txt');

  // Header sniffing for binary containers
  const pdfHead = new TextEncoder().encode('%PDF-1.7\n...');
  assert.equal(detectBookFormat('document_1234', 'application/octet-stream', pdfHead), 'pdf');

  const epubHead = new Uint8Array([
    0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00,
    ...new TextEncoder().encode('mimetypeapplication/epub+zip')
  ]);
  assert.equal(detectBookFormat('book_no_ext', 'application/octet-stream', epubHead), 'epub');

  // Reject clear unsupported binary extension
  const binHead = new Uint8Array([0x4d, 0x5a, 0x00, 0x00, 0x01, 0x02]);
  assert.equal(detectBookFormat('setup.exe', 'application/octet-stream', binHead), 'exe');
});

test('cleanBookTitle strips supported extensions & SAF paths while preserving numeric dots', () => {
  assert.equal(cleanBookTitle('Tieu_Thuyet_Hay.txt'), 'Tieu Thuyet Hay');
  assert.equal(cleanBookTitle('Truyen.fb2.zip'), 'Truyen');
  assert.equal(cleanBookTitle('Chuong 1.2 - Khoi dau'), 'Chuong 1.2 - Khoi dau');
  assert.equal(
    cleanBookTitle('content://com.android.externalstorage.documents/document/primary%3ADownload%2FKiem_Hiep.txt'),
    'Kiem Hiep'
  );
  assert.equal(cleanBookTitle(''), 'Tài liệu mới');
});

test('decodeTextBytes decodes UTF-8, UTF-8 BOM, UTF-16LE/BE, GB18030 and Shift_JIS', () => {
  const sampleVi = 'Chương 1: Khởi đầu bình minh — Ánh sáng dịu dàng.';
  assert.equal(decodeTextBytes(new TextEncoder().encode(sampleVi)), sampleVi);

  const utf8WithBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(sampleVi)]);
  assert.equal(decodeTextBytes(utf8WithBom), sampleVi);

  assert.equal(decodeTextBytes(encodeUtf16(sampleVi, true, true)), sampleVi);
  assert.equal(decodeTextBytes(encodeUtf16(sampleVi, false, true)), sampleVi);

  // GBK / GB18030: "第一章 你好世界"
  const gbkBytes = new Uint8Array([
    0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20,
    0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7
  ]);
  const gbkDecoded = decodeTextBytes(gbkBytes);
  assert.equal(gbkDecoded.includes('第一章'), true, `GB18030 decode got: ${gbkDecoded}`);
  assert.equal(gbkDecoded.includes('你好世界'), true, `GB18030 decode got: ${gbkDecoded}`);

  // Shift_JIS: "日本語こんにちは"
  const sjisBytes = new Uint8Array([
    0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea,
    0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd
  ]);
  const sjisDecoded = decodeTextBytes(sjisBytes);
  assert.equal(sjisDecoded.includes('日本語'), true, `Shift_JIS decode got: ${sjisDecoded}`);
  assert.equal(sjisDecoded.includes('こんにちは'), true, `Shift_JIS decode got: ${sjisDecoded}`);
});

test('isTxtChapterHeading detects multilingual headings and avoids ordinary prose', () => {
  assert.equal(isTxtChapterHeading('Chương 1: Khởi đầu'), true);
  assert.equal(isTxtChapterHeading('Hồi II - Cuộc gặp gỡ'), true);
  assert.equal(isTxtChapterHeading('Quyển 1 - Chương 3: Gió nổi'), true);
  assert.equal(isTxtChapterHeading('Mở đầu'), true);
  assert.equal(isTxtChapterHeading('Ngoại truyện: Ngày nắng'), true);
  assert.equal(isTxtChapterHeading('Chapter 12: The Gate'), true);
  assert.equal(isTxtChapterHeading('Prologue'), true);
  assert.equal(isTxtChapterHeading('第1章 开始'), true);
  assert.equal(isTxtChapterHeading('第二章　旅立ち'), true);
  assert.equal(isTxtChapterHeading('제1화 프롤로그'), true);

  // Ordinary sentences should NOT match
  assert.equal(isTxtChapterHeading('Chương trình hôm nay bắt đầu lúc tám giờ.'), false);
  assert.equal(isTxtChapterHeading('Phần lớn mọi người đều đồng ý với ý kiến đó.'), false);
  assert.equal(isTxtChapterHeading('Mở đầu câu chuyện là một buổi sáng đầy sương.'), false);
});

test('splitParagraphsSmart handles both blank-line and single-newline TXT novels', () => {
  const doubleNl = 'Đoạn một.\n\nĐoạn hai.\n\nĐoạn ba.';
  assert.deepEqual(splitParagraphsSmart(doubleNl), ['Đoạn một.', 'Đoạn hai.', 'Đoạn ba.']);

  const singleNl = [
    'Dòng một rất rõ ràng.',
    'Dòng hai nối tiếp ngay sau.',
    'Dòng ba là câu thoại.',
    'Dòng bốn kết thúc cảnh.',
    'Dòng năm chuyển sang buổi chiều.'
  ].join('\n');
  assert.equal(splitParagraphsSmart(singleNl).length, 5);
});

test('splitTextIntoChapters splits VI/ZH/EN/KO TXT, preserves preface, and ignores fenced MD headings', () => {
  const viNovel = [
    'Lời giới thiệu ngắn trước khi vào truyện.',
    '',
    'Mở đầu',
    'Ngày xửa ngày xưa có một thư viện nhỏ.',
    '',
    'Chương 1: Buổi sáng',
    'Ánh nắng xuyên qua ô cửa sổ.',
    '',
    'Chương 2: Chuyến đi',
    'Cậu mang theo cuốn sổ tay.',
    '',
    'Ngoại truyện: Kỷ niệm',
    'Một năm sau cậu quay lại.'
  ].join('\n');

  const viChaps = splitTextIntoChapters(viNovel, { format: 'txt', fallbackTitle: 'Truyện mẫu' });
  assert.equal(viChaps.length, 5);
  assert.equal(viChaps[0].title, 'Mở đầu');
  assert.equal(viChaps[0].blocks[0].text, 'Lời giới thiệu ngắn trước khi vào truyện.');
  assert.equal(viChaps[1].title, 'Mở đầu');
  assert.equal(viChaps[2].title, 'Chương 1: Buổi sáng');
  assert.equal(viChaps[3].title, 'Chương 2: Chuyến đi');
  assert.equal(viChaps[4].title, 'Ngoại truyện: Kỷ niệm');

  const zhNovel = '第1章 初遇\n窗外下着细雨。\n\n第二章 离别\n他轻轻关上门。';
  assert.equal(splitTextIntoChapters(zhNovel).length, 2);

  const enNovel = 'Prologue\nBefore it began.\n\nChapter 1\nMorning light.\n\nChapter 2\nNight fell.';
  assert.equal(splitTextIntoChapters(enNovel).length, 3);

  const koNovel = '제1화 시작\n바람이 불었다.\n\n제2화 약속\n그녀가 웃었다.';
  assert.equal(splitTextIntoChapters(koNovel).length, 2);

  const md = [
    '# Chương 1',
    'Nội dung chương 1.',
    '```md',
    '# Không phải tiêu đề chương',
    '```',
    '## Chương 2',
    'Nội dung chương 2.'
  ].join('\n');
  const mdChaps = splitTextIntoChapters(md, { format: 'md', fallbackTitle: 'MD' });
  assert.equal(mdChaps.length, 2);
  assert.equal(mdChaps[0].title, 'Chương 1');
  assert.equal(mdChaps[1].title, 'Chương 2');
});

test('splitTextIntoChapters keeps short heading-less TXT as 1 chapter and chunks >80k chars', () => {
  const shortTxt = 'Đây là một ghi chú ngắn.\n\nKhông có tiêu đề chương nào.';
  const shortChaps = splitTextIntoChapters(shortTxt, { format: 'txt', fallbackTitle: 'Ghi chú' });
  assert.equal(shortChaps.length, 1);
  assert.equal(shortChaps[0].title, 'Ghi chú');

  const para = 'Đây là một đoạn văn dài lặp lại để kiểm tra tự động chia phần tệp văn bản lớn trên máy RAM 8 GB. '.repeat(8).trim();
  const paras = Array.from({ length: 120 }, (_, i) => `(${i + 1}) ${para}`);
  const longTxt = paras.join('\n\n');
  assert.ok(longTxt.length > 85000);

  const chunks = splitTextIntoChapters(longTxt, { format: 'txt', fallbackTitle: 'Tệp dài' });
  assert.ok(chunks.length >= 3, `Expected >=3 chunks, got ${chunks.length}`);
  assert.equal(chunks[0].title, 'Phần 1');
  const restoredParaCount = chunks.reduce((sum, ch) => sum + ch.blocks.filter((b) => b.tag === 'p').length, 0);
  assert.equal(restoredParaCount, paras.length);
});
