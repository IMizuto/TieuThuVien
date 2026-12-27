"""Tiểu Thư Viện — lightweight Python stdlib local server (Step 4A).
Serves the PWA on http://127.0.0.1:8787 and exposes:
  - GET  /api/health
  - GET  /api/tts/voices
  - POST /api/tts  (stateless edge-tts with WordBoundary timestamps, RAM LRU <= 20)
Zero-PII: never logs or writes user text to disk.
"""
from __future__ import annotations

import asyncio
import atexit
import base64
import gzip
import hashlib
import http.client
import importlib.util
import io
import ipaddress
import json
import mimetypes
import os
import platform
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zlib
from collections import OrderedDict
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urljoin, urlparse

ROOT = Path(__file__).resolve().parent
HOST = os.environ.get("TTV_HOST", "127.0.0.1")
PORT = int(os.environ.get("TTV_PORT", "8787"))

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")

VOICE_RE = re.compile(r"^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$")
RATE_RE = re.compile(r"^([+-])(\d{1,3})%$")
PITCH_RE = re.compile(r"^([+-])(\d{1,2})Hz$", re.IGNORECASE)
MAX_TTS_BODY = 32 * 1024
MAX_TTS_CHARS = 2000
MAX_OCR_BODY = 8 * 1024 * 1024
MAX_CBR_BODY = 150 * 1024 * 1024
MAX_CBR_SESSIONS = 3
CBR_TTL_SECONDS = 15 * 60
CBR_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".avif", ".jxl"}
CBR_SESSION_RE = re.compile(r"^[a-f0-9]{32}$")
MAX_CACHE_ITEMS = 20
MAX_WEBDAV_BODY = 16 * 1024 * 1024
WEBDAV_ALLOWED_METHODS = {"PROPFIND", "MKCOL", "GET", "PUT", "HEAD", "OPTIONS"}
WEBDAV_TIMEOUT_SEC = 20
WEBDAV_ALLOW_LOOPBACK = os.environ.get("TTV_WEBDAV_ALLOW_LOOPBACK", "0") == "1"
MAX_SOURCE_BYTES = 4 * 1024 * 1024
DEFAULT_SOURCE_IMAGE_BYTES = 2 * 1024 * 1024
MAX_SOURCE_IMAGE_BYTES = 8 * 1024 * 1024
MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024
SOURCE_TIMEOUT_SEC = 20
SOURCE_MAX_REDIRECTS = 5
ALLOWED_SOURCE_IMAGE_MIMES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
MAX_LLM_REQ_BYTES = 2 * 1024 * 1024
MAX_LLM_RESP_BYTES = 8 * 1024 * 1024
LLM_PROXY_TIMEOUT_SEC = 90
GOOGLE_TTS_LANGS = {"vi", "en", "zh-CN", "ja", "ko", "fr", "de", "es", "ru"}
MAX_GOOGLE_TTS_CHARS = 200
MAX_GOOGLE_TTS_BYTES = 1 * 1024 * 1024
GOOGLE_TTS_TIMEOUT_SEC = 15
LLM_ALLOWED_HEADERS = {
    "authorization": "Authorization",
    "x-title": "X-Title",
    "x-goog-api-key": "x-goog-api-key",
    "http-referer": "HTTP-Referer",
    "anthropic-version": "anthropic-version",
}

SOURCE_META_CHARSET_RE = re.compile(
    rb"""<meta[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)""",
    re.IGNORECASE,
)
SOURCE_META_HTTP_EQUIV_RE = re.compile(
    rb"""<meta[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)""",
    re.IGNORECASE,
)
SOURCE_HTML_LANG_RE = re.compile(rb"""<html[^>]*\blang\s*=\s*["']?([A-Za-z-]+)""", re.IGNORECASE)
SOURCE_HEADER_CHARSET_RE = re.compile(r"""charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)""", re.IGNORECASE)

_CF_MARKERS = (
    "cf-browser-verification",
    "cf_chl_opt",
    "cdn-cgi/challenge-platform",
    "attention required! | cloudflare",
    "checking your browser before accessing",
    "just a moment...",
)
_CAPTCHA_MARKERS = (
    "cf-turnstile",
    "challenges.cloudflare.com/turnstile",
    "g-recaptcha",
    "www.google.com/recaptcha",
    "h-captcha",
    "js.hcaptcha.com",
    "verify you are human",
    "are you a robot",
    "captcha-delivery",
    "anomaly-modal",
    "bots use duckduckgo",
    "please complete the following challenge",
)
_AUTH_MARKERS = (
    'type="password"',
    "type='password'",
    'name="password"',
    "sign in to continue",
    "log in to continue",
    "please log in",
)

CURATED_VOICES = [
    # Native Vietnamese (verified live 2026-12; Edge TTS accepts pitch=+0Hz only on vi-VN-*)
    {"id": "vi-VN-HoaiMyNeural", "lang": "vi", "label": "Hoài My (Nữ · Việt · Thân thiện)", "gender": "Female", "supportsPitch": False},
    {"id": "vi-VN-NamMinhNeural", "lang": "vi", "label": "Nam Minh (Nam · Việt · Trầm ấm)", "gender": "Male", "supportsPitch": False},
    # Verified Multilingual voices (speak Vietnamese, English, etc. AND support pitch modulation)
    {"id": "en-US-AvaMultilingualNeural", "lang": "multi", "label": "Ava Đa ngữ (Nữ · Biểu cảm · Đọc Việt)", "gender": "Female", "multilingual": True, "supportsPitch": True},
    {"id": "en-US-EmmaMultilingualNeural", "lang": "multi", "label": "Emma Đa ngữ (Nữ · Trong sáng · Đọc Việt)", "gender": "Female", "multilingual": True, "supportsPitch": True},
    {"id": "en-US-AndrewMultilingualNeural", "lang": "multi", "label": "Andrew Đa ngữ (Nam · Kể chuyện · Đọc Việt)", "gender": "Male", "multilingual": True, "supportsPitch": True},
    {"id": "en-US-BrianMultilingualNeural", "lang": "multi", "label": "Brian Đa ngữ (Nam · Gần gũi · Đọc Việt)", "gender": "Male", "multilingual": True, "supportsPitch": True},
    {"id": "ko-KR-HyunsuMultilingualNeural", "lang": "multi", "label": "Hyunsu Đa ngữ (Nam · Tự nhiên · Đọc Việt)", "gender": "Male", "multilingual": True, "supportsPitch": True},
    # English (live voices verified via edge_tts.list_voices)
    {"id": "en-US-AriaNeural", "lang": "en", "label": "Aria (Nữ · Anh-Mỹ · Tự tin)", "gender": "Female", "supportsPitch": True},
    {"id": "en-US-JennyNeural", "lang": "en", "label": "Jenny (Nữ · Anh-Mỹ · Dịu dàng)", "gender": "Female", "supportsPitch": True},
    {"id": "en-US-GuyNeural", "lang": "en", "label": "Guy (Nam · Anh-Mỹ · Nhiệt huyết)", "gender": "Male", "supportsPitch": True},
    {"id": "en-US-ChristopherNeural", "lang": "en", "label": "Christopher (Nam · Anh-Mỹ · Trầm ổn)", "gender": "Male", "supportsPitch": True},
    {"id": "en-GB-HollieNeural", "lang": "en", "label": "Hollie (Nữ · Anh-Anh)", "gender": "Female", "supportsPitch": True},
    {"id": "en-GB-OliverNeural", "lang": "en", "label": "Oliver (Nam · Anh-Anh)", "gender": "Male", "supportsPitch": True},
    # Chinese
    {"id": "zh-CN-XiaoxiaoNeural", "lang": "zh", "label": "Xiaoxiao (Nữ · Trung · Ấm áp)", "gender": "Female", "supportsPitch": True},
    {"id": "zh-CN-XiaoyiNeural", "lang": "zh", "label": "Xiaoyi (Nữ · Trung · Tươi sáng)", "gender": "Female", "supportsPitch": True},
    {"id": "zh-CN-YunxiNeural", "lang": "zh", "label": "Yunxi (Nam · Trung · Truyền cảm)", "gender": "Male", "supportsPitch": True},
    {"id": "zh-CN-YunjianNeural", "lang": "zh", "label": "Yunjian (Nam · Trung · Kể chuyện)", "gender": "Male", "supportsPitch": True},
    {"id": "zh-CN-YunyangNeural", "lang": "zh", "label": "Yunyang (Nam · Trung · Chuẩn mực)", "gender": "Male", "supportsPitch": True},
    # Japanese
    {"id": "ja-JP-NanamiNeural", "lang": "ja", "label": "Nanami (Nữ · Nhật · Thân thiện)", "gender": "Female", "supportsPitch": True},
    {"id": "ja-JP-KeitaNeural", "lang": "ja", "label": "Keita (Nam · Nhật · Tích cực)", "gender": "Male", "supportsPitch": True},
    # Korean
    {"id": "ko-KR-SunHiNeural", "lang": "ko", "label": "SunHi (Nữ · Hàn · Thân thiện)", "gender": "Female", "supportsPitch": True},
    {"id": "ko-KR-InJoonNeural", "lang": "ko", "label": "InJoon (Nam · Hàn · Ấm áp)", "gender": "Male", "supportsPitch": True},
]

