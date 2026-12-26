import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const originalFetch = globalThis.fetch;
let unexpectedFetches = 0;

globalThis.fetch = async () => {
  unexpectedFetches++;
  throw new Error('Kiểm thử không được phép gọi mạng thật.');
};

after(() => {
  globalThis.fetch = originalFetch;
  assert.equal(unexpectedFetches, 0, 'Có lời gọi fetch ngoài mock');
});

const {
  COMIC_TRANSLATE_MODES,
  makeComicPageCacheKeys,
  normalizeBox2d,
  groupOcrLinesToBubbles,
  parseComicVisionResponse,
  downscaleImageBlobToJpegBase64,
  getCachedComicPageTranslation,
  saveComicPageTranslation,
  loadComicTranslateContext,
  translateComicPage,
} = await import('../js/comic-translate.js');

const { makeChapterKey, makeSegmentKey, listMemory } = await import('../js/db.js');
const {
  resolveFallbackChain, formatTranslateErrorMessage,
} = await import('../js/translate.js');

const SECRET = 'fake_secret_token_999';
const FIRST = 'gemini-3.5-flash-lite';
const SECOND = 'gemini-3.1-flash-lite';
const IMAGE = '/9j/2Q==';
const PARAMS = { bookId: 'book-1', chapterId: 'vol-2', pageIndex: 3 };
const ITEMS = [{ id: 'b0', src: 'Hello!', vi: 'Xin chào!' }];

function makeContext() {
  return {
    glossaryItems: [{ src: 'Alice', vi: 'Alice' }],
    storySummary: 'Alice vừa trở về nhà.',
    prefs: {
      provider: 'gemini',
      model: FIRST,
      fallbackModels: [SECOND],
      delayMs: 0,
      style: 'default',
      pronounPairs: [{ from: 'Alice', to: 'Bob', self: 'tôi', other: 'cậu' }],
    },
  };
}

