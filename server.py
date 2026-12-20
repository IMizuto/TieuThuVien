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
from collections import OrderedDict
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
HOST = os.environ.get("TTV_HOST", "127.0.0.1")
PORT = int(os.environ.get("TTV_PORT", "8787"))

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")

VOICE_RE = re.compile(r"^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$")
RATE_RE = re.compile(r"^([+-])(\d{1,3})%$")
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

CURATED_VOICES = [
    {"id": "vi-VN-HoaiMyNeural", "lang": "vi", "label": "Hoài My (Nữ · Việt)", "gender": "Female"},
    {"id": "vi-VN-NamMinhNeural", "lang": "vi", "label": "Nam Minh (Nam · Việt)", "gender": "Male"},
    {"id": "en-US-AriaNeural", "lang": "en", "label": "Aria (Nữ · Anh-Mỹ)", "gender": "Female"},
    {"id": "en-US-GuyNeural", "lang": "en", "label": "Guy (Nam · Anh-Mỹ)", "gender": "Male"},
    {"id": "en-GB-SoniaNeural", "lang": "en", "label": "Sonia (Nữ · Anh-Anh)", "gender": "Female"},
    {"id": "en-GB-RyanNeural", "lang": "en", "label": "Ryan (Nam · Anh-Anh)", "gender": "Male"},
    {"id": "zh-CN-XiaoxiaoNeural", "lang": "zh", "label": "Xiaoxiao (Nữ · Trung)", "gender": "Female"},
    {"id": "ja-JP-NanamiNeural", "lang": "ja", "label": "Nanami (Nữ · Nhật)", "gender": "Female"},
    {"id": "ko-KR-SunHiNeural", "lang": "ko", "label": "SunHi (Nữ · Hàn)", "gender": "Female"},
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


def _validate_webdav_target(url_str: str) -> tuple[str, str, int, str]:
    """Validate WebDAV target URL against SSRF (blocks link-local/metadata and loopback by default)."""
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

    for info in infos:
        ip_str = info[4][0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if ip.is_unspecified or ip.is_multicast or ip.is_link_local:
            raise PermissionError("Chặn địa chỉ IP nội bộ không an toàn (metadata/link-local)")
        if ip.is_loopback and not WEBDAV_ALLOW_LOOPBACK:
            raise PermissionError("Chặn địa chỉ loopback 127.0.0.1/::1 (chống SSRF)")

    path = parsed.path or "/"
    if not path.startswith("/"):
        path = "/" + path
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return scheme, host, port, path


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


async def _synthesize_edge_once(text: str, voice: str, rate: str, boundary: str) -> tuple[bytes, list[dict]]:
    import edge_tts

    comm = edge_tts.Communicate(
        text=text,
        voice=voice,
        rate=rate,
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


def _synthesize_with_retry(text: str, voice: str, rate: str) -> tuple[bytes, list[dict]]:
    """Retry transient Microsoft Edge TTS 'No audio was received' drops cleanly."""
    global _last_edge_call
    attempts = [
        ("WordBoundary", 0.0),
        ("WordBoundary", 0.35),
        ("WordBoundary", 0.75),
        ("SentenceBoundary", 0.9),
    ]
    last_err: Exception | None = None
    with _tts_sem:
        for boundary, delay in attempts:
            if delay > 0:
                time.sleep(delay)
            gap = 0.18 - (time.monotonic() - _last_edge_call)
            if gap > 0:
                time.sleep(gap)
            try:
                _last_edge_call = time.monotonic()
                audio_bytes, words = asyncio.run(_synthesize_edge_once(text, voice, rate, boundary))
                if audio_bytes:
                    return audio_bytes, words
                last_err = RuntimeError("edge-tts trả về audio rỗng")
            except Exception as exc:
                last_err = exc
    raise last_err or RuntimeError("edge-tts không trả về dữ liệu âm thanh")


def _get_or_synth_tts(text: str, voice: str, rate: str) -> tuple[str, list[dict], bool]:
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]
    cache_key = f"{voice}|{rate}|{digest}"
    with _tts_lock:
        hit = _tts_cache.get(cache_key)
        if hit is not None:
            _tts_cache.move_to_end(cache_key)
            return hit[0], hit[1], True

    audio_bytes, words = _synthesize_with_retry(text, voice, rate)
    b64 = base64.b64encode(audio_bytes).decode("ascii")

    with _tts_lock:
        _tts_cache[cache_key] = (b64, words)
        _tts_cache.move_to_end(cache_key)
        while len(_tts_cache) > MAX_CACHE_ITEMS:
            _tts_cache.popitem(last=False)
    return b64, words, False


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

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        clean_path = parsed.path
        if clean_path == "/api/health":
            cbr_kind, _ = _detect_cbr_tool()
            self._send_json(200, {
                "ok": True,
                "app": "Tieu Thu Vien",
                "python": platform.python_version(),
                "edge_tts": has_module("edge_tts"),
                "rapidocr": has_module("rapidocr_onnxruntime") or has_module("rapidocr"),
                "cbr_tool": cbr_kind,
                "webdav_proxy": True,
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
        super().do_GET()

    def do_DELETE(self) -> None:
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
            data = Path(real_target).read_bytes()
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

        raw_bytes = self.rfile.read(length)
        tmpdir = tempfile.TemporaryDirectory(prefix="ttv_cbr_")
        base_path = Path(tmpdir.name)
        archive_path = base_path / "input.cbr"
        out_dir = base_path / "pages"
        out_dir.mkdir(exist_ok=True)
        try:
            archive_path.write_bytes(raw_bytes)
            del raw_bytes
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
            scheme, host, port, path = _validate_webdav_target(req.get("url") or "")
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
                conn = http.client.HTTPSConnection(host, port, timeout=WEBDAV_TIMEOUT_SEC, context=ctx)
            else:
                conn = http.client.HTTPConnection(host, port, timeout=WEBDAV_TIMEOUT_SEC)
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

    def do_POST(self) -> None:
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/api/webdav/proxy":
            self._handle_webdav_proxy_post()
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

        try:
            audio_b64, words, cached = _get_or_synth_tts(text, voice, rate)
        except Exception as exc:
            self._send_json(502, {"ok": False, "error": f"Lỗi tổng hợp edge-tts: {exc}"})
            return

        self._send_json(200, {
            "ok": True,
            "voice": voice,
            "rate": rate,
            "mime": "audio/mpeg",
            "audioBase64": audio_b64,
            "words": words,
            "cached": cached,
        })

    def log_message(self, format: str, *args) -> None:
        # Zero-log compliance (Luật 91/2025/QH15): never log WebDAV proxy calls, URLs, or auth metadata
        if str(self.path or "").startswith("/api/webdav/"):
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
