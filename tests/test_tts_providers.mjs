// Unit tests for multi-provider TTS adapters (Phase 20 · Step 20.2)
import assert from 'node:assert/strict';
import {
  TTS_PROVIDERS,
  GOOGLE_TTS_VOICES,
  GEMINI_TTS_MODELS,
  GEMINI_TTS_VOICES,
  OPENAI_TTS_VOICES,
  loadCustomTtsConfig,
  saveCustomTtsConfig,
  splitGoogleTtsChunks,
  stripId3v2Header,
  concatMp3Chunks,
  pcm16ToWavBytes,
  extractGeminiAudioFromResponse,
  buildGeminiTtsStylePrompt,
  resolveOpenAiTtsEndpoint,
  maskTtsErrorMessage,
  synthesizeGeminiTts,
  synthesizeOpenAiTts
} from '../js/tts-providers.js';

// 1. Provider & voice catalogs
assert.deepEqual(TTS_PROVIDERS, ['edge', 'google', 'gemini', 'openai', 'device']);
assert.ok(GOOGLE_TTS_VOICES.some((v) => v.id === 'vi'));
assert.ok(GEMINI_TTS_MODELS.includes('gemini-3.8-flash-lite-tts'));
assert.ok(GEMINI_TTS_MODELS.includes('gemini-3.8-flash-tts'));
assert.ok(GEMINI_TTS_VOICES.some((v) => v.id === 'Kore'));
assert.ok(OPENAI_TTS_VOICES.some((v) => v.id === 'alloy'));

// 2. Custom TTS config persists non-secret fields only
{
  const prevLS = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); }
  };
  try {
    assert.equal(loadCustomTtsConfig().geminiModel, 'gemini-3.8-flash-lite-tts');
    saveCustomTtsConfig({
      geminiModel: 'gemini-3.8-flash-tts',
      openaiBaseUrl: 'http://127.0.0.1:8880/v1',
      openaiModel: 'kokoro',
      openaiCustomVoice: 'af_heart',
      apiKey: 'should-never-persist'
    });
    const raw = store.get('ttv.ttsCustomCfg') || '';
    assert.ok(!raw.includes('should-never-persist'), 'Custom TTS config must never store secrets');
    const loaded = loadCustomTtsConfig();
    assert.equal(loaded.geminiModel, 'gemini-3.8-flash-tts');
    assert.equal(loaded.openaiBaseUrl, 'http://127.0.0.1:8880/v1');
    assert.equal(loaded.openaiModel, 'kokoro');
    assert.equal(loaded.openaiCustomVoice, 'af_heart');
  } finally {
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  }
}

// 3. Google TTS chunk splitter: Vietnamese & CJK long strings stay <= 180 chars without losing text
{
  const viLong = 'Hắn bước chậm rãi qua cổng thành cũ kỹ, gió chiều thổi nhẹ làm lay động tà áo xanh. '.repeat(6).trim();
  const viChunks = splitGoogleTtsChunks(viLong, 180);
  assert.ok(viChunks.length >= 3);
  viChunks.forEach((c) => assert.ok(c.length > 0 && c.length <= 180, `Chunk too long: ${c.length}`));
  assert.equal(viChunks.join(' ').replace(/\s+/g, ' '), viLong.replace(/\s+/g, ' '));

  const cjkLong = '今天天气非常好我们一起去图书馆看书学习吧'.repeat(18);
  const cjkChunks = splitGoogleTtsChunks(cjkLong, 180);
  assert.ok(cjkChunks.length >= 2);
  cjkChunks.forEach((c) => assert.ok(c.length > 0 && c.length <= 180));
  assert.equal(cjkChunks.join(''), cjkLong);
}

// 4. ID3v2 stripping & MP3 concatenation
{
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 1, 2, 3, 4]);
  const frame1 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0xaa]);
  const frame2 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0xbb]);
  const c1 = new Uint8Array([...id3, ...frame1]);
  const c2 = new Uint8Array([...id3, ...frame2]);
  assert.deepEqual(Array.from(stripId3v2Header(c2)), Array.from(frame2));
  const merged = concatMp3Chunks([c1, c2]);
  assert.equal(merged.length, c1.length + frame2.length);
  assert.deepEqual(Array.from(merged.subarray(merged.length - frame2.length)), Array.from(frame2));
}

// 5. PCM16 -> WAV header wrapping (and passthrough for existing RIFF)
{
  const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
  const wav = pcm16ToWavBytes(pcm, 24000, 1);
  assert.equal(wav.length, 44 + pcm.length);
  const ascii = (start, len) => String.fromCharCode(...wav.subarray(start, start + len));
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(ascii(36, 4), 'data');
  const dv = new DataView(wav.buffer);
  assert.equal(dv.getUint32(24, true), 24000);
  assert.equal(dv.getUint16(22, true), 1);
  assert.equal(dv.getUint32(40, true), pcm.length);
  // Already RIFF -> returned verbatim
  assert.equal(pcm16ToWavBytes(wav, 24000, 1), wav);
}

