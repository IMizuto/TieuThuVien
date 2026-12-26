/* Tiểu Thư Viện — Hybrid WebDAV Sync with Optional E2EE (Phase 3 · Step 4)
 *
 * Compliance (Luật 91/2025/QH15 — Điều 20 khoản 6 điểm c, BYO-Server / Zero-PII):
 *  - Credentials (`ttv.webdavCfg`) stay strictly in localStorage; NEVER exported in JSON backups.
 *  - Sync payload excludes API keys (`includeApiKeys: false`) and binary book Blobs.
 *  - Uses local stateless zero-log proxy (`POST ./api/webdav/proxy`) when `server.py` is available
 *    to bypass browser CORS on Nextcloud/Koofr/Jianguoyun/NAS; falls back to direct `fetch`.
 *  - Optional end-to-end encryption using WebCrypto PBKDF2-SHA256 (150,000 iter) + AES-256-GCM.
 */

import { buildBackupPayload, restoreFromBackupObject } from './backup.js';
import { isAndroidApp, androidWebDavRequest } from './android-bridge.js';

export const WEBDAV_CFG_KEY = 'ttv.webdavCfg';
const E2EE_FORMAT = 'tieu-thu-vien-e2ee';
const E2EE_VERSION = 1;
const E2EE_ITER = 150000;
const GZIP_FORMAT = 'tieu-thu-vien-gzip';
const GZIP_MIN_CHARS = 2048;
const MAX_GUNZIP_BYTES = 64 * 1024 * 1024;
const AUTO_SYNC_COOLDOWN_MS = 60000;

const ENC = new TextEncoder();
const DEC = new TextDecoder();

let proxyAvailable = null;
let proxyCheckedAt = 0;
const HEALTH_RETRY_TTL_MS = 30_000;
let syncInFlight = false;
let lastAutoAttemptAt = 0;

export const DEFAULT_WEBDAV_CFG = {
  url: '',
  username: '',
  password: '',
  remotePath: '/TieuThuVien/sync-v1.json',
  e2eeEnabled: false,
  e2eePassphrase: '',
  includeTranslations: true,
  includeOcr: true,
  includeDictCache: false,
  autoSync: false,
  lastSyncAt: '',
  lastSyncMsg: ''
};

export function getWebDavConfig() {
  try {
    const raw = localStorage.getItem(WEBDAV_CFG_KEY);
    if (!raw) return { ...DEFAULT_WEBDAV_CFG };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_WEBDAV_CFG, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_) {
    return { ...DEFAULT_WEBDAV_CFG };
  }
}

export function saveWebDavConfig(patch = {}) {
  const next = { ...getWebDavConfig(), ...patch };
  try {
    localStorage.setItem(WEBDAV_CFG_KEY, JSON.stringify(next));
  } catch (_) {}
  return next;
}

export function clearWebDavConfig() {
  try {
    localStorage.removeItem(WEBDAV_CFG_KEY);
  } catch (_) {}
  return { ...DEFAULT_WEBDAV_CFG };
}

/* ---- URL & Basic Auth helpers ---- */

export function resolveRemoteFileUrl(baseUrl, remotePath = '/TieuThuVien/sync-v1.json') {
  const rawBase = String(baseUrl || '').trim();
  if (!rawBase) throw new Error('Chưa nhập địa chỉ máy chủ WebDAV');
  let base;
  try {
    base = new URL(rawBase);
  } catch (_) {
    throw new Error('Địa chỉ WebDAV không hợp lệ (ví dụ: https://cloud.example.com/remote.php/dav/files/user)');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('URL WebDAV phải bắt đầu bằng https:// hoặc http://');
  }
  if (base.username || base.password) {
    throw new Error('Vui lòng nhập tài khoản và mật khẩu ở ô riêng, không nhúng vào URL');
  }

  const rawPath = String(remotePath || '/TieuThuVien/sync-v1.json').replace(/\\/g, '/').trim();
  const segments = rawPath.split('/').filter(Boolean);
  if (!segments.length) throw new Error('Đường dẫn tệp đồng bộ không hợp lệ');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error('Đường dẫn WebDAV không được chứa ".."');
    }
  }
  const encodedRel = segments.map((s) => encodeURIComponent(s)).join('/');
  const cleanBase = base.href.replace(/\/+$/, '');
  return `${cleanBase}/${encodedRel}`;
}

