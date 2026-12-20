package io.tieuthuvien.app

/**
 * Pure navigation policy controlling double-back-to-exit window and WebView back interception.
 */
object BackNavigationPolicy {
    const val EXIT_WINDOW_MS = 2_000L

    fun isExitArmed(nowElapsedMs: Long, armedUntilElapsedMs: Long): Boolean =
        nowElapsedMs < armedUntilElapsedMs

    fun shouldInterceptBack(
        webHandledBack: Boolean,
        webViewCanGoBack: Boolean,
        isExitArmed: Boolean
    ): Boolean = webHandledBack || webViewCanGoBack || !isExitArmed
}
