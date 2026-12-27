package io.tieuthuvien.app

import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.zip.GZIPInputStream
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Stateless, zero-log HTTPS-only GET bridge for external reading sources (Phase 7 · Step 7.1).
 *
 * Security & privacy compliance (Luật 91/2025/QH15):
 *  - HTTPS-only, GET-only, NO cookies, NO persistent cache, NO URL/body logging.
 *  - Blocks loopback, link-local, metadata, multicast, RFC 1918 private, CGNAT, ULA, and IPv4-mapped IPv6.
 *  - Connects directly to the validated IP with explicit TLS SNI & hostname verification (prevents DNS rebinding).
 *  - Re-validates every redirect hop (max 5 redirects).
 *  - Enforces strict decompressed size cap (default 4 MB) to prevent gzip bombs.
 *  - Detects Cloudflare challenges, CAPTCHAs, paywalls, auth walls, and rate limits passively and returns
 *    `blocked = true` without attempting any bypass.
 */
object NativeHttpBridge {
    const val DEFAULT_MAX_BYTES = 4 * 1024 * 1024
    const val HARD_MAX_BYTES = 4 * 1024 * 1024
    const val DEFAULT_IMAGE_MAX_BYTES = 2 * 1024 * 1024
    const val HARD_IMAGE_MAX_BYTES = 8 * 1024 * 1024
    const val HARD_FILE_MAX_BYTES = 15 * 1024 * 1024
    const val TIMEOUT_MS = 20_000
    const val MAX_REDIRECTS = 5
    const val MAX_LLM_REQ_BYTES = 2 * 1024 * 1024
    const val MAX_LLM_RESP_BYTES = 8 * 1024 * 1024
    const val LLM_TIMEOUT_MS = 90_000
    const val MAX_GOOGLE_TTS_CHARS = 200
    const val MAX_GOOGLE_TTS_BYTES = 1 * 1024 * 1024
    const val GOOGLE_TTS_TIMEOUT_MS = 15_000

    private val GOOGLE_TTS_LANGS = setOf("vi", "en", "zh-CN", "ja", "ko", "fr", "de", "es", "ru")

    private val LLM_ALLOWED_HEADERS = mapOf(
        "authorization" to "Authorization",
        "x-title" to "X-Title",
        "x-goog-api-key" to "x-goog-api-key",
        "http-referer" to "HTTP-Referer",
        "anthropic-version" to "anthropic-version"
    )

    private val META_CHARSET_RE = Regex(
        """<meta[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)""",
        setOf(RegexOption.IGNORE_CASE)
    )
    private val META_HTTP_EQUIV_RE = Regex(
        """<meta[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)""",
        setOf(RegexOption.IGNORE_CASE)
    )
    private val HTML_LANG_RE = Regex(
        """<html[^>]*\blang\s*=\s*["']?([A-Za-z-]+)""",
        setOf(RegexOption.IGNORE_CASE)
    )
    private val HEADER_CHARSET_RE = Regex(
        """charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)""",
        setOf(RegexOption.IGNORE_CASE)
    )
    private val CLOUDFLARE_BODY_MARKERS = listOf(
        "cf-browser-verification",
        "cf_chl_opt",
        "cdn-cgi/challenge-platform",
        "attention required! | cloudflare",
        "checking your browser before accessing",
        "just a moment..."
    )
    private val CAPTCHA_BODY_MARKERS = listOf(
        "cf-turnstile",
        "challenges.cloudflare.com/turnstile",
        "g-recaptcha",
        "www.google.com/recaptcha",
        "h-captcha",
        "js.hcaptcha.com",
        "verify you are human",
        "are you a robot",
        "captcha-delivery",
        "anomaly-modal",
        "bots use duckduckgo",
        "please complete the following challenge"
    )
    private val AUTH_BODY_MARKERS = listOf(
        "type=\"password\"",
        "type='password'",
        "name=\"password\"",
        "sign in to continue",
        "log in to continue",
        "please log in"
    )

    data class SourceRequest(
        val url: String,
        val charset: String? = null,
        val accept: String? = null,
        val acceptLanguage: String? = null,
        val maxBytes: Int = DEFAULT_MAX_BYTES
    )

    data class SourceResponse(
        val status: Int,
        val finalUrl: String,
        val contentType: String,
        val charset: String,
        val body: String,
        val bytes: Int,
        val blocked: Boolean = false,
        val blockedKind: String = "",
        val blockedMessage: String = ""
    )

    data class ImageRequest(
        val url: String,
        val maxBytes: Int = DEFAULT_IMAGE_MAX_BYTES
    )

    data class ImageResponse(
        val status: Int,
        val finalUrl: String,
        val contentType: String,
        val bytes: Int,
        val base64: String
    )

    data class FileRequest(
        val url: String,
        val maxBytes: Int = HARD_FILE_MAX_BYTES,
        val encodeBase64: Boolean = true
    )

    data class FileResponse(
        val status: Int,
        val finalUrl: String,
        val contentType: String,
        val fileName: String,
        val bytes: Int,
        val base64: String = "",
        val blocked: Boolean = false,
        val blockedKind: String = "",
        val blockedMessage: String = "",
        val isHtmlPage: Boolean = false,
        val rawBytes: ByteArray = ByteArray(0)
    )

    data class LlmRequest(
        val url: String,
        val headers: Map<String, String> = emptyMap(),
        val body: String,
        val responseMode: String = "text"
    )

    data class LlmResponse(
        val status: Int,
        val contentType: String,
        val retryAfter: String,
        val body: String,
        val bodyBase64: String = "",
        val isBinary: Boolean = false
    )

    data class GoogleTtsResult(
        val audioBase64: String,
        val mime: String
    )

    data class RawHttpResponse(
        val status: Int,
        val contentType: String,
        val contentEncoding: String,
        val location: String,
        val server: String,
        val cfMitigated: String,
        val rawBytes: ByteArray,
        val retryAfter: String = "",
        val contentDisposition: String = ""
    )