_tts_cache: OrderedDict[str, tuple[str, list[dict]]] = OrderedDict()
_tts_lock = threading.Lock()
_tts_sem = threading.Semaphore(1)
_last_edge_call = 0.0
HAS_WORD_RE = re.compile(r"[^\W_]", re.UNICODE)
_ocr_engine = None
_ocr_lock = threading.Lock()
_cbr_sessions: OrderedDict[str, dict] = OrderedDict()
_cbr_lock = threading.Lock()


def _detect_cbr_tool() -> tuple[str | None, str | None]:
    """Find an installed extractor for CBR (RAR) archives."""
    for name in ("7z", "7za", "unrar"):
        found = shutil.which(name)
        if found:
            return name, found
    win_7z = Path(r"C:\Program Files\7-Zip\7z.exe")
    if win_7z.is_file():
        return "7z", str(win_7z)
    win_7z_x86 = Path(r"C:\Program Files (x86)\7-Zip\7z.exe")
    if win_7z_x86.is_file():
        return "7z", str(win_7z_x86)
    win_unrar = Path(r"C:\Program Files\WinRAR\UnRAR.exe")
    if win_unrar.is_file():
        return "unrar", str(win_unrar)
    tar_path = shutil.which("tar")
    if tar_path:
        return "bsdtar", tar_path
    return None, None


def _natural_sort_key(text: str):
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", text)]


def _destroy_cbr_session(entry: dict | None) -> None:
    if not entry:
        return
    tmpdir = entry.get("tmpdir")
    if tmpdir:
        try:
            tmpdir.cleanup()
        except Exception:
            pass


def _prune_cbr_sessions() -> None:
    now = time.time()
    stale = [k for k, v in _cbr_sessions.items() if now - v.get("created", 0) > CBR_TTL_SECONDS]
    for k in stale:
        _destroy_cbr_session(_cbr_sessions.pop(k, None))
    while len(_cbr_sessions) > MAX_CBR_SESSIONS:
        _, old = _cbr_sessions.popitem(last=False)
        _destroy_cbr_session(old)


def _cleanup_all_cbr_sessions() -> None:
    with _cbr_lock:
        for _, v in list(_cbr_sessions.items()):
            _destroy_cbr_session(v)
        _cbr_sessions.clear()


atexit.register(_cleanup_all_cbr_sessions)


def _extract_cbr_to_dir(archive_path: Path, out_dir: Path, tool_kind: str, tool_bin: str) -> None:
    if tool_kind == "7z":
        cmd = [tool_bin, "x", "-y", f"-o{out_dir}", str(archive_path)]
    elif tool_kind == "unrar":
        cmd = [tool_bin, "x", "-o+", "-idq", str(archive_path), str(out_dir) + os.sep]
    else:
        cmd = [tool_bin, "-xf", str(archive_path), "-C", str(out_dir)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:180]
        raise RuntimeError(detail or f"{tool_kind} exited with code {proc.returncode}")


def _collect_safe_comic_images(base_dir: Path) -> list[Path]:
    real_base = os.path.realpath(base_dir)
    prefix = real_base if real_base.endswith(os.sep) else real_base + os.sep
    found: list[Path] = []
    for root, _, files in os.walk(real_base):
        if "__MACOSX" in root.split(os.sep):
            continue
        for fname in files:
            if fname.startswith("._"):
                continue
            ext = os.path.splitext(fname)[1].lower()
            if ext not in CBR_IMAGE_EXTS:
                continue
            full = os.path.realpath(os.path.join(root, fname))
            # Strict path-traversal guard (blocks Zip Slip / symlinks escaping session dir)
            if not full.startswith(prefix):
                continue
            if os.path.isfile(full):
                found.append(Path(full))
    found.sort(key=lambda p: _natural_sort_key(os.path.relpath(p, real_base)))
    return found


def _get_rapidocr():
    global _ocr_engine
    with _ocr_lock:
        if _ocr_engine is not None:
            return _ocr_engine
        if has_module("rapidocr_onnxruntime"):
            from rapidocr_onnxruntime import RapidOCR
            _ocr_engine = RapidOCR()
            return _ocr_engine
        if has_module("rapidocr"):
            from rapidocr import RapidOCR
            _ocr_engine = RapidOCR()
            return _ocr_engine
        return None


def _run_rapidocr_image(image_b64: str) -> tuple[str, list[str]]:
    if "," in image_b64 and image_b64.startswith("data:image/"):
        image_b64 = image_b64.split(",", 1)[1]
    raw = base64.b64decode(image_b64, validate=False)
    if not raw or len(raw) > MAX_OCR_BODY:
        raise ValueError("Ảnh trang PDF không hợp lệ hoặc quá lớn")
    from PIL import Image
    import numpy as np

    with Image.open(io.BytesIO(raw)) as im:
        rgb = im.convert("RGB")
        arr = np.array(rgb)
    engine = _get_rapidocr()
    if engine is None:
        raise RuntimeError("RapidOCR chưa được cài đặt")
    result = engine(arr)
    # rapidocr_onnxruntime returns (items, elapsed); rapidocr v2+ returns object with .txts
    lines: list[str] = []
    if isinstance(result, tuple):
        items = result[0] or []
        for item in items:
            if isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], str):
                t = item[1].strip()
                if t:
                    lines.append(t)
    elif hasattr(result, "txts") and result.txts:
        lines = [str(t).strip() for t in result.txts if str(t).strip()]
    return "\n".join(lines).strip(), lines


_ALLOWED_STATIC_FILES = frozenset({
    "/",
    "/index.html",
    "/app.js",
    "/sw.js",
    "/manifest.webmanifest",
    "/favicon.ico",
})
_ALLOWED_STATIC_PREFIXES = ("/js/", "/styles/", "/icons/", "/data/", "/vendor/")


def _allowed_local_hostnames() -> set[str]:
    allowed = {"127.0.0.1", "localhost", "::1"}
    env_host = str(HOST or "").strip().lower().strip("[]").rstrip(".")
    if env_host and env_host not in ("0.0.0.0", "::"):
        allowed.add(env_host)
    return allowed


def _extract_host_header_hostname(host_header: str) -> str:
    raw = str(host_header or "").strip()
    if not raw or any(ch in raw for ch in ("/", "\\", "@", " ", "\t", "\r", "\n")):
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end <= 1:
            return ""
        rest = raw[end + 1:]
        if rest and not re.match(r"^:\d{1,5}$", rest):
            return ""
        return raw[1:end].lower().rstrip(".")
    if raw.count(":") > 1:
        # Bare IPv6 without brackets (e.g. ::1)
        return raw.lower().rstrip(".")
    if ":" in raw:
        host, port_s = raw.rsplit(":", 1)
        if not port_s.isdigit():
            return ""
        return host.lower().rstrip(".")
    return raw.lower().rstrip(".")


def _is_allowed_local_host(host_header: str) -> bool:
    hostname = _extract_host_header_hostname(host_header)
    return bool(hostname) and hostname in _allowed_local_hostnames()


def _is_allowed_api_origin(origin_header: str, sec_fetch_site: str = "") -> bool:
    sfs = str(sec_fetch_site or "").strip().lower()
    if sfs and sfs not in ("same-origin", "none"):
        return False
    origin = str(origin_header or "").strip()
    if not origin:
        return True
    if origin.lower() == "null":
        return False
    parsed = urlparse(origin)
    if (parsed.scheme or "").lower() not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    return bool(host) and host in _allowed_local_hostnames()


def _is_allowed_static_path(clean_path: str) -> bool:
    decoded = unquote(str(clean_path or ""))
    if not decoded.startswith("/") or "\x00" in decoded or "\\" in decoded:
        return False
    if "//" in decoded:
        return False
    segments = [seg for seg in decoded.split("/") if seg]
    for seg in segments:
        if seg in (".", "..") or seg.startswith("."):
            return False
    if decoded in _ALLOWED_STATIC_FILES:
        return True
    if not any(decoded.startswith(prefix) for prefix in _ALLOWED_STATIC_PREFIXES):
        return False
    try:
        real_root = os.path.realpath(ROOT)
        rel = decoded.lstrip("/")
        real_target = os.path.realpath(os.path.join(real_root, rel))
        prefix = real_root if real_root.endswith(os.sep) else real_root + os.sep
        return real_target.startswith(prefix)
    except OSError:
        return False