function makeDeps(overrides = {}) {
  const records = new Map();
  const writes = [];
  const deps = {
    getCacheFn: async key => records.get(key),
    putCacheFn: async record => {
      writes.push(record);
      records.set(record.key, record);
    },
    loadContextFn: async () => makeContext(),
    encodeBlobFn: async () => IMAGE,
    getApiKeyFn: provider => {
      assert.equal(provider, 'gemini');
      return SECRET;
    },
    ...overrides,
  };
  return { deps, records, writes };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function geminiResponse(items = ITEMS) {
  return jsonResponse({
    candidates: [{
      content: {
        role: 'model',
        parts: [{ text: JSON.stringify({ items }) }],
      },
      finishReason: 'STOP',
    }],
  });
}

test('Import module không gọi fetch và danh sách chế độ bất biến', () => {
  assert.equal(unexpectedFetches, 0);
  assert.deepEqual(COMIC_TRANSLATE_MODES, ['rapidocr', 'vision']);
  assert.ok(Object.isFrozen(COMIC_TRANSLATE_MODES));
});

test('normalizeBox2d làm tròn và kiểm tra miền tọa độ', () => {
  assert.deepEqual(normalizeBox2d([0, 2.6, 999.8, 1000]), [0, 3, 1000, 1000]);
  for (const raw of [
    null, {}, [], [1, 2, 3], [1, 2, 3, 4, 5],
    [-1, 0, 20, 30], [0, 0, 1001, 30],
    [0, '1', 20, 30], [0, NaN, 20, 30], [0, 0, Infinity, 30],
    [20, 0, 20, 30], [30, 0, 20, 30], [0, 30, 20, 10],
    [1.1, 0, 1.2, 30], [0, 1.1, 20, 1.2],
  ]) {
    assert.equal(normalizeBox2d(raw), undefined);
  }
});

test('Vision JSON chuẩn, bỏ lời dịch rỗng và chuẩn hóa id', () => {
  const raw = JSON.stringify({
    items: [
      { id: 'wrong', src: ' Hello! ', vi: ' Xin chào! ', box_2d: [1, 2, 30, 40] },
      { src: 'Skip', vi: '   ' },
      null,
      { src: 'Bye', vi: 'Tạm biệt', box_2d: [-1, 2, 3, 4] },
    ],
  });
  assert.deepEqual(parseComicVisionResponse(raw), [
    { ...ITEMS[0], box_2d: [1, 2, 30, 40] },
    { id: 'b1', src: 'Bye', vi: 'Tạm biệt' },
  ]);
});

test('Vision nhận mảng JSON và markdown fence', () => {
  const raw = JSON.stringify(ITEMS);
  assert.deepEqual(parseComicVisionResponse(raw), ITEMS);
  assert.deepEqual(parseComicVisionResponse('```json\n' + raw + '\n```'), ITEMS);
  assert.deepEqual(parseComicVisionResponse('```\n' + raw + '\n```'), ITEMS);
  assert.deepEqual(parseComicVisionResponse('{"items":[]}'), []);
});

test('Vision báo lỗi tiếng Việt khi JSON hỏng hoặc sai cấu trúc', () => {
  assert.throws(() => parseComicVisionResponse('{broken'), /JSON hợp lệ/);
  assert.throws(() => parseComicVisionResponse('{"items":{}}'), /lời thoại/);
  assert.throws(() => parseComicVisionResponse('null'), /lời thoại/);
});

test('OCR lọc rác, giữ chữ đơn, chữ số và Hán tự', () => {
  const lines = ['', ' ', '*', '#', '。', null, 'A', '7', '我', 'đây!'];
  assert.deepEqual(groupOcrLinesToBubbles(lines), ['A 7 我 đây!']);
  assert.deepEqual(groupOcrLinesToBubbles(), []);
});

test('OCR gom dòng và ngắt sau dấu kết thúc câu', () => {
  assert.deepEqual(groupOcrLinesToBubbles([
    'Xin', 'chào!', 'Bạn khỏe', 'không?', 'Tôi khỏe.',
    '你好。', '走！', '何？', 'Chờ…', { text: 'Hết' },
  ]), [
    'Xin chào!', 'Bạn khỏe không?', 'Tôi khỏe.',
    '你好。', '走！', '何？', 'Chờ…', 'Hết',
  ]);
});

test('OCR ngắt trước thoại mới và giới hạn độ dài nhóm', () => {
  assert.deepEqual(groupOcrLinesToBubbles([
    'Lời kể', '- Xin', 'chào', '— Được', '「はい」', '“Vâng”',
  ]), ['Lời kể', '- Xin chào', '— Được', '「はい」', '“Vâng”']);
  const a = 'a'.repeat(100);
  const b = 'b'.repeat(90);
  assert.deepEqual(groupOcrLinesToBubbles([a, b]), [a, b]);
});

test('Khóa cache tách sách, chương, trang và chế độ', () => {
  const base = makeComicPageCacheKeys(PARAMS);
  assert.deepEqual(base, {
    chapterId: 'comic:vol-2',
    chapterKey: makeChapterKey('book-1', 'comic:vol-2'),
    key: makeSegmentKey('book-1', 'comic:vol-2', 'p3:rapidocr'),
    mode: 'rapidocr',
    pageIndex: 3,
  });
  const keys = [base.key];
  for (const change of [
    { bookId: 'book-2' }, { chapterId: 'vol-3' },
    { pageIndex: 4 }, { mode: 'vision' },
  ]) {
    keys.push(makeComicPageCacheKeys({ ...PARAMS, ...change }).key);
  }
  assert.equal(new Set(keys).size, 5);
});

test('Khóa cache chuẩn hóa đầu vào không hợp lệ', () => {
  const keys = makeComicPageCacheKeys({
    bookId: 'a', chapterId: '   ', pageIndex: -2.5, mode: 'unknown',
  });
  assert.equal(keys.chapterId, 'comic:comic');
  assert.equal(keys.mode, 'rapidocr');
  assert.equal(keys.pageIndex, 0);
  assert.equal(makeComicPageCacheKeys({ pageIndex: '4.9' }).pageIndex, 4);
});

test('Ảnh base64 hợp lệ được trả trực tiếp, không cần DOM', async () => {
  assert.equal(await downscaleImageBlobToJpegBase64(IMAGE), IMAGE);
  assert.equal(await downscaleImageBlobToJpegBase64('data:image/jpeg;base64,' + IMAGE), IMAGE);
  await assert.rejects(downscaleImageBlobToJpegBase64('???'), /base64/);
});

test('Cache bỏ qua JSON hỏng và không ghi danh sách rỗng', async () => {
  const { deps, records, writes } = makeDeps();
  const { key } = makeComicPageCacheKeys(PARAMS);
  records.set(key, { dst: '{bad' });
  assert.equal(await getCachedComicPageTranslation(PARAMS, deps), null);
  await saveComicPageTranslation(PARAMS, { items: [] }, deps);
  assert.equal(writes.length, 0);
});

for (const mode of COMIC_TRANSLATE_MODES) {
  test(`Cache hit ${mode} không gọi OCR, Vision hay nạp context`, async () => {
    const forbidden = () => assert.fail('Cache hit không được gọi xử lý ảnh hoặc AI');
    const { deps, writes } = makeDeps({
      loadContextFn: forbidden, encodeBlobFn: forbidden, fetchImpl: forbidden,
      callVisionFn: forbidden, translateBatchFn: forbidden, getApiKeyFn: forbidden,
    });
    const params = { ...PARAMS, mode };
    await saveComicPageTranslation(params, {
      items: ITEMS, model: FIRST, updatedAt: 123,
    }, deps);
    const result = await translateComicPage({ ...params, force: false, deps });
    assert.equal(result.cached, true);
    assert.equal(result.mode, mode);
    assert.equal(result.updatedAt, 123);
    assert.deepEqual(result.items, ITEMS);
    assert.equal(writes.length, 1);
  });
}

test('RapidOCR POST ảnh, dịch theo lô và ghi cache trang', async () => {
  let calls = 0;
  const { deps, writes } = makeDeps({
    encodeBlobFn: async (_, options) => {
      assert.deepEqual(options, { maxDim: 1600, quality: 0.86 });
      return IMAGE;
    },
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, './api/ocr');
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { imageBase64: IMAGE });
      return jsonResponse({ lines: ['Hello!', 'Good', 'morning.'] });
    },
    translateBatchFn: async (segments, options) => {
      assert.deepEqual(segments.map(s => s.src), ['Hello!', 'Good morning.']);
      assert.equal(options.bookId, PARAMS.bookId);
      assert.equal(options.skipCache, true);
      assert.equal(options.disableNewTerms, true);
      assert.equal(options.autoUpdateSummary, false);
      assert.deepEqual(options.glossaryItems, makeContext().glossaryItems);
      return { model: FIRST, items: [
        { id: 'b0', vi: 'Xin chào!' }, { id: 'b1', vi: 'Chào buổi sáng.' },
      ] };
    },
  });
  const result = await translateComicPage({ ...PARAMS, blob: IMAGE, deps });
  assert.equal(calls, 1);
  assert.equal(result.cached, false);
  assert.equal(result.items.length, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].manual, false);
  assert.equal(writes[0].chapterId, 'comic:vol-2');
  assert.equal(writes[0].key, result.key);
  assert.deepEqual(JSON.parse(writes[0].dst).items, result.items);
  const cached = await getCachedComicPageTranslation(PARAMS, deps);
  assert.deepEqual(cached.items, result.items);
});

