package io.tieuthuvien.app

import java.net.URI
import java.net.URISyntaxException

enum class WebViewNavAction {
    ALLOW_IN_WEBVIEW,
    OPEN_EXTERNAL,
    BLOCK
}

object WebViewNavigationPolicy {

    fun decide(
        rawUrl: String?,
        appHost: String = MainActivity.APP_HOST,
        isForMainFrame: Boolean = true
    ): WebViewNavAction {
        if (rawUrl.isNullOrBlank()) return WebViewNavAction.ALLOW_IN_WEBVIEW

        val u = rawUrl.trim()
        val lower = u.lowercase()

        if (!isForMainFrame && (lower == "about:blank" || lower == "about:srcdoc")) {
            return WebViewNavAction.ALLOW_IN_WEBVIEW
        }

        if (lower.startsWith("blob:")) {
            val inner = u.substring(5)
            return if (isAppOriginHttpsUrl(inner, appHost)) {
                WebViewNavAction.ALLOW_IN_WEBVIEW
            } else {
                WebViewNavAction.BLOCK
            }
        }

        val parsed = try {
            URI(u)
        } catch (_: URISyntaxException) {
            return if (
                lower.startsWith("https://") ||
                lower.startsWith("http://") ||
                lower.startsWith("mailto:")
            ) {
                WebViewNavAction.OPEN_EXTERNAL
            } else {
                WebViewNavAction.BLOCK
            }
        }

        val scheme = parsed.scheme?.lowercase().orEmpty()
        if (scheme == "https" && isSameAppHost(parsed, appHost)) {
            return WebViewNavAction.ALLOW_IN_WEBVIEW
        }

        return if (scheme == "https" || scheme == "http" || scheme == "mailto") {
            WebViewNavAction.OPEN_EXTERNAL
        } else {
            WebViewNavAction.BLOCK
        }
    }

    private fun isAppOriginHttpsUrl(rawUrl: String, appHost: String): Boolean {
        val parsed = try {
            URI(rawUrl)
        } catch (_: URISyntaxException) {
            return false
        }
        return parsed.scheme.equals("https", ignoreCase = true) && isSameAppHost(parsed, appHost)
    }

    private fun isSameAppHost(uri: URI, appHost: String): Boolean {
        return uri.host?.equals(appHost, ignoreCase = true) == true &&
            uri.userInfo == null &&
            uri.port == -1
    }
}
