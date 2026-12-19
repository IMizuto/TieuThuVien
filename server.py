"""Tiểu Thư Viện — lightweight Python stdlib local server (Step 1).
Serves the PWA on http://127.0.0.1:8787 and exposes /api/health.
"""
from __future__ import annotations

import importlib.util
import json
import mimetypes
import os
import platform
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
HOST = os.environ.get("TTV_HOST", "127.0.0.1")
PORT = int(os.environ.get("TTV_PORT", "8787"))

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")


def has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


class TTVHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def do_GET(self) -> None:
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/api/health":
            payload = {
                "ok": True,
                "app": "Tieu Thu Vien",
                "python": platform.python_version(),
                "edge_tts": has_module("edge_tts"),
                "rapidocr": has_module("rapidocr_onnxruntime") or has_module("rapidocr"),
            }
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        super().do_GET()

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
