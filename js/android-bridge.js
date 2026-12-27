/* Tiểu Thư Viện — Optional Android WebView Bridge Adapter
 * Pure no-op / browser-fallback on Web & PWA so desktop and mobile browsers remain unchanged.
 */

let reqCounter = 0;

function nextReqId(prefix) {
  reqCounter += 1;
  return `${prefix}_${Date.now()}_${reqCounter}`;
}

export function isAndroidApp() {
  try {
    return typeof window !== 'undefined' &&
      typeof window.TtvAndroid?.isAndroidApp === 'function' &&
      Boolean(window.TtvAndroid.isAndroidApp());
  } catch (_) {
    return false;
  }
}

export function getAndroidVersion() {
  if (!isAndroidApp()) return null;
  try {
    const raw = window.TtvAndroid.getVersionJson?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      versionCode: Number(parsed?.versionCode) || 0,
      versionName: String(parsed?.versionName || '1.0.0')
    };
  } catch (_) {
    return null;
  }
}

function uint8ToBase64(bytes) {
  const CHUNK = 0x8000; // 32 KB chunks avoid call stack overflow on large EPUBs
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    bin += String.fromCharCode.apply(null, slice);
  }
  return btoa(bin);
}

function base64ToUint8(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const WEB_SOURCE_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const ANDROID_SOURCE_FILE_MAX_BYTES = 15 * 1024 * 1024;

function waitForNativeEvent(eventName, requestId, timeoutMs, timeoutError) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener(eventName, onEvent);
      reject(new Error(timeoutError));
    }, timeoutMs);

    function onEvent(ev) {
      const detail = ev?.detail;
      if (!detail || detail.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener(eventName, onEvent);
      resolve(detail);
    }

    window.addEventListener(eventName, onEvent);
  });
}

function browserDownloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { fileName, bytes: blob.size, via: 'browser', cancelled: false };
}

export async function saveTextFile(content, fileName, mimeType = 'text/plain;charset=utf-8') {
  const text = String(content ?? '');
  if (!isAndroidApp()) {
    const blob = new Blob([text], { type: mimeType });
    return browserDownloadBlob(blob, fileName);
  }

  const requestId = nextReqId('save');
  const wait = waitForNativeEvent(
    'ttv-native-save-result',
    requestId,
    180_000,
    'Quá thời gian chờ hộp thoại lưu tệp trên Android'
  );
  window.TtvAndroid.saveFileText(requestId, fileName, mimeType, text);
  const detail = await wait;
  if (detail.cancelled) {
    return { fileName: detail.fileName || fileName, bytes: 0, via: 'android-saf', cancelled: true };
  }
  if (!detail.ok) {
    throw new Error(detail.error || 'Không thể lưu tệp trên Android');
  }
  return {
    fileName: detail.fileName || fileName,
    bytes: Number(detail.bytes) || new TextEncoder().encode(text).byteLength,
    via: 'android-saf',
    cancelled: false
  };
}

export async function saveBinaryFile(data, fileName, mimeType = 'application/octet-stream') {
  if (!isAndroidApp()) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType });
    return browserDownloadBlob(blob, fileName);
  }

  let bytes;
  if (data instanceof Uint8Array) {
    bytes = data;
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (data instanceof Blob) {
    bytes = new Uint8Array(await data.arrayBuffer());
  } else {
    bytes = new Uint8Array(data);
  }

  const requestId = nextReqId('saveb');
  const wait = waitForNativeEvent(
    'ttv-native-save-result',
    requestId,
    180_000,
    'Quá thời gian chờ hộp thoại lưu tệp trên Android'
  );
  window.TtvAndroid.saveFileBase64(requestId, fileName, mimeType, uint8ToBase64(bytes));
  const detail = await wait;
  if (detail.cancelled) {
    return { fileName: detail.fileName || fileName, bytes: 0, via: 'android-saf', cancelled: true };
  }
  if (!detail.ok) {
    throw new Error(detail.error || 'Không thể lưu tệp trên Android');
  }
  return {
    fileName: detail.fileName || fileName,
    bytes: Number(detail.bytes) || bytes.byteLength,
    via: 'android-saf',
    cancelled: false
  };
}

