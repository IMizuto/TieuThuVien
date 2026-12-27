package io.tieuthuvien.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TtsPlaybackServiceTest {

    @Test
    fun normalizesTitleAndSubtitleWithFallbacksAndCaps() {
        assertEquals("Tiểu Thư Viện", TtsMediaState.normalizeTitle(null))
        assertEquals("Tiểu Thư Viện", TtsMediaState.normalizeTitle("   \n\t  "))
        assertEquals("Đang đọc sách", TtsMediaState.normalizeSubtitle(""))
        assertEquals("Phàm Nhân Tu Tiên", TtsMediaState.normalizeTitle("  Phàm  Nhân\nTu Tiên  "))

        val longTitle = "A".repeat(120)
        val normTitle = TtsMediaState.normalizeTitle(longTitle)
        assertEquals(TtsMediaState.MAX_TITLE_LEN, normTitle.length)
        assertTrue(normTitle.endsWith("…"))

        val longSub = "B".repeat(150)
        val normSub = TtsMediaState.normalizeSubtitle(longSub)
        assertEquals(TtsMediaState.MAX_SUBTITLE_LEN, normSub.length)
        assertTrue(normSub.endsWith("…"))
    }

    @Test
    fun resolvesCommandsFromAllSupportedActions() {
        assertEquals("play", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_PLAY))
        assertEquals("pause", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_PAUSE))
        assertEquals("toggle", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_TOGGLE))
        assertEquals("prev", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_PREV))
        assertEquals("next", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_NEXT))
        assertEquals("stop", TtsMediaState.resolveCommandFromAction(TtsMediaState.ACTION_CMD_CLOSE))
        assertNull(TtsMediaState.resolveCommandFromAction(null))
        assertNull(TtsMediaState.resolveCommandFromAction("unknown.action"))
    }

    @Test
    fun buildsSupportedPlaybackActionsBitmask() {
        val playingMask = TtsMediaState.buildSupportedActions(playing = true)
        assertTrue((playingMask and TtsMediaState.FLAG_PAUSE) != 0L)
        assertTrue((playingMask and TtsMediaState.FLAG_PLAY) == 0L)
        assertTrue((playingMask and TtsMediaState.FLAG_SKIP_TO_PREV) != 0L)
        assertTrue((playingMask and TtsMediaState.FLAG_SKIP_TO_NEXT) != 0L)
        assertTrue((playingMask and TtsMediaState.FLAG_STOP) != 0L)
        assertTrue((playingMask and TtsMediaState.FLAG_PLAY_PAUSE) != 0L)

        val pausedMask = TtsMediaState.buildSupportedActions(playing = false)
        assertTrue((pausedMask and TtsMediaState.FLAG_PLAY) != 0L)
        assertTrue((pausedMask and TtsMediaState.FLAG_PAUSE) == 0L)
    }
}
