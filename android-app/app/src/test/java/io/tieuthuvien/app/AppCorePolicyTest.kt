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

    @Test
    fun webViewNavigationPolicyAllowsAppAndBlobAndBlocksUnsafeSchemes() {
        val host = MainActivity.APP_HOST
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("https://$host/assets/www/index.html", host, true)
        )
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("https://$host/assets/www/js/reader.js", host, false)
        )
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("blob:https://$host/550e8400-e29b-41d4-a716-446655440000", host, false)
        )
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("blob:https://$host/550e8400-e29b-41d4-a716-446655440000", host, true)
        )
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("about:blank", host, false)
        )
        assertEquals(
            WebViewNavAction.ALLOW_IN_WEBVIEW,
            WebViewNavigationPolicy.decide("about:srcdoc", host, false)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("about:blank", host, true)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("about:srcdoc", host, true)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("blob:https://evil.example/abc", host, false)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("blob:http://$host/abc", host, false)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("blob:null/abc", host, false)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("file:///etc/hosts", host, true)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("javascript:alert(1)", host, true)
        )
        assertEquals(
            WebViewNavAction.BLOCK,
            WebViewNavigationPolicy.decide("data:text/html,<script>", host, true)
        )
        assertEquals(
            WebViewNavAction.OPEN_EXTERNAL,
            WebViewNavigationPolicy.decide("https://github.com/IMizuto/TieuThuVien", host, true)
        )
        assertEquals(
            WebViewNavAction.OPEN_EXTERNAL,
            WebViewNavigationPolicy.decide("http://example.com", host, true)
        )
        assertEquals(
            WebViewNavAction.OPEN_EXTERNAL,
            WebViewNavigationPolicy.decide("mailto:test@example.com", host, true)
        )
    }
}
