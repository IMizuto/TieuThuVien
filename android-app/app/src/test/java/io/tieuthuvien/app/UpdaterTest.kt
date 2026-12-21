package io.tieuthuvien.app

import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class UpdaterTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun parseAndValidateAcceptsNewerValidFeed() {
        val hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        val json = """
            {
              "versionCode": 2,
              "versionName": "1.1.0",
              "apkUrl": "https://github.com/IMizuto/TieuThuVien/releases/latest/download/TieuThuVien.apk",
              "sha256": "$hash",
              "notes": "Cải thiện đọc offline\nTối ưu TTS Android"
            }
        """.trimIndent()

        val info = UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1)
        assertEquals(2, info?.versionCode)
        assertEquals("1.1.0", info?.versionName)
        assertEquals("https://github.com/IMizuto/TieuThuVien/releases/latest/download/TieuThuVien.apk", info?.apkUrl)
        assertEquals(hash, info?.sha256)
        assertEquals("Cải thiện đọc offline\nTối ưu TTS Android", info?.notes)
    }

    @Test
    fun parseAndValidateReturnsNullWhenNotNewer() {
        val hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        val json = """
            {"versionCode":1,"versionName":"1.0.0","apkUrl":"https://github.com/IMizuto/TieuThuVien/releases/latest/download/TieuThuVien.apk","sha256":"$hash","notes":""}
        """.trimIndent()
        assertNull(UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1))
        assertNull(UpdateFeedParser.parseAndValidate(json, currentVersionCode = 3))
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseAndValidateRejectsHttpApkUrl() {
        val hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        val json = """
            {"versionCode":2,"versionName":"1.1.0","apkUrl":"http://github.com/a.apk","sha256":"$hash","notes":""}
        """.trimIndent()
        UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseAndValidateRejectsInvalidSha256() {
        val json = """
            {"versionCode":2,"versionName":"1.1.0","apkUrl":"https://github.com/a.apk","sha256":"not-a-valid-hash","notes":""}
        """.trimIndent()
        UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1)
    }

    @Test
    fun parseAndValidateAcceptsBomAndUnicodeEscapes() {
        val json = "\uFEFF" + feed(notes = """\u003c\u003e\u0026\u0027""")
        assertEquals("<>&'", UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1)?.notes)
    }

    @Test
    fun parseAndValidateSkipsNestedMetadata() {
        val json = feed(
            extraFields = """"meta":{"k":"v}","nested":{"list":[{"text":"[}]"}]}},"items":[1,"a,b",{"x":2}],"""
        )
        val info = UpdateFeedParser.parseAndValidate(json, currentVersionCode = 1)
        assertEquals(2, info?.versionCode)
        assertEquals("Ghi chú", info?.notes)
    }

    @Test
    fun parseAndValidateRejectsTrailingComma() {
        assertThrows(IllegalArgumentException::class.java) {
            UpdateFeedParser.parseAndValidate(feed().dropLast(1) + ", }", currentVersionCode = 1)
        }
    }

    @Test
    fun parseAndValidateRejectsInvalidJsonStrings() {
        for (notes in listOf("\u0007", """\u+041""", """\u-041""")) {
            assertThrows(IllegalArgumentException::class.java) {
                UpdateFeedParser.parseAndValidate(feed(notes = notes), currentVersionCode = 1)
            }
        }
    }

    @Test
    fun parseAndValidateRejectsNonPositiveOrNonIntegerVersionCodes() {
        for (versionCode in listOf("0", "-2", "+2", "2.0", "2e1")) {
            assertThrows(IllegalArgumentException::class.java) {
                UpdateFeedParser.parseAndValidate(feed(versionCode = versionCode), currentVersionCode = 1)
            }
        }
    }

    @Test
    fun parseAndValidateNormalizesUppercaseSha256() {
        val info = UpdateFeedParser.parseAndValidate(feed(sha256 = "AB".repeat(32)), currentVersionCode = 1)
        assertEquals("ab".repeat(32), info?.sha256)
    }

    @Test
    fun allowedUpdateUrlAcceptsOnlyApprovedHttpsHostsOnDefaultPort() {
        val allowedHosts = listOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
        )
        for (host in allowedHosts) {
            assertTrue(host, UpdateFeedParser.isAllowedUpdateUrl("https://$host/update.apk"))
            assertTrue(host, UpdateFeedParser.isAllowedUpdateUrl("https://$host:443/update.apk"))
        }
        assertTrue(UpdateFeedParser.isAllowedUpdateUrl(" HTTPS://GITHUB.COM:443/update.apk "))
    }

    @Test
    fun allowedUpdateUrlRejectsUnapprovedUrls() {
        val urls = listOf(
            "https://evil.com/update.apk",
            "https://github.com.evil.com/update.apk",
            "http://github.com/update.apk",
            "https://github.com:8443/update.apk",
            "https://user@github.com/update.apk",
            "https://"
        )
        for (url in urls) {
            assertFalse(url, UpdateFeedParser.isAllowedUpdateUrl(url))
        }
    }

    @Test
    fun hashUtilsComputesExpectedSha256Hex() {
        val f = tempFolder.newFile("sample.bin")
        val content = "hello tieuthuvien".toByteArray(StandardCharsets.UTF_8)
        f.writeBytes(content)

        val expected = MessageDigest.getInstance("SHA-256")
            .digest(content)
            .joinToString("") { "%02x".format(it) }
        assertEquals(expected, HashUtils.sha256Hex(f))
    }

    @Test
    fun describeHttpErrorProvidesClearVietnameseMessages() {
        val msg404 = Updater.describeHttpError(404)
        assertTrue(msg404.contains("GitHub Releases"))
        assertTrue(msg404.contains("404"))

        val msg403 = Updater.describeHttpError(403)
        assertTrue(msg403.contains("403"))

        val msg502 = Updater.describeHttpError(502)
        assertTrue(msg502.contains("502"))
    }

    @Test
    fun stagingApkSuffixUsesApkExtension() {
        assertEquals(".apk", Updater.STAGING_APK_SUFFIX)
    }

    private fun feed(
        notes: String = "Ghi chú",
        extraFields: String = "",
        sha256: String = "ab".repeat(32),
        versionCode: String = "2"
    ): String =
        """{${extraFields}"versionCode":$versionCode,"versionName":"1.1.0","apkUrl":"https://github.com/a.apk","sha256":"$sha256","notes":"$notes"}"""
}