export async function androidWebDavRequest({ method, url, auth, depth, contentType, ifMatch, body }) {
  if (!isAndroidApp()) {
    throw new Error('Không chạy trong môi trường Android');
  }
  const requestId = nextReqId('dav');
  const payload = JSON.stringify({
    method,
    url,
    auth: auth || null,
    depth: depth !== undefined ? String(depth) : null,
    contentType: contentType || null,
    ifMatch: method === 'PUT' && ifMatch ? String(ifMatch) : null,
    body: method === 'PUT' && body !== undefined ? String(body) : null
  });
  const wait = waitForNativeEvent(
    'ttv-native-webdav-result',
    requestId,
    30_000,
    'Hết thời gian chờ phản hồi WebDAV trên Android'
  );
  window.TtvAndroid.webdavRequest(requestId, payload);
  const detail = await wait;
  if (!detail.ok) {
    throw new Error(detail.error || 'Không thể kết nối máy chủ WebDAV');
  }
  return {
    status: Number(detail.status) || 0,
    body: String(detail.body || ''),
    etag: String(detail.etag || ''),
    via: 'android-native'
  };
}

let sourceProxyAvailable = null;
let sourceProxyCheckedAt = 0;
const HEALTH_RETRY_TTL_MS = 30_000;

export async function isSourceProxyAvailable() {
  if (isAndroidApp()) return true;
  if (sourceProxyAvailable === true) return true;
  if (sourceProxyAvailable === false && Date.now() - sourceProxyCheckedAt < HEALTH_RETRY_TTL_MS) {
    return false;
  }
  sourceProxyCheckedAt = Date.now();
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (!res.ok) {
      sourceProxyAvailable = false;
      return false;
    }
    const data = await res.json();
    sourceProxyAvailable = Boolean(data?.source_proxy);
    return sourceProxyAvailable;
  } catch (_) {
    sourceProxyAvailable = false;
    return false;
  }
}

export async function androidSourceFetch({ url, charset = 'auto', accept, acceptLanguage, maxBytes } = {}) {
  if (!isAndroidApp()) {
    throw new Error('Không chạy trong môi trường Android');
  }
  const requestId = nextReqId('src');
  const payload = JSON.stringify({
    url: String(url || '').trim(),
    charset: charset || 'auto',
    accept: accept || null,
    acceptLanguage: acceptLanguage || null,
    maxBytes: Number(maxBytes) > 0 ? Number(maxBytes) : null
  });
  const wait = waitForNativeEvent(
    'ttv-native-source-result',
    requestId,
    30_000,
    'Hết thời gian chờ phản hồi từ nguồn truyện trên Android'
  );
  window.TtvAndroid.sourceFetch(requestId, payload);
  const detail = await wait;
  if (!detail.ok) {
    throw new Error(detail.error || 'Không thể tải nội dung từ nguồn truyện');
  }
  return {
    ok: true,
    status: Number(detail.status) || 0,
    finalUrl: String(detail.finalUrl || url || ''),
    contentType: String(detail.contentType || ''),
    charset: String(detail.charset || 'utf-8'),
    body: String(detail.body || ''),
    bytes: Number(detail.bytes) || 0,
    blocked: Boolean(detail.blocked),
    blockedKind: String(detail.blockedKind || ''),
    blockedMessage: String(detail.blockedMessage || ''),
    via: 'android-native'
  };
}

/**
 * Unified zero-log HTTPS GET fetcher for external reading sources:
 *  - Android APK: delegates to NativeHttpBridge (HTTPS-only, SSRF-guarded, charset-aware).
 *  - Local Web/PWA with server.py: delegates to POST ./api/source/fetch.
 */
