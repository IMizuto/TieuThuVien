"""Unit tests for Tiểu Thư Viện external source fetch proxy (Phase 7 · Step 7.1)."""
from __future__ import annotations

import gzip
import io
import ipaddress
import sys
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class SourceFetchSecurityAndCharsetTests(unittest.TestCase):
    def test_validate_source_url_https_only_and_no_internal_hosts(self) -> None:
        scheme, host, port, path = server._validate_source_url("https://ncode.syosetu.com/n1234ab/1/?p=1")
        self.assertEqual((scheme, host, port, path), ("https", "ncode.syosetu.com", 443, "/n1234ab/1/?p=1"))

        bad_urls = [
            "",
            "http://example.com/ch1",
            "file:///etc/passwd",
            "ftp://example.com/ch1",
            "https://user:pass@example.com/ch1",
            "https://localhost/api",
            "https://sub.localhost/api",
            "https://nas.local/file",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://example.com:99999/ch1",
        ]
        for bad in bad_urls:
            with self.subTest(url=bad):
                with self.assertRaises((ValueError, PermissionError)):
                    server._validate_source_url(bad)

    def test_blocks_all_non_public_ips(self) -> None:
        blocked = [
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "192.0.2.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.5",
            "::ffff:10.0.0.2",
        ]
        for raw_ip in blocked:
            with self.subTest(ip=raw_ip):
                self.assertTrue(server._is_forbidden_source_ip(ipaddress.ip_address(raw_ip)))

        allowed = [
            "93.184.216.34",
            "1.1.1.1",
            "172.32.0.1",
            "100.128.0.1",
            "2606:2800:220:1:248:1893:25c8:1946",
        ]
        for raw_ip in allowed:
            with self.subTest(ip=raw_ip):
                self.assertFalse(server._is_forbidden_source_ip(ipaddress.ip_address(raw_ip)))

    def test_decode_five_charsets(self) -> None:
        utf8_text = "Xin chào Tiểu Thư Viện — 日本語 — 中文"
        text, label = server._decode_source_bytes(utf8_text.encode("utf-8"), "text/html; charset=utf-8")
        self.assertEqual((text, label), (utf8_text, "utf-8"))

        ja_text = "吾輩は猫である"
        sjis_html = f'<html><head><meta charset="Shift_JIS"></head><body>{ja_text}</body></html>'
        text, label = server._decode_source_bytes(sjis_html.encode("cp932"), "text/html")
        self.assertEqual(label, "shift_jis")
        self.assertIn(ja_text, text)

        text, label = server._decode_source_bytes(ja_text.encode("euc_jp"), "text/html; charset=EUC-JP")
        self.assertEqual((text, label), (ja_text, "euc-jp"))

        zh_text = "凡人修仙传，第一章"
        text, label = server._decode_source_bytes(zh_text.encode("gbk"), "text/html", charset_hint="gbk")
        self.assertEqual((text, label), (zh_text, "gbk"))

        gb_html = (
            '<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb18030"></head>'
            f"<body>{zh_text}</body></html>"
        )
        text, label = server._decode_source_bytes(gb_html.encode("gb18030"), "text/html")
        self.assertEqual(label, "gb18030")
        self.assertIn(zh_text, text)

        bom_data = b"\xef\xbb\xbf" + utf8_text.encode("utf-8")
        text, label = server._decode_source_bytes(bom_data)
        self.assertEqual((text, label), (utf8_text, "utf-8"))

    def test_decompress_gzip_deflate_and_block_bombs(self) -> None:
        sample = ("Chào bạn! " * 500).encode("utf-8")
        gz = gzip.compress(sample)
        self.assertEqual(server._decompress_source_body(gz, "gzip", 65536), sample)

        df = zlib.compress(sample)
        self.assertEqual(server._decompress_source_body(df, "deflate", 65536), sample)

        raw_df_obj = zlib.compressobj(level=6, wbits=-zlib.MAX_WBITS)
        raw_df = raw_df_obj.compress(sample) + raw_df_obj.flush()
        self.assertEqual(server._decompress_source_body(raw_df, "deflate", 65536), sample)

        with self.assertRaises(OverflowError):
            server._decompress_source_body(gz, "gzip", 1024)

    def test_detect_anti_bot_auth_and_rate_limit(self) -> None:
        blocked, kind, msg = server._detect_source_block(
            403, "text/html", "cloudflare", "challenge", "<html><title>Just a moment...</title></html>"
        )
        self.assertTrue(blocked)
        self.assertEqual(kind, "cloudflare")
        self.assertTrue(msg)

        blocked, kind, _ = server._detect_source_block(
            200, "text/html", "nginx", "", '<div class="cf-turnstile"></div> Verify you are human'
        )
        self.assertTrue(blocked)
        self.assertEqual(kind, "captcha")

        blocked, kind, _ = server._detect_source_block(
            200, "text/html", "nginx", "", '<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>'
        )
        self.assertTrue(blocked)
        self.assertEqual(kind, "captcha")

        blocked, kind, _ = server._detect_source_block(401, "text/html", "nginx", "", "Login required")
        self.assertTrue(blocked)
        self.assertEqual(kind, "auth")

        blocked, kind, _ = server._detect_source_block(402, "text/html", "nginx", "", "Paywall")
        self.assertTrue(blocked)
        self.assertEqual(kind, "paywall")

        blocked, kind, _ = server._detect_source_block(429, "text/html", "nginx", "", "Slow down")
        self.assertTrue(blocked)
        self.assertEqual(kind, "rate_limit")

        blocked, kind, _ = server._detect_source_block(
            200, "text/html; charset=utf-8", "nginx", "", "<html><body><h1>Chapter 1</h1><p>Hello world.</p></body></html>"
        )
        self.assertFalse(blocked)
        self.assertEqual(kind, "")

    def test_zero_log_for_source_and_webdav_endpoints(self) -> None:
        buf = io.StringIO()
        orig_stdout = sys.stdout
        sys.stdout = buf
        try:
            dummy = object.__new__(server.TTVHandler)
            dummy.path = "/api/source/fetch"
            dummy.address_string = lambda: "127.0.0.1"
            dummy.log_message('"%s" %s', "POST /api/source/fetch HTTP/1.1", "200")
            dummy.path = "/api/webdav/proxy"
            dummy.log_message('"%s" %s', "POST /api/webdav/proxy HTTP/1.1", "200")
        finally:
            sys.stdout = orig_stdout
        self.assertEqual(buf.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
