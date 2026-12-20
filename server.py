"""Tiểu Thư Viện — lightweight Python stdlib local server (Step 4A).
Serves the PWA on http://127.0.0.1:8787 and exposes:
  - GET  /api/health
  - GET  /api/tts/voices
  - POST /api/tts  (stateless edge-tts with WordBoundary timestamps, RAM LRU <= 20)
Zero-PII: never logs or writes user text to disk.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import importlib.util
import io
import json
import mimetypes
import os
import platform
import re
import sys
import threading
import time
from collections import OrderedDict
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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
MAX_CACHE_ITEMS = 20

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
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/api/health":
            self._send_json(200, {
                "ok": True,
                "app": "Tieu Thu Vien",
                "python": platform.python_version(),
                "edge_tts": has_module("edge_tts"),
                "rapidocr": has_module("rapidocr_onnxruntime") or has_module("rapidocr"),
            })
            return
        if clean_path == "/api/tts/voices":
            self._send_json(200, {
                "ok": True,
                "edge_tts": has_module("edge_tts"),
                "voices": CURATED_VOICES,
            })
            return
        super().do_GET()

    def do_POST(self) -> None:
        clean_path = self.path.split("?", 1)[0]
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
