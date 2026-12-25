"""Unit & endpoint tests for /api/llm/proxy in server.py."""
from __future__ import annotations

import http.client
import json
import socket
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class _FakeResponse:
    def __init__(self, status: int, body: bytes, headers: dict[str, str] | None = None):
        self.status = status
        self._body = body
        self._headers = {k.lower(): v for k, v in (headers or {}).items()}

    def getheader(self, name: str, default=None):
        return self._headers.get(name.lower(), default)

    def read(self, n: int = -1) -> bytes:
        return self._body if n < 0 else self._body[:n]


class _FakePinnedHTTPSConnection:
    last_request: dict | None = None
    next_response: _FakeResponse = _FakeResponse(200, b"{}")

    def __init__(self, host, port, pinned_ip, timeout, context):
        self.host = host
        self.port = port
        self.pinned_ip = pinned_ip
        self.timeout = timeout
        self.context = context
        self.closed = False

    def request(self, method, path, body=None, headers=None):
        type(self).last_request = {
            "host": self.host,
            "port": self.port,
            "pinned_ip": self.pinned_ip,
            "method": method,
            "path": path,
            "body": body,
            "headers": dict(headers or {}),
        }

    def getresponse(self):
        return type(self).next_response

    def close(self):
        self.closed = True


class TestLlmProxy(unittest.TestCase):
    def test_validate_llm_target_blocks_ssrf_and_http(self) -> None:
        with self.assertRaises(ValueError):
            server._validate_llm_target("http://api.deploy.com/api/v1/chat/completions")
        with self.assertRaises(ValueError):
            server._validate_llm_target("https://user:pass@api.deploy.com/api/v1/chat/completions")
        with self.assertRaises(PermissionError):
            server._validate_llm_target("https://localhost/api/v1/chat/completions")

        for ip in ("127.0.0.1", "169.254.169.254", "10.0.0.5", "::ffff:127.0.0.1"):
            with mock.patch("server.socket.getaddrinfo", return_value=[(2, 1, 6, "", (ip, 443))]):
                with self.assertRaises(PermissionError, msg=f"Should block {ip}"):
                    server._validate_llm_target("https://api-cdn.deploy.com/api/v1/chat/completions")

        with mock.patch("server.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]):
            host, port, path, pinned_ip = server._validate_llm_target(
                "https://api-cdn.deploy.com/api/v1/chat/completions"
            )
            self.assertEqual(
                (host, port, path, pinned_ip),
                ("api-cdn.deploy.com", 443, "/api/v1/chat/completions", "93.184.216.34"),
            )

    def test_sanitize_llm_headers_whitelist_and_crlf(self) -> None:
        cleaned = server._sanitize_llm_headers({
            "authorization": "Bearer secret-token",
            "X-Title": "Tieu Thu Vien",
            "x-goog-api-key": "goog-key",
            "Cookie": "session=abc",
            "Host": "evil.example",
            "X-Evil": "1",
        })
        self.assertEqual(
            cleaned,
            {
                "Authorization": "Bearer secret-token",
                "X-Title": "Tieu Thu Vien",
                "x-goog-api-key": "goog-key",
            },
        )
        self.assertNotIn("Cookie", cleaned)
        self.assertNotIn("Host", cleaned)
        self.assertNotIn("X-Evil", cleaned)

        with self.assertRaises(ValueError):
            server._sanitize_llm_headers({"Authorization": "Bearer ok\r\nX-Injected: 1"})
        with self.assertRaises(ValueError):
            server._sanitize_llm_headers({"Authorization\nEvil": "Bearer x"})
        with self.assertRaises(ValueError):
            server._sanitize_llm_headers(["not-a-dict"])

    def test_live_llm_proxy_endpoint_and_health(self) -> None:
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.TTVHandler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)

            # Health reports llm_proxy capability
            conn.request("GET", "/api/health", headers={"Host": f"127.0.0.1:{port}"})
            resp = conn.getresponse()
            health = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertTrue(health.get("llm_proxy"))

            # Cross-origin blocked
            conn.request(
                "POST",
                "/api/llm/proxy",
                body=json.dumps({"url": "https://api-cdn.deploy.com/api/v1/chat/completions", "body": {"x": 1}}),
                headers={
                    "Host": f"127.0.0.1:{port}",
                    "Origin": "https://evil.example",
                    "Sec-Fetch-Site": "cross-site",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)

            # Non-HTTPS rejected
            conn.request(
                "POST",
                "/api/llm/proxy",
                body=json.dumps({"url": "http://api-cdn.deploy.com/api/v1/chat/completions", "body": {"x": 1}}),
                headers={
                    "Host": f"127.0.0.1:{port}",
                    "Origin": f"http://127.0.0.1:{port}",
                    "Sec-Fetch-Site": "same-origin",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 400)

            real_getaddrinfo = socket.getaddrinfo

            def _mock_dns_for(ip: str):
                def _gai(host, p, *args, **kwargs):
                    if host == "api-cdn.deploy.com":
                        return [(2, 1, 6, "", (ip, p))]
                    return real_getaddrinfo(host, p, *args, **kwargs)
                return _gai

            # Loopback IP blocked
            with mock.patch("server.socket.getaddrinfo", side_effect=_mock_dns_for("127.0.0.1")):
                conn.request(
                    "POST",
                    "/api/llm/proxy",
                    body=json.dumps({"url": "https://api-cdn.deploy.com/api/v1/chat/completions", "body": {"x": 1}}),
                    headers={
                        "Host": f"127.0.0.1:{port}",
                        "Origin": f"http://127.0.0.1:{port}",
                        "Sec-Fetch-Site": "same-origin",
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 403)

            # Upstream 200 success & header whitelist
            upstream_body_200 = json.dumps({"choices": [{"message": {"content": "Xin chao"}}]}).encode("utf-8")
            _FakePinnedHTTPSConnection.next_response = _FakeResponse(
                200,
                upstream_body_200,
                {"Content-Type": "application/json; charset=utf-8"},
            )
            with (
                mock.patch("server.socket.getaddrinfo", side_effect=_mock_dns_for("93.184.216.34")),
                mock.patch("server._PinnedHTTPSConnection", _FakePinnedHTTPSConnection),
            ):
                conn.request(
                    "POST",
                    "/api/llm/proxy",
                    body=json.dumps({
                        "url": "https://api-cdn.deploy.com/api/v1/chat/completions",
                        "headers": {
                            "Authorization": "Bearer test-key",
                            "Cookie": "sid=secret",
                            "X-Title": "Tieu Thu Vien",
                        },
                        "body": {"model": "deepseek-ai/deepseek-v4.1-flash-1214", "messages": []},
                    }),
                    headers={
                        "Host": f"127.0.0.1:{port}",
                        "Origin": f"http://127.0.0.1:{port}",
                        "Sec-Fetch-Site": "same-origin",
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                payload = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                self.assertTrue(payload["ok"])
                self.assertEqual(payload["status"], 200)
                self.assertIn("application/json", payload["contentType"])
                self.assertEqual(payload["body"], upstream_body_200.decode("utf-8"))
                req_seen = _FakePinnedHTTPSConnection.last_request
                assert req_seen is not None
                self.assertEqual(req_seen["method"], "POST")
                self.assertEqual(req_seen["pinned_ip"], "93.184.216.34")
                self.assertEqual(req_seen["headers"].get("Authorization"), "Bearer test-key")
                self.assertEqual(req_seen["headers"].get("X-Title"), "Tieu Thu Vien")
                self.assertEqual(req_seen["headers"].get("Accept-Encoding"), "identity")
                self.assertNotIn("Cookie", req_seen["headers"])

            # Upstream 429 forwards status and Retry-After
            _FakePinnedHTTPSConnection.next_response = _FakeResponse(
                429,
                b'{"error":{"message":"rate limit"}}',
                {"Content-Type": "application/json", "Retry-After": "42"},
            )
            with (
                mock.patch("server.socket.getaddrinfo", side_effect=_mock_dns_for("93.184.216.34")),
                mock.patch("server._PinnedHTTPSConnection", _FakePinnedHTTPSConnection),
            ):
                conn.request(
                    "POST",
                    "/api/llm/proxy",
                    body=json.dumps({
                        "url": "https://api-cdn.deploy.com/api/v1/chat/completions",
                        "headers": {"Authorization": "Bearer test-key"},
                        "body": '{"model":"m","messages":[]}',
                    }),
                    headers={
                        "Host": f"127.0.0.1:{port}",
                        "Origin": f"http://127.0.0.1:{port}",
                        "Sec-Fetch-Site": "same-origin",
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                payload = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertTrue(payload["ok"])
                self.assertEqual(payload["status"], 429)
                self.assertEqual(payload["retryAfter"], "42")
                self.assertIn("rate limit", payload["body"])

            conn.close()
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_zero_log_for_llm_proxy_endpoint(self) -> None:
        handler = object.__new__(server.TTVHandler)
        handler.path = "/api/llm/proxy"
        with mock.patch("sys.stdout.write") as mock_write:
            handler.log_message('"%s" %s %s', "POST /api/llm/proxy HTTP/1.1", "200", "-")
            mock_write.assert_not_called()


if __name__ == "__main__":
    unittest.main()
