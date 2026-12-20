package io.tieuthuvien.app

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.Locale
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Stateless, zero-log HTTPS-only HTTP/1.1 WebDAV client.
 * Uses SSLSocket directly so PROPFIND and MKCOL work reliably on Android
 * (HttpURLConnection rejects non-standard WebDAV verbs).
 *
 * Zero-log guarantee (Luật 91/2025/QH15): never logs URLs, credentials or payload bodies.
 */
object NativeWebDavClient {

    data class WebDavResponse(
        val status: Int,
        val body: String,
        val etag: String = "",
        val location: String = ""
    )

    data class WebDavRequest(
        val method: String,
        val url: String,
        val auth: String? = null,
        val depth: String? = null,
        val contentType: String? = null,
        val body: String? = null
    )

    fun execute(req: WebDavRequest): WebDavResponse {
        val method = WebDavSecurity.validateMethod(req.method)
        var currentUrl = req.url.trim()
        var currentAuth = sanitizeHeaderValue(req.auth, 4096)
        val depthHeader = sanitizeHeaderValue(req.depth, 32)
        val contentTypeHeader = sanitizeHeaderValue(req.contentType, 256)
        val bodyBytes = if (method == "PUT" && req.body != null) {
            req.body.toByteArray(StandardCharsets.UTF_8).also {
                if (it.size > WebDavSecurity.MAX_BODY_BYTES) {
                    throw IllegalArgumentException("Dữ liệu gửi lên WebDAV vượt quá 16 MB")
                }
            }
        } else {
            ByteArray(0)
        }

        var redirects = 0
        while (true) {
            val target = WebDavSecurity.validateUrlSyntax(currentUrl)
            val addrs = WebDavSecurity.resolveAndValidateAddresses(target.host)
            val resp = executeSingleHop(
                method = method,
                target = target,
                addresses = addrs,
                auth = currentAuth,
                depth = depthHeader,
                contentType = contentTypeHeader,
                bodyBytes = bodyBytes
            )

            val isRedirect = resp.status in setOf(301, 302, 303, 307, 308)
            if (isRedirect && resp.location.isNotBlank() && redirects < WebDavSecurity.MAX_REDIRECTS) {
                val baseUri = URI(currentUrl)
                val nextUri = baseUri.resolve(resp.location.trim())
                val nextUrl = nextUri.toString()
                val nextTarget = WebDavSecurity.validateUrlSyntax(nextUrl)
                if (!nextTarget.host.equals(target.host, ignoreCase = true) || nextTarget.port != target.port) {
                    // Never leak Authorization header across origins
                    currentAuth = null
                }
                currentUrl = nextUrl
                redirects++
                continue
            }
            return resp
        }
    }

    private fun executeSingleHop(
        method: String,
        target: WebDavSecurity.ValidatedTarget,
        addresses: List<java.net.InetAddress>,
        auth: String?,
        depth: String?,
        contentType: String?,
        bodyBytes: ByteArray
    ): WebDavResponse {
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        val socket = (factory.createSocket() as SSLSocket)
        socket.use { tls ->
            tls.soTimeout = WebDavSecurity.TIMEOUT_MS
            val params = tls.sslParameters
            params.endpointIdentificationAlgorithm = "HTTPS"
            if (!isIpLiteral(target.host)) {
                params.serverNames = listOf(SNIHostName(target.host))
            }
            tls.sslParameters = params

            try {
                tls.connect(InetSocketAddress(addresses.first(), target.port), WebDavSecurity.TIMEOUT_MS)
                tls.startHandshake()
            } catch (_: SSLException) {
                throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối máy chủ WebDAV")
            } catch (_: IOException) {
                throw IOException("Không kết nối được tới máy chủ WebDAV")
            }

            val hostHeader = if (target.host.contains(':')) {
                if (target.port == 443) "[${target.host}]" else "[${target.host}]:${target.port}"
            } else {
                if (target.port == 443) target.host else "${target.host}:${target.port}"
            }

            val sb = StringBuilder(256)
            sb.append(method).append(' ').append(target.rawPathAndQuery).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(hostHeader).append("\r\n")
            sb.append("User-Agent: TieuThuVien-Android/1.0\r\n")
            sb.append("Accept-Encoding: identity\r\n")
            sb.append("Connection: close\r\n")
            if (!auth.isNullOrEmpty()) {
                sb.append("Authorization: ").append(auth).append("\r\n")
            }
            if (!depth.isNullOrEmpty()) {
                sb.append("Depth: ").append(depth).append("\r\n")
            }
            if (method == "PUT") {
                if (!contentType.isNullOrEmpty()) {
                    sb.append("Content-Type: ").append(contentType).append("\r\n")
                }
                sb.append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            }
            sb.append("\r\n")

            val out = tls.getOutputStream()
            out.write(sb.toString().toByteArray(StandardCharsets.ISO_8859_1))
            if (method == "PUT" && bodyBytes.isNotEmpty()) {
                out.write(bodyBytes)
            }
            out.flush()

            return parseHttpResponse(
                input = tls.getInputStream(),
                headOnly = method == "HEAD",
                maxBytes = WebDavSecurity.MAX_BODY_BYTES
            )
        }
    }

