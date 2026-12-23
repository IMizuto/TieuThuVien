package io.tieuthuvien.app

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.nio.charset.StandardCharsets

/**
 * Shared low-level HTTP/1.1 framing & header validation helpers for
 * [NativeHttpBridge] and [NativeWebDavClient].
 */
internal object NativeHttpIo {

    fun decodeChunkedStream(
        input: InputStream,
        maxBytes: Int,
        overflowMessage: String,
        invalidMessage: String = "Phản hồi chunked không hợp lệ"
    ): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val sizeLine = readAsciiLine(input) ?: break
            val cleanHex = sizeLine.substringBefore(';').trim()
            if (cleanHex.isEmpty()) continue
            val chunkSize = cleanHex.toIntOrNull(16) ?: throw IOException(invalidMessage)
            if (chunkSize < 0) throw IOException("Kích thước chunk âm không hợp lệ")
            if (chunkSize == 0) {
                while (true) {
                    val trailer = readAsciiLine(input) ?: break
                    if (trailer.isEmpty()) break
                }
                break
            }
            // Subtraction check prevents 32-bit Int overflow when chunkSize is near Int.MAX_VALUE
            if (chunkSize > maxBytes - out.size()) throw IOException(overflowMessage)
            var remaining = chunkSize
            while (remaining > 0) {
                val toRead = minOf(remaining, buf.size)
                val read = input.read(buf, 0, toRead)
                if (read < 0) throw EOFException("Luồng phản hồi chunked bị ngắt giữa chừng")
                out.write(buf, 0, read)
                remaining -= read
            }
            readAsciiLine(input)
        }
        return out.toByteArray()
    }

    fun readExactBytes(input: InputStream, count: Int): ByteArray {
        val data = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val read = input.read(data, offset, count - offset)
            if (read < 0) break
            offset += read
        }
        return if (offset == count) data else data.copyOf(offset)
    }

    fun readBoundedToEof(input: InputStream, maxBytes: Int, overflowMessage: String): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val read = input.read(buf)
            if (read < 0) break
            if (read > maxBytes - out.size()) throw IOException(overflowMessage)
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    fun readAsciiLine(input: InputStream): String? {
        val out = ByteArrayOutputStream(64)
        var any = false
        while (true) {
            val b = input.read()
            if (b < 0) {
                return if (!any) null else out.toString(StandardCharsets.ISO_8859_1.name())
            }
            any = true
            if (b == '\n'.code) break
            if (b != '\r'.code) out.write(b)
            if (out.size() > 16_384) {
                throw IOException("Dòng header phản hồi quá dài")
            }
        }
        return out.toString(StandardCharsets.ISO_8859_1.name())
    }

    fun sanitizeHeaderValue(value: String?, maxLen: Int, errorLabel: String = "yêu cầu"): String? {
        if (value.isNullOrBlank()) return null
        if (value.contains('\r') || value.contains('\n')) {
            throw IllegalArgumentException("Header $errorLabel chứa ký tự không hợp lệ")
        }
        val trimmed = value.trim()
        if (trimmed.length > maxLen) {
            throw IllegalArgumentException("Header $errorLabel vượt quá độ dài cho phép")
        }
        return trimmed
    }

    fun isIpLiteral(host: String): Boolean {
        if (host.contains(':')) return true
        val parts = host.split('.')
        return parts.size == 4 && parts.all { p -> p.toIntOrNull()?.let { it in 0..255 } == true }
    }
}
