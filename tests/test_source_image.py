"""Unit tests for stateless zero-log HTTPS cover image proxy helpers (Phase 8 · Step 8.2)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server


class SourceImageProxyTests(unittest.TestCase):
    def test_sniff_valid_raster_magic_bytes(self) -> None:
        self.assertEqual(server._sniff_raster_image_mime(b"\xff\xd8\xff\xe0" + b"\x00" * 16), "image/jpeg")
        self.assertEqual(server._sniff_raster_image_mime(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16), "image/png")
        self.assertEqual(server._sniff_raster_image_mime(b"GIF87a" + b"\x00" * 16), "image/gif")
        self.assertEqual(server._sniff_raster_image_mime(b"GIF89a" + b"\x00" * 16), "image/gif")
        self.assertEqual(server._sniff_raster_image_mime(b"RIFF\x12\x34\x56\x78WEBP" + b"\x00" * 8), "image/webp")

    def test_sniff_rejects_svg_html_and_short_payloads(self) -> None:
        self.assertEqual(server._sniff_raster_image_mime(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"), "")
        self.assertEqual(server._sniff_raster_image_mime(b"<!DOCTYPE html><html><body>x</body></html>"), "")
        self.assertEqual(server._sniff_raster_image_mime(b"\xff\xd8\xff"), "")
        self.assertEqual(server._sniff_raster_image_mime(b""), "")

    def test_image_fetch_blocks_non_https_and_ssrf(self) -> None:
        with self.assertRaises((ValueError, PermissionError)):
            server._fetch_external_source_image("http://example.com/cover.jpg")
        with self.assertRaises((ValueError, PermissionError)):
            server._fetch_external_source_image("https://127.0.0.1/cover.jpg")
        with self.assertRaises((ValueError, PermissionError)):
            server._fetch_external_source_image("https://192.168.1.1/cover.jpg")
        with self.assertRaises((ValueError, PermissionError)):
            server._fetch_external_source_image("https://localhost/cover.jpg")


if __name__ == "__main__":
    unittest.main()