    internal fun parseHttpResponse(
        input: InputStream,
        headOnly: Boolean,
        maxBytes: Int = WebDavSecurity.MAX_BODY_BYTES
    ): WebDavResponse {
        val statusLine = readAsciiLine(input)
            ?: throw IOException("Phản hồi từ máy chủ WebDAV rỗng")
        val parts = statusLine.trim().split(Regex("\\s+"), limit = 3)
        if (parts.size < 2 || !parts[0].startsWith("HTTP/")) {
            throw IOException("Phản hồi HTTP không hợp lệ từ máy chủ WebDAV")
        }
        val status = parts[1].toIntOrNull()
            ?: throw IOException("Mã trạng thái HTTP không hợp lệ từ máy chủ WebDAV")

        val headers = HashMap<String, String>()
        while (true) {
            val line = readAsciiLine(input) ?: break
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val key = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                val value = line.substring(colon + 1).trim()
                headers[key] = value
            }
        }

        val etag = headers["etag"].orEmpty()
        val location = headers["location"].orEmpty()

        val noBodyStatus = headOnly || status in 100..199 || status == 204 || status == 304
        if (noBodyStatus) {
            return WebDavResponse(status = status, body = "", etag = etag, location = location)
        }

        val transferEnc = headers["transfer-encoding"]?.lowercase(Locale.ROOT).orEmpty()
        val rawBody: ByteArray = if (transferEnc.contains("chunked")) {
            decodeChunkedStream(input, maxBytes)
        } else {
            val contentLenHeader = headers["content-length"]
            if (contentLenHeader != null) {
                val expectedLen = contentLenHeader.toIntOrNull()
                if (expectedLen == null || expectedLen < 0) {
                    throw IOException("Header Content-Length không hợp lệ")
                }
                if (expectedLen > maxBytes) {
                    throw IOException("Phản hồi từ máy chủ WebDAV vượt quá giới hạn cho phép")
                }
                readExactBytes(input, expectedLen)
            } else {
                readBoundedToEof(input, maxBytes)
            }
        }

        return WebDavResponse(
            status = status,
            body = String(rawBody, StandardCharsets.UTF_8),
            etag = etag,
            location = location
        )
    }

    internal fun decodeChunkedStream(input: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val sizeLine = readAsciiLine(input) ?: break
            val cleanHex = sizeLine.substringBefore(';').trim()
            if (cleanHex.isEmpty()) continue
            val chunkSize = cleanHex.toIntOrNull(16)
                ?: throw IOException("Phản hồi chunked không hợp lệ từ máy chủ WebDAV")
            if (chunkSize < 0) {
                throw IOException("Kích thước chunk âm không hợp lệ")
            }
            if (chunkSize == 0) {
                // Consume optional trailer lines until empty line
                while (true) {
                    val trailer = readAsciiLine(input) ?: break
                    if (trailer.isEmpty()) break
                }
                break
            }
            if (out.size() + chunkSize > maxBytes) {
                throw IOException("Phản hồi từ máy chủ WebDAV vượt quá giới hạn cho phép")
            }
            var remaining = chunkSize
            while (remaining > 0) {
                val toRead = minOf(remaining, buf.size)
                val read = input.read(buf, 0, toRead)
                if (read < 0) throw EOFException("Luồng phản hồi chunked bị ngắt giữa chừng")
                out.write(buf, 0, read)
                remaining -= read
            }
            // Consume trailing CRLF after each chunk
            readAsciiLine(input)
        }
        return out.toByteArray()
    }

    private fun readExactBytes(input: InputStream, count: Int): ByteArray {
        val data = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val read = input.read(data, offset, count - offset)
            if (read < 0) break
            offset += read
        }
        return if (offset == count) data else data.copyOf(offset)
    }

    private fun readBoundedToEof(input: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val read = input.read(buf)
            if (read < 0) break
            if (out.size() + read > maxBytes) {
                throw IOException("Phản hồi từ máy chủ WebDAV vượt quá giới hạn cho phép")
            }
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    private fun readAsciiLine(input: InputStream): String? {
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

    private fun sanitizeHeaderValue(value: String?, maxLen: Int): String? {
        if (value.isNullOrBlank()) return null
        if (value.contains('\r') || value.contains('\n')) {
            throw IllegalArgumentException("Header WebDAV chứa ký tự không hợp lệ")
        }
        val trimmed = value.trim()
        return if (trimmed.length > maxLen) {
            throw IllegalArgumentException("Header WebDAV vượt quá độ dài cho phép")
        } else {
            trimmed
        }
    }

    private fun isIpLiteral(host: String): Boolean {
        if (host.contains(':')) return true // IPv6 literal
        val parts = host.split('.')
        return parts.size == 4 && parts.all { p -> p.toIntOrNull()?.let { it in 0..255 } == true }
    }
}
