// Unit tests for Step 13: Global FIFO Pacer, HTTP 429 smart fallback/cooldown, and error formatting
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const {
  DEFAULT_FALLBACK_MODELS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  getLlmPaceKey,
  acquireLlmSlot,
  getModelCooldownRemainingMs,
  setModelCooldown,
  resetLlmSchedulerState,
  executeWithRetryAndFallback,
  callGemini,
  translateBatch,
  translateText,
  explainTermWithAI,
  formatTranslateErrorMessage,
  formatFallbackNotice
} = await import('../js/translate.js');

function okGeminiRes(text) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

// 1. Default Gemini fallback chain includes GA gemini-3.1-flash-lite
assert.deepEqual(DEFAULT_FALLBACK_MODELS.gemini, [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash'
]);

// 2. Pace keys isolate custom/ollama by origin while grouping provider calls
assert.equal(getLlmPaceKey('gemini'), 'gemini');
assert.equal(getLlmPaceKey('custom', 'https://api.groq.com/openai/v1'), 'custom::https://api.groq.com');
assert.equal(getLlmPaceKey('custom', 'https://api.cerebras.ai/v1'), 'custom::https://api.cerebras.ai');
assert.equal(getLlmPaceKey('ollama', '', 'http://127.0.0.1:11434'), 'ollama::http://127.0.0.1:11434');

// 3. Fake-clock FIFO pacer: 3 concurrent calls with batchDelayMs=8000 stay >=8000ms apart
{
  resetLlmSchedulerState();
  let now = 1000;
  const nowFn = () => now;
  const sleeps = [];
  const sleepFn = async (ms) => {
    sleeps.push(ms);
    await Promise.resolve();
    now += ms;
  };
  const dispatched = [];
  await Promise.all([
    acquireLlmSlot('gemini', 8000, { nowFn, sleepFn }).then(() => dispatched.push(now)),
    acquireLlmSlot('gemini', 8000, { nowFn, sleepFn }).then(() => dispatched.push(now)),
    acquireLlmSlot('gemini', 8000, { nowFn, sleepFn }).then(() => dispatched.push(now))
  ]);
  assert.deepEqual(dispatched, [1000, 9000, 17000]);
  assert.deepEqual(sleeps, [8000, 8000]);
}

// 4. Aborting a queued waiter must not block subsequent callers
{
  resetLlmSchedulerState();
  const ac = new AbortController();
  const p1 = acquireLlmSlot('gemini', 40);
  const p2 = acquireLlmSlot('gemini', 40, { signal: ac.signal });
  const p3 = acquireLlmSlot('gemini', 40);
  ac.abort();
  await p1;
  await assert.rejects(p2, { name: 'AbortError' });
  await p3;
}

// 5. Real end-to-end pacing across concurrent translateBatch + translateText + explainTermWithAI
{
  resetLlmSchedulerState();
  const dispatchTimes = [];
  const fakeFetch = async (url, init) => {
    dispatchTimes.push(Date.now());
    const body = JSON.parse(init.body || '{}');
    const userText = body?.contents?.[0]?.parts?.[0]?.text || '';
    if (userText.includes('"items"') || userText.includes('"id"')) {
      return okGeminiRes(JSON.stringify({ items: [{ id: '1', vi: 'Xin chào' }], new_terms: [] }));
    }
    return okGeminiRes('Xin chào');
  };

  await Promise.all([
    translateBatch([{ id: '1', text: 'Hello world' }], {
      provider: 'gemini',
      apiKey: 'dummy-key',
      model: 'gemini-3.5-flash-lite',
      batchDelayMs: 65,
      skipCache: true,
      skipGlossary: true,
      autoLearnGlossary: false,
      fetchImpl: fakeFetch,
      retryDelays: []
    }),
    translateText('Good morning', {
      provider: 'gemini',
      apiKey: 'dummy-key',
      model: 'gemini-3.5-flash-lite',
      batchDelayMs: 65,
      skipCache: true,
      skipGlossary: true,
      fetchImpl: fakeFetch,
      retryDelays: []
    }),
    explainTermWithAI('Hello', 'Hello world', {
      provider: 'gemini',
      apiKey: 'dummy-key',
      model: 'gemini-3.5-flash-lite',
      batchDelayMs: 65,
      fetchImpl: fakeFetch
    })
  ]);

  assert.equal(dispatchTimes.length, 3);
  const gap1 = dispatchTimes[1] - dispatchTimes[0];
  const gap2 = dispatchTimes[2] - dispatchTimes[1];
  // Allow modest JS timer scheduling jitter below 65ms while still proving no 0ms burst
  assert.ok(gap1 >= 50, `Expected gap1 >= 50ms, got ${gap1}ms`);
  assert.ok(gap2 >= 50, `Expected gap2 >= 50ms, got ${gap2}ms`);
}

