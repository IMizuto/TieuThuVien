"""Unit tests for server.py TTS voice catalog, pitch validation, and cache keys (Phase 14 · Step 14.2)."""
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class TestTtsServer(unittest.TestCase):
    def test_normalize_pitch_clamps_and_sanitizes(self):
        self.assertEqual(server._normalize_pitch(None), "+0Hz")
        self.assertEqual(server._normalize_pitch(""), "+0Hz")
        self.assertEqual(server._normalize_pitch("-4hz"), "-4Hz")
        self.assertEqual(server._normalize_pitch("+8Hz"), "+8Hz")
        self.assertEqual(server._normalize_pitch("-99Hz"), "-30Hz")
        self.assertEqual(server._normalize_pitch("+75Hz"), "+30Hz")
        self.assertEqual(server._normalize_pitch("bad"), "+0Hz")

    def test_effective_pitch_forces_zero_for_native_vietnamese(self):
        self.assertEqual(server._effective_pitch_for_voice("vi-VN-HoaiMyNeural", "-6Hz"), "+0Hz")
        self.assertEqual(server._effective_pitch_for_voice("vi-VN-NamMinhNeural", "+8Hz"), "+0Hz")
        self.assertEqual(server._effective_pitch_for_voice("en-US-AvaMultilingualNeural", "-4Hz"), "-4Hz")
        self.assertEqual(server._effective_pitch_for_voice("zh-CN-YunxiNeural", "+4Hz"), "+4Hz")

    def test_curated_voices_valid_and_no_dead_en_gb(self):
        ids = [v["id"] for v in server.CURATED_VOICES]
        self.assertGreaterEqual(len(ids), 18)
        self.assertNotIn("en-GB-SoniaNeural", ids)
        self.assertNotIn("en-GB-RyanNeural", ids)
        self.assertIn("en-GB-HollieNeural", ids)
        self.assertIn("en-US-AvaMultilingualNeural", ids)
        for v in server.CURATED_VOICES:
            self.assertRegex(v["id"], server.VOICE_RE)
            self.assertIn(v["lang"], ("vi", "multi", "en", "zh", "ja", "ko"))
            self.assertTrue(v["label"])
            if v["id"].startswith("vi-VN-"):
                self.assertFalse(v.get("supportsPitch", True))

    def test_cache_key_separates_pitch(self):
        server._tts_cache.clear()
        calls = []

        def fake_synth(text, voice, rate, pitch="+0Hz"):
            calls.append((voice, rate, pitch))
            return f"audio:{pitch}".encode("utf-8"), [], pitch

        with mock.patch.object(server, "_synthesize_with_retry", side_effect=fake_synth):
            _, _, hit1, p1 = server._get_or_synth_tts("Hello world", "en-US-AvaMultilingualNeural", "+0%", "+0Hz")
            _, _, hit2, p2 = server._get_or_synth_tts("Hello world", "en-US-AvaMultilingualNeural", "+0%", "-4Hz")
            _, _, hit3, p3 = server._get_or_synth_tts("Hello world", "en-US-AvaMultilingualNeural", "+0%", "-4Hz")

        self.assertFalse(hit1)
        self.assertFalse(hit2)
        self.assertTrue(hit3)
        self.assertEqual((p1, p2, p3), ("+0Hz", "-4Hz", "-4Hz"))
        self.assertEqual(len(calls), 2)
        server._tts_cache.clear()

    def test_normalize_google_tts_lang(self):
        self.assertEqual(server._normalize_google_tts_lang(None), "vi")
        self.assertEqual(server._normalize_google_tts_lang("vi-VN"), "vi")
        self.assertEqual(server._normalize_google_tts_lang("zh"), "zh-CN")
        self.assertEqual(server._normalize_google_tts_lang("zh-TW"), "zh-CN")
        self.assertEqual(server._normalize_google_tts_lang("en-US"), "en")
        self.assertEqual(server._normalize_google_tts_lang("ja-JP"), "ja")
        self.assertEqual(server._normalize_google_tts_lang("ko-KR"), "ko")
        self.assertEqual(server._normalize_google_tts_lang("unknown"), "vi")

    def test_fetch_google_tts_validates_and_pins_domain(self):
        with self.assertRaises(ValueError):
            server._fetch_google_tts("", "vi")
        with self.assertRaises(ValueError):
            server._fetch_google_tts("a" * (server.MAX_GOOGLE_TTS_CHARS + 1), "vi")

        class _FakeResp:
            def __init__(self, status, body, ct):
                self.status = status
                self._body = body
                self._ct = ct

            def getheader(self, name, default=None):
                return self._ct if name.lower() == "content-type" else default

            def read(self, n=-1):
                return self._body if n < 0 else self._body[:n]

        captured = {}

        class _FakeConn:
            resp = _FakeResp(200, b"\xff\xfb\x90\x00" * 64, "audio/mpeg")

            def __init__(self, host, port, pinned_ip, timeout, context):
                captured["host"] = host
                captured["port"] = port
                captured["ip"] = pinned_ip

            def request(self, method, path, headers=None):
                captured["method"] = method
                captured["path"] = path

            def getresponse(self):
                return self.resp

            def close(self):
                pass

        with (
            mock.patch.object(server, "_resolve_public_source_ip", return_value="142.250.1.1"),
            mock.patch.object(server, "_PinnedHTTPSConnection", _FakeConn),
        ):
            b64, mime = server._fetch_google_tts("Xin chào", "vi-VN")
            self.assertTrue(b64)
            self.assertEqual(mime, "audio/mpeg")
            self.assertEqual(captured["host"], "translate.googleapis.com")
            self.assertEqual(captured["port"], 443)
            self.assertIn("tl=vi", captured["path"])

            # Non-audio response must be rejected
            _FakeConn.resp = _FakeResp(200, b"<html>captcha</html>" * 20, "text/html")
            with self.assertRaises(RuntimeError):
                server._fetch_google_tts("Xin chào", "vi")

    def test_proxy_llm_post_binary_mode(self):
        class _FakeResp:
            def __init__(self, status, body, ct):
                self.status = status
                self._body = body
                self._ct = ct

            def getheader(self, name, default=None):
                return self._ct if name.lower() == "content-type" else default

            def read(self, n=-1):
                return self._body if n < 0 else self._body[:n]

        audio_bytes = b"\xff\xfb\x90\x00" * 32

        class _FakeConn:
            resp = _FakeResp(200, audio_bytes, "audio/mpeg")

            def __init__(self, *args, **kwargs):
                pass

            def request(self, *args, **kwargs):
                pass

            def getresponse(self):
                return self.resp

            def close(self):
                pass

        with (
            mock.patch.object(server, "_validate_llm_target", return_value=("api.openai.com", 443, "/v1/audio/speech", "1.1.1.1")),
            mock.patch.object(server, "_PinnedHTTPSConnection", _FakeConn),
        ):
            res_bin = server._proxy_llm_post(
                "https://api.openai.com/v1/audio/speech",
                {"Authorization": "Bearer sk-123"},
                '{"input":"hi"}',
                response_mode="base64",
            )
            self.assertTrue(res_bin["isBinary"])
            self.assertTrue(res_bin["bodyBase64"])
            self.assertEqual(res_bin["body"], "")

            _FakeConn.resp = _FakeResp(200, b'{"ok":true}', "application/json")
            res_txt = server._proxy_llm_post(
                "https://api.openai.com/v1/chat/completions",
                {},
                '{"messages":[]}',
                response_mode="text",
            )
            self.assertNotIn("isBinary", res_txt)
            self.assertEqual(res_txt["body"], '{"ok":true}')


if __name__ == "__main__":
    unittest.main()