// 6. Gemini audio response parser (Interactions steps[], compact outputs[], legacy candidates[])
{
  const fromSteps = extractGeminiAudioFromResponse({
    steps: [
      { type: 'user_input', content: [{ type: 'text', text: 'hi' }] },
      { type: 'model_output', content: [{ type: 'audio', data: 'QUJD', mime_type: 'audio/wav' }] }
    ]
  });
  assert.deepEqual(fromSteps, { data: 'QUJD', mimeType: 'audio/wav' });

  const fromOutputs = extractGeminiAudioFromResponse({
    outputs: [{ type: 'audio', data: 'REVF', mime_type: 'audio/l16;rate=24000' }]
  });
  assert.deepEqual(fromOutputs, { data: 'REVF', mimeType: 'audio/l16;rate=24000' });

  const fromLegacy = extractGeminiAudioFromResponse({
    candidates: [{ content: { parts: [{ inlineData: { data: 'R0hJ', mimeType: 'audio/pcm' } }] } }]
  });
  assert.deepEqual(fromLegacy, { data: 'R0hJ', mimeType: 'audio/pcm' });
  assert.equal(extractGeminiAudioFromResponse({}), null);
}

// 7. OpenAI / Custom TTS endpoint validation
{
  assert.deepEqual(resolveOpenAiTtsEndpoint(''), {
    ok: true,
    url: 'https://api.openai.com/v1/audio/speech',
    isLocal: false,
    error: ''
  });
  assert.deepEqual(resolveOpenAiTtsEndpoint('https://proxy.example.com/v1/'), {
    ok: true,
    url: 'https://proxy.example.com/v1/audio/speech',
    isLocal: false,
    error: ''
  });
  assert.deepEqual(resolveOpenAiTtsEndpoint('http://127.0.0.1:8880/v1'), {
    ok: true,
    url: 'http://127.0.0.1:8880/v1/audio/speech',
    isLocal: true,
    error: ''
  });
  assert.equal(resolveOpenAiTtsEndpoint('http://evil.example.com/v1').ok, false);
  assert.equal(resolveOpenAiTtsEndpoint('https://user:pass@api.openai.com/v1').ok, false);
  assert.equal(resolveOpenAiTtsEndpoint('https://api.openai.com/v1?key=123').ok, false);
}

// 8. Secret masking & style hint helper
{
  const masked = maskTtsErrorMessage(
    'Failed with AIzaSyDUMMY1234567890abcdef and sk-testsecret9876543210 plus my-custom-secret-key',
    ['my-custom-secret-key']
  );
  assert.ok(!masked.includes('AIzaSyDUMMY'));
  assert.ok(!masked.includes('sk-testsecret'));
  assert.ok(!masked.includes('my-custom-secret-key'));
  assert.ok(buildGeminiTtsStylePrompt('xianxia', 'dialogue-intense').includes('epic'));
}

// 9. Mocked synthesizeGeminiTts & synthesizeOpenAiTts requests
{
  // Missing API key throws friendly error with code 'missing_key'
  await assert.rejects(
    () => synthesizeGeminiTts({ text: 'Xin chào', apiKey: '' }),
    (err) => err?.code === 'missing_key'
  );
  await assert.rejects(
    () => synthesizeOpenAiTts({ text: 'Xin chào', baseUrl: '', apiKey: '' }),
    (err) => err?.code === 'missing_key'
  );

  // Gemini Interactions request shape & PCM -> WAV wrapping
  let gemCall = null;
  const fakePcmB64 = Buffer.from(new Uint8Array(128).fill(1)).toString('base64');
  const gemOut = await synthesizeGeminiTts({
    text: 'Chào bạn!',
    voice: 'Puck',
    model: 'gemini-3.8-flash-lite-tts',
    style: 'warm',
    apiKey: 'AIzaSyTESTKEY000000000000',
    fetchImpl: async (url, init) => {
      gemCall = { url, init };
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            steps: [{ type: 'model_output', content: [{ type: 'audio', data: fakePcmB64, mime_type: 'audio/l16;rate=24000' }] }]
          };
        }
      };
    }
  });
  assert.equal(gemCall.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(gemCall.init.headers['x-goog-api-key'], 'AIzaSyTESTKEY000000000000');
  const gemBody = JSON.parse(gemCall.init.body);
  assert.equal(gemBody.model, 'gemini-3.8-flash-lite-tts');
  assert.equal(gemBody.response_format.type, 'audio');
  assert.equal(gemBody.generation_config.speech_config[0].voice, 'Puck');
  assert.ok(gemOut.url.startsWith('blob:'));
  URL.revokeObjectURL(gemOut.url);

  // OpenAI / Kokoro local request (no API key required for 127.0.0.1)
  let oaiCall = null;
  const fakeMp3 = new Uint8Array(128).fill(0x55);
  const oaiOut = await synthesizeOpenAiTts({
    text: 'Hello Kokoro',
    voice: 'af_heart',
    model: 'kokoro',
    speed: 1.25,
    baseUrl: 'http://127.0.0.1:8880/v1',
    apiKey: '',
    fetchImpl: async (url, init) => {
      oaiCall = { url, init };
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : null) },
        async arrayBuffer() { return fakeMp3.buffer; }
      };
    }
  });
  assert.equal(oaiCall.url, 'http://127.0.0.1:8880/v1/audio/speech');
  assert.equal(oaiCall.init.headers.Authorization, undefined);
  const oaiBody = JSON.parse(oaiCall.init.body);
  assert.equal(oaiBody.voice, 'af_heart');
  assert.equal(oaiBody.speed, 1.25);
  assert.ok(oaiOut.url.startsWith('blob:'));
  URL.revokeObjectURL(oaiOut.url);
}

console.log('TTS_PROVIDERS_TEST_OK');