export async function fetchExternalSource({ url, charset = 'auto', accept, acceptLanguage, maxBytes } = {}) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) throw new Error('Thiếu URL nguồn truyện');
  if (!/^https:\/\//i.test(cleanUrl)) {
    throw new Error('Chỉ cho phép tải nguồn truyện qua HTTPS để bảo mật');
  }

  if (isAndroidApp()) {
    return androidSourceFetch({ url: cleanUrl, charset, accept, acceptLanguage, maxBytes });
  }

  const hasProxy = await isSourceProxyAvailable();
  if (!hasProxy) {
    throw new Error(
      'Cần chạy server.py cục bộ (Mo-TieuThuVien.bat) hoặc dùng bản Android APK để tải nguồn truyện ngoài không bị chặn CORS.'
    );
  }

  const res = await fetch('./api/source/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: cleanUrl,
      charset: charset || 'auto',
      accept: accept || undefined,
      acceptLanguage: acceptLanguage || undefined,
      maxBytes: Number(maxBytes) > 0 ? Number(maxBytes) : undefined
    })
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error(`Proxy cục bộ trả về lỗi HTTP ${res.status}`);
  }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Không thể tải nguồn truyện (HTTP ${res.status})`);
  }
  return {
    ok: true,
    status: Number(data.status) || 0,
    finalUrl: String(data.finalUrl || cleanUrl),
    contentType: String(data.contentType || ''),
    charset: String(data.charset || 'utf-8'),
    body: String(data.body || ''),
    bytes: Number(data.bytes) || 0,
    blocked: Boolean(data.blocked),
    blockedKind: String(data.blockedKind || ''),
    blockedMessage: String(data.blockedMessage || ''),
    via: 'local-proxy'
  };
}

async function androidSourceFetchFile({ url, maxBytes = ANDROID_SOURCE_FILE_MAX_BYTES, signal } = {}) {
  if (!isAndroidApp() || typeof window.TtvAndroid?.sourceFetchFile !== 'function') {
    throw new Error('Bản Android hiện tại chưa hỗ trợ tải tệp trực tiếp.');
  }
  if (signal?.aborted) throw makeAbortError('Đã hủy tải tệp');
  const requestId = nextReqId('srcfile');
  const detail = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('ttv-native-source-file-result', onEvent);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onEvent = (ev) => {
      const d = ev?.detail;
      if (!d || d.requestId !== requestId || settled) return;
      settled = true;
      cleanup();
      resolve(d);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError('Đã hủy tải tệp'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Hết thời gian chờ tải tệp từ nguồn ngoài trên Android'));
    }, 60_000);
    window.addEventListener('ttv-native-source-file-result', onEvent);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      window.TtvAndroid.sourceFetchFile(requestId, JSON.stringify({
        url: String(url || '').trim(),
        maxBytes: Math.min(Number(maxBytes) || ANDROID_SOURCE_FILE_MAX_BYTES, ANDROID_SOURCE_FILE_MAX_BYTES)
      }));
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });
  if (!detail?.ok) {
    throw new Error(detail?.error || 'Không thể tải tệp từ nguồn ngoài');
  }
  const bytes = detail.base64 ? base64ToUint8(detail.base64) : new Uint8Array(0);
  return {
    ok: true,
    blocked: Boolean(detail.blocked),
    blockedKind: String(detail.blockedKind || ''),
    blockedMessage: String(detail.blockedMessage || ''),
    isHtmlPage: Boolean(detail.isHtmlPage),
    url: String(detail.finalUrl || url || ''),
    fileName: String(detail.fileName || 'novel.txt'),
    contentType: String(detail.contentType || 'application/octet-stream'),
    bytes,
    size: bytes.byteLength,
    via: 'android-native'
  };
}

/**
 * Unified zero-log HTTPS binary file fetcher (.txt/.zip/.epub):
 *  - Android APK: <= 15 MB via NativeHttpBridge.fetchFile.
 *  - Local Web/PWA with server.py: <= 20 MB via POST ./api/source/file with streaming progress.
 */
export async function fetchExternalSourceFile({ url, maxBytes, signal, onProgress } = {}) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || !/^https:\/\//i.test(cleanUrl)) {
    throw new Error('URL tệp phải bắt đầu bằng https:// để bảo mật.');
  }
  if (signal?.aborted) throw makeAbortError('Đã hủy tải tệp');

  if (isAndroidApp()) {
    onProgress?.({ loaded: 0, total: 0, fraction: 0.2 });
    const res = await androidSourceFetchFile({
      url: cleanUrl,
      maxBytes: Math.min(Number(maxBytes) || ANDROID_SOURCE_FILE_MAX_BYTES, ANDROID_SOURCE_FILE_MAX_BYTES),
      signal
    });
    onProgress?.({ loaded: res.size, total: res.size, fraction: 1 });
    return res;
  }

  const hasProxy = await isSourceProxyAvailable();
  if (!hasProxy) {
    throw new Error(
      'Cần chạy server.py cục bộ (Mo-TieuThuVien.bat) hoặc dùng bản Android APK để tải tệp trực tiếp không bị chặn CORS.'
    );
  }

  const capped = Math.min(Number(maxBytes) || WEB_SOURCE_FILE_MAX_BYTES, WEB_SOURCE_FILE_MAX_BYTES);
  const res = await fetch('./api/source/file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: cleanUrl, maxBytes: capped }),
    signal
  });

  const ctype = String(res.headers.get('content-type') || '').toLowerCase();
  if (ctype.includes('application/json')) {
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Không thể tải tệp (HTTP ${res.status})`);
    }
    return {
      ok: true,
      blocked: Boolean(data.blocked),
      blockedKind: String(data.blockedKind || ''),
      blockedMessage: String(data.blockedMessage || ''),
      isHtmlPage: Boolean(data.isHtmlPage),
      url: String(data.finalUrl || cleanUrl),
      fileName: '',
      contentType: String(data.contentType || ''),
      bytes: new Uint8Array(0),
      size: 0,
      via: 'local-proxy'
    };
  }

  if (!res.ok) {
    throw new Error(`Không thể tải tệp nguồn (HTTP ${res.status})`);
  }

  const total = Number(res.headers.get('content-length')) || 0;
  let bytes;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded > capped) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error('Tệp vượt quá giới hạn tối đa 20 MB.');
        }
        onProgress?.({ loaded, total, fraction: total > 0 ? Math.min(1, loaded / total) : 0.45 });
      }
    }
    bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
    onProgress?.({ loaded: bytes.byteLength, total: bytes.byteLength, fraction: 1 });
  }

  const safeDecode = (val) => {
    try { return decodeURIComponent(String(val || '')); } catch (_) { return String(val || ''); }
  };
  return {
    ok: true,
    blocked: false,
    blockedKind: '',
    blockedMessage: '',
    isHtmlPage: false,
    url: safeDecode(res.headers.get('x-ttv-final-url')) || cleanUrl,
    fileName: safeDecode(res.headers.get('x-ttv-file-name')) || 'novel.txt',
    contentType: String(res.headers.get('x-ttv-content-type') || 'application/octet-stream'),
    bytes,
    size: bytes.byteLength,
    via: 'local-proxy'
  };
}