function getParentDirUrls(baseUrl, remotePath) {
  const full = resolveRemoteFileUrl(baseUrl, remotePath);
  const baseHref = new URL(String(baseUrl).trim()).href.replace(/\/+$/, '');
  const rel = full.slice(baseHref.length).replace(/^\/+/, '');
  const parts = rel.split('/').filter(Boolean);
  parts.pop(); // drop filename
  const dirs = [];
  let acc = baseHref;
  for (const part of parts) {
    acc = `${acc}/${part}`;
    dirs.push(acc);
  }
  return dirs;
}

function encodeBase64Utf8(str) {
  const bytes = ENC.encode(String(str));
  return bytesToBase64(bytes);
}

function bytesToBase64(bytes) {
  if (typeof btoa === 'function') {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  throw new Error('Không hỗ trợ mã hóa base64 trong môi trường này');
}

function base64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(String(b64 || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(String(b64 || ''), 'base64'));
  }
  throw new Error('Không hỗ trợ giải mã base64 trong môi trường này');
}

function makeAuthHeader(cfg) {
  const user = String(cfg.username || '');
  const pass = String(cfg.password || '');
  if (!user && !pass) return '';
  return `Basic ${encodeBase64Utf8(`${user}:${pass}`)}`;
}

/* ---- Optional E2EE: PBKDF2-SHA256 + AES-256-GCM (WebCrypto) ---- */

function requireSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Trình duyệt cần HTTPS hoặc localhost để bật mã hóa E2EE AES-256-GCM');
  }
  return subtle;
}