def _validate_webdav_target(url_str: str) -> tuple[str, str, int, str, str]:
    """Validate WebDAV target URL against SSRF (blocks link-local/metadata, loopback, and IPv4-mapped IPv6)."""
    parsed = urlparse(str(url_str or "").strip())
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError("URL WebDAV phải bắt đầu bằng https:// hoặc http://")
    if parsed.username or parsed.password:
        raise ValueError("Không nhúng tài khoản/mật khẩu trực tiếp trong URL WebDAV")
    host = (parsed.hostname or "").strip()
    if not host:
        raise ValueError("Thiếu tên miền/IP máy chủ WebDAV")
    lower_host = host.lower().rstrip(".")
    if (lower_host == "localhost" or lower_host.endswith(".localhost")) and not WEBDAV_ALLOW_LOOPBACK:
        raise PermissionError("Chặn truy cập loopback localhost (chống SSRF)")
    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise ValueError("Cổng máy chủ WebDAV không hợp lệ") from exc
    if port < 1 or port > 65535:
        raise ValueError("Cổng máy chủ WebDAV không hợp lệ")

    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError("Không phân giải được tên miền máy chủ WebDAV") from exc
    if not infos:
        raise ValueError("Không tìm thấy địa chỉ IP cho máy chủ WebDAV")

    pinned_ip: str | None = None
    for info in infos:
        ip_str = info[4][0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        check_ip = ip.ipv4_mapped if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None else ip
        if check_ip.is_unspecified or check_ip.is_multicast or check_ip.is_link_local or check_ip.is_reserved:
            raise PermissionError("Chặn địa chỉ IP nội bộ không an toàn (metadata/link-local)")
        if check_ip.is_loopback and not WEBDAV_ALLOW_LOOPBACK:
            raise PermissionError("Chặn địa chỉ loopback 127.0.0.1/::1 (chống SSRF)")
        if pinned_ip is None:
            pinned_ip = ip_str

    if not pinned_ip:
        raise ValueError("Không tìm thấy địa chỉ IP hợp lệ cho máy chủ WebDAV")

    path = parsed.path or "/"
    if not path.startswith("/"):
        path = "/" + path
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return scheme, host, port, path, pinned_ip


def _is_forbidden_source_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Block all non-public IP addresses for external source fetching (stricter than WebDAV)."""
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return _is_forbidden_source_ip(ip_obj.ipv4_mapped)
    if (
        ip_obj.is_loopback
        or ip_obj.is_unspecified
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_private
        or ip_obj.is_reserved
    ):
        return True
    if isinstance(ip_obj, ipaddress.IPv4Address):
        octets = ip_obj.packed
        # CGNAT 100.64.0.0/10
        if octets[0] == 100 and 64 <= octets[1] <= 127:
            return True
    return False


def _validate_source_url(url_str: str) -> tuple[str, str, int, str]:
    """Validate external source URL (HTTPS-only, no userinfo, no internal hosts)."""
    parsed = urlparse(str(url_str or "").strip())
    scheme = (parsed.scheme or "").lower()
    if scheme != "https":
        raise ValueError("Chỉ cho phép tải nguồn truyện qua HTTPS để bảo mật")
    if parsed.username or parsed.password:
        raise ValueError("Không hỗ trợ tài khoản/mật khẩu nhúng trong URL")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError("Thiếu tên miền máy chủ nguồn truyện")
    if (
        host == "localhost"
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host == "metadata.google.internal"
    ):
        raise PermissionError("Chặn địa chỉ máy chủ nội bộ (chống SSRF)")
    try:
        port = parsed.port or 443
    except ValueError as exc:
        raise ValueError("Cổng máy chủ nguồn truyện không hợp lệ") from exc
    if port < 1 or port > 65535:
        raise ValueError("Cổng máy chủ nguồn truyện không hợp lệ")
    path = parsed.path or "/"
    if not path.startswith("/"):
        path = "/" + path
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return scheme, host, port, path


def _resolve_public_source_ip(host: str, port: int) -> str:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError("Không phân giải được tên miền nguồn truyện") from exc
    if not infos:
        raise ValueError("Không tìm thấy địa chỉ IP cho nguồn truyện")
    valid_v4: str | None = None
    valid_v6: str | None = None
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if _is_forbidden_source_ip(ip_obj):
            raise PermissionError("Địa chỉ IP nguồn truyện bị chặn (nội bộ/loopback/link-local)")
        if ip_obj.version == 4 and valid_v4 is None:
            valid_v4 = ip_str
        elif ip_obj.version == 6 and valid_v6 is None:
            valid_v6 = ip_str
    valid_ip = valid_v4 or valid_v6
    if not valid_ip:
        raise ValueError("Không tìm thấy địa chỉ IP hợp lệ cho nguồn truyện")
    return valid_ip


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Connect directly to a pre-validated IP (prevents DNS rebinding on HTTP WebDAV LAN targets)."""

    def __init__(self, host: str, port: int, pinned_ip: str, timeout: int):
        super().__init__(host, port=port, timeout=timeout)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout, self.source_address)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connect directly to a pre-validated IP while verifying TLS cert & SNI against original hostname."""

    def __init__(self, host: str, port: int, pinned_ip: str, timeout: int, context: ssl.SSLContext):
        super().__init__(host, port=port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._pinned_ip, self.port), self.timeout, self.source_address)
        try:
            self.sock = self._context.wrap_socket(raw_sock, server_hostname=self.host)
        except Exception:
            raw_sock.close()
            raise


def _normalize_source_charset(raw: str | None) -> str | None:
    clean = str(raw or "").strip().lower().replace("_", "-")
    mapping = {
        "": None,
        "auto": None,
        "utf-8": "utf-8",
        "utf8": "utf-8",
        "shift-jis": "shift_jis",
        "sjis": "shift_jis",
        "x-sjis": "shift_jis",
        "ms932": "shift_jis",
        "cp932": "shift_jis",
        "windows-31j": "shift_jis",
        "euc-jp": "euc-jp",
        "eucjp": "euc-jp",
        "x-euc-jp": "euc-jp",
        "gbk": "gbk",
        "cp936": "gbk",
        "ms936": "gbk",
        "windows-936": "gbk",
        "gb2312": "gbk",
        "gb-2312-80": "gbk",
        "x-gbk": "gbk",
        "gb18030": "gb18030",
        "iso-8859-1": "iso-8859-1",
        "latin1": "iso-8859-1",
        "latin-1": "iso-8859-1",
        "us-ascii": "utf-8",
        "ascii": "utf-8",
    }
    return mapping.get(clean, clean)


def _python_codecs_for_label(label: str) -> list[str]:
    if label == "shift_jis":
        return ["cp932", "shift_jis"]
    if label == "euc-jp":
        return ["euc_jp"]
    if label in ("gbk", "gb18030"):
        return ["gb18030", "gbk"]
    return [label]


def _decompress_source_body(raw_bytes: bytes, content_encoding: str, max_bytes: int) -> bytes:
    enc = str(content_encoding or "").strip().lower()
    if not raw_bytes or not enc or enc == "identity":
        if len(raw_bytes) > max_bytes:
            raise OverflowError("Phản hồi từ nguồn truyện vượt quá giới hạn 4 MB")
        return raw_bytes
    if "gzip" in enc:
        decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
    elif "deflate" in enc:
        decomp = zlib.decompressobj(zlib.MAX_WBITS)
    else:
        return raw_bytes

    def _inflate(obj: zlib._Decompress, payload: bytes) -> bytes:
        out = bytearray()
        chunk_size = 65536
        # Feed in bounded output chunks to prevent gzip bomb RAM exhaustion
        first = obj.decompress(payload, max_bytes + 1)
        out.extend(first)
        if len(out) > max_bytes or obj.unconsumed_tail:
            raise OverflowError("Phản hồi từ nguồn truyện vượt quá giới hạn 4 MB")
        rem = obj.flush(chunk_size)
        out.extend(rem)
        if len(out) > max_bytes:
            raise OverflowError("Phản hồi từ nguồn truyện vượt quá giới hạn 4 MB")
        return bytes(out)

    try:
        return _inflate(decomp, raw_bytes)
    except zlib.error:
        if "deflate" in enc:
            raw_decomp = zlib.decompressobj(-zlib.MAX_WBITS)
            try:
                return _inflate(raw_decomp, raw_bytes)
            except zlib.error:
                raise ValueError("Không thể giải nén dữ liệu deflate từ nguồn truyện")
        if "gzip" in enc:
            try:
                with gzip.GzipFile(fileobj=io.BytesIO(raw_bytes)) as gz:
                    out = gz.read(max_bytes + 1)
                if len(out) > max_bytes:
                    raise OverflowError("Phản hồi từ nguồn truyện vượt quá giới hạn 4 MB")
                return out
            except OverflowError:
                raise
            except Exception as exc:
                raise ValueError("Không thể giải nén dữ liệu gzip từ nguồn truyện") from exc
        raise ValueError("Lỗi giải nén phản hồi từ nguồn truyện")


def _decode_source_bytes(raw_bytes: bytes, content_type: str = "", charset_hint: str | None = None) -> tuple[str, str]:
    if not raw_bytes:
        return "", "utf-8"

    def _try_decode(label: str) -> str | None:
        for codec in _python_codecs_for_label(label):
            try:
                return raw_bytes.decode(codec, errors="replace")
            except LookupError:
                continue
        return None

    # 1. Explicit hint
    hint_label = _normalize_source_charset(charset_hint)
    if hint_label:
        decoded = _try_decode(hint_label)
        if decoded is not None:
            return decoded, hint_label

    # 2. BOM
    if raw_bytes.startswith(b"\xef\xbb\xbf"):
        return raw_bytes[3:].decode("utf-8", errors="replace"), "utf-8"
    if raw_bytes.startswith(b"\xff\xfe"):
        return raw_bytes[2:].decode("utf-16-le", errors="replace"), "utf-16le"
    if raw_bytes.startswith(b"\xfe\xff"):
        return raw_bytes[2:].decode("utf-16-be", errors="replace"), "utf-16be"

    # 3. Content-Type header
    hdr_m = SOURCE_HEADER_CHARSET_RE.search(content_type or "")
    if hdr_m:
        hdr_label = _normalize_source_charset(hdr_m.group(1))
        if hdr_label:
            decoded = _try_decode(hdr_label)
            if decoded is not None:
                return decoded, hdr_label

    # 4. HTML <meta charset> in first 8 KB
    head = raw_bytes[:8192]
    meta_m = SOURCE_META_CHARSET_RE.search(head) or SOURCE_META_HTTP_EQUIV_RE.search(head)
    if meta_m:
        meta_raw = meta_m.group(1).decode("ascii", errors="ignore")
        meta_label = _normalize_source_charset(meta_raw)
        if meta_label:
            decoded = _try_decode(meta_label)
            if decoded is not None:
                return decoded, meta_label

    # 5. Strict UTF-8 check
    try:
        return raw_bytes.decode("utf-8", errors="strict"), "utf-8"
    except UnicodeDecodeError:
        pass

    # 6. <html lang> hint fallback
    lang_m = SOURCE_HTML_LANG_RE.search(head)
    if lang_m:
        lang = lang_m.group(1).decode("ascii", errors="ignore").lower()
        if lang.startswith("ja"):
            decoded = _try_decode("shift_jis")
            if decoded is not None:
                return decoded, "shift_jis"
        if lang.startswith("zh"):
            decoded = _try_decode("gb18030")
            if decoded is not None:
                return decoded, "gb18030"

    return raw_bytes.decode("utf-8", errors="replace"), "utf-8"


def _detect_source_block(
    status: int,
    content_type: str,
    server: str,
    cf_mitigated: str,
    body_sample: str,
) -> tuple[bool, str, str]:
    lower_body = (body_sample or "").lower()
    lower_server = (server or "").lower()
    lower_type = (content_type or "").lower()
    is_html = (not lower_type) or ("html" in lower_type) or ("<html" in lower_body)

    if str(cf_mitigated or "").strip().lower() == "challenge":
        return (
            True,
            "cloudflare",
            "Trang này đang bật màn hình kiểm tra Cloudflare. Ứng dụng không tự vượt chống bot — hãy mở liên kết bằng trình duyệt để đọc trực tiếp.",
        )
    if status == 429:
        return (
            True,
            "rate_limit",
            "Trang nguồn đang giới hạn tốc độ truy cập (HTTP 429). Vui lòng đợi một lúc rồi thử lại.",
        )
    if status == 401:
        return (
            True,
            "auth",
            "Trang này yêu cầu đăng nhập (HTTP 401). Hãy mở trong trình duyệt nếu bạn có tài khoản.",
        )
    if status == 402:
        return True, "paywall", "Nội dung này nằm sau tường trả phí (HTTP 402)."

    has_cf = any(m in lower_body for m in _CF_MARKERS) or (
        "cloudflare" in lower_server and status in (403, 503) and is_html
    )
    if is_html and (status in (403, 503) or len(lower_body) < 15000) and has_cf:
        return (
            True,
            "cloudflare",
            "Trang này đang được Cloudflare bảo vệ bằng thử thách trình duyệt. Ứng dụng không tự vượt chống bot — hãy mở bằng trình duyệt.",
        )

    has_captcha = any(m in lower_body for m in _CAPTCHA_MARKERS)
    if is_html and has_captcha and (status in (403, 429, 503) or len(lower_body) < 16000):
        return (
            True,
            "captcha",
            "Trang này yêu cầu xác minh CAPTCHA/anti-bot. Ứng dụng không giải hoặc vượt CAPTCHA — hãy mở bằng trình duyệt.",
        )

    if status == 403:
        return (
            True,
            "forbidden",
            "Trang nguồn từ chối truy cập (HTTP 403). Có thể trang chặn tải ngoài hoặc yêu cầu trình duyệt.",
        )

    if is_html and status in (200, 403) and len(lower_body) < 10000 and any(m in lower_body for m in _AUTH_MARKERS):
        return (
            True,
            "auth",
            "Trang có vẻ yêu cầu đăng nhập để xem nội dung. Hãy mở liên kết bằng trình duyệt.",
        )

    return False, "", ""


def _fetch_external_source(
    url_str: str,
    charset_hint: str | None = None,
    accept: str | None = None,
    accept_language: str | None = None,
    max_bytes: int = MAX_SOURCE_BYTES,
) -> dict:
    capped = max(1024, min(int(max_bytes or MAX_SOURCE_BYTES), MAX_SOURCE_BYTES))
    accept_hdr = str(accept or "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8").strip()
    lang_hdr = str(accept_language or "vi,en;q=0.9,ja;q=0.8,zh-CN;q=0.8").strip()
    if "\r" in accept_hdr or "\n" in accept_hdr or "\r" in lang_hdr or "\n" in lang_hdr:
        raise ValueError("Header yêu cầu chứa ký tự không hợp lệ")

    current_url = str(url_str or "").strip()
    ctx = ssl.create_default_context()
    redirects = 0

    while True:
        _, host, port, path = _validate_source_url(current_url)
        pinned_ip = _resolve_public_source_ip(host, port)
        conn = _PinnedHTTPSConnection(host, port, pinned_ip, SOURCE_TIMEOUT_SEC, ctx)
        try:
            conn.request(
                "GET",
                path,
                headers={
                    "User-Agent": "TieuThuVien/3.0 (Local-First Reader)",
                    "Accept": accept_hdr[:256],
                    "Accept-Language": lang_hdr[:128],
                    "Accept-Encoding": "gzip, deflate, identity",
                    "Connection": "close",
                },
            )
            resp = conn.getresponse()
            status = resp.status
            location = resp.getheader("Location") or ""
            content_type = resp.getheader("Content-Type") or ""
            content_encoding = resp.getheader("Content-Encoding") or ""
            server_hdr = resp.getheader("Server") or ""
            cf_mitigated = resp.getheader("CF-Mitigated") or ""

            if status in (301, 302, 303, 307, 308) and location.strip():
                if redirects >= SOURCE_MAX_REDIRECTS:
                    raise RuntimeError("Nguồn truyện chuyển hướng quá nhiều lần")
                next_url = urljoin(current_url, location.strip())
                _validate_source_url(next_url)
                current_url = next_url
                redirects += 1
                continue

            raw_bytes = resp.read(capped + 1)
            if len(raw_bytes) > capped:
                raise OverflowError("Phản hồi từ nguồn truyện vượt quá giới hạn 4 MB")
        finally:
            try:
                conn.close()
            except Exception:
                pass

        decompressed = _decompress_source_body(raw_bytes, content_encoding, capped)
        text, charset_label = _decode_source_bytes(decompressed, content_type, charset_hint)
        blocked, blocked_kind, blocked_msg = _detect_source_block(
            status=status,
            content_type=content_type,
            server=server_hdr,
            cf_mitigated=cf_mitigated,
            body_sample=text[:16384],
        )
        return {
            "ok": True,
            "status": status,
            "finalUrl": current_url,
            "contentType": content_type,
            "charset": charset_label,
            "body": "" if blocked else text,
            "bytes": len(decompressed),
            "blocked": blocked,
            "blockedKind": blocked_kind,
            "blockedMessage": blocked_msg,
        }


def _sniff_raster_image_mime(data: bytes) -> str:
    """Verify actual image magic bytes (blocks SVG/HTML disguised as raster images)."""
    if len(data) < 12:
        return ""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return ""


def _fetch_external_source_image(url_str: str, max_bytes: int = DEFAULT_SOURCE_IMAGE_BYTES) -> dict:
    """Stateless zero-log HTTPS image fetcher with SSRF/DNS-rebinding guard and magic-byte validation."""
    capped = max(1024, min(int(max_bytes or DEFAULT_SOURCE_IMAGE_BYTES), MAX_SOURCE_IMAGE_BYTES))
    current_url = str(url_str or "").strip()
    ctx = ssl.create_default_context()
    redirects = 0

    while True:
        _, host, port, path = _validate_source_url(current_url)
        pinned_ip = _resolve_public_source_ip(host, port)
        conn = _PinnedHTTPSConnection(host, port, pinned_ip, SOURCE_TIMEOUT_SEC, ctx)
        try:
            conn.request(
                "GET",
                path,
                headers={
                    "User-Agent": "TieuThuVien/3.0 (Local-First Reader)",
                    "Accept": "image/jpeg,image/png,image/webp,image/gif;q=0.9,*/*;q=0.1",
                    "Accept-Encoding": "gzip, deflate, identity",
                    "Connection": "close",
                },
            )
            resp = conn.getresponse()
            status = resp.status
            location = resp.getheader("Location") or ""
            content_type = (resp.getheader("Content-Type") or "").split(";", 1)[0].strip().lower()
            content_encoding = resp.getheader("Content-Encoding") or ""

            if status in (301, 302, 303, 307, 308) and location.strip():
                if redirects >= SOURCE_MAX_REDIRECTS:
                    raise RuntimeError("Ảnh bìa chuyển hướng quá nhiều lần")
                next_url = urljoin(current_url, location.strip())
                _validate_source_url(next_url)
                current_url = next_url
                redirects += 1
                continue

            if status != 200:
                return {"ok": False, "status": status, "error": f"Không tải được ảnh bìa (HTTP {status})"}
            raw_bytes = resp.read(capped + 1)
            if len(raw_bytes) > capped:
                cap_mb = capped / (1024 * 1024)
                cap_label = f"{cap_mb:.0f} MB" if cap_mb >= 1 and cap_mb.is_integer() else f"{cap_mb:.1f} MB"
                raise OverflowError(f"Ảnh vượt quá giới hạn tối đa {cap_label}")
        finally:
            try:
                conn.close()
            except Exception:
                pass

        decompressed = _decompress_source_body(raw_bytes, content_encoding, capped)
        sniffed = _sniff_raster_image_mime(decompressed)
        if not sniffed:
            raise ValueError("Phản hồi không phải ảnh bìa raster hợp lệ (chỉ hỗ trợ JPG/PNG/WebP/GIF)")
        return {
            "ok": True,
            "contentType": sniffed,
            "bytes": len(decompressed),
            "base64": base64.b64encode(decompressed).decode("ascii"),
        }


def _sanitize_download_filename(raw_name: str) -> str:
    """Strip path traversal, slashes and control characters from a downloaded filename."""
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", "", str(raw_name or "")).strip()
    cleaned = cleaned.replace("\\", "/").split("/")[-1].strip()
    cleaned = cleaned.replace("..", "_").strip(" .")
    if not cleaned:
        return "novel.txt"
    return cleaned[:140]


def _extract_filename_from_disposition(header_val: str, fallback_url: str) -> str:
    raw = str(header_val or "")
    m_star = re.search(r"""filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)""", raw)
    if m_star:
        candidate = unquote(m_star.group(1).strip().strip('"').strip("'"))
        if candidate:
            return _sanitize_download_filename(candidate)
    m_plain = re.search(r"""filename\s*=\s*(?:"([^"\r\n]+)"|([^;\r\n]+))""", raw, re.IGNORECASE)
    if m_plain:
        candidate = (m_plain.group(1) or m_plain.group(2) or "").strip().strip("'\"")
        if candidate:
            return _sanitize_download_filename(unquote(candidate))
    try:
        parsed = urlparse(str(fallback_url or ""))
        seg = parsed.path.rstrip("/").split("/")[-1]
        if seg:
            return _sanitize_download_filename(unquote(seg))
    except Exception:
        pass
    return "novel.txt"