test('RapidOCR rỗng không gọi dịch và không ghi cache', async () => {
  const { deps, writes } = makeDeps({
    fetchImpl: async () => jsonResponse({ lines: [' ', '*'] }),
    translateBatchFn: () => assert.fail('Không có lời thoại để dịch'),
  });
  const result = await translateComicPage({ ...PARAMS, deps });
  assert.deepEqual(result.items, []);
  assert.equal(result.model, 'rapidocr');
  assert.equal(writes.length, 0);
});

test('RapidOCR 503 hoặc lỗi mạng có hướng dẫn Vision BYOK', async () => {
  for (const fetchImpl of [
    async () => jsonResponse({}, 503),
    async () => { throw new TypeError('Failed to fetch'); },
  ]) {
    const { deps } = makeDeps({ fetchImpl });
    await assert.rejects(translateComicPage({ ...PARAMS, deps }),
      /rapidocr-onnxruntime.*Vision BYOK/);
  }
});

test('Vision thiếu API key báo lỗi trước khi mã hóa ảnh', async () => {
  const { deps } = makeDeps({
    getApiKeyFn: () => ' ',
    encodeBlobFn: () => assert.fail('Không được mã hóa ảnh khi thiếu key'),
  });
  await assert.rejects(
    translateComicPage({ ...PARAMS, mode: 'vision', deps }),
    /Chưa có API key Gemini.*Cài đặt/,
  );
});

