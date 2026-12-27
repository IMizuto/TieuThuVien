"""Unit tests for Tiểu Thư Viện binary source file proxy (Phase 21 · Step 21.3)."""
from __future__ import annotations

import io
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class SourceFileProxyTests(unittest.TestCase):
    def test_extract_filename_sanitizes_traversal_and_supports_utf8_star(self) -> None:
        self.assertEqual(
            server._extract_filename_from_disposition(
                "attachment; filename*=UTF-8''..%2F..%2F%E8%AF%A1%E7%A7%98%E4%B9%8B%E4%B8%BB.txt",
                "https://example.org/dl",
            ),
            "诡秘之主.txt",
        )
        self.assertEqual(
            server._extract_filename_from_disposition(
                'attachment; filename="C:\\evil\\..\\book.zip"',
                "https://example.org/dl",
            ),
            "book.zip",
        )
        self.assertEqual(
            server._extract_filename_from_disposition("", "https://example.org/files/my%20novel.epub?v=1"),
            "my novel.epub",
        )
        self.assertEqual(server._sanitize_download_filename("   \x00..\x1f   "), "_")

    def test_looks_like_html_payload(self) -> None:
        self.assertTrue(server._looks_like_html_payload("text/html; charset=utf-8", b"hello"))
        self.assertTrue(server._looks_like_html_payload("application/octet-stream", b"\xef\xbb\xbf  <!DOCTYPE html><html>"))
        self.assertFalse(server._looks_like_html_payload("application/zip", b"PK\x03\x04\x14\x00"))
        self.assertFalse(server._looks_like_html_payload("text/plain", b"Chapter 1\nHello world."))

    def test_rejects_non_https_and_ssrf_targets(self) -> None:
        with self.assertRaises(ValueError):
            server._fetch_external_source_file("http://example.org/book.txt")
        with self.assertRaises(PermissionError):
            server._fetch_external_source_file("https://localhost/book.txt")
        with self.assertRaises(PermissionError):
            server._fetch_external_source_file("https://metadata.google.internal/computeMetadata/v1/")

    def test_enforces_20mb_cap(self) -> None:
        class _FakeResp:
            status = 200

            def getheader(self, name: str):
                return {"Content-Type": "application/octet-stream"}.get(name, "")

            def read(self, n: int) -> bytes:
                return b"A" * n

        class _FakeConn:
            def __init__(self, *args, **kwargs):
                pass

            def request(self, *args, **kwargs):
                pass

            def getresponse(self):
                return _FakeResp()

            def close(self):
                pass

        with (
            mock.patch.object(server, "_resolve_public_source_ip", return_value="93.184.216.34"),
            mock.patch.object(server, "_PinnedHTTPSConnection", _FakeConn),
        ):
            with self.assertRaises(OverflowError):
                server._fetch_external_source_file("https://example.org/huge.zip")

    def test_zero_log_for_source_file_endpoint(self) -> None:
        buf = io.StringIO()
        orig_stdout = sys.stdout
        sys.stdout = buf
        try:
            dummy = object.__new__(server.TTVHandler)
            dummy.path = "/api/source/file"
            dummy.address_string = lambda: "127.0.0.1"
            dummy.log_message('"%s" %s', "POST /api/source/file HTTP/1.1", "200")
        finally:
            sys.stdout = orig_stdout
        self.assertEqual(buf.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
