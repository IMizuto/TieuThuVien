package io.tieuthuvien.app

/**
 * Strips path traversal tokens, control characters and filesystem-forbidden characters
 * before passing suggested filenames to Android Storage Access Framework.
 */
object FileNameSanitizer {
    private val FORBIDDEN_CHARS = Regex("[\\\\/:*?\"<>|\\u0000-\\u001F\\u007F]+")
    private val MULTI_SPACE = Regex("\\s+")
    private const val MAX_LEN = 120

    fun sanitize(raw: String?, fallback: String = "tieu-thu-vien.bin"): String {
        val safeFallback = fallback.ifBlank { "tieu-thu-vien.bin" }
        if (raw.isNullOrBlank()) return safeFallback

        var name = raw.substringAfterLast('/').substringAfterLast('\\')
            .replace(FORBIDDEN_CHARS, " ")
            .replace("..", ".")
            .replace(MULTI_SPACE, " ")
            .replace(Regex("\\s+\\."), ".")
            .trim()
            .trim('.', ' ')

        if (name.length > MAX_LEN) {
            val dot = name.lastIndexOf('.')
            name = if (dot in 1 until name.length - 1) {
                val ext = name.substring(dot).take(16)
                val base = name.substring(0, (MAX_LEN - ext.length).coerceAtLeast(1)).trimEnd('.', ' ')
                base + ext
            } else {
                name.take(MAX_LEN).trimEnd('.', ' ')
            }
        }

        if (name.isBlank() || name.all { it == '.' }) return safeFallback
        return name
    }
}
