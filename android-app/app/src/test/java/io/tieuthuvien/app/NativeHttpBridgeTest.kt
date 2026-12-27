package io.tieuthuvien.app

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.nio.charset.Charset
import java.nio.charset.StandardCharsets
import java.util.zip.DeflaterOutputStream
import java.util.zip.GZIPOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeHttpBridgeTest {

    @Test
    fun validatesSourceUrlHttpsOnlyAndBlocksInternalHosts() {
        val ok = NativeHttpBridge.validateSourceUrlSyntax("https://ncode.syosetu.com/n1234ab/1/?p=1")
        assertEquals("https", ok.scheme)
        assertEquals("ncode.syosetu.com", ok.host)
        assertEquals(443, ok.port)
        assertEquals("/n1234ab/1/?p=1", ok.rawPathAndQuery)

        listOf(
            "http://example.com/ch1",
            "file:///etc/passwd",
            "ftp://example.com/book",
            "https://user:pass@example.com/ch1",
            "https://localhost/api",
            "https://sub.localhost/api",
            "https://printer.local/status",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://example.com:99999/ch1",
            ""
        ).forEach { bad ->
            val failed = runCatching { NativeHttpBridge.validateSourceUrlSyntax(bad) }.isFailure
            assertTrue("Expected URL $bad to be rejected", failed)
        }
    }

    @Test
    fun blocksAllNonPublicSsrfAddresses() {
        val blocked = listOf(
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.254",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.0.1",
            "192.168.255.254",
            "192.0.2.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.5",
            "::ffff:10.0.0.2"
        )
        blocked.forEach { ip ->
            assertTrue("Expected $ip to be blocked", NativeHttpBridge.isForbiddenSourceAddress(InetAddress.getByName(ip)))
        }

        val allowed = listOf(
            "93.184.216.34",
            "1.1.1.1",
            "172.32.0.1",
            "100.128.0.1",
            "2606:2800:220:1:248:1893:25c8:1946"
        )
        allowed.forEach { ip ->
            assertFalse("Expected $ip to be allowed", NativeHttpBridge.isForbiddenSourceAddress(InetAddress.getByName(ip)))
        }
    }

    @Test
    fun decodesFiveCharsetsAccurately() {
        // 1. UTF-8
        val utf8Text = "Xin chào Tiểu Thư Viện — 日本語 — 中文"
        val (d1, c1) = NativeHttpBridge.decodeBytesWithCharset(
            utf8Text.toByteArray(StandardCharsets.UTF_8),
            contentType = "text/html; charset=utf-8"
        )
        assertEquals("utf-8", c1)
        assertEquals(utf8Text, d1)

        // 2. Shift_JIS via meta charset
        val jaText = "吾輩は猫である"
        val sjisHtml = "<html><head><meta charset=\"Shift_JIS\"></head><body>$jaText</body></html>"
        val (d2, c2) = NativeHttpBridge.decodeBytesWithCharset(
            sjisHtml.toByteArray(Charset.forName("Windows-31J")),
            contentType = "text/html"
        )
        assertEquals("shift_jis", c2)
        assertTrue(d2.contains(jaText))

        // 3. EUC-JP via Content-Type
        val (d3, c3) = NativeHttpBridge.decodeBytesWithCharset(
            jaText.toByteArray(Charset.forName("EUC-JP")),
            contentType = "text/html; charset=EUC-JP"
        )
        assertEquals("euc-jp", c3)
        assertEquals(jaText, d3)

        // 4. GBK via explicit hint
        val zhText = "凡人修仙传，第一章"
        val (d4, c4) = NativeHttpBridge.decodeBytesWithCharset(
            zhText.toByteArray(Charset.forName("GBK")),
            contentType = "text/html",
            charsetHint = "gbk"
        )
        assertEquals("gbk", c4)
        assertEquals(zhText, d4)

        // 5. GB18030 via meta http-equiv
        val gb18030Html = "<html><head><meta http-equiv=\"Content-Type\" content=\"text/html; charset=gb18030\"></head><body>$zhText</body></html>"
        val (d5, c5) = NativeHttpBridge.decodeBytesWithCharset(
            gb18030Html.toByteArray(Charset.forName("GB18030")),
            contentType = "text/html"
        )
        assertEquals("gb18030", c5)
        assertTrue(d5.contains(zhText))

        // 6. UTF-8 BOM
        val bomBytes = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + utf8Text.toByteArray(StandardCharsets.UTF_8)
        val (d6, c6) = NativeHttpBridge.decodeBytesWithCharset(bomBytes)
        assertEquals("utf-8", c6)
        assertEquals(utf8Text, d6)
    }

    @Test
    fun decompressesGzipAndDeflateAndBlocksBombs() {
        val sample = "Chào bạn! ".repeat(500)
        val sampleBytes = sample.toByteArray(StandardCharsets.UTF_8)

        val gzOut = ByteArrayOutputStream()
        GZIPOutputStream(gzOut).use { it.write(sampleBytes) }
        val gzDecoded = NativeHttpBridge.decompressBody(gzOut.toByteArray(), "gzip", 65_536)
        assertEquals(sample, String(gzDecoded, StandardCharsets.UTF_8))

        val dfOut = ByteArrayOutputStream()
        DeflaterOutputStream(dfOut).use { it.write(sampleBytes) }
        val dfDecoded = NativeHttpBridge.decompressBody(dfOut.toByteArray(), "deflate", 65_536)
        assertEquals(sample, String(dfDecoded, StandardCharsets.UTF_8))

        val bombRejected = runCatching {
            NativeHttpBridge.decompressBody(gzOut.toByteArray(), "gzip", 1024)
        }.isFailure
        assertTrue("Expected oversized gzip body to be rejected", bombRejected)
    }

    @Test
    fun parsesChunkedAndContentLengthResponses() {
        val body = "hello world"
        val rawChunked = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n" +
            "Transfer-Encoding: chunked\r\n\r\n" +
            "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
        val parsed = NativeHttpBridge.parseRawHttpResponse(
            ByteArrayInputStream(rawChunked.toByteArray(StandardCharsets.ISO_8859_1))
        )
        assertEquals(200, parsed.status)
        assertEquals(body, String(parsed.rawBytes, StandardCharsets.UTF_8))
    }

    @Test(expected = IOException::class)
    fun rejectsOversizedContentLength() {
        val raw = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n" + "x".repeat(100)
        NativeHttpBridge.parseRawHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            maxBytes = 16
        )
    }

    @Test(expected = IOException::class)
    fun rejectsChunkedIntOverflowAttempt() {
        val raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" +
            "5\r\nhello\r\n" +
            "7fffffff\r\nboom"
        NativeHttpBridge.parseRawHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            maxBytes = 64
        )
    }

    @Test
    fun detectsCloudflareCaptchaAuthPaywallAndRateLimitPassively() {
        val cf = NativeHttpBridge.detectBlockedResponse(
            status = 403,
            contentType = "text/html",
            server = "cloudflare",
            cfMitigated = "challenge",
            bodySample = "<html><title>Just a moment...</title></html>"
        )
        assertTrue(cf.blocked)
        assertEquals("cloudflare", cf.kind)

        val captcha = NativeHttpBridge.detectBlockedResponse(
            status = 200,
            contentType = "text/html",
            server = "nginx",
            cfMitigated = "",
            bodySample = "<html><body><div class=\"cf-turnstile\"></div>Verify you are human</body></html>"
        )
        assertTrue(captcha.blocked)
        assertEquals("captcha", captcha.kind)

        val auth = NativeHttpBridge.detectBlockedResponse(
            status = 401,
            contentType = "text/html",
            server = "nginx",
            cfMitigated = "",
            bodySample = "Unauthorized"
        )
        assertTrue(auth.blocked)
        assertEquals("auth", auth.kind)

        val paywall = NativeHttpBridge.detectBlockedResponse(
            status = 402,
            contentType = "text/html",
            server = "nginx",
            cfMitigated = "",
            bodySample = "Payment required"
        )
        assertTrue(paywall.blocked)
        assertEquals("paywall", paywall.kind)

        val rate = NativeHttpBridge.detectBlockedResponse(
            status = 429,
            contentType = "text/html",
            server = "nginx",
            cfMitigated = "",
            bodySample = "Too many requests"
        )
        assertTrue(rate.blocked)
        assertEquals("rate_limit", rate.kind)

        val normal = NativeHttpBridge.detectBlockedResponse(
            status = 200,
            contentType = "text/html; charset=utf-8",
            server = "nginx",
            cfMitigated = "",
            bodySample = "<html><body><h1>Chapter 1</h1><p>Once upon a time...</p></body></html>"
        )
        assertFalse(normal.blocked)
    }

    @Test
    fun sniffsValidRasterImageMagicBytesAndRejectsSvgOrHtml() {
        val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00, 0x10)
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00)
        val gif87 = "GIF87a\u0001\u0000\u0001\u0000".toByteArray(StandardCharsets.ISO_8859_1)
        val gif89 = "GIF89a\u0001\u0000\u0001\u0000".toByteArray(StandardCharsets.ISO_8859_1)
        val webp = "RIFF1234WEBPVP8 ".toByteArray(StandardCharsets.ISO_8859_1)

        assertEquals("image/jpeg", NativeHttpBridge.sniffRasterImageMime(jpeg))
        assertEquals("image/png", NativeHttpBridge.sniffRasterImageMime(png))
        assertEquals("image/gif", NativeHttpBridge.sniffRasterImageMime(gif87))
        assertEquals("image/gif", NativeHttpBridge.sniffRasterImageMime(gif89))
        assertEquals("image/webp", NativeHttpBridge.sniffRasterImageMime(webp))

        val svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".toByteArray(StandardCharsets.UTF_8)
        val html = "<!DOCTYPE html><html><body>fake</body></html>".toByteArray(StandardCharsets.UTF_8)
        val truncatedWebp = "RIFF1234WEB".toByteArray(StandardCharsets.ISO_8859_1)
        val gzipHeader = byteArrayOf(0x1F, 0x8B.toByte(), 0x08, 0x00, 0x00)
        assertEquals("", NativeHttpBridge.sniffRasterImageMime(svg))
        assertEquals("", NativeHttpBridge.sniffRasterImageMime(html))
        assertEquals("", NativeHttpBridge.sniffRasterImageMime(truncatedWebp))
        assertEquals("", NativeHttpBridge.sniffRasterImageMime(gzipHeader))
        assertEquals("", NativeHttpBridge.sniffRasterImageMime(ByteArray(0)))
        assertEquals("", NativeHttpBridge.sniffRasterImageMime("plain text".toByteArray(StandardCharsets.UTF_8)))
    }

    @Test
    fun encodesBase64Accurately() {
        assertEquals("", NativeHttpIo.encodeBase64(ByteArray(0)))
        assertEquals("Zg==", NativeHttpIo.encodeBase64("f".toByteArray(StandardCharsets.US_ASCII)))
        assertEquals("Zm8=", NativeHttpIo.encodeBase64("fo".toByteArray(StandardCharsets.US_ASCII)))
        assertEquals("Zm9v", NativeHttpIo.encodeBase64("foo".toByteArray(StandardCharsets.US_ASCII)))
        assertEquals("Zm9vYmFy", NativeHttpIo.encodeBase64("foobar".toByteArray(StandardCharsets.US_ASCII)))

        val allBytes = ByteArray(256) { it.toByte() }
        val encoded = NativeHttpIo.encodeBase64(allBytes)
        val decoded = java.util.Base64.getDecoder().decode(encoded)
        assertTrue(allBytes.contentEquals(decoded))
    }

    @Test
    fun fetchImageRejectsNonHttpsAndInternalHostsAndOversizePayload() {
        listOf(
            "http://example.com/cover.jpg",
            "https://localhost/cover.png",
            "https://127.0.0.1/cover.png",
            "https://169.254.169.254/latest/meta-data/",
            "https://192.168.1.10/cover.webp",
            "https://user:pass@example.com/cover.jpg"
        ).forEach { bad ->
            val failed = runCatching {
                NativeHttpBridge.fetchImage(NativeHttpBridge.ImageRequest(url = bad))
            }.isFailure
            assertTrue("Expected fetchImage to reject $bad", failed)
        }

        // Verify 2 MB decompressed image cap rejects gzip bombs
        val bigRaw = ByteArray(NativeHttpBridge.HARD_IMAGE_MAX_BYTES + 1024) { 0x41 }
        val gzOut = ByteArrayOutputStream()
        GZIPOutputStream(gzOut).use { it.write(bigRaw) }
        val bombRejected = runCatching {
            NativeHttpBridge.decompressBody(gzOut.toByteArray(), "gzip", NativeHttpBridge.HARD_IMAGE_MAX_BYTES)
        }.isFailure
        assertTrue("Expected oversized gzip image (>2 MB) to be rejected", bombRejected)
    }

    @Test
    fun sanitizesLlmHeadersWithWhitelistAndRejectsCrlf() {
        val cleaned = NativeHttpBridge.sanitizeLlmHeaders(
            mapOf(
                "authorization" to "Bearer secret-token",
                "X-Title" to "Tieu Thu Vien",
                "x-goog-api-key" to "goog-key",
                "Cookie" to "sid=abc",
                "Host" to "evil.example",
                "X-Evil" to "1"
            )
        )
        assertEquals(
            mapOf(
                "Authorization" to "Bearer secret-token",
                "X-Title" to "Tieu Thu Vien",
                "x-goog-api-key" to "goog-key"
            ),
            cleaned
        )

        assertTrue(
            runCatching {
                NativeHttpBridge.sanitizeLlmHeaders(mapOf("Authorization" to "Bearer ok\r\nX-Inject: 1"))
            }.exceptionOrNull() is IllegalArgumentException
        )
        assertTrue(
            runCatching {
                NativeHttpBridge.sanitizeLlmHeaders(mapOf("Authorization\nEvil" to "Bearer x"))
            }.exceptionOrNull() is IllegalArgumentException
        )
        assertTrue(
            runCatching {
                NativeHttpBridge.sanitizeLlmHeaders(mapOf("Authorization" to "a".repeat(4097)))
            }.exceptionOrNull() is IllegalArgumentException
        )
    }

    @Test
    fun postLlmRejectsNonHttpsEmptyAndOversizedBody() {
        listOf(
            NativeHttpBridge.LlmRequest(url = "http://api.deploy.com/api/v1/chat/completions", body = "{}"),
            NativeHttpBridge.LlmRequest(url = "https://localhost/api/v1/chat/completions", body = "{}"),
            NativeHttpBridge.LlmRequest(url = "https://api-cdn.deploy.com/api/v1/chat/completions", body = ""),
            NativeHttpBridge.LlmRequest(
                url = "https://api-cdn.deploy.com/api/v1/chat/completions",
                body = "x".repeat(NativeHttpBridge.MAX_LLM_REQ_BYTES + 1)
            )
        ).forEach { bad ->
            val err = runCatching { NativeHttpBridge.postLlm(bad) }.exceptionOrNull()
            assertTrue("Expected IllegalArgumentException for ${bad.url}", err is IllegalArgumentException)
        }

        // Default and explicit binary responseMode
        val reqDefault = NativeHttpBridge.LlmRequest(url = "https://api.openai.com/v1/chat/completions", body = "{}")
        assertEquals("text", reqDefault.responseMode)
        val reqBinary = NativeHttpBridge.LlmRequest(
            url = "https://api.openai.com/v1/audio/speech",
            body = """{"input":"hi"}""",
            responseMode = "base64"
        )
        assertEquals("base64", reqBinary.responseMode)
    }

    @Test
    fun normalizesGoogleTtsLangAndValidatesInput() {
        assertEquals("vi", NativeHttpBridge.normalizeGoogleTtsLang(null))
        assertEquals("vi", NativeHttpBridge.normalizeGoogleTtsLang("vi-VN"))
        assertEquals("zh-CN", NativeHttpBridge.normalizeGoogleTtsLang("zh"))
        assertEquals("zh-CN", NativeHttpBridge.normalizeGoogleTtsLang("zh-TW"))
        assertEquals("en", NativeHttpBridge.normalizeGoogleTtsLang("en-US"))
        assertEquals("ja", NativeHttpBridge.normalizeGoogleTtsLang("ja-JP"))
        assertEquals("ko", NativeHttpBridge.normalizeGoogleTtsLang("ko-KR"))
        assertEquals("vi", NativeHttpBridge.normalizeGoogleTtsLang("unknown"))

        assertTrue(runCatching { NativeHttpBridge.fetchGoogleTts("", "vi") }.exceptionOrNull() is IllegalArgumentException)
        assertTrue(runCatching { NativeHttpBridge.fetchGoogleTts("   ", "vi") }.exceptionOrNull() is IllegalArgumentException)
        assertTrue(
            runCatching {
                NativeHttpBridge.fetchGoogleTts("a".repeat(NativeHttpBridge.MAX_GOOGLE_TTS_CHARS + 1), "vi")
            }.exceptionOrNull() is IllegalArgumentException
        )
    }
}
