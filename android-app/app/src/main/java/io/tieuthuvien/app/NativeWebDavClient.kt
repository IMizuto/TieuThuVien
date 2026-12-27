package io.tieuthuvien.app

import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetAddress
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

    private const val WEBDAV_OVERFLOW_MSG = "Phản hồi từ máy chủ WebDAV vượt quá giới hạn cho phép"

    data class WebDavRequest(
        val method: String,
        val url: String,
        val auth: String? = null,
        val depth: String? = null,
        val contentType: String? = null,
        val ifMatch: String? = null,
        val body: String? = null
    )

    fun execute(req: WebDavRequest): WebDavResponse {
        val method = WebDavSecurity.validateMethod(req.method)
        var currentUrl = req.url.trim()
        var currentAuth = NativeHttpIo.sanitizeHeaderValue(req.auth, 4096, "WebDAV")
        val depthHeader = NativeHttpIo.sanitizeHeaderValue(req.depth, 32, "WebDAV")
        val contentTypeHeader = NativeHttpIo.sanitizeHeaderValue(req.contentType, 256, "WebDAV")
        val ifMatchHeader = NativeHttpIo.sanitizeHeaderValue(req.ifMatch, 512, "WebDAV")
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
                ifMatch = ifMatchHeader,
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

    internal fun prioritizeAddresses(addresses: List<InetAddress>, maxAttempts: Int = 3): List<InetAddress> =
        addresses.sortedBy { if (it is Inet4Address) 0 else 1 }.take(maxAttempts)

    private fun executeSingleHop(
        method: String,
        target: WebDavSecurity.ValidatedTarget,
        addresses: List<InetAddress>,
        auth: String?,
        depth: String?,
        contentType: String?,
        ifMatch: String?,
        bodyBytes: ByteArray
    ): WebDavResponse {
        val candidates = prioritizeAddresses(addresses, 3)
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        var lastConnectError: IOException? = null
        var socket: SSLSocket? = null

        for (addr in candidates) {
            val candidateSocket = factory.createSocket() as SSLSocket
            try {
                candidateSocket.soTimeout = WebDavSecurity.TIMEOUT_MS
                val params = candidateSocket.sslParameters
                params.endpointIdentificationAlgorithm = "HTTPS"
                if (!NativeHttpIo.isIpLiteral(target.host)) {
                    params.serverNames = listOf(SNIHostName(target.host))
                }
                candidateSocket.sslParameters = params
                candidateSocket.connect(InetSocketAddress(addr, target.port), WebDavSecurity.TIMEOUT_MS)
                candidateSocket.startHandshake()
                socket = candidateSocket
                break
            } catch (_: SSLException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối máy chủ WebDAV")
            } catch (ex: IOException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                lastConnectError = ex
            }
        }

        val connectedSocket = socket
            ?: throw IOException("Không kết nối được tới máy chủ WebDAV", lastConnectError)

        connectedSocket.use { tls ->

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
                if (!ifMatch.isNullOrEmpty()) {
                    sb.append("If-Match: ").append(ifMatch).append("\r\n")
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
        val statusLine = NativeHttpIo.readAsciiLine(input)
            ?: throw IOException("Phản hồi từ máy chủ WebDAV rỗng")
        val parts = statusLine.trim().split(Regex("\\s+"), limit = 3)
        if (parts.size < 2 || !parts[0].startsWith("HTTP/")) {
            throw IOException("Phản hồi HTTP không hợp lệ từ máy chủ WebDAV")
        }
        val status = parts[1].toIntOrNull()
            ?: throw IOException("Mã trạng thái HTTP không hợp lệ từ máy chủ WebDAV")

        val headers = HashMap<String, String>()
        while (true) {
            val line = NativeHttpIo.readAsciiLine(input) ?: break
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
                    throw IOException(WEBDAV_OVERFLOW_MSG)
                }
                NativeHttpIo.readExactBytes(input, expectedLen)
            } else {
                NativeHttpIo.readBoundedToEof(input, maxBytes, WEBDAV_OVERFLOW_MSG)
            }
        }

        return WebDavResponse(
            status = status,
            body = String(rawBody, StandardCharsets.UTF_8),
            etag = etag,
            location = location
        )
    }

    internal fun decodeChunkedStream(input: InputStream, maxBytes: Int): ByteArray =
        NativeHttpIo.decodeChunkedStream(
            input,
            maxBytes,
            WEBDAV_OVERFLOW_MSG,
            "Phản hồi chunked không hợp lệ từ máy chủ WebDAV"
        )
}
