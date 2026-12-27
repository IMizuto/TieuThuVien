package io.tieuthuvien.app

import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.InetAddress
import java.nio.charset.StandardCharsets
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeBridgesTest {

    @Test
    fun sanitizesExportFileNamesSafely() {
        assertEquals("Sach Hay.epub", FileNameSanitizer.sanitize("../dir\\Sach:Hay*.epub"))
        assertEquals("Truyện Kiếm Hiệp - song ngữ.epub", FileNameSanitizer.sanitize("Truyện Kiếm Hiệp - song ngữ.epub"))
        assertEquals("tieu-thu-vien.bin", FileNameSanitizer.sanitize("..."))
        assertEquals("fallback.json", FileNameSanitizer.sanitize("   ", "fallback.json"))
        val longName = "a".repeat(160) + ".epub"
        val sanitized = FileNameSanitizer.sanitize(longName)
        assertTrue(sanitized.length <= 120)
        assertTrue(sanitized.endsWith(".epub"))
    }

    @Test
    fun validatesWebDavMethods() {
        assertEquals("PROPFIND", WebDavSecurity.validateMethod("propfind"))
        assertEquals("MKCOL", WebDavSecurity.validateMethod(" mkcol "))
        assertEquals("GET", WebDavSecurity.validateMethod("GET"))
        assertEquals("PUT", WebDavSecurity.validateMethod("PUT"))
        assertEquals("HEAD", WebDavSecurity.validateMethod("HEAD"))
        assertEquals("OPTIONS", WebDavSecurity.validateMethod("OPTIONS"))

        listOf("POST", "DELETE", "CONNECT", "").forEach { bad ->
            val failed = runCatching { WebDavSecurity.validateMethod(bad) }.isFailure
            assertTrue("Expected method $bad to be rejected", failed)
        }
    }

    @Test
    fun validatesWebDavUrlSyntaxHttpsOnly() {
        val ok = WebDavSecurity.validateUrlSyntax("https://cloud.example.com:8443/dav/backup.json?v=1")
        assertEquals("cloud.example.com", ok.host)
        assertEquals(8443, ok.port)
        assertEquals("/dav/backup.json?v=1", ok.rawPathAndQuery)

        val defaultPort = WebDavSecurity.validateUrlSyntax("https://dav.nextcloud.org")
        assertEquals(443, defaultPort.port)
        assertEquals("/", defaultPort.rawPathAndQuery)

        listOf(
            "http://cloud.example.com/dav",
            "file:///etc/passwd",
            "https://user:pass@cloud.example.com/dav",
            "https://localhost/dav",
            "https://sub.localhost/dav",
            "https://cloud.example.com:99999/dav",
            ""
        ).forEach { bad ->
            val failed = runCatching { WebDavSecurity.validateUrlSyntax(bad) }.isFailure
            assertTrue("Expected URL $bad to be rejected", failed)
        }
    }

    @Test
    fun blocksForbiddenSsrfAddresses() {
        assertTrue(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("127.0.0.1")))
        assertTrue(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("::1")))
        assertTrue(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("0.0.0.0")))
        assertTrue(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("169.254.169.254")))
        assertTrue(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("fe80::1")))
        assertFalse(WebDavSecurity.isForbiddenAddress(InetAddress.getByName("93.184.216.34")))
    }

    @Test
    fun parsesContentLengthAndEtagResponse() {
        val body = "{\"ok\":true}"
        val raw = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: application/json\r\n" +
            "ETag: \"abc-123\"\r\n" +
            "Content-Length: ${body.length}\r\n\r\n$body"
        val resp = NativeWebDavClient.parseHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            headOnly = false
        )
        assertEquals(200, resp.status)
        assertEquals("\"abc-123\"", resp.etag)
        assertEquals(body, resp.body)
    }

    @Test
    fun parsesChunkedResponse() {
        val raw = "HTTP/1.1 200 OK\r\n" +
            "Transfer-Encoding: chunked\r\n\r\n" +
            "5\r\nhello\r\n" +
            "6\r\n world\r\n" +
            "0\r\n\r\n"
        val resp = NativeWebDavClient.parseHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.UTF_8)),
            headOnly = false
        )
        assertEquals(200, resp.status)
        assertEquals("hello world", resp.body)
    }

    @Test
    fun parsesHeadResponseWithoutReadingBody() {
        val raw = "HTTP/1.1 200 OK\r\nContent-Length: 99999\r\nETag: \"h1\"\r\n\r\n"
        val resp = NativeWebDavClient.parseHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            headOnly = true
        )
        assertEquals(200, resp.status)
        assertEquals("\"h1\"", resp.etag)
        assertEquals("", resp.body)
    }

    @Test(expected = IOException::class)
    fun rejectsOversizedResponse() {
        val raw = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n" + "x".repeat(100)
        NativeWebDavClient.parseHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            headOnly = false,
            maxBytes = 16
        )
    }

    @Test(expected = IOException::class)
    fun rejectsChunkedIntOverflowAttempt() {
        val raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" +
            "5\r\nhello\r\n" +
            "7fffffff\r\nboom"
        NativeWebDavClient.parseHttpResponse(
            ByteArrayInputStream(raw.toByteArray(StandardCharsets.ISO_8859_1)),
            headOnly = false,
            maxBytes = 64
        )
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsCrlfInjectionInIfMatchHeader() {
        NativeHttpIo.sanitizeHeaderValue("\"etag\"\r\nX-Injected: 1", 512, "WebDAV")
    }

    @Test
    fun clampsTtsPlaybackRate() {
        assertEquals(0.5f, NativeTtsManager.clampRate(0.1f), 0.001f)
        assertEquals(1.25f, NativeTtsManager.clampRate(1.25f), 0.001f)
        assertEquals(2.5f, NativeTtsManager.clampRate(4.0f), 0.001f)
        assertEquals(1.0f, NativeTtsManager.clampRate(Float.NaN), 0.001f)
    }

    @Test
    fun clampsTtsPitchAndFormatsQualityLabel() {
        assertEquals(0.6f, NativeTtsManager.clampPitch(0.1f), 0.001f)
        assertEquals(0.94f, NativeTtsManager.clampPitch(0.94f), 0.001f)
        assertEquals(1.6f, NativeTtsManager.clampPitch(3.0f), 0.001f)
        assertEquals(1.0f, NativeTtsManager.clampPitch(Float.NaN), 0.001f)
        assertEquals("Cao", NativeTtsManager.qualityLabel(400))
        assertEquals("Chuẩn", NativeTtsManager.qualityLabel(300))
        assertEquals("Cao · Offline", NativeTtsManager.voiceTagLabel(400, false))
        assertEquals("Cao · Mạng", NativeTtsManager.voiceTagLabel(400, true))
        assertEquals("Chuẩn · Offline", NativeTtsManager.voiceTagLabel(300, false))
        assertFalse(NativeTtsManager.shouldFallbackToUs("vi-VN"))
        assertFalse(NativeTtsManager.shouldFallbackToUs("vi"))
        assertTrue(NativeTtsManager.shouldFallbackToUs("en-US"))
        assertTrue(NativeTtsManager.shouldFallbackToUs("ja-JP"))
    }

    @Test
    fun normalizesAndClassifiesTtsVoiceLanguages() {
        assertEquals("vi", NativeTtsManager.normalizeLangCode("vi-VN"))
        assertEquals("vi", NativeTtsManager.normalizeLangCode("vie"))
        assertEquals("en", NativeTtsManager.normalizeLangCode("eng"))
        assertEquals("zh", NativeTtsManager.normalizeLangCode("zho"))
        assertEquals("ja", NativeTtsManager.normalizeLangCode("jpn"))
        assertEquals("ko", NativeTtsManager.normalizeLangCode("kor"))
        assertEquals("other", NativeTtsManager.normalizeLangCode(""))
        assertEquals("vi", NativeTtsManager.classifyVoiceLang("und", "vi-VN-x-gft-local"))
        assertEquals("vi", NativeTtsManager.classifyVoiceLang("", "Vbee-NgocHuyen"))
        assertEquals("en", NativeTtsManager.classifyVoiceLang("en", "en-us-x-sfg-local"))
        assertFalse(NativeTtsManager.shouldFallbackToUs("vie"))
    }

    @Test
    fun prioritizesIpv4AndCapsWebDavAttempts() {
        val v6a = InetAddress.getByName("2606:2800:220:1:248:1893:25c8:1946")
        val v6b = InetAddress.getByName("2001:4860:4860::8888")
        val v4a = InetAddress.getByName("93.184.216.34")
        val v4b = InetAddress.getByName("1.1.1.1")
        val ordered = NativeWebDavClient.prioritizeAddresses(listOf(v6a, v4a, v6b, v4b), 3)
        assertEquals(3, ordered.size)
        assertEquals("93.184.216.34", ordered[0].hostAddress)
        assertEquals("1.1.1.1", ordered[1].hostAddress)
        assertEquals(v6a.hostAddress, ordered[2].hostAddress)
    }
}