// 6. HTTP 429 skips retrying model 1, sets >=60s cooldown, jumps directly to model 2 once
{
  resetLlmSchedulerState();
  const clock = { t: 5000 };
  const nowFn = () => clock.t;
  const calls = [];
  const retries = [];
  const fallbacks = [];

  const res = await executeWithRetryAndFallback(async (model) => {
    calls.push(model);
    if (model === 'gemini-3.5-flash-lite') {
      const err = new Error('Gemini HTTP 429: Quota exceeded');
      err.status = 429;
      throw err;
    }
    return `ok:${model}`;
  }, {
    models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash'],
    retryDelays: [2000, 4000, 8000],
    paceKey: 'gemini',
    nowFn,
    sleepFn: async (ms) => { clock.t += ms; },
    onRetry: (r) => retries.push(r),
    onFallback: (f) => fallbacks.push(f)
  });

  assert.equal(res.out, 'ok:gemini-3.1-flash-lite');
  assert.equal(res.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calls, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.equal(retries.length, 0);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].fromModel, 'gemini-3.5-flash-lite');
  assert.equal(fallbacks[0].toModel, 'gemini-3.1-flash-lite');
  assert.equal(fallbacks[0].status, 429);
  assert.ok(getModelCooldownRemainingMs('gemini', 'gemini-3.5-flash-lite', nowFn) >= DEFAULT_RATE_LIMIT_COOLDOWN_MS);

  // Subsequent call skips cooldown-active model 1 without hitting it
  calls.length = 0;
  fallbacks.length = 0;
  const res2 = await executeWithRetryAndFallback(async (model) => {
    calls.push(model);
    return `ok:${model}`;
  }, {
    models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
    paceKey: 'gemini',
    nowFn,
    onFallback: (f) => fallbacks.push(f)
  });
  assert.deepEqual(calls, ['gemini-3.1-flash-lite']);
  assert.equal(res2.out, 'ok:gemini-3.1-flash-lite');
  assert.equal(fallbacks[0].skippedCooldown, true);

  // After cooldown expires, model 1 becomes eligible again
  clock.t += DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  assert.equal(getModelCooldownRemainingMs('gemini', 'gemini-3.5-flash-lite', nowFn), 0);
}

// 7. All models in cooldown fails fast with 429 + model name + remaining seconds
{
  resetLlmSchedulerState();
  const clock = { t: 1000 };
  const nowFn = () => clock.t;
  setModelCooldown('gemini', 'm1', 90_000, nowFn);
  setModelCooldown('gemini', 'm2', 60_000, nowFn);

  let called = false;
  await assert.rejects(
    executeWithRetryAndFallback(async () => {
      called = true;
      return 'never';
    }, {
      models: ['m1', 'm2'],
      paceKey: 'gemini',
      nowFn
    }),
    (err) => err.status === 429 && err.model === 'm2' && /60s/.test(err.message)
  );
  assert.equal(called, false);
}

// 8. HTTP 503 still retries with exponential backoff [2000, 4000, 8000]
{
  resetLlmSchedulerState();
  const retryDelaysSeen = [];
  const attempts = [];
  const out = await executeWithRetryAndFallback(async (model, attempt) => {
    attempts.push(attempt);
    if (attempt < 2) {
      const err = new Error('Unavailable');
      err.status = 503;
      throw err;
    }
    return 'recovered';
  }, {
    models: ['gemini-3.5-flash-lite'],
    retryDelays: [2000, 4000, 8000],
    paceKey: 'gemini',
    sleepFn: async () => {},
    onRetry: (r) => retryDelaysSeen.push(r.delayMs)
  });
  assert.equal(out.out, 'recovered');
  assert.deepEqual(attempts, [0, 1, 2]);
  assert.deepEqual(retryDelaysSeen, [2000, 4000]);
}

// 9. HTTP 401 aborts immediately without retry or fallback
{
  resetLlmSchedulerState();
  const calls = [];
  await assert.rejects(
    executeWithRetryAndFallback(async (model) => {
      calls.push(model);
      const err = new Error('Unauthorized');
      err.status = 401;
      throw err;
    }, {
      models: ['m1', 'm2'],
      paceKey: 'gemini'
    }),
    (err) => err.status === 401
  );
  assert.deepEqual(calls, ['m1']);
}

// 10. callGemini thinkingConfig 400 retry passes through beforeRequest twice, and parses Retry-After
{
  let beforeCalls = 0;
  let fetchCalls = 0;
  const gRes = await callGemini({
    apiKey: 'dummy',
    model: 'gemini-3.1-flash-lite',
    systemPrompt: 's',
    userPrompt: 'u',
    beforeRequest: async () => { beforeCalls++; },
    fetchImpl: async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown name thinkingConfig' } }),
          { status: 400 }
        );
      }
      return okGeminiRes('Xin chào');
    }
  });
  assert.equal(gRes.text, 'Xin chào');
  assert.equal(fetchCalls, 2);
  assert.equal(beforeCalls, 2);

  await assert.rejects(
    callGemini({
      apiKey: 'dummy',
      model: 'gemini-3.1-flash-lite',
      systemPrompt: 's',
      userPrompt: 'u',
      fetchImpl: async () => new Response(
        JSON.stringify({ error: { message: 'Quota exceeded' } }),
        { status: 429, headers: { 'Retry-After': '75' } }
      )
    }),
    (err) => err.status === 429 && err.model === 'gemini-3.1-flash-lite' && err.retryAfterMs === 75_000
  );
}

// 11. formatTranslateErrorMessage & formatFallbackNotice sanity + secret masking
{
  const e = new Error('Bearer secret.jwt.token failed for ?key=abc123');
  e.status = 429;
  e.model = 'gemini-3.5-flash-lite';
  e.retryAfterMs = 60_000;
  const msg = formatTranslateErrorMessage(e);
  assert.match(msg, /gemini-3\.5-flash-lite/);
  assert.match(msg, /429/);
  assert.match(msg, /60s/);
  assert.ok(!msg.includes('secret.jwt.token'));
  assert.ok(!msg.includes('abc123'));
  assert.match(
    formatFallbackNotice({ fromModel: 'gemini-3.5-flash-lite', toModel: 'gemini-3.1-flash-lite', status: 429 }),
    /gemini-3\.1-flash-lite.*429/
  );
}

console.log('RPM_PACER_TEST_OK');