def _looks_like_html_payload(content_type: str, data: bytes) -> bool:
    ctype = str(content_type or "").split(";", 1)[0].strip().lower()
    if "text/html" in ctype or "application/xhtml+xml" in ctype:
        return True
    sample = data[:512].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    return sample.startswith(b"<!doctype html") or sample.startswith(b"<html")


def _fetch_external_source_file(url_str: str, max_bytes: int = MAX_SOURCE_FILE_BYTES) -> dict:
    """Stateless zero-log HTTPS binary file fetcher (.txt/.zip/.epub) with SSRF/DNS-rebinding guard."""
    capped = max(1024, min(int(max_bytes or MAX_SOURCE_FILE_BYTES), MAX_SOURCE_FILE_BYTES))
    current_url = str(url_str or "").strip()
    ctx = ssl.create_default_context()
    redirects = 0

    while True:
        _, host, port, path = _validate_source_url(current_url)
        pinned_ip = _resolve_public_source_ip(host, port)
        conn = _PinnedHTTPSConnection(host, port, pinned_ip, SOURCE_TIMEOUT_SEC, ctx)
        try:
            conn.request(
                "GET",
                path,
                headers={
                    "User-Agent": "TieuThuVien/3.0 (Local-First Reader)",
                    "Accept": "text/plain,application/zip,application/epub+zip,application/octet-stream,*/*;q=0.5",
                    "Accept-Encoding": "gzip, deflate, identity",
                    "Connection": "close",
                },
            )
            resp = conn.getresponse()
            status = resp.status
            location = resp.getheader("Location") or ""
            content_type = resp.getheader("Content-Type") or ""
            content_encoding = resp.getheader("Content-Encoding") or ""
            disposition = resp.getheader("Content-Disposition") or ""
            server_hdr = resp.getheader("Server") or ""
            cf_mitigated = resp.getheader("CF-Mitigated") or ""

            if status in (301, 302, 303, 307, 308) and location.strip():
                if redirects >= SOURCE_MAX_REDIRECTS:
                    raise RuntimeError("Nguồn tệp chuyển hướng quá nhiều lần")
                next_url = urljoin(current_url, location.strip())
                _validate_source_url(next_url)
                current_url = next_url
                redirects += 1
                continue

            raw_bytes = resp.read(capped + 1)
            if len(raw_bytes) > capped:
                raise OverflowError("Tệp vượt quá giới hạn tối đa 20 MB. Hãy tải bằng trình duyệt rồi nạp vào Xưởng Sách.")
        finally:
            try:
                conn.close()
            except Exception:
                pass

        decompressed = _decompress_source_body(raw_bytes, content_encoding, capped)
        is_html = _looks_like_html_payload(content_type, decompressed)
        if status != 200 or is_html:
            sample_text = decompressed[:16384].decode("utf-8", errors="ignore")
            blocked, blocked_kind, blocked_msg = _detect_source_block(
                status=status,
                content_type=content_type,
                server=server_hdr,
                cf_mitigated=cf_mitigated,
                body_sample=sample_text,
            )
            if blocked:
                return {
                    "ok": True,
                    "blocked": True,
                    "blockedKind": blocked_kind,
                    "blockedMessage": blocked_msg,
                    "finalUrl": current_url,
                    "status": status,
                }
            if status != 200:
                return {"ok": False, "status": status, "error": f"Không tải được tệp nguồn (HTTP {status})"}
            return {
                "ok": True,
                "blocked": False,
                "isHtmlPage": True,
                "status": status,
                "finalUrl": current_url,
                "contentType": content_type,
            }

        return {
            "ok": True,
            "blocked": False,
            "isHtmlPage": False,
            "status": status,
            "finalUrl": current_url,
            "contentType": content_type,
            "fileName": _extract_filename_from_disposition(disposition, current_url),
            "bytes": len(decompressed),
            "data": decompressed,
        }


