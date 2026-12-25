// Unit tests for Step 2: LLM CORS fallback proxy, origin cache, 429 fallback, abort & HTTP loopback exclusion.
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const tr = await import('../js/translate.js');

const DEPLOY_URL = 'https://api-cdn.deploy.com/api/v1';
const MODEL_MAIN = 'deepseek-ai/deepseek-v4.1-flash-1214';
const MODEL_FALLBACK = 'zai-org/glm-5.3-flash';

function makeRes(status, bodyObj, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(String(name || '').toLowerCase()) ?? null
    },
    async json() {
      return bodyObj;
    },
    async text() {
      return JSON.stringify(bodyObj);
    }
  };
}

// 1. Deploy preset exists & CORS fallback caches origin for subsequent requests
tr.resetLlmCorsProxyCache();
let fetchCalls = 0;
let proxyCalls = 0;
const corsFetch = async () => {
  fetchCalls += 1;
  throw new TypeError('Failed to fetch');
};
const okProxy = async ({ url, headers, body }) => {
  proxyCalls += 1;
  assert.equal(url, `${DEPLOY_URL}/chat/completions`);
  assert.equal(headers.Authorization, 'Bearer secret-deploy-key');
  assert.equal(body.model, MODEL_MAIN);
  return makeRes(200, { choices: [{ message: { content: 'Xin chào' } }] });
};

const test1 = await tr.testProvider({
  provider: 'custom',
  apiKey: 'secret-deploy-key',
  customBaseUrl: DEPLOY_URL,
  model: MODEL_MAIN,
  batchDelayMs: 0,
  fetchImpl: corsFetch,
  proxyImpl: okProxy
});
assert.equal(test1.ok, true);
assert.equal(fetchCalls, 1);
assert.equal(proxyCalls, 1);

// Second call on same origin skips failed direct fetch and goes straight through proxy
const test2 = await tr.testProvider({
  provider: 'custom',
  apiKey: 'secret-deploy-key',
  customBaseUrl: DEPLOY_URL,
  model: MODEL_MAIN,
  batchDelayMs: 0,
  fetchImpl: corsFetch,
  proxyImpl: okProxy
});
assert.equal(test2.ok, true);
assert.equal(fetchCalls, 1, 'Expected cached CORS origin to skip direct fetch');
assert.equal(proxyCalls, 2);

// 2. Upstream 429 with Retry-After via proxy triggers fallback model
tr.resetLlmCorsProxyCache();
const seenModels = [];
const fallbackProxy = async ({ body }) => {
  seenModels.push(body.model);
  if (body.model === MODEL_MAIN) {
    return makeRes(
      429,
      { error: { message: 'rate limit secret-deploy-key' } },
      { 'Retry-After': '45' }
    );
  }
  return makeRes(200, { choices: [{ message: { content: 'Một thư viện yên tĩnh.' } }] });
};
const outFallback = await tr.translateText('A quiet library.', {
  provider: 'custom',
  apiKey: 'secret-deploy-key',
  customBaseUrl: DEPLOY_URL,
  model: MODEL_MAIN,
  fallbackModels: [MODEL_FALLBACK],
  batchDelayMs: 0,
  skipCache: true,
  bookId: '_test_proxy_fb',
  updateStorySummary: false,
  retryDelays: [],
  fetchImpl: corsFetch,
  proxyImpl: fallbackProxy
});
assert.equal(outFallback.model, MODEL_FALLBACK);
assert.equal(outFallback.fallbackUsed, true);
assert.deepEqual(seenModels, [MODEL_MAIN, MODEL_FALLBACK]);

// 3. AbortError must NOT fall back to proxy
tr.resetLlmCorsProxyCache();
tr.resetLlmSchedulerState();
let abortProxyCalled = false;
const abortFetch = async () => {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  throw err;
};
const abortProxy = async () => {
  abortProxyCalled = true;
  return makeRes(200, { choices: [{ message: { content: 'no' } }] });
};
await assert.rejects(
  () => tr.translateText('Hello', {
    provider: 'custom',
    apiKey: 'k',
    customBaseUrl: DEPLOY_URL,
    model: MODEL_MAIN,
    batchDelayMs: 0,
    skipCache: true,
    bookId: '_test_proxy_abort',
    updateStorySummary: false,
    retryDelays: [],
    fetchImpl: abortFetch,
    proxyImpl: abortProxy
  }),
  (err) => err?.name === 'AbortError'
);
assert.equal(abortProxyCalled, false);

// 4. HTTP loopback must NEVER call proxy
tr.resetLlmCorsProxyCache();
let loopbackProxyCalled = false;
const loopbackRes = await tr.testProvider({
  provider: 'custom',
  apiKey: 'k',
  customBaseUrl: 'http://127.0.0.1:8080/v1',
  model: 'local-model',
  batchDelayMs: 0,
  fetchImpl: corsFetch,
  proxyImpl: async () => {
    loopbackProxyCalled = true;
    return makeRes(200, { choices: [{ message: { content: 'should not happen' } }] });
  }
});
assert.equal(loopbackRes.ok, false);
assert.equal(loopbackProxyCalled, false);
assert.match(loopbackRes.error, /CORS|Mo-TieuThuVien\.bat/i);

console.log('test_llm_proxy_client.mjs: OK (4/4)');