async function androidSourceFetchImage({ url, maxBytes = 2 * 1024 * 1024 } = {}) {
  if (!isAndroidApp() || typeof window.TtvAndroid?.sourceFetchImage !== 'function') {
    return null;
  }
  const requestId = nextReqId('srcimg');
  const wait = waitForNativeEvent('ttv-native-source-image-result', requestId, 25000);
  try {
    window.TtvAndroid.sourceFetchImage(requestId, JSON.stringify({
      url: String(url || '').trim(),
      maxBytes: Number(maxBytes) > 0 ? Number(maxBytes) : undefined
    }));
  } catch (_) {
    return null;
  }
  try {
    return await wait;
  } catch (_) {
    return null;
  }
}

/**
 * Fetch an external HTTPS image as a Blob through the zero-log SSRF-safe bridge:
 *  - Supports both `fetchExternalSourceImage({ url, maxBytes, throwOnError })`
 *    and `fetchExternalSourceImage(urlString, { maxBytes, throwOnError })`.
 *  - Android APK: delegates to NativeHttpBridge.fetchImage (magic-byte checked).
 *  - Local Web/PWA with server.py: delegates to POST ./api/source/image.
 */
export async function fetchExternalSourceImage(arg1, arg2 = {}) {
  const opts = typeof arg1 === 'string'
    ? { ...(arg2 && typeof arg2 === 'object' ? arg2 : {}), url: arg1 }
    : (arg1 && typeof arg1 === 'object' ? arg1 : {});
  const cleanUrl = String(opts.url || '').trim();
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 2 * 1024 * 1024;
  const throwOnError = Boolean(opts.throwOnError);
  const fail = (msg) => {
    if (throwOnError) throw new Error(msg);
    return null;
  };

  if (!cleanUrl || !/^https:\/\//i.test(cleanUrl)) {
    return fail('URL ảnh phải bắt đầu bằng https://');
  }

  let data = null;
  if (isAndroidApp()) {
    data = await androidSourceFetchImage({ url: cleanUrl, maxBytes });
    if (!data) return fail('Không nhận được phản hồi tải ảnh từ Android Native');
  } else {
    const hasProxy = await isSourceProxyAvailable();
    if (!hasProxy) {
      return fail('Cần chạy server.py cục bộ (Mo-TieuThuVien.bat) hoặc dùng Android APK để tải ảnh MangaDex');
    }
    try {
      const res = await fetch('./api/source/image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: cleanUrl,
          maxBytes
        })
      });
      try {
        data = await res.json();
      } catch (_) {
        return fail(`Proxy ảnh trả về lỗi HTTP ${res.status}`);
      }
      if (!res.ok || !data?.ok) {
        return fail(data?.error || `Không tải được ảnh (HTTP ${res.status})`);
      }
    } catch (err) {
      return fail(err?.message || 'Lỗi mạng khi gọi proxy ảnh cục bộ');
    }
  }

  try {
    if (!data?.ok) return fail(data?.error || 'Không tải được ảnh từ máy chủ nguồn');
    if (!data?.base64 || !data?.contentType) return fail('Dữ liệu ảnh trả về rỗng hoặc thiếu định dạng');
    const bin = atob(data.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: String(data.contentType) });
  } catch (err) {
    return fail(err?.message || 'Không giải mã được dữ liệu ảnh');
  }
}