def _validate_llm_target(url_str: str) -> tuple[str, int, str, str]:
    """Validate external LLM API target (HTTPS-only, public pinned IP against SSRF/rebinding)."""
    _, host, port, path = _validate_source_url(url_str)
    pinned_ip = _resolve_public_source_ip(host, port)
    return host, port, path, pinned_ip


def _sanitize_llm_headers(headers_in: object) -> dict[str, str]:
    """Allow only safe LLM request headers and reject CRLF injection."""
    if headers_in is None:
        return {}
    if not isinstance(headers_in, dict):
        raise ValueError("Header yêu cầu AI không hợp lệ")
    out: dict[str, str] = {}
    for k, v in headers_in.items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        if "\r" in k or "\n" in k or "\r" in v or "\n" in v:
            raise ValueError("Header chứa ký tự không hợp lệ")
        canon = LLM_ALLOWED_HEADERS.get(k.strip().lower())
        if not canon:
            continue
        clean_v = v.strip()
        if len(clean_v) > 4096:
            raise ValueError("Giá trị header yêu cầu AI quá dài")
        if clean_v:
            out[canon] = clean_v
    return out


def _normalize_google_tts_lang(raw: str | None) -> str:
    s = str(raw or "").strip()
    if not s:
        return "vi"
    low = s.lower()
    if low == "vi" or low.startswith("vi-"):
        return "vi"
    if low in ("zh", "zh-cn", "zh-tw", "zh-hk", "cmn") or low.startswith("zh-"):
        return "zh-CN"
    if low == "en" or low.startswith("en-"):
        return "en"
    if low == "ja" or low.startswith("ja-"):
        return "ja"
    if low == "ko" or low.startswith("ko-"):
        return "ko"
    for code in GOOGLE_TTS_LANGS:
        if low == code.lower():
            return code
    return "vi"