async function deriveAesKey(passphrase, salt, iter = E2EE_ITER, usages = ['encrypt', 'decrypt']) {
  const subtle = requireSubtle();
  const baseKey = await subtle.importKey(
    'raw',
    ENC.encode(String(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

export function isEncryptedEnvelope(rawText) {
  try {
    const obj = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
    return Boolean(obj && obj.format === E2EE_FORMAT && obj.alg === 'AES-256-GCM' && obj.ct && obj.iv && obj.salt);
  } catch (_) {
    return false;
  }
}

async function gzipBytes(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const [outBuf] = await Promise.all([new Response(cs.readable).arrayBuffer(), writePromise]);
    return new Uint8Array(outBuf);
  } catch (_) {
    return null;
  }
}

async function gunzipBytes(bytes, maxBytes = MAX_GUNZIP_BYTES) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Trình duyệt này chưa hỗ trợ giải nén gzip cho tệp đồng bộ WebDAV.');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  writePromise.catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          await writer.abort().catch(() => {});
          throw new Error('Dữ liệu đồng bộ sau giải nén vượt quá giới hạn an toàn 64 MB');
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } finally {
    reader.releaseLock?.();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

export async function packSyncPayload(payloadObj) {
  const rawStr = JSON.stringify(payloadObj);
  if (rawStr.length < GZIP_MIN_CHARS) return rawStr;
  const gz = await gzipBytes(ENC.encode(rawStr));
  if (!gz) return rawStr;
  const envStr = JSON.stringify({
    format: GZIP_FORMAT,
    version: 1,
    encoding: 'gzip+base64',
    data: bytesToBase64(gz)
  });
  return envStr.length < rawStr.length ? envStr : rawStr;
}

export async function unpackSyncPayload(rawText) {
  let obj;
  try {
    obj = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch (_) {
    throw new Error('Tệp đồng bộ trên WebDAV không phải JSON hợp lệ');
  }
  if (obj && obj.format === GZIP_FORMAT && obj.encoding === 'gzip+base64' && typeof obj.data === 'string') {
    const gzBytes = base64ToBytes(obj.data);
    const plainBytes = await gunzipBytes(gzBytes);
    return JSON.parse(DEC.decode(plainBytes));
  }
  return obj;
}

export async function encryptSyncPayload(payloadObj, passphrase) {
  const pass = String(passphrase || '');
  if (pass.length < 4) {
    throw new Error('Mật khẩu mã hóa E2EE cần tối thiểu 4 ký tự');
  }
  const subtle = requireSubtle();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(pass, salt, E2EE_ITER, ['encrypt']);
  const rawBytes = ENC.encode(JSON.stringify(payloadObj));
  const gz = rawBytes.length >= GZIP_MIN_CHARS ? await gzipBytes(rawBytes) : null;
  const useGzip = Boolean(gz && gz.length < rawBytes.length);
  const plainBytes = useGzip ? gz : rawBytes;
  const ctBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
  const envelope = {
    format: E2EE_FORMAT,
    version: E2EE_VERSION,
    kdf: 'PBKDF2-SHA256',
    iter: E2EE_ITER,
    alg: 'AES-256-GCM',
    ...(useGzip ? { comp: 'gzip' } : {}),
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ctBuf))
  };
  return JSON.stringify(envelope);
}

export async function decryptSyncPayload(rawText, passphrase) {
  let env;
  try {
    env = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch (_) {
    throw new Error('Tệp đồng bộ trên WebDAV không phải JSON hợp lệ');
  }
  if (!isEncryptedEnvelope(env)) {
    return env;
  }
  const pass = String(passphrase || '');
  if (!pass) {
    throw new Error('Tệp trên WebDAV đang được mã hóa E2EE — hãy bật E2EE và nhập mật khẩu giải mã');
  }
  try {
    const subtle = requireSubtle();
    const salt = base64ToBytes(env.salt);
    const iv = base64ToBytes(env.iv);
    const ct = base64ToBytes(env.ct);
    const iter = Math.max(10000, Math.min(1000000, Number(env.iter) || E2EE_ITER));
    const key = await deriveAesKey(pass, salt, iter, ['decrypt']);
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    const decryptedBytes = new Uint8Array(plainBuf);
    const finalBytes = env.comp === 'gzip' ? await gunzipBytes(decryptedBytes) : decryptedBytes;
    return JSON.parse(DEC.decode(finalBytes));
  } catch (_) {
    throw new Error('Sai mật khẩu giải mã E2EE hoặc tệp đồng bộ bị hỏng');
  }
}

/* ---- Hybrid transport (local zero-log proxy first, direct fetch fallback) ---- */

async function hasLocalWebDavProxy() {
  if (proxyAvailable === true) return true;
  if (proxyAvailable === false && Date.now() - proxyCheckedAt < HEALTH_RETRY_TTL_MS) {
    return false;
  }
  proxyCheckedAt = Date.now();
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (!res.ok) throw new Error('no-health');
    const data = await res.json();
    proxyAvailable = Boolean(data?.webdav_proxy);
  } catch (_) {
    proxyAvailable = false;
  }
  return proxyAvailable;
}

async function webdavRequest(cfg, { method, url, depth, contentType, ifMatch, body }) {
  const auth = makeAuthHeader(cfg);

  if (isAndroidApp()) {
    return androidWebDavRequest({ method, url, auth, depth, contentType, ifMatch, body });
  }

  const useProxy = await hasLocalWebDavProxy();

  if (useProxy) {
    const res = await fetch('./api/webdav/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ method, url, auth, depth, contentType, ifMatch, body })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Lỗi proxy WebDAV (HTTP ${res.status})`);
    }
    return {
      status: Number(data.status) || 0,
      body: String(data.body || ''),
      etag: String(data.etag || ''),
      via: 'proxy'
    };
  }

  // Direct browser fetch fallback (requires WebDAV server to allow CORS)
  const headers = {};
  if (auth) headers.Authorization = auth;
  if (depth !== undefined) headers.Depth = String(depth);
  if (contentType) headers['Content-Type'] = contentType;
  if (method === 'PUT' && ifMatch) headers['If-Match'] = String(ifMatch);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'PUT' ? body : undefined,
      cache: 'no-store',
      mode: 'cors'
    });
    const text = method === 'HEAD' ? '' : await res.text().catch(() => '');
    return {
      status: res.status,
      body: text,
      etag: res.headers.get('etag') || '',
      via: 'direct'
    };
  } catch (_) {
    throw new Error('Không thể gọi WebDAV trực tiếp (có thể bị chặn CORS). Hãy chạy Tiểu Thư Viện qua server.py hoặc bật CORS trên máy chủ WebDAV.');
  }
}

