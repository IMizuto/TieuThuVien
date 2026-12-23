"""Security & hardening tests for server.py (Phase 14D.1)."""
from __future__ import annotations

import http.client
import os
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class TestServerSecurity(unittest.TestCase):
    def test_static_path_whitelist(self) -> None:
        allowed = [
            "/",
            "/index.html",
            "/app.js",
            "/sw.js",
            "/manifest.webmanifest",
            "/js/reader.js",
            "/styles/tokens.css",
            "/icons/favicon.svg",
            "/data/hanviet-core.json",
            "/vendor/foliate-js/epub.js",
        ]
        for path in allowed:
            self.assertTrue(server._is_allowed_static_path(path), f"Should allow {path}")

        blocked = [
            "/android-app/signing.properties",
            "/android-app/app/src/main/java/io/tieuthuvien/app/MainActivity.kt",
            "/.git/HEAD",
            "/.git/config",
            "/.env",
            "/server.py",
            "/docs/specs/01-mvp.md",
            "/tests/test_server_security.py",
            "/js/../server.py",
            "/js/%2e%2e/server.py",
            "/js/..%5cserver.py",
            "/js/reader.js\x00.png",
            "/js/.hidden.js",
            "//index.html",
        ]
        for path in blocked:
            self.assertFalse(server._is_allowed_static_path(path), f"Should block {path}")

    def test_host_and_origin_validation(self) -> None:
        self.assertTrue(server._is_allowed_local_host("127.0.0.1:8787"))
        self.assertTrue(server._is_allowed_local_host("localhost:8787"))
        self.assertTrue(server._is_allowed_local_host("[::1]:8787"))
        self.assertTrue(server._is_allowed_local_host("127.0.0.1"))
        self.assertFalse(server._is_allowed_local_host(""))
        self.assertFalse(server._is_allowed_local_host("evil.example"))
        self.assertFalse(server._is_allowed_local_host("evil.example:8787"))
        self.assertFalse(server._is_allowed_local_host("127.0.0.1@evil.example"))

        self.assertTrue(server._is_allowed_api_origin("", ""))
        self.assertTrue(server._is_allowed_api_origin("http://127.0.0.1:8787", "same-origin"))
        self.assertTrue(server._is_allowed_api_origin("http://localhost:8787", "same-origin"))
        self.assertTrue(server._is_allowed_api_origin("", "none"))
        self.assertFalse(server._is_allowed_api_origin("https://evil.example", "cross-site"))
        self.assertFalse(server._is_allowed_api_origin("https://evil.example", ""))
        self.assertFalse(server._is_allowed_api_origin("null", ""))
        self.assertFalse(server._is_allowed_api_origin("http://127.0.0.1:8787", "cross-site"))

    def test_webdav_ssrf_blocks_ipv4_mapped_and_loopback(self) -> None:
        for bad_url in (
            "http://[::ffff:127.0.0.1]/dav",
            "https://[::ffff:169.254.169.254]/latest/meta-data",
            "https://127.0.0.1/dav",
            "https://169.254.169.254/dav",
            "https://localhost/dav",
        ):
            with self.assertRaises(PermissionError, msg=f"Should block {bad_url}"):
                server._validate_webdav_target(bad_url)

        with mock.patch("server.socket.getaddrinfo") as mock_gai:
            mock_gai.return_value = [(2, 1, 6, "", ("93.184.216.34", 443))]
            scheme, host, port, path, pinned_ip = server._validate_webdav_target("https://dav.example.com/files/a.json")
            self.assertEqual((scheme, host, port, path, pinned_ip), ("https", "dav.example.com", 443, "/files/a.json", "93.184.216.34"))

    def test_cbr_collect_safe_comic_images_filters_junk(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            (base / "01.jpg").write_bytes(b"a")
            (base / "02.PNG").write_bytes(b"b")
            (base / "._03.jpg").write_bytes(b"c")
            (base / "notes.txt").write_text("hi", encoding="utf-8")
            mac_dir = base / "__MACOSX"
            mac_dir.mkdir()
            (mac_dir / "04.jpg").write_bytes(b"d")
            found = server._collect_safe_comic_images(base)
            self.assertEqual([p.name for p in found], ["01.jpg", "02.PNG"])

    def test_live_http_handler_enforces_whitelist_and_origin(self) -> None:
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.TTVHandler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            # Allowed static file (GET + HEAD)
            conn.request("GET", "/index.html", headers={"Host": f"127.0.0.1:{port}"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 200)

            conn.request("HEAD", "/index.html", headers={"Host": f"127.0.0.1:{port}"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 200)

            # Sensitive files blocked with 404 (GET + HEAD)
            for secret_path in ("/android-app/signing.properties", "/.git/HEAD", "/server.py"):
                conn.request("GET", secret_path, headers={"Host": f"127.0.0.1:{port}"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 404, f"Expected 404 for {secret_path}")

            conn.request("HEAD", "/android-app/signing.properties", headers={"Host": f"127.0.0.1:{port}"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 404)

            # Bad Host header blocked with 403 (GET + HEAD)
            conn.request("GET", "/api/health", headers={"Host": "evil.example"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)

            conn.request("HEAD", "/index.html", headers={"Host": "evil.example"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)

            # Cross-origin POST blocked with 403
            conn.request(
                "POST",
                "/api/webdav/proxy",
                body=b'{"method":"GET","url":"https://example.com"}',
                headers={
                    "Host": f"127.0.0.1:{port}",
                    "Origin": "https://evil.example",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)
            conn.close()
        finally:
            httpd.shutdown()
            httpd.server_close()


if __name__ == "__main__":
    unittest.main()
