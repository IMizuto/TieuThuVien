package io.tieuthuvien.app

import java.util.Locale

/**
 * Ensures WebViewAssetLoader serves accurate MIME types for ES modules (.mjs/.js),
 * web manifests, WebAssembly, fonts and static images on all Android WebView versions.
 */
object AssetMimeTypes {
    fun resolve(path: String?): String? {
        if (path.isNullOrBlank()) return null
        val clean = path.substringBefore('?').substringBefore('#')
        val dot = clean.lastIndexOf('.')
        if (dot < 0 || dot == clean.length - 1) return null
        return when (clean.substring(dot + 1).lowercase(Locale.ROOT)) {
            "js", "mjs", "cjs" -> "application/javascript"
            "css" -> "text/css"
            "html", "htm" -> "text/html"
            "json" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "svg" -> "image/svg+xml"
            "wasm" -> "application/wasm"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "ico" -> "image/x-icon"
            "xml" -> "application/xml"
            "txt", "md" -> "text/plain"
            else -> null
        }
    }
}