export function getAndroidTtsVoices() {
  if (!isAndroidApp()) return [];
  try {
    const raw = window.TtvAndroid.getTtsVoicesJson?.();
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

export function getAndroidTtsEngines() {
  if (!isAndroidApp() || typeof window.TtvAndroid?.getTtsEnginesJson !== 'function') return [];
  try {
    const raw = window.TtvAndroid.getTtsEnginesJson();
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

export function setAndroidTtsEngine(enginePackage) {
  if (!isAndroidApp() || typeof window.TtvAndroid?.setTtsEngine !== 'function') return false;
  try {
    return Boolean(window.TtvAndroid.setTtsEngine(String(enginePackage || '')));
  } catch (_) {
    return false;
  }
}

export function androidTtsSpeak({ utteranceId, text, langTag, voiceName, rate, pitch = 1 }) {
  if (!isAndroidApp()) return false;
  const p = Number.isFinite(Number(pitch)) ? Number(pitch) : 1;
  if (typeof window.TtvAndroid.ttsSpeakWithPitch === 'function') {
    window.TtvAndroid.ttsSpeakWithPitch(
      String(utteranceId || ''),
      String(text || ''),
      String(langTag || 'vi-VN'),
      String(voiceName || 'auto'),
      Number(rate) || 1,
      p
    );
  } else {
    window.TtvAndroid.ttsSpeak(
      String(utteranceId || ''),
      String(text || ''),
      String(langTag || 'vi-VN'),
      String(voiceName || 'auto'),
      Number(rate) || 1
    );
  }
  return true;
}

export function androidTtsStop() {
  if (!isAndroidApp()) return;
  try { window.TtvAndroid.ttsStop(); } catch (_) {}
}

export function openAndroidTtsSettings() {
  if (!isAndroidApp() || typeof window.TtvAndroid?.openTtsSettings !== 'function') return false;
  try {
    return Boolean(window.TtvAndroid.openTtsSettings());
  } catch (_) {
    return false;
  }
}

export function onAndroidTtsEvent(handler) {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev) => {
    if (ev?.detail) handler(ev.detail);
  };
  window.addEventListener('ttv-native-tts', listener);
  return () => window.removeEventListener('ttv-native-tts', listener);
}

export function hasAndroidEdgeTts() {
  return isAndroidApp() && typeof window.TtvAndroid?.edgeTtsSynthesize === 'function';
}

export async function androidEdgeTtsSynthesize({ text, voice, rate = '+0%', pitch = '+0Hz', signal } = {}) {
  if (!hasAndroidEdgeTts()) {
    throw new Error('Không hỗ trợ Edge Neural TTS trên bản Android này');
  }
  if (signal?.aborted) {
    throw makeAbortError();
  }
  const requestId = nextReqId('edgetts');
  const payload = JSON.stringify({
    text: String(text || ''),
    voice: String(voice || 'vi-VN-HoaiMyNeural'),
    rate: String(rate || '+0%'),
    pitch: String(pitch || '+0Hz')
  });

  const detail = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('ttv-native-edge-tts-result', onEvent);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onEvent = (ev) => {
      if (settled) return;
      const d = ev?.detail;
      if (!d || d.requestId !== requestId) return;
      settled = true;
      cleanup();
      resolve(d);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Hết thời gian chờ Microsoft Edge Neural'));
    }, 25_000);
    window.addEventListener('ttv-native-edge-tts-result', onEvent);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      window.TtvAndroid.edgeTtsSynthesize(requestId, payload);
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });

  if (!detail?.ok || !detail?.audioBase64) {
    throw new Error(detail?.error || 'Microsoft Edge Neural không trả về âm thanh');
  }
  return {
    ok: true,
    audioBase64: String(detail.audioBase64),
    mime: String(detail.mime || 'audio/mpeg'),
    words: []
  };
}

