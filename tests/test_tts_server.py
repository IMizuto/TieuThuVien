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


if __name__ == "__main__":
    unittest.main()