    data class BlockInfo(
        val blocked: Boolean,
        val kind: String = "",
        val message: String = ""
    )

    data class ValidatedTarget(
        val scheme: String,
        val host: String,
        val port: Int,
        val rawPathAndQuery: String
    )

    fun validateSourceUrlSyntax(urlStr: String?): ValidatedTarget {
        val trimmed = urlStr?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            throw IllegalArgumentException("Thiếu URL nguồn truyện")
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw IllegalArgumentException("URL nguồn truyện không hợp lệ")
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "https") {
            throw IllegalArgumentException("Chỉ cho phép tải nguồn truyện qua HTTPS để bảo mật")
        }
        if (!uri.rawUserInfo.isNullOrEmpty()) {
            throw IllegalArgumentException("Không hỗ trợ tài khoản/mật khẩu nhúng trong URL")
        }
        val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.lowercase(Locale.ROOT).orEmpty()
        if (host.isEmpty()) {
            throw IllegalArgumentException("Thiếu tên miền máy chủ nguồn truyện")
        }
        val cleanHost = host.trimEnd('.')
        if (
            cleanHost == "localhost" ||
            cleanHost.endsWith(".localhost") ||
            cleanHost.endsWith(".local") ||
            cleanHost == "metadata.google.internal"
        ) {
            throw IllegalArgumentException("Chặn địa chỉ máy chủ nội bộ (chống SSRF)")
        }
        val port = if (uri.port == -1) 443 else uri.port
        if (port !in 1..65535) {
            throw IllegalArgumentException("Cổng máy chủ nguồn truyện không hợp lệ")
        }
        val pathPart = uri.rawPath?.takeIf { it.isNotEmpty() } ?: "/"
        val queryPart = uri.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
        val rawTarget = (if (pathPart.startsWith("/")) pathPart else "/$pathPart") + queryPart
        return ValidatedTarget(scheme = scheme, host = cleanHost, port = port, rawPathAndQuery = rawTarget)
    }

    /**
     * Strictly forbids non-public IP ranges for external web scraping (stricter than WebDAV).
     */
    fun isForbiddenSourceAddress(addr: InetAddress): Boolean {
        if (
            addr.isLoopbackAddress ||
            addr.isAnyLocalAddress ||
            addr.isLinkLocalAddress ||
            addr.isMulticastAddress ||
            addr.isSiteLocalAddress
        ) {
            return true
        }
        val bytes = addr.address ?: return true
        if (addr is Inet4Address && bytes.size == 4) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            val b2 = bytes[2].toInt() and 0xFF
            if (b0 == 0 || b0 == 10 || b0 == 127) return true
            if (b0 == 100 && b1 in 64..127) return true // CGNAT 100.64.0.0/10
            if (b0 == 169 && b1 == 254) return true // Link-local / cloud metadata
            if (b0 == 172 && b1 in 16..31) return true // RFC 1918
            if (b0 == 192 && b1 == 168) return true // RFC 1918
            if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return true // IETF / TEST-NET-1
            if (b0 == 198 && (b1 == 18 || b1 == 19)) return true // Benchmark 198.18.0.0/15
            if (b0 == 198 && b1 == 51 && b2 == 100) return true // TEST-NET-2
            if (b0 == 203 && b1 == 0 && b2 == 113) return true // TEST-NET-3
            if (b0 >= 224) return true // Multicast + reserved 240.0.0.0/4
            return false
        }
        if (addr is Inet6Address && bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            // Unique Local Address fc00::/7
            if ((b0 and 0xFE) == 0xFC) return true
            // Link-local fe80::/10 and deprecated site-local fec0::/10
            if (b0 == 0xFE && (b1 and 0xC0) in listOf(0x80, 0xC0)) return true
            // IPv4-mapped IPv6 ::ffff:a.b.c.d
            val isV4Mapped = (0..9).all { bytes[it].toInt() == 0 } &&
                (bytes[10].toInt() and 0xFF) == 0xFF &&
                (bytes[11].toInt() and 0xFF) == 0xFF
            if (isV4Mapped) {
                val mapped = InetAddress.getByAddress(bytes.copyOfRange(12, 16))
                return isForbiddenSourceAddress(mapped)
            }
            // IPv4-compatible IPv6 ::a.b.c.d (excluding :: and ::1 already caught)
            val isV4Compat = (0..11).all { bytes[it].toInt() == 0 }
            if (isV4Compat) {
                val mapped = InetAddress.getByAddress(bytes.copyOfRange(12, 16))
                return isForbiddenSourceAddress(mapped)
            }
            return false
        }
        return true
    }

    fun resolveAndValidatePublicAddresses(host: String): List<InetAddress> {
        val addrs = try {
            InetAddress.getAllByName(host)
        } catch (_: Exception) {
            throw IllegalArgumentException("Không phân giải được tên miền nguồn truyện")
        }
        if (addrs.isEmpty()) {
            throw IllegalArgumentException("Không tìm thấy địa chỉ IP cho nguồn truyện")
        }
        for (addr in addrs) {
            if (isForbiddenSourceAddress(addr)) {
                throw IllegalArgumentException("Địa chỉ IP nguồn truyện bị chặn (nội bộ/loopback/link-local)")
            }
        }
        return addrs.toList()
    }

    fun execute(req: SourceRequest): SourceResponse {
        val maxBytes = req.maxBytes.coerceIn(1024, HARD_MAX_BYTES)
        val acceptHeader = NativeHttpIo.sanitizeHeaderValue(
            req.accept ?: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            256,
            "yêu cầu"
        ) ?: "text/html,application/xhtml+xml,*/*;q=0.8"
        val acceptLangHeader = NativeHttpIo.sanitizeHeaderValue(
            req.acceptLanguage ?: "vi,en;q=0.9,ja;q=0.8,zh-CN;q=0.8",
            128,
            "yêu cầu"
        ) ?: "vi,en;q=0.9"

        var currentUrl = req.url.trim()
        var redirects = 0
        while (true) {
            val target = validateSourceUrlSyntax(currentUrl)
            val addrs = resolveAndValidatePublicAddresses(target.host)
            val raw = executeSingleHop(
                target = target,
                addresses = addrs,
                accept = acceptHeader,
                acceptLanguage = acceptLangHeader,
                maxBytes = maxBytes
            )

            val isRedirect = raw.status in setOf(301, 302, 303, 307, 308)
            if (isRedirect && raw.location.isNotBlank()) {
                if (redirects >= MAX_REDIRECTS) {
                    throw IOException("Nguồn truyện chuyển hướng quá nhiều lần")
                }
                val baseUri = URI(currentUrl)
                val nextUri = try {
                    baseUri.resolve(raw.location.trim())
                } catch (_: Exception) {
                    throw IOException("Địa chỉ chuyển hướng không hợp lệ")
                }
                val nextUrl = nextUri.toString()
                validateSourceUrlSyntax(nextUrl) // Re-validate HTTPS-only and syntax before next hop
                currentUrl = nextUrl
                redirects++
                continue
            }

            val decompressed = decompressBody(raw.rawBytes, raw.contentEncoding, maxBytes)
            val (decodedText, charsetLabel) = decodeBytesWithCharset(
                bytes = decompressed,
                contentType = raw.contentType,
                charsetHint = req.charset
            )

            val block = detectBlockedResponse(
                status = raw.status,
                contentType = raw.contentType,
                server = raw.server,
                cfMitigated = raw.cfMitigated,
                bodySample = decodedText.take(16_384)
            )
            if (block.blocked) {
                return SourceResponse(
                    status = raw.status,
                    finalUrl = currentUrl,
                    contentType = raw.contentType,
                    charset = charsetLabel,
                    body = "",
                    bytes = decompressed.size,
                    blocked = true,
                    blockedKind = block.kind,
                    blockedMessage = block.message
                )
            }

            return SourceResponse(
                status = raw.status,
                finalUrl = currentUrl,
                contentType = raw.contentType,
                charset = charsetLabel,
                body = decodedText,
                bytes = decompressed.size
            )
        }
    }

    /**
     * Validate raster cover image magic bytes (JPEG/PNG/GIF/WebP).
     * Rejects SVG, HTML, XML, gzipped/unknown payloads to match `server.py`.
     */
    internal fun sniffRasterImageMime(bytes: ByteArray): String {
        if (bytes.size >= 3 &&
            (bytes[0].toInt() and 0xFF) == 0xFF &&
            (bytes[1].toInt() and 0xFF) == 0xD8 &&
            (bytes[2].toInt() and 0xFF) == 0xFF
        ) {
            return "image/jpeg"
        }
        if (bytes.size >= 8 &&
            (bytes[0].toInt() and 0xFF) == 0x89 &&
            (bytes[1].toInt() and 0xFF) == 0x50 &&
            (bytes[2].toInt() and 0xFF) == 0x4E &&
            (bytes[3].toInt() and 0xFF) == 0x47 &&
            (bytes[4].toInt() and 0xFF) == 0x0D &&
            (bytes[5].toInt() and 0xFF) == 0x0A &&
            (bytes[6].toInt() and 0xFF) == 0x1A &&
            (bytes[7].toInt() and 0xFF) == 0x0A
        ) {
            return "image/png"
        }
        if (bytes.size >= 6) {
            val head = String(bytes, 0, 6, StandardCharsets.ISO_8859_1)
            if (head == "GIF87a" || head == "GIF89a") return "image/gif"
        }
        if (bytes.size >= 12) {
            val riff = String(bytes, 0, 4, StandardCharsets.ISO_8859_1)
            val webp = String(bytes, 8, 4, StandardCharsets.ISO_8859_1)
            if (riff == "RIFF" && webp == "WEBP") return "image/webp"
        }
        return ""
    }

    /**
     * Stateless, zero-log HTTPS cover image fetcher with SSRF/DNS-rebinding guard,
     * magic-byte raster check, and strict 2 MB decompressed cap.
     */
    fun fetchImage(req: ImageRequest): ImageResponse {
        val maxBytes = req.maxBytes.coerceIn(1024, HARD_IMAGE_MAX_BYTES)
        var currentUrl = req.url.trim()
        var redirects = 0
        while (true) {
            val target = validateSourceUrlSyntax(currentUrl)
            val addrs = resolveAndValidatePublicAddresses(target.host)
            val raw = executeSingleHop(
                target = target,
                addresses = addrs,
                accept = "image/jpeg,image/png,image/webp,image/gif;q=0.9,*/*;q=0.1",
                acceptLanguage = "vi,en;q=0.9",
                maxBytes = maxBytes
            )

            val isRedirect = raw.status in setOf(301, 302, 303, 307, 308)
            if (isRedirect && raw.location.isNotBlank()) {
                if (redirects >= MAX_REDIRECTS) {
                    throw IOException("Ảnh bìa chuyển hướng quá nhiều lần")
                }
                val baseUri = URI(currentUrl)
                val nextUri = try {
                    baseUri.resolve(raw.location.trim())
                } catch (_: Exception) {
                    throw IOException("Địa chỉ chuyển hướng ảnh bìa không hợp lệ")
                }
                val nextUrl = nextUri.toString()
                validateSourceUrlSyntax(nextUrl)
                currentUrl = nextUrl
                redirects++
                continue
            }

            if (raw.status != 200) {
                throw IOException("Không tải được ảnh bìa (HTTP ${raw.status})")
            }

            val decompressed = decompressBody(raw.rawBytes, raw.contentEncoding, maxBytes)
            val mime = sniffRasterImageMime(decompressed)
            if (mime.isEmpty()) {
                throw IllegalArgumentException("Phản hồi không phải ảnh bìa raster hợp lệ (chỉ hỗ trợ JPG/PNG/WebP/GIF)")
            }
            return ImageResponse(
                status = raw.status,
                finalUrl = currentUrl,
                contentType = mime,
                bytes = decompressed.size,
                base64 = NativeHttpIo.encodeBase64(decompressed)
            )
        }
    }

    private fun sanitizeFileName(rawName: String): String {
        val noCtrl = rawName.replace(Regex("[\\x00-\\x1F\\x7F]+"), "").trim()
        val base = noCtrl.replace('\\', '/').substringAfterLast('/').replace("..", "_").trim(' ', '.')
        return if (base.isEmpty()) "novel.txt" else base.take(140)
    }

    private fun extractFileNameFromDisposition(headerVal: String, fallbackUrl: String): String {
        val star = Regex("""filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)""").find(headerVal)
        if (star != null) {
            val raw = star.groupValues[1].trim().trim('"', '\'')
            val decoded = try { java.net.URLDecoder.decode(raw, "UTF-8") } catch (_: Exception) { raw }
            if (decoded.isNotBlank()) return sanitizeFileName(decoded)
        }
        val plain = Regex("""filename\s*=\s*(?:"([^"\r\n]+)"|([^;\r\n]+))""", RegexOption.IGNORE_CASE).find(headerVal)
        if (plain != null) {
            val raw = plain.groupValues[1].ifEmpty { plain.groupValues[2] }.trim().trim('"', '\'')
            val decoded = try { java.net.URLDecoder.decode(raw, "UTF-8") } catch (_: Exception) { raw }
            if (decoded.isNotBlank()) return sanitizeFileName(decoded)
        }
        return try {
            val seg = URI(fallbackUrl).rawPath?.trimEnd('/')?.substringAfterLast('/').orEmpty()
            val decoded = if (seg.isNotEmpty()) java.net.URLDecoder.decode(seg, "UTF-8") else ""
            sanitizeFileName(decoded)
        } catch (_: Exception) {
            "novel.txt"
        }
    }

    private fun looksLikeHtmlPayload(contentType: String, data: ByteArray): Boolean {
        val ctype = contentType.substringBefore(';').trim().lowercase(Locale.ROOT)
        if (ctype.contains("text/html") || ctype.contains("application/xhtml+xml")) return true
        val headLen = minOf(data.size, 512)
        if (headLen <= 0) return false
        val head = String(data, 0, headLen, StandardCharsets.UTF_8)
            .trimStart('\uFEFF', ' ', '\t', '\r', '\n')
            .lowercase(Locale.ROOT)
        return head.startsWith("<!doctype html") || head.startsWith("<html")
    }

    /**
     * Stateless, zero-log HTTPS binary file fetcher (.txt/.zip/.epub, <= 15 MB) with SSRF/DNS-rebinding guard.
     */
    fun fetchFile(req: FileRequest): FileResponse {
        val maxBytes = req.maxBytes.coerceIn(1024, HARD_FILE_MAX_BYTES)
        var currentUrl = req.url.trim()
        var redirects = 0
        while (true) {
            val target = validateSourceUrlSyntax(currentUrl)
            val addrs = resolveAndValidatePublicAddresses(target.host)
            val raw = executeSingleHop(
                target = target,
                addresses = addrs,
                accept = "text/plain,application/zip,application/epub+zip,application/octet-stream,*/*;q=0.5",
                acceptLanguage = "vi,en;q=0.9,ja;q=0.8,zh-CN;q=0.8",
                maxBytes = maxBytes
            )

            val isRedirect = raw.status in setOf(301, 302, 303, 307, 308)
            if (isRedirect && raw.location.isNotBlank()) {
                if (redirects >= MAX_REDIRECTS) {
                    throw IOException("Nguồn tệp chuyển hướng quá nhiều lần")
                }
                val nextUrl = try {
                    URI(currentUrl).resolve(raw.location.trim()).toString()
                } catch (_: Exception) {
                    throw IOException("Địa chỉ chuyển hướng tệp không hợp lệ")
                }
                validateSourceUrlSyntax(nextUrl)
                currentUrl = nextUrl
                redirects++
                continue
            }

            val decompressed = decompressBody(raw.rawBytes, raw.contentEncoding, maxBytes)
            val isHtml = looksLikeHtmlPayload(raw.contentType, decompressed)
            if (raw.status != 200 || isHtml) {
                val sampleLen = minOf(decompressed.size, 16_384)
                val sampleText = String(decompressed, 0, sampleLen, StandardCharsets.UTF_8)
                val block = detectBlockedResponse(
                    status = raw.status,
                    contentType = raw.contentType,
                    server = raw.server,
                    cfMitigated = raw.cfMitigated,
                    bodySample = sampleText
                )
                if (block.blocked) {
                    return FileResponse(
                        status = raw.status,
                        finalUrl = currentUrl,
                        contentType = raw.contentType,
                        fileName = "",
                        bytes = 0,
                        blocked = true,
                        blockedKind = block.kind,
                        blockedMessage = block.message
                    )
                }
                if (raw.status != 200) {
                    throw IOException("Không tải được tệp nguồn (HTTP ${raw.status})")
                }
                return FileResponse(
                    status = raw.status,
                    finalUrl = currentUrl,
                    contentType = raw.contentType,
                    fileName = "",
                    bytes = decompressed.size,
                    isHtmlPage = true
                )
            }

            return FileResponse(
                status = raw.status,
                finalUrl = currentUrl,
                contentType = raw.contentType,
                fileName = extractFileNameFromDisposition(raw.contentDisposition, currentUrl),
                bytes = decompressed.size,
                base64 = if (req.encodeBase64) NativeHttpIo.encodeBase64(decompressed) else "",
                rawBytes = decompressed
            )
        }
    }

    internal fun sanitizeLlmHeaders(headersIn: Map<String, String>): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for ((rawKey, rawVal) in headersIn) {
            if (rawKey.contains('\r') || rawKey.contains('\n') || rawVal.contains('\r') || rawVal.contains('\n')) {
                throw IllegalArgumentException("Header chứa ký tự không hợp lệ")
            }
            val canon = LLM_ALLOWED_HEADERS[rawKey.trim().lowercase(Locale.ROOT)] ?: continue
            val cleanVal = rawVal.trim()
            if (cleanVal.length > 4096) {
                throw IllegalArgumentException("Giá trị header yêu cầu AI quá dài")
            }
            if (cleanVal.isNotEmpty()) {
                out[canon] = cleanVal
            }
        }
        return out
    }

    /**
     * Stateless, zero-log HTTPS POST bridge for CORS-blocked LLM APIs (no redirects).
     */
    fun postLlm(req: LlmRequest): LlmResponse {
        val target = validateSourceUrlSyntax(req.url)
        val bodyBytes = req.body.toByteArray(StandardCharsets.UTF_8)
        if (bodyBytes.isEmpty()) {
            throw IllegalArgumentException("Nội dung yêu cầu AI bị rỗng")
        }
        if (bodyBytes.size > MAX_LLM_REQ_BYTES) {
            throw IllegalArgumentException("Nội dung yêu cầu AI vượt quá 2 MB")
        }
        val wantBase64 = req.responseMode.equals("base64", ignoreCase = true)
        val safeHeaders = sanitizeLlmHeaders(req.headers)
        val addresses = resolveAndValidatePublicAddresses(target.host)
        val candidates = addresses
            .sortedBy { if (it is Inet4Address) 0 else 1 }
            .take(3)
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        var lastConnectError: IOException? = null
        var socket: SSLSocket? = null

        for (addr in candidates) {
            val candidateSocket = factory.createSocket() as SSLSocket
            try {
                candidateSocket.soTimeout = LLM_TIMEOUT_MS
                val params = candidateSocket.sslParameters
                params.endpointIdentificationAlgorithm = "HTTPS"
                if (!NativeHttpIo.isIpLiteral(target.host)) {
                    params.serverNames = listOf(SNIHostName(target.host))
                }
                candidateSocket.sslParameters = params
                candidateSocket.connect(InetSocketAddress(addr, target.port), TIMEOUT_MS)
                candidateSocket.startHandshake()
                socket = candidateSocket
                break
            } catch (_: SSLException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối nguồn AI")
            } catch (ex: IOException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                lastConnectError = ex
            }
        }

        val connectedSocket = socket
            ?: throw IOException("Không thể kết nối tới máy chủ AI", lastConnectError)

        connectedSocket.use { tls ->
            val hostHeader = if (target.host.contains(':')) {
                if (target.port == 443) "[${target.host}]" else "[${target.host}]:${target.port}"
            } else {
                if (target.port == 443) target.host else "${target.host}:${target.port}"
            }

            val sb = StringBuilder(384)
            sb.append("POST ").append(target.rawPathAndQuery).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(hostHeader).append("\r\n")
            sb.append("User-Agent: TieuThuVien-Android/1.0 (Local-First Reader)\r\n")
            sb.append(if (wantBase64) "Accept: audio/mpeg, audio/wav, audio/*, application/json\r\n" else "Accept: application/json\r\n")
            sb.append("Accept-Encoding: identity\r\n")
            sb.append("Content-Type: application/json\r\n")
            sb.append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            sb.append("Connection: close\r\n")
            for ((k, v) in safeHeaders) {
                sb.append(k).append(": ").append(v).append("\r\n")
            }
            sb.append("\r\n")

            val out = tls.getOutputStream()
            out.write(sb.toString().toByteArray(StandardCharsets.ISO_8859_1))
            out.write(bodyBytes)
            out.flush()

            val raw = parseRawHttpResponse(tls.getInputStream(), MAX_LLM_RESP_BYTES)
            val isBin = raw.status in 200..299 && (
                wantBase64 || raw.contentType.lowercase(Locale.ROOT).startsWith("audio/")
            )
            return if (isBin) {
                LlmResponse(
                    status = raw.status,
                    contentType = raw.contentType,
                    retryAfter = raw.retryAfter,
                    body = "",
                    bodyBase64 = NativeHttpIo.encodeBase64(raw.rawBytes),
                    isBinary = true
                )
            } else {
                LlmResponse(
                    status = raw.status,
                    contentType = raw.contentType,
                    retryAfter = raw.retryAfter,
                    body = String(raw.rawBytes, StandardCharsets.UTF_8)
                )
            }
        }
    }

    fun normalizeGoogleTtsLang(raw: String?): String {
        val s = raw?.trim().orEmpty()
        if (s.isEmpty()) return "vi"
        val low = s.lowercase(Locale.ROOT)
        return when {
            low == "vi" || low.startsWith("vi-") -> "vi"
            low in setOf("zh", "zh-cn", "zh-tw", "zh-hk", "cmn") || low.startsWith("zh-") -> "zh-CN"
            low == "en" || low.startsWith("en-") -> "en"
            low == "ja" || low.startsWith("ja-") -> "ja"
            low == "ko" || low.startsWith("ko-") -> "ko"
            else -> GOOGLE_TTS_LANGS.firstOrNull { it.equals(s, ignoreCase = true) } ?: "vi"
        }
    }

    /**
     * Stateless, zero-log HTTPS GET to hardcoded translate.googleapis.com for Google Translate TTS.
     */
    fun fetchGoogleTts(text: String, lang: String = "vi"): GoogleTtsResult {
        val clean = text.trim()
        if (clean.isEmpty()) {
            throw IllegalArgumentException("Thiếu nội dung chữ đọc được")
        }
        if (clean.length > MAX_GOOGLE_TTS_CHARS) {
            throw IllegalArgumentException("Đoạn văn Google TTS quá dài (tối đa $MAX_GOOGLE_TTS_CHARS ký tự)")
        }
        val tl = normalizeGoogleTtsLang(lang)
        val encoded = URLEncoder.encode(clean, "UTF-8").replace("+", "%20")
        val host = "translate.googleapis.com"
        val port = 443
        val path = "/translate_tts?ie=UTF-8&client=gtx&tl=$tl&q=$encoded"
        val addresses = resolveAndValidatePublicAddresses(host)
        val candidates = addresses
            .sortedBy { if (it is Inet4Address) 0 else 1 }
            .take(3)
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        var lastError: IOException? = null
        var socket: SSLSocket? = null

        for (addr in candidates) {
            val candidateSocket = factory.createSocket() as SSLSocket
            try {
                candidateSocket.soTimeout = GOOGLE_TTS_TIMEOUT_MS
                val params = candidateSocket.sslParameters
                params.endpointIdentificationAlgorithm = "HTTPS"
                params.serverNames = listOf(SNIHostName(host))
                candidateSocket.sslParameters = params
                candidateSocket.connect(InetSocketAddress(addr, port), GOOGLE_TTS_TIMEOUT_MS)
                candidateSocket.startHandshake()
                socket = candidateSocket
                break
            } catch (_: SSLException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối Google TTS")
            } catch (ex: IOException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                lastError = ex
            }
        }

        val connectedSocket = socket
            ?: throw IOException("Không thể kết nối tới Google TTS", lastError)

        connectedSocket.use { tls ->
            val sb = StringBuilder(256)
            sb.append("GET ").append(path).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(host).append("\r\n")
            sb.append("User-Agent: Mozilla/5.0\r\n")
            sb.append("Accept: audio/mpeg, audio/*\r\n")
            sb.append("Accept-Encoding: identity\r\n")
            sb.append("Connection: close\r\n\r\n")

            val out = tls.getOutputStream()
            out.write(sb.toString().toByteArray(StandardCharsets.ISO_8859_1))
            out.flush()

            val raw = parseRawHttpResponse(tls.getInputStream(), MAX_GOOGLE_TTS_BYTES)
            if (raw.status != 200) {
                throw IOException("Google TTS trả HTTP ${raw.status}")
            }
            val mime = raw.contentType.substringBefore(';').trim().lowercase(Locale.ROOT)
            if (raw.rawBytes.size < 128 || !mime.startsWith("audio/")) {
                throw IOException("Phản hồi Google TTS không phải âm thanh hợp lệ")
            }
            return GoogleTtsResult(
                audioBase64 = NativeHttpIo.encodeBase64(raw.rawBytes),
                mime = if (mime.isNotEmpty()) mime else "audio/mpeg"
            )
        }
    }

    private fun executeSingleHop(
        target: ValidatedTarget,
        addresses: List<InetAddress>,
        accept: String,
        acceptLanguage: String,
        maxBytes: Int
    ): RawHttpResponse {
        val candidates = addresses
            .sortedBy { if (it is Inet4Address) 0 else 1 }
            .take(3)
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        var lastConnectError: IOException? = null
        var socket: SSLSocket? = null

        for (addr in candidates) {
            val candidateSocket = factory.createSocket() as SSLSocket
            try {
                candidateSocket.soTimeout = TIMEOUT_MS
                val params = candidateSocket.sslParameters
                params.endpointIdentificationAlgorithm = "HTTPS"
                if (!NativeHttpIo.isIpLiteral(target.host)) {
                    params.serverNames = listOf(SNIHostName(target.host))
                }
                candidateSocket.sslParameters = params
                candidateSocket.connect(InetSocketAddress(addr, target.port), TIMEOUT_MS)
                candidateSocket.startHandshake()
                socket = candidateSocket
                break
            } catch (_: SSLException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối nguồn truyện")
            } catch (ex: IOException) {
                try { candidateSocket.close() } catch (_: Exception) {}
                lastConnectError = ex
            }
        }

        val connectedSocket = socket
            ?: throw IOException("Không thể kết nối tới nguồn truyện", lastConnectError)

        connectedSocket.use { tls ->

            val hostHeader = if (target.host.contains(':')) {
                if (target.port == 443) "[${target.host}]" else "[${target.host}]:${target.port}"
            } else {
                if (target.port == 443) target.host else "${target.host}:${target.port}"
            }

            val sb = StringBuilder(320)
            sb.append("GET ").append(target.rawPathAndQuery).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(hostHeader).append("\r\n")
            sb.append("User-Agent: TieuThuVien-Android/1.0 (Local-First Reader)\r\n")
            sb.append("Accept: ").append(accept).append("\r\n")
            sb.append("Accept-Language: ").append(acceptLanguage).append("\r\n")
            sb.append("Accept-Encoding: gzip, deflate, identity\r\n")
            sb.append("Connection: close\r\n\r\n")

            val out = tls.getOutputStream()
            out.write(sb.toString().toByteArray(StandardCharsets.ISO_8859_1))
            out.flush()

            return parseRawHttpResponse(tls.getInputStream(), maxBytes)
        }
    }

    internal fun parseRawHttpResponse(input: InputStream, maxBytes: Int = DEFAULT_MAX_BYTES): RawHttpResponse {
        val statusLine = NativeHttpIo.readAsciiLine(input)
            ?: throw IOException("Phản hồi từ nguồn truyện rỗng")
        val parts = statusLine.trim().split(Regex("\\s+"), limit = 3)
        if (parts.size < 2 || !parts[0].startsWith("HTTP/")) {
            throw IOException("Phản hồi HTTP không hợp lệ từ nguồn truyện")
        }
        val status = parts[1].toIntOrNull()
            ?: throw IOException("Mã trạng thái HTTP không hợp lệ từ nguồn truyện")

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

        val noBody = status in 100..199 || status == 204 || status == 304
        val overflowMsg = overflowMessage(maxBytes)
        val rawBody: ByteArray = if (noBody) {
            ByteArray(0)
        } else {
            val transferEnc = headers["transfer-encoding"]?.lowercase(Locale.ROOT).orEmpty()
            if (transferEnc.contains("chunked")) {
                NativeHttpIo.decodeChunkedStream(
                    input,
                    maxBytes,
                    overflowMsg,
                    "Phản hồi chunked không hợp lệ từ nguồn truyện"
                )
            } else {
                val contentLenHeader = headers["content-length"]
                if (contentLenHeader != null) {
                    val expectedLen = contentLenHeader.toIntOrNull()
                    if (expectedLen == null || expectedLen < 0) {
                        throw IOException("Header Content-Length không hợp lệ")
                    }
                    if (expectedLen > maxBytes) {
                        throw IOException(overflowMsg)
                    }
                    NativeHttpIo.readExactBytes(input, expectedLen)
                } else {
                    NativeHttpIo.readBoundedToEof(input, maxBytes, overflowMsg)
                }
            }
        }

        return RawHttpResponse(
            status = status,
            contentType = headers["content-type"].orEmpty(),
            contentEncoding = headers["content-encoding"].orEmpty(),
            location = headers["location"].orEmpty(),
            server = headers["server"].orEmpty(),
            cfMitigated = headers["cf-mitigated"].orEmpty(),
            rawBytes = rawBody,
            retryAfter = headers["retry-after"].orEmpty(),
            contentDisposition = headers["content-disposition"].orEmpty()
        )
    }

    internal fun decompressBody(rawBytes: ByteArray, contentEncoding: String, maxBytes: Int): ByteArray {
        val overflowMsg = overflowMessage(maxBytes)
        val enc = contentEncoding.trim().lowercase(Locale.ROOT)
        if (rawBytes.isEmpty() || enc.isEmpty() || enc == "identity") {
            if (rawBytes.size > maxBytes) {
                throw IOException(overflowMsg)
            }
            return rawBytes
        }
        val stream: InputStream = when {
            enc.contains("gzip") -> GZIPInputStream(ByteArrayInputStream(rawBytes))
            enc.contains("deflate") -> {
                // Handle both zlib-wrapped deflate and raw deflate
                try {
                    val first = InflaterInputStream(ByteArrayInputStream(rawBytes))
                    return NativeHttpIo.readBoundedToEof(first, maxBytes, overflowMsg)
                } catch (_: IOException) {
                    InflaterInputStream(ByteArrayInputStream(rawBytes), Inflater(true))
                }
            }
            else -> return rawBytes
        }
        stream.use { return NativeHttpIo.readBoundedToEof(it, maxBytes, overflowMsg) }
    }

    internal fun normalizeCharsetLabel(raw: String?): String? {
        val clean = raw?.trim()?.lowercase(Locale.ROOT)?.replace("_", "-").orEmpty()
        return when (clean) {
            "", "auto" -> null
            "utf-8", "utf8" -> "utf-8"
            "shift-jis", "sjis", "x-sjis", "ms932", "cp932", "windows-31j" -> "shift_jis"
            "euc-jp", "eucjp", "x-euc-jp" -> "euc-jp"
            "gbk", "cp936", "ms936", "windows-936", "gb2312", "gb-2312-80", "x-gbk" -> "gbk"
            "gb18030" -> "gb18030"
            "iso-8859-1", "latin1", "latin-1" -> "iso-8859-1"
            "us-ascii", "ascii" -> "utf-8"
            else -> clean
        }
    }

    private fun resolveJavaCharset(normalized: String): Charset? {
        val candidates = when (normalized) {
            "utf-8" -> listOf("UTF-8")
            "utf-16le" -> listOf("UTF-16LE")
            "utf-16be" -> listOf("UTF-16BE")
            "shift_jis" -> listOf("Windows-31J", "Shift_JIS", "MS932")
            "euc-jp" -> listOf("EUC-JP")
            "gbk" -> listOf("GB18030", "GBK", "GB2312")
            "gb18030" -> listOf("GB18030", "GBK")
            "iso-8859-1" -> listOf("ISO-8859-1")
            else -> listOf(normalized)
        }
        for (name in candidates) {
            try {
                if (Charset.isSupported(name)) return Charset.forName(name)
            } catch (_: Exception) {
                // try next candidate
            }
        }
        return null
    }

    private fun tryDecodeStrictUtf8(bytes: ByteArray): String? {
        return try {
            val decoder = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
            decoder.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: Exception) {
            null
        }
    }

    internal fun decodeBytesWithCharset(
        bytes: ByteArray,
        contentType: String = "",
        charsetHint: String? = null
    ): Pair<String, String> {
        if (bytes.isEmpty()) return "" to "utf-8"

        // 1. Explicit hint from source config
        val hintLabel = normalizeCharsetLabel(charsetHint)
        if (hintLabel != null) {
            resolveJavaCharset(hintLabel)?.let { cs ->
                return String(bytes, cs) to hintLabel
            }
        }

        // 2. Byte Order Mark (BOM)
        if (bytes.size >= 3 &&
            (bytes[0].toInt() and 0xFF) == 0xEF &&
            (bytes[1].toInt() and 0xFF) == 0xBB &&
            (bytes[2].toInt() and 0xFF) == 0xBF
        ) {
            return String(bytes, 3, bytes.size - 3, StandardCharsets.UTF_8) to "utf-8"
        }
        if (bytes.size >= 2 && (bytes[0].toInt() and 0xFF) == 0xFF && (bytes[1].toInt() and 0xFF) == 0xFE) {
            return String(bytes, 2, bytes.size - 2, Charset.forName("UTF-16LE")) to "utf-16le"
        }
        if (bytes.size >= 2 && (bytes[0].toInt() and 0xFF) == 0xFE && (bytes[1].toInt() and 0xFF) == 0xFF) {
            return String(bytes, 2, bytes.size - 2, Charset.forName("UTF-16BE")) to "utf-16be"
        }

        // 3. Content-Type header charset
        val headerMatch = HEADER_CHARSET_RE.find(contentType)?.groupValues?.getOrNull(1)
        val headerLabel = normalizeCharsetLabel(headerMatch)
        if (headerLabel != null) {
            resolveJavaCharset(headerLabel)?.let { cs ->
                return String(bytes, cs) to headerLabel
            }
        }

        // 4. HTML <meta charset> scan within first 8 KB (ASCII safe)
        val headAscii = String(bytes, 0, minOf(bytes.size, 8192), StandardCharsets.ISO_8859_1)
        val metaRaw = META_CHARSET_RE.find(headAscii)?.groupValues?.getOrNull(1)
            ?: META_HTTP_EQUIV_RE.find(headAscii)?.groupValues?.getOrNull(1)
        val metaLabel = normalizeCharsetLabel(metaRaw)
        if (metaLabel != null) {
            resolveJavaCharset(metaLabel)?.let { cs ->
                return String(bytes, cs) to metaLabel
            }
        }

        // 5. Strict UTF-8 validation
        tryDecodeStrictUtf8(bytes)?.let { return it to "utf-8" }

        // 6. Language-attribute hint fallback if strict UTF-8 failed
        val lang = HTML_LANG_RE.find(headAscii)?.groupValues?.getOrNull(1)?.lowercase(Locale.ROOT).orEmpty()
        val fallbackLabel = when {
            lang.startsWith("ja") -> "shift_jis"
            lang.startsWith("zh") -> "gb18030"
            else -> null
        }
        if (fallbackLabel != null) {
            resolveJavaCharset(fallbackLabel)?.let { cs ->
                return String(bytes, cs) to fallbackLabel
            }
        }

        return String(bytes, StandardCharsets.UTF_8) to "utf-8"
    }

    internal fun detectBlockedResponse(
        status: Int,
        contentType: String,
        server: String,
        cfMitigated: String,
        bodySample: String
    ): BlockInfo {
        val lowerBody = bodySample.lowercase(Locale.ROOT)
        val lowerServer = server.lowercase(Locale.ROOT)
        val lowerType = contentType.lowercase(Locale.ROOT)
        val isHtml = lowerType.isEmpty() || lowerType.contains("html") || lowerBody.contains("<html")

        if (cfMitigated.equals("challenge", ignoreCase = true)) {
            return BlockInfo(
                blocked = true,
                kind = "cloudflare",
                message = "Trang này đang bật màn hình kiểm tra Cloudflare. Ứng dụng không tự vượt chống bot — hãy mở liên kết bằng trình duyệt để đọc trực tiếp."
            )
        }
        if (status == 429) {
            return BlockInfo(
                blocked = true,
                kind = "rate_limit",
                message = "Trang nguồn đang giới hạn tốc độ truy cập (HTTP 429). Vui lòng đợi một lúc rồi thử lại."
            )
        }
        if (status == 401) {
            return BlockInfo(
                blocked = true,
                kind = "auth",
                message = "Trang này yêu cầu đăng nhập (HTTP 401). Hãy mở trong trình duyệt nếu bạn có tài khoản."
            )
        }
        if (status == 402) {
            return BlockInfo(
                blocked = true,
                kind = "paywall",
                message = "Nội dung này nằm sau tường trả phí (HTTP 402)."
            )
        }

        val hasCfMarker = CLOUDFLARE_BODY_MARKERS.any { lowerBody.contains(it) } ||
            (lowerServer.contains("cloudflare") && status in setOf(403, 503) && isHtml)
        if (isHtml && (status in setOf(403, 503) || lowerBody.length < 15_000) && hasCfMarker) {
            return BlockInfo(
                blocked = true,
                kind = "cloudflare",
                message = "Trang này đang được Cloudflare bảo vệ bằng thử thách trình duyệt. Ứng dụng không tự vượt chống bot — hãy mở bằng trình duyệt."
            )
        }

        val hasCaptchaMarker = CAPTCHA_BODY_MARKERS.any { lowerBody.contains(it) }
        if (isHtml && hasCaptchaMarker && (status in setOf(403, 429, 503) || lowerBody.length < 16_000)) {
            return BlockInfo(
                blocked = true,
                kind = "captcha",
                message = "Trang này yêu cầu xác minh CAPTCHA/anti-bot. Ứng dụng không giải hoặc vượt CAPTCHA — hãy mở bằng trình duyệt."
            )
        }

        if (status == 403) {
            return BlockInfo(
                blocked = true,
                kind = "forbidden",
                message = "Trang nguồn từ chối truy cập (HTTP 403). Có thể trang chặn tải ngoài hoặc yêu cầu trình duyệt."
            )
        }

        if (isHtml && status in setOf(200, 403) && lowerBody.length < 10_000 && AUTH_BODY_MARKERS.any { lowerBody.contains(it) }) {
            return BlockInfo(
                blocked = true,
                kind = "auth",
                message = "Trang có vẻ yêu cầu đăng nhập để xem nội dung. Hãy mở liên kết bằng trình duyệt."
            )
        }

        return BlockInfo(blocked = false)
    }

    private fun overflowMessage(maxBytes: Int): String {
        val mb = maxBytes / (1024.0 * 1024.0)
        val label = if (mb >= 1.0 && mb % 1.0 == 0.0) {
            "${mb.toInt()} MB"
        } else {
            String.format(Locale.ROOT, "%.1f MB", mb)
        }
        return "Phản hồi từ nguồn truyện vượt quá giới hạn $label"
    }
}