def _fetch_google_tts(text: str, lang: str = "vi") -> tuple[str, str]:
    """Stateless zero-log HTTPS GET to hardcoded translate.googleapis.com (no SSRF)."""
    clean = str(text or "").strip()
    if not clean or not HAS_WORD_RE.search(clean):
        raise ValueError("Thiếu nội dung chữ đọc được")
    if len(clean) > MAX_GOOGLE_TTS_CHARS:
        raise ValueError(f"Đoạn văn Google TTS quá dài (tối đa {MAX_GOOGLE_TTS_CHARS} ký tự)")

    tl = _normalize_google_tts_lang(lang)
    host = "translate.googleapis.com"
    port = 443
    path = f"/translate_tts?ie=UTF-8&client=gtx&tl={tl}&q={quote(clean, safe='')}"
    pinned_ip = _resolve_public_source_ip(host, port)
    ctx = ssl.create_default_context()
    conn = _PinnedHTTPSConnection(host, port, pinned_ip, GOOGLE_TTS_TIMEOUT_SEC, ctx)
    try:
        conn.request("GET", path, headers={
            "User-Agent": "Mozilla/5.0",
            "Accept": "audio/mpeg, audio/*",
            "Accept-Encoding": "identity",
            "Connection": "close",
        })
        resp = conn.getresponse()
        if resp.status != 200:
            raise RuntimeError(f"Google TTS trả HTTP {resp.status}")
        ct = (resp.getheader("Content-Type") or "").split(";", 1)[0].strip().lower()
        raw = resp.read(MAX_GOOGLE_TTS_BYTES + 1)
        if len(raw) > MAX_GOOGLE_TTS_BYTES:
            raise OverflowError("Âm thanh Google TTS vượt quá giới hạn 1 MB")
        if len(raw) < 128 or not ct.startswith("audio/"):
            raise RuntimeError("Phản hồi Google TTS không phải âm thanh hợp lệ")
        return base64.b64encode(raw).decode("ascii"), (ct or "audio/mpeg")
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _proxy_llm_post(url_str: str, headers_in: object, body_str: str, response_mode: str = "text") -> dict:
    """Stateless zero-log HTTPS POST forwarder for OpenAI-compatible/LLM & TTS APIs (no redirects)."""
    host, port, path, pinned_ip = _validate_llm_target(url_str)
    body_bytes = body_str.encode("utf-8")
    if len(body_bytes) <= 0:
        raise ValueError("Nội dung yêu cầu AI bị rỗng")
    if len(body_bytes) > MAX_LLM_REQ_BYTES:
        raise OverflowError("Nội dung yêu cầu AI vượt quá 2 MB")

    want_b64 = str(response_mode or "text").strip().lower() == "base64"
    out_headers = {
        "User-Agent": "TieuThuVien/3.0",
        "Accept": "audio/mpeg, audio/wav, audio/*, application/json" if want_b64 else "application/json",
        "Accept-Encoding": "identity",
        "Content-Type": "application/json",
        "Connection": "close",
        "Content-Length": str(len(body_bytes)),
    }
    out_headers.update(_sanitize_llm_headers(headers_in))

    ctx = ssl.create_default_context()
    conn = _PinnedHTTPSConnection(host, port, pinned_ip, LLM_PROXY_TIMEOUT_SEC, ctx)
    try:
        conn.request("POST", path, body=body_bytes, headers=out_headers)
        resp = conn.getresponse()
        raw_resp = resp.read(MAX_LLM_RESP_BYTES + 1)
        if len(raw_resp) > MAX_LLM_RESP_BYTES:
            raise OverflowError("Phản hồi từ nguồn AI vượt quá 8 MB")
        content_type = resp.getheader("Content-Type") or ""
        retry_after = resp.getheader("Retry-After") or ""
        if 200 <= resp.status < 300 and (want_b64 or content_type.strip().lower().startswith("audio/")):
            return {
                "ok": True,
                "status": resp.status,
                "contentType": content_type,
                "retryAfter": retry_after,
                "isBinary": True,
                "bodyBase64": base64.b64encode(raw_resp).decode("ascii"),
                "body": "",
            }
        return {
            "ok": True,
            "status": resp.status,
            "contentType": content_type,
            "retryAfter": retry_after,
            "body": raw_resp.decode("utf-8", errors="replace"),
        }
    finally:
        try:
            conn.close()
        except Exception:
            pass


def has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def _normalize_rate(raw: str | None) -> str:
    if not raw or not isinstance(raw, str):
        return "+0%"
    m = RATE_RE.match(raw.strip())
    if not m:
        return "+0%"
    sign, num_s = m.group(1), int(m.group(2))
    val = -num_s if sign == "-" else num_s
    val = max(-50, min(100, val))
    return f"{val:+d}%"


def _normalize_pitch(raw: str | None) -> str:
    if not raw or not isinstance(raw, str):
        return "+0Hz"
    m = PITCH_RE.match(raw.strip())
    if not m:
        return "+0Hz"
    sign, num_s = m.group(1), int(m.group(2))
    val = -num_s if sign == "-" else num_s
    val = max(-30, min(30, val))
    return f"{val:+d}Hz"


def _effective_pitch_for_voice(voice: str, pitch: str) -> str:
    """Native vi-VN-* Edge voices reject non-zero pitch; force +0Hz to avoid wasted retries."""
    if str(voice or "").startswith("vi-VN-"):
        return "+0Hz"
    return _normalize_pitch(pitch)


async def _synthesize_edge_once(text: str, voice: str, rate: str, pitch: str, boundary: str) -> tuple[bytes, list[dict]]:
    import edge_tts

    comm = edge_tts.Communicate(
        text=text,
        voice=voice,
        rate=rate,
        pitch=pitch,
        boundary=boundary,
        connect_timeout=10,
        receive_timeout=25,
    )
    audio_buf = io.BytesIO()
    words: list[dict] = []
    async for chunk in comm.stream():
        ctype = chunk.get("type")
        if ctype == "audio":
            data = chunk.get("data")
            if data:
                audio_buf.write(data)
        elif ctype == "WordBoundary":
            w_text = chunk.get("text", "")
            offset_ticks = chunk.get("offset", 0) or 0
            dur_ticks = chunk.get("duration", 0) or 0
            if w_text:
                words.append({
                    "text": w_text,
                    "offsetMs": round(offset_ticks / 10000.0, 1),
                    "durationMs": round(dur_ticks / 10000.0, 1),
                })
    return audio_buf.getvalue(), words


def _synthesize_with_retry(text: str, voice: str, rate: str, pitch: str = "+0Hz") -> tuple[bytes, list[dict], str]:
    """Retry transient Microsoft Edge TTS 'No audio was received' drops cleanly."""
    global _last_edge_call
    eff_pitch = _effective_pitch_for_voice(voice, pitch)
    attempts = [
        ("WordBoundary", 0.0, eff_pitch),
        ("WordBoundary", 0.35, eff_pitch),
        ("WordBoundary", 0.75, eff_pitch),
        ("SentenceBoundary", 0.9, eff_pitch),
    ]
    if eff_pitch != "+0Hz":
        attempts.append(("SentenceBoundary", 0.6, "+0Hz"))
    last_err: Exception | None = None
    with _tts_sem:
        for boundary, delay, cur_pitch in attempts:
            if delay > 0:
                time.sleep(delay)
            gap = 0.18 - (time.monotonic() - _last_edge_call)
            if gap > 0:
                time.sleep(gap)
            try:
                _last_edge_call = time.monotonic()
                audio_bytes, words = asyncio.run(_synthesize_edge_once(text, voice, rate, cur_pitch, boundary))
                if audio_bytes:
                    return audio_bytes, words, cur_pitch
                last_err = RuntimeError("edge-tts trả về audio rỗng")
            except Exception as exc:
                last_err = exc
    raise last_err or RuntimeError("edge-tts không trả về dữ liệu âm thanh")


def _get_or_synth_tts(text: str, voice: str, rate: str, pitch: str = "+0Hz") -> tuple[str, list[dict], bool, str]:
    eff_pitch = _effective_pitch_for_voice(voice, pitch)
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]
    cache_key = f"{voice}|{rate}|{eff_pitch}|{digest}"
    with _tts_lock:
        hit = _tts_cache.get(cache_key)
        if hit is not None:
            _tts_cache.move_to_end(cache_key)
            return hit[0], hit[1], True, eff_pitch

    audio_bytes, words, used_pitch = _synthesize_with_retry(text, voice, rate, eff_pitch)
    b64 = base64.b64encode(audio_bytes).decode("ascii")

    with _tts_lock:
        _tts_cache[cache_key] = (b64, words)
        _tts_cache.move_to_end(cache_key)
        while len(_tts_cache) > MAX_CACHE_ITEMS:
            _tts_cache.popitem(last=False)
    return b64, words, False, used_pitch


class TTVHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        clean_path = self.path.split("?", 1)[0].lower()
        if clean_path == "/" or clean_path.endswith((".html", ".js", ".mjs", ".css", ".webmanifest")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (ConnectionAbortedError, BrokenPipeError, ConnectionResetError):
            pass

    def _check_local_host(self) -> bool:
        if not _is_allowed_local_host(self.headers.get("Host", "")):
            self._send_json(403, {"ok": False, "error": "Host header không hợp lệ"})
            return False
        return True

    def _check_api_origin(self) -> bool:
        if not _is_allowed_api_origin(
            self.headers.get("Origin", ""),
            self.headers.get("Sec-Fetch-Site", ""),
        ):
            self._send_json(403, {"ok": False, "error": "Chặn yêu cầu khác nguồn (Origin)"})
            return False
        return True

    def do_GET(self) -> None:
        if not self._check_local_host():
            return
        parsed = urlparse(self.path)
        clean_path = parsed.path
        if clean_path.startswith("/api/"):
            if not self._check_api_origin():
                return
        if clean_path == "/api/health":
            cbr_kind, _ = _detect_cbr_tool()
            self._send_json(200, {
                "ok": True,
                "app": "Tieu Thu Vien",
                "python": platform.python_version(),
                "edge_tts": has_module("edge_tts"),
                "google_tts": True,
                "rapidocr": has_module("rapidocr_onnxruntime") or has_module("rapidocr"),
                "cbr_tool": cbr_kind,
                "webdav_proxy": True,
                "source_proxy": True,
                "llm_proxy": True,
            })
            return
        if clean_path == "/api/tts/voices":
            self._send_json(200, {
                "ok": True,
                "edge_tts": has_module("edge_tts"),
                "voices": CURATED_VOICES,
            })
            return
        if clean_path == "/api/cbr/page":
            self._handle_cbr_page_get(parse_qs(parsed.query))
            return
        if not _is_allowed_static_path(clean_path):
            self.send_error(404, "Not Found")
            return
        super().do_GET()

    def do_HEAD(self) -> None:
        if not self._check_local_host():
            return
        clean_path = urlparse(self.path).path
        if not _is_allowed_static_path(clean_path):
            self.send_error(404, "Not Found")
            return
        super().do_HEAD()

    def do_DELETE(self) -> None:
        if not self._check_local_host() or not self._check_api_origin():
            return
        parsed = urlparse(self.path)
        if parsed.path != "/api/cbr/session":
            self._send_json(404, {"ok": False, "error": "Không tìm thấy endpoint"})
            return
        sid = (parse_qs(parsed.query).get("session") or [""])[0]
        if not CBR_SESSION_RE.match(sid):
            self._send_json(400, {"ok": False, "error": "Session ID không hợp lệ"})
            return
        with _cbr_lock:
            entry = _cbr_sessions.pop(sid, None)
        _destroy_cbr_session(entry)
        self._send_json(200, {"ok": True})

    def _handle_cbr_page_get(self, qs: dict[str, list[str]]) -> None:
        sid = (qs.get("session") or [""])[0]
        idx_raw = (qs.get("index") or [""])[0]
        if not CBR_SESSION_RE.match(sid):
            self._send_json(400, {"ok": False, "error": "Session ID không hợp lệ"})
            return
        try:
            idx = int(idx_raw)
        except ValueError:
            self._send_json(400, {"ok": False, "error": "Chỉ số trang không hợp lệ"})
            return
        with _cbr_lock:
            _prune_cbr_sessions()
            entry = _cbr_sessions.get(sid)
            if not entry:
                self._send_json(404, {"ok": False, "error": "Phiên CBR đã hết hạn hoặc bị đóng"})
                return
            pages = entry["pages"]
            if idx < 0 or idx >= len(pages):
                self._send_json(404, {"ok": False, "error": "Trang không tồn tại"})
                return
            target = pages[idx]
            real_base = entry["real_base"]
            prefix = real_base if real_base.endswith(os.sep) else real_base + os.sep
            real_target = os.path.realpath(target)
            if not real_target.startswith(prefix) or not os.path.isfile(real_target):
                self._send_json(403, {"ok": False, "error": "Đường dẫn trang không hợp lệ"})
                return
        try:
            data = Path(real_target).read_bytes()
        except OSError:
            self._send_json(404, {"ok": False, "error": "Trang không còn khả dụng"})
            return
        mime = mimetypes.guess_type(real_target)[0] or "application/octet-stream"
        try:
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (ConnectionAbortedError, BrokenPipeError, ConnectionResetError):
            pass

    def _handle_cbr_session_post(self) -> None:
        tool_kind, tool_bin = _detect_cbr_tool()
        if not tool_kind or not tool_bin:
            self._send_json(503, {
                "ok": False,
                "error": "Máy chưa có công cụ giải nén RAR (7-Zip / UnRAR / bsdtar). Hãy cài 7-Zip hoặc chuyển .cbr sang .cbz."
            })
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_CBR_BODY:
            self._send_json(400, {"ok": False, "error": "Kích thước tệp CBR không hợp lệ (tối đa 150 MB)"})
            return

        tmpdir = tempfile.TemporaryDirectory(prefix="ttv_cbr_")
        base_path = Path(tmpdir.name)
        archive_path = base_path / "input.cbr"
        out_dir = base_path / "pages"
        out_dir.mkdir(exist_ok=True)
        try:
            # Stream upload in 64 KB chunks directly to disk to keep RAM low on 8 GB machines
            remaining = length
            with open(archive_path, "wb") as out_f:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    out_f.write(chunk)
                    remaining -= len(chunk)
            if remaining != 0:
                tmpdir.cleanup()
                self._send_json(400, {"ok": False, "error": "Dữ liệu tệp CBR tải lên bị gián đoạn"})
                return
            _extract_cbr_to_dir(archive_path, out_dir, tool_kind, tool_bin)
            # Remove uploaded archive right after extraction to halve disk usage
            try:
                archive_path.unlink()
            except OSError:
                pass
            pages = _collect_safe_comic_images(out_dir)
            if not pages:
                tmpdir.cleanup()
                self._send_json(400, {"ok": False, "error": "Không tìm thấy trang ảnh hợp lệ trong tệp CBR"})
                return
            sid = uuid.uuid4().hex
            with _cbr_lock:
                _cbr_sessions[sid] = {
                    "tmpdir": tmpdir,
                    "real_base": os.path.realpath(out_dir),
                    "pages": pages,
                    "created": time.time(),
                }
                _prune_cbr_sessions()
            self._send_json(200, {
                "ok": True,
                "session": sid,
                "tool": tool_kind,
                "count": len(pages),
                "pages": [p.name for p in pages],
            })
        except Exception as exc:
            try:
                tmpdir.cleanup()
            except Exception:
                pass
            self._send_json(422, {
                "ok": False,
                "error": f"Không giải nén được CBR bằng {tool_kind} ({exc}). Nếu là RAR5, hãy cài 7-Zip hoặc chuyển sang .cbz."
            })

    def _handle_ocr_post(self) -> None:
        if not (has_module("rapidocr_onnxruntime") or has_module("rapidocr")):
            self._send_json(503, {"ok": False, "error": "RapidOCR chưa được cài — tự fallback Tesseract.js"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_OCR_BODY:
            self._send_json(400, {"ok": False, "error": "Kích thước ảnh không hợp lệ (tối đa 8 MB)"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON không hợp lệ"})
            return
        img_b64 = body.get("imageBase64") or ""
        if not isinstance(img_b64, str) or not img_b64.strip():
            self._send_json(400, {"ok": False, "error": "Thiếu dữ liệu ảnh trang PDF"})
            return
        try:
            text, lines = _run_rapidocr_image(img_b64)
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        except Exception as exc:
            self._send_json(502, {"ok": False, "error": f"Lỗi RapidOCR: {exc}"})
            return
        self._send_json(200, {
            "ok": True,
            "engine": "rapidocr",
            "text": text,
            "lines": lines,
        })

    def _handle_webdav_proxy_post(self) -> None:
        """Stateless zero-log WebDAV proxy on 127.0.0.1 (bypasses browser CORS, blocks SSRF)."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_WEBDAV_BODY:
            self._send_json(400, {"ok": False, "error": "Kích thước yêu cầu WebDAV không hợp lệ"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON yêu cầu không hợp lệ"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return

        method = str(req.get("method") or "").strip().upper()
        if method not in WEBDAV_ALLOWED_METHODS:
            self._send_json(400, {"ok": False, "error": "Phương thức WebDAV không được phép"})
            return

        try:
            scheme, host, port, path, pinned_ip = _validate_webdav_target(req.get("url") or "")
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return

        headers = {
            "User-Agent": "TieuThuVien/3.0",
            "Accept": "*/*",
            "Connection": "close",
        }
        auth = req.get("auth")
        if isinstance(auth, str) and auth.strip():
            # Strictly forbid header injection
            if "\r" in auth or "\n" in auth:
                self._send_json(400, {"ok": False, "error": "Header xác thực không hợp lệ"})
                return
            headers["Authorization"] = auth.strip()

        depth = req.get("depth")
        if depth is not None and str(depth) in ("0", "1"):
            headers["Depth"] = str(depth)

        ct = req.get("contentType")
        if isinstance(ct, str) and ct.strip() and "\r" not in ct and "\n" not in ct:
            headers["Content-Type"] = ct.strip()

        if_match = req.get("ifMatch")
        if method == "PUT" and isinstance(if_match, str) and if_match.strip():
            clean_etag = if_match.strip()
            if "\r" in clean_etag or "\n" in clean_etag or len(clean_etag) > 512:
                self._send_json(400, {"ok": False, "error": "Header If-Match không hợp lệ"})
                return
            headers["If-Match"] = clean_etag

        body_raw = req.get("body")
        body_bytes = b""
        if method == "PUT" and body_raw is not None:
            if not isinstance(body_raw, str):
                self._send_json(400, {"ok": False, "error": "Nội dung PUT phải là chuỗi văn bản"})
                return
            body_bytes = body_raw.encode("utf-8")
            if len(body_bytes) > MAX_WEBDAV_BODY:
                self._send_json(413, {"ok": False, "error": "Tệp đồng bộ vượt quá 16 MB"})
                return
            headers["Content-Length"] = str(len(body_bytes))

        conn = None
        try:
            if scheme == "https":
                ctx = ssl.create_default_context()
                conn = _PinnedHTTPSConnection(host, port, pinned_ip, WEBDAV_TIMEOUT_SEC, ctx)
            else:
                conn = _PinnedHTTPConnection(host, port, pinned_ip, WEBDAV_TIMEOUT_SEC)
            conn.request(method, path, body=body_bytes if method == "PUT" else None, headers=headers)
            resp = conn.getresponse()
            raw_resp = resp.read(MAX_WEBDAV_BODY + 1)
            if len(raw_resp) > MAX_WEBDAV_BODY:
                self._send_json(502, {"ok": False, "error": "Phản hồi từ máy chủ WebDAV vượt quá 16 MB"})
                return
            resp_text = "" if method == "HEAD" else raw_resp.decode("utf-8", errors="replace")
            self._send_json(200, {
                "ok": True,
                "status": resp.status,
                "etag": resp.getheader("ETag") or "",
                "contentType": resp.getheader("Content-Type") or "",
                "body": resp_text,
            })
        except (ssl.SSLError,):
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi kết nối máy chủ WebDAV"})
        except (OSError, TimeoutError, http.client.HTTPException):
            # Intentionally avoid echoing target URL or credentials into error message
            self._send_json(502, {"ok": False, "error": "Không kết nối được tới máy chủ WebDAV"})
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _handle_source_fetch_post(self) -> None:
        """Stateless zero-log HTTPS GET proxy on 127.0.0.1 for external reading sources."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 16384:
            self._send_json(400, {"ok": False, "error": "Kích thước yêu cầu không hợp lệ"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON yêu cầu không hợp lệ"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return
        try:
            result = _fetch_external_source(
                url_str=str(req.get("url") or ""),
                charset_hint=req.get("charset") if isinstance(req.get("charset"), str) else None,
                accept=req.get("accept") if isinstance(req.get("accept"), str) else None,
                accept_language=req.get("acceptLanguage") if isinstance(req.get("acceptLanguage"), str) else None,
                max_bytes=req.get("maxBytes") if isinstance(req.get("maxBytes"), int) else MAX_SOURCE_BYTES,
            )
            self._send_json(200, result)
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except ssl.SSLError:
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi kết nối nguồn truyện"})
        except (OSError, TimeoutError, http.client.HTTPException, RuntimeError):
            # Intentionally never echo target URL or sensitive details
            self._send_json(502, {"ok": False, "error": "Không thể tải nội dung từ nguồn truyện"})

    def _handle_source_image_post(self) -> None:
        """Stateless zero-log HTTPS image GET proxy on 127.0.0.1 for web book covers."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 8192:
            self._send_json(400, {"ok": False, "error": "Kích thước yêu cầu không hợp lệ"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON yêu cầu không hợp lệ"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return
        try:
            result = _fetch_external_source_image(
                url_str=str(req.get("url") or ""),
                max_bytes=req.get("maxBytes") if isinstance(req.get("maxBytes"), int) else DEFAULT_SOURCE_IMAGE_BYTES,
            )
            code = 200 if result.get("ok") else 502
            self._send_json(code, result)
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except ssl.SSLError:
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi tải ảnh bìa"})
        except (OSError, TimeoutError, http.client.HTTPException, RuntimeError):
            self._send_json(502, {"ok": False, "error": "Không thể tải ảnh bìa từ nguồn truyện"})

    def _handle_source_file_post(self) -> None:
        """Stateless zero-log HTTPS binary file proxy (.txt/.zip/.epub, <= 20 MB)."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 8192:
            self._send_json(400, {"ok": False, "error": "Kích thước yêu cầu không hợp lệ"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON yêu cầu không hợp lệ"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return
        try:
            result = _fetch_external_source_file(
                url_str=str(req.get("url") or ""),
                max_bytes=req.get("maxBytes") if isinstance(req.get("maxBytes"), int) else MAX_SOURCE_FILE_BYTES,
            )
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
            return
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        except ssl.SSLError:
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi tải tệp nguồn"})
            return
        except (OSError, TimeoutError, http.client.HTTPException, RuntimeError):
            self._send_json(502, {"ok": False, "error": "Không thể tải tệp từ nguồn truyện"})
            return

        if result.get("blocked") or result.get("isHtmlPage") or not result.get("ok"):
            code = 200 if result.get("ok") else 502
            self._send_json(code, result)
            return

        payload = result.get("data") or b""
        safe_url = quote(str(result.get("finalUrl") or "").replace("\r", "").replace("\n", ""), safe=":/?#[]@!$&'()*+,;=-._~%")
        safe_name = quote(str(result.get("fileName") or "novel.txt").replace("\r", "").replace("\n", ""), safe="")
        safe_ctype = str(result.get("contentType") or "application/octet-stream").replace("\r", "").replace("\n", "")[:160]
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-TTV-Final-Url", safe_url[:1024])
        self.send_header("X-TTV-File-Name", safe_name[:512])
        self.send_header("X-TTV-Content-Type", safe_ctype)
        self.end_headers()
        self.wfile.write(payload)

    def _handle_llm_proxy_post(self) -> None:
        """Stateless zero-log HTTPS POST proxy on 127.0.0.1 for CORS-blocked LLM APIs."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_LLM_REQ_BYTES + 32768:
            self._send_json(400, {"ok": False, "error": "Kích thước yêu cầu AI không hợp lệ"})
            return
        try:
            req = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON yêu cầu không hợp lệ"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return
        raw_body = req.get("body")
        if isinstance(raw_body, dict):
            body_str = json.dumps(raw_body, ensure_ascii=False)
        elif isinstance(raw_body, str):
            body_str = raw_body
        else:
            self._send_json(400, {"ok": False, "error": "Thiếu nội dung body yêu cầu AI"})
            return
        try:
            result = _proxy_llm_post(
                url_str=str(req.get("url") or ""),
                headers_in=req.get("headers"),
                body_str=body_str,
                response_mode=str(req.get("responseMode") or "text"),
            )
            self._send_json(200, result)
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except ssl.SSLError:
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi kết nối nguồn AI"})
        except (OSError, TimeoutError, http.client.HTTPException):
            # Intentionally never echo target URL, API key, or body
            self._send_json(502, {"ok": False, "error": "Không kết nối được tới máy chủ AI"})

    def _handle_google_tts_post(self) -> None:
        """Stateless zero-log Google Translate TTS endpoint on 127.0.0.1."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_TTS_BODY:
            self._send_json(400, {"ok": False, "error": "Kích thước dữ liệu không hợp lệ"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON không hợp lệ"})
            return
        if not isinstance(body, dict):
            self._send_json(400, {"ok": False, "error": "Định dạng yêu cầu không hợp lệ"})
            return
        try:
            audio_b64, mime = _fetch_google_tts(
                text=str(body.get("text") or ""),
                lang=str(body.get("lang") or "vi"),
            )
            self._send_json(200, {
                "ok": True,
                "mime": mime,
                "audioBase64": audio_b64,
                "words": [],
            })
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except OverflowError as exc:
            self._send_json(413, {"ok": False, "error": str(exc)})
        except ssl.SSLError:
            self._send_json(502, {"ok": False, "error": "Lỗi chứng chỉ TLS/SSL khi kết nối Google TTS"})
        except (PermissionError, RuntimeError, OSError, TimeoutError, http.client.HTTPException) as exc:
            self._send_json(502, {"ok": False, "error": f"Google TTS lỗi: {exc}"})

    def do_POST(self) -> None:
        if not self._check_local_host() or not self._check_api_origin():
            return
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/api/webdav/proxy":
            self._handle_webdav_proxy_post()
            return
        if clean_path == "/api/source/fetch":
            self._handle_source_fetch_post()
            return
        if clean_path == "/api/source/image":
            self._handle_source_image_post()
            return
        if clean_path == "/api/source/file":
            self._handle_source_file_post()
            return
        if clean_path == "/api/llm/proxy":
            self._handle_llm_proxy_post()
            return
        if clean_path == "/api/tts/google":
            self._handle_google_tts_post()
            return
        if clean_path == "/api/ocr":
            self._handle_ocr_post()
            return
        if clean_path == "/api/cbr/session":
            self._handle_cbr_session_post()
            return
        if clean_path == "/api/cbr/close":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(min(length, 4096)).decode("utf-8")) if length > 0 else {}
            except Exception:
                body = {}
            sid = str(body.get("session") or "")
            if CBR_SESSION_RE.match(sid):
                with _cbr_lock:
                    entry = _cbr_sessions.pop(sid, None)
                _destroy_cbr_session(entry)
            self._send_json(200, {"ok": True})
            return
        if clean_path != "/api/tts":
            self._send_json(404, {"ok": False, "error": "Không tìm thấy endpoint"})
            return
        if not has_module("edge_tts"):
            self._send_json(503, {"ok": False, "error": "edge-tts chưa được cài đặt"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_TTS_BODY:
            self._send_json(400, {"ok": False, "error": "Kích thước dữ liệu không hợp lệ"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "JSON không hợp lệ"})
            return

        text = str(body.get("text") or "").strip()
        if not text or not HAS_WORD_RE.search(text):
            self._send_json(400, {"ok": False, "error": "Thiếu nội dung chữ đọc được"})
            return
        if len(text) > MAX_TTS_CHARS:
            self._send_json(400, {"ok": False, "error": f"Đoạn văn quá dài (tối đa {MAX_TTS_CHARS} ký tự)"})
            return

        voice = str(body.get("voice") or "vi-VN-HoaiMyNeural").strip()
        if not VOICE_RE.match(voice):
            self._send_json(400, {"ok": False, "error": "Tên giọng đọc không hợp lệ"})
            return
        rate = _normalize_rate(body.get("rate"))
        pitch = _normalize_pitch(body.get("pitch"))

        try:
            audio_b64, words, cached, used_pitch = _get_or_synth_tts(text, voice, rate, pitch)
        except Exception as exc:
            self._send_json(502, {"ok": False, "error": f"Lỗi tổng hợp edge-tts: {exc}"})
            return

        self._send_json(200, {
            "ok": True,
            "voice": voice,
            "rate": rate,
            "pitch": used_pitch,
            "mime": "audio/mpeg",
            "audioBase64": audio_b64,
            "words": words,
            "cached": cached,
        })

    def log_message(self, format: str, *args) -> None:
        # Zero-log compliance (Luật 91/2025/QH15): never log WebDAV, external source, LLM proxy, or Google TTS calls
        path = str(self.path or "")
        if (
            path.startswith("/api/webdav/")
            or path.startswith("/api/source/")
            or path.startswith("/api/llm/")
            or path.startswith("/api/tts/google")
        ):
            return
        sys.stdout.write(f"[TTV] {self.address_string()} - {format % args}\n")


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), TTVHandler)
    print(f"Tieu Thu Vien running at http://{HOST}:{PORT} (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