test('Vision HTTP 429 tự fallback bằng engine thật và ghi đúng model', async () => {
  const attempted = [];
  const { deps, writes } = makeDeps({
    encodeBlobFn: async (_, options) => {
      assert.deepEqual(options, { maxDim: 1280, quality: 0.82 });
      return IMAGE;
    },
    fetchImpl: async (url, init) => {
      const model = String(url).match(/models\/([^:?/]+)/)?.[1];
      attempted.push(model);
      const body = JSON.parse(init.body);
      const request = JSON.stringify(body);
      assert.ok(request.includes('Alice'));
      assert.ok(request.includes('box_2d'));
      assert.ok(request.includes(IMAGE));
      if (attempted.length === 1) {
        return jsonResponse({
          error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
        }, 429);
      }
      return geminiResponse();
    },
  });
  const chain = resolveFallbackChain(makeContext().prefs, 'gemini');
  assert.ok(chain.length >= 2, 'Cần ít nhất hai model để kiểm thử fallback');
  const result = await translateComicPage({ ...PARAMS, mode: 'vision', deps });
  assert.deepEqual(attempted, chain.slice(0, 2));
  assert.equal(result.model, attempted[1]);
  assert.deepEqual(result.items, ITEMS);
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0].dst).model, attempted[1]);
});

test('Vision che khóa bí mật trong lỗi HTTP, không ghi cache lỗi', async () => {
  const err = Object.assign(
    new Error(`HTTP 403 https://example.invalid/generate?key=${SECRET}`),
    { status: 403, model: SECOND, provider: 'gemini' },
  );
  assert.ok(!formatTranslateErrorMessage(err).includes(SECRET));
  const { deps, writes } = makeDeps({
    fetchImpl: async () => jsonResponse({
      error: { code: 403, message: `Invalid API key: ${SECRET}` },
    }, 403),
  });
  await assert.rejects(
    translateComicPage({ ...PARAMS, mode: 'vision', force: true, deps }),
    error => {
      assert.ok(error.message.length > 0);
      assert.ok(!error.message.includes(SECRET), 'Thông báo lỗi làm lộ API key');
      return true;
    },
  );
  assert.equal(writes.length, 0);
});