export async function ensureRemoteDirectories(cfg) {
  const dirs = getParentDirUrls(cfg.url, cfg.remotePath);
  for (const dirUrl of dirs) {
    const res = await webdavRequest(cfg, { method: 'MKCOL', url: dirUrl });
    if ([200, 201, 301, 405, 409].includes(res.status)) continue;
    if (res.status === 401 || res.status === 403) {
      throw new Error('Sai tài khoản/mật khẩu hoặc không có quyền tạo thư mục WebDAV');
    }
  }
}

export async function testWebDavConnection(cfgInput) {
  const cfg = cfgInput || getWebDavConfig();
  const baseUrl = String(cfg.url || '').trim();
  if (!baseUrl) throw new Error('Vui lòng nhập URL máy chủ WebDAV');
  resolveRemoteFileUrl(baseUrl, cfg.remotePath);
  const targetUrl = baseUrl.replace(/\/+$/, '') + '/';

  let res = await webdavRequest(cfg, { method: 'PROPFIND', url: targetUrl, depth: '0' });
  if (res.status === 405 || res.status === 501) {
    res = await webdavRequest(cfg, { method: 'OPTIONS', url: targetUrl });
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error('Xác thực thất bại (HTTP 401/403) — kiểm tra tên đăng nhập hoặc App Password');
  }
  if (res.status === 404) {
    throw new Error('Không tìm thấy thư mục gốc WebDAV (HTTP 404) — kiểm tra lại URL');
  }
  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status, via: res.via };
  }
  throw new Error(`Máy chủ WebDAV phản hồi HTTP ${res.status}`);
}

