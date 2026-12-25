package io.tieuthuvien.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeEdgeTtsClientTest {
    @Test
    fun matchesPythonEdgeTtsSecMsGecV2GoldenVectors() {
        assertEquals(
            "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2",
            NativeEdgeTtsClient.generateSecMsGecV2(1700000000.0)
        )
        assertEquals(
            "6D50DDDB91812C33-DD68EFB01898B0750C9797D51A5FF93471DFDAE6888A1039D532CBDCCE54545D",
            NativeEdgeTtsClient.generateSecMsGecV2(1760000000.0)
        )
    }

    @Test
    fun normalizesProsodyAndForcesZeroPitchForVietnameseNativeVoices() {
        assertEquals("+0%", NativeEdgeTtsClient.normalizeRate("bad"))
        assertEquals("-50%", NativeEdgeTtsClient.normalizeRate("-90%"))
        assertEquals("+100%", NativeEdgeTtsClient.normalizeRate("+180%"))
        assertEquals("-8%", NativeEdgeTtsClient.normalizeRate("-8%"))

        assertEquals("+0Hz", NativeEdgeTtsClient.normalizePitch("abc"))
        assertEquals("-30Hz", NativeEdgeTtsClient.normalizePitch("-50Hz"))
        assertEquals("+30Hz", NativeEdgeTtsClient.normalizePitch("+60Hz"))
        assertEquals("+0Hz", NativeEdgeTtsClient.effectivePitchForVoice("vi-VN-HoaiMyNeural", "-6Hz"))
        assertEquals("+0Hz", NativeEdgeTtsClient.effectivePitchForVoice("vi-VN-NamMinhNeural", "+8Hz"))
        assertEquals("-6Hz", NativeEdgeTtsClient.effectivePitchForVoice("en-US-AvaMultilingualNeural", "-6Hz"))
    }

    @Test
    fun buildsEscapedSsml() {
        val ssml = NativeEdgeTtsClient.buildSsml(
            text = "A & B < \"C\" > 'D'",
            voice = "vi-VN-HoaiMyNeural",
            rate = "+10%",
            pitch = "-8Hz"
        )
        assertTrue(ssml.contains("voice name='vi-VN-HoaiMyNeural'"))
        assertTrue(ssml.contains("pitch='+0Hz'"))
        assertTrue(ssml.contains("rate='+10%'"))
        assertTrue(ssml.contains("A &amp; B &lt; &quot;C&quot; &gt; &apos;D&apos;"))
    }
}
