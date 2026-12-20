package io.tieuthuvien.app

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.util.Locale

/**
 * Strict SSRF & TLS validation for stateless zero-log WebDAV requests (Luật 91/2025/QH15).
 */
object WebDavSecurity {
    val ALLOWED_METHODS = setOf("PROPFIND", "MKCOL", "GET", "PUT", "HEAD", "OPTIONS")
    const val MAX_BODY_BYTES = 16 * 1024 * 1024
    const val TIMEOUT_MS = 20_000
    const val MAX_REDIRECTS = 3

    data class ValidatedTarget(
        val host: String,
        val port: Int,
        val rawPathAndQuery: String
    )

    fun validateMethod(method: String?): String {
        val upper = method?.trim()?.uppercase(Locale.ROOT).orEmpty()
        if (upper !in ALLOWED_METHODS) {
            throw IllegalArgumentException("Phương thức WebDAV không được phép: $upper")
        }
        return upper
    }

    fun validateUrlSyntax(urlStr: String?): ValidatedTarget {
        val trimmed = urlStr?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            throw IllegalArgumentException("Thiếu URL máy chủ WebDAV")
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw IllegalArgumentException("URL WebDAV không hợp lệ")
        }

        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "https") {
            throw IllegalArgumentException("Ứng dụng Android chỉ cho phép WebDAV qua HTTPS")
        }
        if (!uri.rawUserInfo.isNullOrEmpty()) {
            throw IllegalArgumentException("Không nhúng tài khoản/mật khẩu trực tiếp trong URL WebDAV")
        }

        val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.lowercase(Locale.ROOT).orEmpty()
        if (host.isEmpty()) {
            throw IllegalArgumentException("Thiếu tên miền/IP máy chủ WebDAV")
        }
        if (host == "localhost" || host.endsWith(".localhost")) {
            throw IllegalArgumentException("Chặn kết nối loopback localhost để bảo đảm an toàn")
        }

        val port = if (uri.port == -1) 443 else uri.port
        if (port !in 1..65535) {
            throw IllegalArgumentException("Cổng máy chủ WebDAV không hợp lệ")
        }

        val pathPart = uri.rawPath?.takeIf { it.isNotEmpty() } ?: "/"
        val queryPart = uri.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
        val rawTarget = (if (pathPart.startsWith("/")) pathPart else "/$pathPart") + queryPart

        return ValidatedTarget(host = host, port = port, rawPathAndQuery = rawTarget)
    }

    fun isForbiddenAddress(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) {
            return true
        }
        val bytes = addr.address ?: return true
        if (addr is Inet4Address && bytes.size == 4) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            // Block 0.0.0.0/8, 127.0.0.0/8, and link-local/metadata 169.254.0.0/16
            if (b0 == 0 || b0 == 127 || (b0 == 169 && b1 == 254)) return true
        } else if (addr is Inet6Address && bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            // Block IPv6 link-local fe80::/10
            if (b0 == 0xFE && (b1 and 0xC0) == 0x80) return true
            // Check IPv4-mapped IPv6 (::ffff:a.b.c.d)
            val isV4Mapped = (0..9).all { bytes[it].toInt() == 0 } &&
                (bytes[10].toInt() and 0xFF) == 0xFF &&
                (bytes[11].toInt() and 0xFF) == 0xFF
            if (isV4Mapped) {
                val mapped = InetAddress.getByAddress(bytes.copyOfRange(12, 16))
                return isForbiddenAddress(mapped)
            }
        }
        return false
    }

    fun resolveAndValidateAddresses(host: String): List<InetAddress> {
        val addrs = try {
            InetAddress.getAllByName(host)
        } catch (_: Exception) {
            throw IllegalArgumentException("Không phân giải được tên miền máy chủ WebDAV")
        }
        if (addrs.isEmpty()) {
            throw IllegalArgumentException("Không tìm thấy địa chỉ IP cho máy chủ WebDAV")
        }
        for (addr in addrs) {
            if (isForbiddenAddress(addr)) {
                throw IllegalArgumentException("Địa chỉ máy chủ WebDAV bị chặn (loopback/link-local)")
            }
        }
        return addrs.toList()
    }
}
