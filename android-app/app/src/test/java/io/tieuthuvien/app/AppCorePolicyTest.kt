package io.tieuthuvien.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppCorePolicyTest {

    @Test
    fun resolvesCriticalWebMimeTypes() {
        assertEquals("application/javascript", AssetMimeTypes.resolve("/assets/www/vendor/foliate-js/vendor/pdfjs/pdf.mjs"))
        assertEquals("application/javascript", AssetMimeTypes.resolve("/assets/www/app.js?v=1"))
        assertEquals("application/manifest+json", AssetMimeTypes.resolve("/assets/www/manifest.webmanifest"))
        assertEquals("application/wasm", AssetMimeTypes.resolve("/assets/www/core.WASM#frag"))
        assertEquals("application/json", AssetMimeTypes.resolve("/assets/www/data/hanviet-core.json"))
        assertEquals("text/css", AssetMimeTypes.resolve("/assets/www/styles/tokens.css"))
        assertEquals("text/html", AssetMimeTypes.resolve("/assets/www/index.html"))
        assertEquals("image/svg+xml", AssetMimeTypes.resolve("/assets/www/icon.svg"))
        assertEquals("font/woff2", AssetMimeTypes.resolve("/assets/www/font.woff2"))
        assertNull(AssetMimeTypes.resolve("/assets/www/noext"))
        assertNull(AssetMimeTypes.resolve(""))
        assertNull(AssetMimeTypes.resolve(null))
    }

    @Test
    fun doubleBackExitWindowWorksAsExpected() {
        val armedUntil = 5_000L + BackNavigationPolicy.EXIT_WINDOW_MS
        assertTrue(BackNavigationPolicy.isExitArmed(5_000L, armedUntil))
        assertTrue(BackNavigationPolicy.isExitArmed(6_999L, armedUntil))
        assertFalse(BackNavigationPolicy.isExitArmed(7_000L, armedUntil))
        assertFalse(BackNavigationPolicy.isExitArmed(8_000L, armedUntil))
    }

    @Test
    fun backInterceptionRespectsWebAndHistory() {
        assertTrue(BackNavigationPolicy.shouldInterceptBack(webHandledBack = true, webViewCanGoBack = false, isExitArmed = true))
        assertTrue(BackNavigationPolicy.shouldInterceptBack(webHandledBack = false, webViewCanGoBack = true, isExitArmed = true))
        assertTrue(BackNavigationPolicy.shouldInterceptBack(webHandledBack = false, webViewCanGoBack = false, isExitArmed = false))
        assertFalse(BackNavigationPolicy.shouldInterceptBack(webHandledBack = false, webViewCanGoBack = false, isExitArmed = true))
    }
}