export function getAndroidUpdateState() {
  if (!isAndroidApp()) return null;
  try {
    const raw = window.TtvAndroid.getUpdateStateJson?.();
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

export function checkAndroidUpdate() {
  if (!isAndroidApp()) return false;
  try {
    window.TtvAndroid.checkUpdate?.();
    return true;
  } catch (_) {
    return false;
  }
}

export function downloadAndInstallAndroidUpdate() {
  if (!isAndroidApp()) return false;
  try {
    window.TtvAndroid.downloadAndInstallUpdate?.();
    return true;
  } catch (_) {
    return false;
  }
}

export function onAndroidUpdateStatus(handler) {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev) => {
    if (ev?.detail) handler(ev.detail);
  };
  window.addEventListener('ttv-update-status', listener);
  return () => window.removeEventListener('ttv-update-status', listener);
}

let llmProxyAvailable = null;
let llmProxyCheckedAt = 0;

export function resetLlmProxyProbeCache() {
  llmProxyAvailable = null;
  llmProxyCheckedAt = 0;
}

function makeAbortError(message = 'Đã hủy yêu cầu') {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export async function isLlmProxyAvailable(fetchImpl = fetch) {
  if (isAndroidApp()) {
    return typeof window.TtvAndroid?.llmProxyPost === 'function';
  }
  if (typeof window === 'undefined' || !window.location || !/^https?:$/i.test(window.location.protocol)) {
    return false;
  }
  if (llmProxyAvailable === true) return true;
  if (llmProxyAvailable === false && Date.now() - llmProxyCheckedAt < HEALTH_RETRY_TTL_MS) {
    return false;
  }
  llmProxyCheckedAt = Date.now();
  try {
    const res = await fetchImpl('./api/health', { cache: 'no-store' });
    if (!res.ok) {
      llmProxyAvailable = false;
      return false;
    }
    const data = await res.json();
    llmProxyAvailable = Boolean(data?.llm_proxy);
    return llmProxyAvailable;
  } catch (_) {
    llmProxyAvailable = false;
    return false;
  }
}

export function hasAndroidGoogleTts() {
  return isAndroidApp() && typeof window.TtvAndroid?.googleTtsSynthesize === 'function';
}

export async function androidGoogleTtsSynthesize({ text, lang = 'vi', signal } = {}) {
  if (!hasAndroidGoogleTts()) {
    throw new Error('Không hỗ trợ Google TTS native trên thiết bị này');
  }
  if (signal?.aborted) throw makeAbortError();
  const requestId = nextReqId('gtts');
  const payload = JSON.stringify({ text: String(text || ''), lang: String(lang || 'vi') });
  const detail = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('ttv-native-gtts-result', onEvent);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onEvent = (ev) => {
      if (settled) return;
      const d = ev?.detail;
      if (!d || d.requestId !== requestId) return;
      settled = true;
      cleanup();
      resolve(d);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Hết thời gian chờ Google TTS trên Android'));
    }, 25_000);
    window.addEventListener('ttv-native-gtts-result', onEvent);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      window.TtvAndroid.googleTtsSynthesize(requestId, payload);
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });
  if (!detail?.ok) {
    throw new Error(detail?.error || 'Không kết nối được tới Google TTS');
  }
  return {
    ok: true,
    audioBase64: String(detail.audioBase64 || ''),
    mime: String(detail.mime || 'audio/mpeg'),
    words: []
  };
}