test('loadComicTranslateContext kế thừa profile Sách/Bộ và lọc memory theo targetLang/deleted', async () => {
  assert.equal(listMemory.length, 2);
  let capturedMemArgs = null;
  let capturedGlossaryArgs = null;

  const ctx = await loadComicTranslateContext(
    {
      bookId: 'book-comic-9',
      bookMeta: {
        id: 'book-comic-9',
        seriesId: 'ser-1',
        translatePrefs: {
          provider: 'gemini',
          model: 'gemini-3.6-flash',
          styleNote: 'Thoại ngắn gọn, tự nhiên.',
          pronounPairs: [{ from: 'Minh', to: 'Lan', self: 'tôi', call: 'cậu' }],
        },
      },
      seriesMeta: {
        id: 'ser-1',
        translatePrefs: {
          genre: 'xianxia',
          targetLang: 'vi',
          styleNote: 'Giữ sắc thái cổ trang.',
          pronounPairs: [{ from: 'Sư phụ', to: 'Minh', self: 'vi sư', call: 'đồ nhi' }],
        },
      },
    },
    {
      getTranslatePrefsFn: () => ({
        provider: 'openrouter',
        targetLang: 'vi',
        models: { gemini: FIRST, openrouter: 'google/gemini-3.5-flash-lite' },
        fallbackModels: { gemini: [FIRST, SECOND] },
        batchDelayMs: 0,
      }),
      getGlossaryFn: async (bid, sid) => {
        capturedGlossaryArgs = [bid, sid];
        return [{ src: '青雲宗', dst: 'Thanh Vân Tông' }];
      },
      listMemoryFn: async (bid, targetLang) => {
        capturedMemArgs = [bid, targetLang];
        return [
          { kind: 'summary', text: 'Bản đã xóa', deleted: true, updatedAt: 999 },
          { kind: 'summary', text: 'Bản đang chờ', pending: true, updatedAt: 888 },
          { kind: 'summary', text: 'Minh vừa gia nhập Thanh Vân Tông.', deleted: false, updatedAt: 500 },
        ];
      },
    },
  );

  assert.deepEqual(capturedGlossaryArgs, ['book-comic-9', 'ser-1']);
  assert.deepEqual(capturedMemArgs, ['book-comic-9', 'vi']);
  assert.equal(ctx.prefs.provider, 'gemini');
  assert.equal(ctx.prefs.model, 'gemini-3.6-flash');
  assert.equal(ctx.prefs.genre, 'xianxia');
  assert.equal(ctx.prefs.styleNote, 'Thoại ngắn gọn, tự nhiên.');
  assert.equal(ctx.prefs.pronounPairs.length, 2);
  assert.equal(ctx.storySummary, 'Minh vừa gia nhập Thanh Vân Tông.');
});

test('Vision dùng context thật (không mock loadContextFn) gửi đúng model & ngữ cảnh Sách/Bộ', async () => {
  let usedModel = '';
  let sentBody = '';
  const { deps, writes } = makeDeps({
    loadContextFn: undefined,
    getTranslatePrefsFn: () => ({
      provider: 'gemini',
      targetLang: 'vi',
      models: { gemini: FIRST },
      fallbackModels: { gemini: [FIRST, SECOND] },
      batchDelayMs: 0,
    }),
    getGlossaryFn: async () => [{ src: 'Alice', dst: 'Alice' }],
    listMemoryFn: async (bid, lang) => {
      assert.equal(bid, PARAMS.bookId);
      assert.equal(lang, 'vi');
      return [{ kind: 'summary', text: 'Tóm tắt thực từ DB.', deleted: false, updatedAt: 100 }];
    },
    fetchImpl: async (url, init) => {
      usedModel = String(url).match(/models\/([^:?/]+)/)?.[1] || '';
      sentBody = init.body;
      return geminiResponse();
    },
  });

  const result = await translateComicPage({
    ...PARAMS,
    mode: 'vision',
    force: true,
    bookMeta: {
      id: PARAMS.bookId,
      translatePrefs: {
        provider: 'gemini',
        model: 'gemini-3.6-flash',
        styleNote: 'Giọng hài hước nhẹ.',
        pronounPairs: [{ from: 'Alice', to: 'Bob', self: 'tớ', call: 'cậu' }],
      },
    },
    seriesMeta: {
      translatePrefs: { genre: 'light-novel' },
    },
    deps,
  });

  assert.equal(usedModel, 'gemini-3.6-flash');
  assert.equal(result.model, 'gemini-3.6-flash');
  assert.ok(sentBody.includes('Tóm tắt thực từ DB.'));
  assert.ok(sentBody.includes('Giọng hài hước nhẹ.'));
  assert.ok(sentBody.includes('Light Novel'));
  assert.ok(sentBody.includes('Alice'));
  assert.ok(sentBody.includes('tớ'));
  assert.equal(writes.length, 1);
});
