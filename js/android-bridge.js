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

export async function androidWebDavRequest({ method, url, auth, depth, contentType, body }) {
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

export function androidTtsSpeak({ utteranceId, text, langTag, voiceName, rate }) {
  if (!isAndroidApp()) return false;
  window.TtvAndroid.ttsSpeak(
    String(utteranceId || ''),
    String(text || ''),
    String(langTag || 'vi-VN'),
    String(voiceName || 'auto'),
    Number(rate) || 1
  );
  return true;
}

export function androidTtsStop() {
  if (!isAndroidApp()) return;
  try { window.TtvAndroid.ttsStop(); } catch (_) {}
}

export function onAndroidTtsEvent(handler) {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev) => {
    if (ev?.detail) handler(ev.detail);
  };
  window.addEventListener('ttv-native-tts', listener);
  return () => window.removeEventListener('ttv-native-tts', listener);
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