export async function androidLlmProxyPost({ url, headers = {}, body, responseMode = 'text', signal } = {}) {
  if (!isAndroidApp() || typeof window.TtvAndroid?.llmProxyPost !== 'function') {
    throw new Error('Không hỗ trợ proxy AI trên bản Android này');
  }
  if (signal?.aborted) {
    throw makeAbortError();
  }
  const cleanUrl = String(url || '').trim();
  const requestId = nextReqId('llm');
  const payload = JSON.stringify({
    url: cleanUrl,
    headers,
    responseMode: String(responseMode || 'text'),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });

  const detail = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('ttv-native-llm-result', onEvent);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onEvent = (ev) => {
      if (settled) return;
      const d = ev?.detail;
      if (!d || d.requestId !== requestId) return;
      settled = true;
      cleanup();
      resolve(d);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Hết thời gian chờ phản hồi từ máy chủ AI trên Android'));
    }, 95_000);
    window.addEventListener('ttv-native-llm-result', onEvent);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      window.TtvAndroid.llmProxyPost(requestId, payload);
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });

  if (!detail?.ok) {
    throw new Error(detail?.error || 'Không kết nối được tới máy chủ AI trên Android');
  }
  return {
    ok: true,
    status: Number(detail.status) || 0,
    contentType: String(detail.contentType || ''),
    retryAfter: String(detail.retryAfter || ''),
    body: String(detail.body || ''),
    bodyBase64: String(detail.bodyBase64 || ''),
    isBinary: Boolean(detail.isBinary),
    via: 'android-native'
  };
}

function buildProxyResponse(data) {
  const upstreamStatus = Number(data?.status) || 0;
  const retryAfter = String(data?.retryAfter || '');
  const contentType = String(data?.contentType || '');
  const bodyText = String(data?.body || '');
  const bodyBase64 = String(data?.bodyBase64 || '');
  const isBinary = Boolean(data?.isBinary);
  return {
    ok: upstreamStatus >= 200 && upstreamStatus < 300,
    status: upstreamStatus,
    isBinary,
    audioBase64: bodyBase64,
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'retry-after') return retryAfter || null;
        if (k === 'content-type') return contentType || null;
        return null;
      }
    },
    async json() {
      return JSON.parse(bodyText);
    },
    async text() {
      return bodyText;
    },
    async arrayBuffer() {
      if (bodyBase64) {
        const bin = atob(bodyBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
      }
      return new TextEncoder().encode(bodyText).buffer;
    }
  };
}

export async function postLlmViaLocalProxy({ url, headers = {}, body, responseMode = 'text', signal, fetchImpl = fetch } = {}) {
  const cleanUrl = String(url || '').trim();
  if (!/^https:\/\//i.test(cleanUrl)) return null;

  if (isAndroidApp()) {
    if (typeof window.TtvAndroid?.llmProxyPost !== 'function') return null;
    const detail = await androidLlmProxyPost({ url: cleanUrl, headers, body, responseMode, signal });
    return buildProxyResponse(detail);
  }

  const hasProxy = await isLlmProxyAvailable(fetchImpl);
  if (!hasProxy) return null;

  const res = await fetchImpl('./api/llm/proxy', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: cleanUrl,
      headers,
      responseMode: String(responseMode || 'text'),
      body: typeof body === 'string' ? body : JSON.stringify(body)
    })
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error(`Proxy AI cục bộ trả về lỗi HTTP ${res.status}`);
  }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Proxy AI cục bộ báo lỗi HTTP ${res.status}`);
  }
  return buildProxyResponse(data);
}

export function hasAndroidTtsMediaSession() {
  return isAndroidApp() && typeof window.TtvAndroid?.ttsMediaSessionUpdate === 'function';
}

export function updateAndroidTtsMediaSession({ active = false, playing = false, title = '', subtitle = '' } = {}) {
  if (!hasAndroidTtsMediaSession()) return false;
  try {
    window.TtvAndroid.ttsMediaSessionUpdate(JSON.stringify({
      active: Boolean(active),
      playing: Boolean(playing),
      title: String(title || ''),
      subtitle: String(subtitle || '')
    }));
    return true;
  } catch (_) {
    return false;
  }
}

export function onAndroidTtsMediaAction(handler) {
  if (typeof window === 'undefined' || typeof handler !== 'function') return () => {};
  const listener = (ev) => {
    handler(ev?.detail || {});
  };
  window.addEventListener('ttv-native-tts-media', listener);
  return () => window.removeEventListener('ttv-native-tts-media', listener);
}