export async function syncWebDav(cfgInput, { direction = 'merge', onProgress } = {}) {
  if (syncInFlight) {
    throw new Error('Đang có một phiên đồng bộ WebDAV chạy — vui lòng chờ');
  }
  syncInFlight = true;
  try {
    const cfg = cfgInput || getWebDavConfig();
    const fileUrl = resolveRemoteFileUrl(cfg.url, cfg.remotePath);
    if (cfg.e2eeEnabled && String(cfg.e2eePassphrase || '').length < 4) {
      throw new Error('Mật khẩu mã hóa E2EE cần tối thiểu 4 ký tự');
    }

    const buildOpts = {
      includeApiKeys: false, // Zero-PII: never upload BYOK API keys
      includeDictCache: Boolean(cfg.includeDictCache),
      includeTranslations: cfg.includeTranslations !== false,
      includeOcr: cfg.includeOcr !== false
    };

    onProgress?.(0.1);
    let counts = { books: 0, bookmarks: 0, translations: 0, ocrCache: 0, glossary: 0, dictCache: 0, shelves: 0, series: 0 };
    let remoteExists = false;
    let remoteEtag = '';
    let via = 'proxy';
    let exportedAt = '';
    let bytes = 0;

    if (direction === 'merge' || direction === 'pull') {
      const getRes = await webdavRequest(cfg, { method: 'GET', url: fileUrl });
      via = getRes.via;
      if (getRes.status === 401 || getRes.status === 403) {
        throw new Error('Xác thực WebDAV thất bại (HTTP 401/403)');
      }
      if (getRes.status === 404) {
        remoteExists = false;
        if (direction === 'pull') {
          throw new Error('Chưa có tệp đồng bộ trên máy chủ WebDAV');
        }
      } else if (getRes.status >= 200 && getRes.status < 300) {
        remoteExists = true;
        remoteEtag = getRes.etag || '';
        onProgress?.(0.35);
        const rawText = getRes.body || '';
        const encrypted = isEncryptedEnvelope(rawText);
        if (cfg.e2eeEnabled && !encrypted) {
          throw new Error('Tệp trên WebDAV không được mã hóa E2EE trong khi máy đang bật E2EE — đã chặn để tránh hạ cấp bảo mật.');
        }
        const remoteObj = encrypted
          ? await decryptSyncPayload(rawText, cfg.e2eePassphrase)
          : await unpackSyncPayload(rawText);
        const merged = await restoreFromBackupObject(remoteObj, {
          allowApiKeys: false,
          localPrefsUpdatedAt: cfg.lastSyncAt || ''
        });
        counts = merged.counts;
        exportedAt = merged.exportedAt || '';
      } else {
        throw new Error(`Không tải được tệp WebDAV (HTTP ${getRes.status})`);
      }
    }

    if (direction === 'merge' || direction === 'push') {
      onProgress?.(0.6);
      await ensureRemoteDirectories(cfg);
      const payload = await buildBackupPayload(buildOpts);
      exportedAt = payload.exportedAt;
      const bodyStr = cfg.e2eeEnabled
        ? await encryptSyncPayload(payload, cfg.e2eePassphrase)
        : await packSyncPayload(payload);
      bytes = ENC.encode(bodyStr).length;
      onProgress?.(0.82);
      const putRes = await webdavRequest(cfg, {
        method: 'PUT',
        url: fileUrl,
        contentType: 'application/json;charset=utf-8',
        ifMatch: direction === 'merge' && remoteExists && remoteEtag ? remoteEtag : undefined,
        body: bodyStr
      });
      via = putRes.via;
      if (putRes.status === 412) {
        throw new Error('Tệp trên WebDAV vừa được thiết bị khác cập nhật (HTTP 412) — hãy bấm Đồng bộ lại để gộp an toàn.');
      }
      if (putRes.status === 401 || putRes.status === 403) {
        throw new Error('Không có quyền ghi tệp lên WebDAV (HTTP 401/403)');
      }
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(`Không ghi được tệp lên WebDAV (HTTP ${putRes.status})`);
      }
    }

    onProgress?.(1);
    const nowIso = new Date().toISOString();
    const labelMap = { merge: 'Đồng bộ 2 chiều', push: 'Đẩy lên', pull: 'Kéo xuống' };
    const msg = `${labelMap[direction] || 'Đồng bộ'} xong (${via === 'proxy' ? 'proxy cục bộ' : 'trực tiếp'}${cfg.e2eeEnabled ? ' · E2EE' : ''})`;
    saveWebDavConfig({ lastSyncAt: nowIso, lastSyncMsg: msg });

    return {
      direction,
      counts,
      via,
      encrypted: Boolean(cfg.e2eeEnabled),
      bytes,
      remoteExists,
      exportedAt
    };
  } finally {
    syncInFlight = false;
  }
}

export function scheduleAutoWebDavSync({ onSynced, onError } = {}) {
  const cfg = getWebDavConfig();
  if (!cfg.autoSync) return false;
  if (!cfg.url || !cfg.username || !cfg.password) return false;
  if (cfg.e2eeEnabled && String(cfg.e2eePassphrase || '').length < 4) return false;
  if (syncInFlight) return false;
  const now = Date.now();
  if (now - lastAutoAttemptAt < AUTO_SYNC_COOLDOWN_MS) return false;
  lastAutoAttemptAt = now;

  syncWebDav(cfg, { direction: 'merge' })
    .then((res) => onSynced?.(res))
    .catch((err) => onError?.(err));
  return true;
}
