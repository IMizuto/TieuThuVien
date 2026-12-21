package io.tieuthuvien.app

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject

data class UpdateInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val sha256: String,
    val notes: String
)

object HashUtils {
    fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
    }
}

/**
 * Pure-Kotlin JSON feed parser (avoids org.json stub issues in JVM unit tests).
 */
object UpdateFeedParser {
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")
    private val VERSION_CODE_REGEX = Regex("^-?\\d+$")
    private val UNICODE_ESCAPE_REGEX = Regex("[0-9a-fA-F]{4}")
    private val UPDATE_HOSTS = setOf(
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com"
    )

    fun isAllowedUpdateUrl(rawUrl: String): Boolean {
        val uri = try {
            URI(rawUrl.trim())
        } catch (_: URISyntaxException) {
            return false
        }
        return uri.rawUserInfo == null &&
            uri.scheme?.lowercase(Locale.ROOT) == "https" &&
            (uri.port == -1 || uri.port == 443) &&
            uri.host?.lowercase(Locale.ROOT) in UPDATE_HOSTS
    }

    fun parseAndValidate(body: String, currentVersionCode: Int): UpdateInfo? {
        val map = parseFlatJsonObject(body)
        val versionCode = map["versionCode"]?.takeIf(VERSION_CODE_REGEX::matches)?.toIntOrNull()
            ?: throw IllegalArgumentException("Thiếu hoặc sai định dạng versionCode.")
        val versionName = map["versionName"]?.trim().orEmpty()
        val apkUrl = map["apkUrl"]?.trim().orEmpty()
        val sha256 = map["sha256"]?.trim().orEmpty()
        val notes = map["notes"]?.trim().orEmpty()

        require(versionCode > 0 && versionName.isNotBlank()) {
            "Thông tin phiên bản không hợp lệ."
        }
        require(isAllowedUpdateUrl(apkUrl)) {
            "Liên kết tải bản cập nhật phải dùng HTTPS từ máy chủ GitHub được phép."
        }
        require(SHA256_REGEX.matches(sha256)) {
            "Thiếu mã kiểm tra SHA-256 hợp lệ."
        }
        if (versionCode <= currentVersionCode) return null
        return UpdateInfo(
            versionCode = versionCode,
            versionName = versionName,
            apkUrl = apkUrl,
            sha256 = sha256.lowercase(Locale.ROOT),
            notes = notes
        )
    }

    internal fun parseFlatJsonObject(raw: String): Map<String, String> {
        val src = raw.removePrefix("\uFEFF").trim()
        require(src.startsWith("{") && src.endsWith("}")) { "JSON không hợp lệ." }
        var idx = 1
        val len = src.length - 1
        val result = linkedMapOf<String, String>()

        fun skipWs() {
            while (idx < len && src[idx].isWhitespace()) idx++
        }

        fun readJsonString(): String {
            require(idx < len && src[idx] == '"') { "Kỳ vọng chuỗi JSON." }
            idx++
            val sb = StringBuilder()
            while (idx < len) {
                val c = src[idx++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        require(idx < len) { "Escape JSON không hoàn chỉnh." }
                        val esc = src[idx++]
                        when (esc) {
                            '"', '\\', '/' -> sb.append(esc)
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                require(idx + 4 <= len) { "Mã Unicode JSON không hợp lệ." }
                                val hex = src.substring(idx, idx + 4)
                                require(UNICODE_ESCAPE_REGEX.matches(hex)) { "Mã Unicode JSON không hợp lệ." }
                                sb.append(hex.toInt(16).toChar())
                                idx += 4
                            }
                            else -> throw IllegalArgumentException("Ký tự escape không hợp lệ: \\$esc")
                        }
                    }
                    else -> {
                        require(c.code >= 0x20) { "Chuỗi JSON chứa ký tự điều khiển chưa được escape." }
                        sb.append(c)
                    }
                }
            }
            throw IllegalArgumentException("Chuỗi JSON chưa đóng.")
        }

        fun readPrimitive(): String {
            val start = idx
            while (idx < len && src[idx] != ',' && !src[idx].isWhitespace()) {
                idx++
            }
            val token = src.substring(start, idx).trim()
            require(token.isNotEmpty()) { "Giá trị JSON rỗng." }
            return token
        }

        fun skipNestedValue() {
            val closing = ArrayDeque<Char>()
            var trailingComma = false
            do {
                skipWs()
                require(idx < len) { "Object hoặc array JSON chưa đóng." }
                val c = src[idx++]
                when (c) {
                    '{' -> closing.addLast('}')
                    '[' -> closing.addLast(']')
                    '}', ']' -> {
                        require(!trailingComma && closing.removeLastOrNull() == c) {
                            "Object hoặc array JSON không hợp lệ."
                        }
                    }
                    '"' -> {
                        idx--
                        readJsonString()
                    }
                }
                trailingComma = c == ','
            } while (closing.isNotEmpty())
        }

        skipWs()
        while (idx < len) {
            val key = readJsonString()
            skipWs()
            require(idx < len && src[idx] == ':') { "Thiếu dấu ':' sau khóa JSON." }
            idx++
            skipWs()
            require(idx < len) { "Giá trị JSON rỗng." }
            result[key] = when (src[idx]) {
                '"' -> readJsonString()
                '{', '[' -> {
                    skipNestedValue()
                    ""
                }
                else -> readPrimitive().let { if (it == "null") "" else it }
            }
            skipWs()
            if (idx < len) {
                require(src[idx] == ',') { "Thiếu dấu ',' giữa các trường JSON." }
                idx++
                skipWs()
                require(idx < len) { "JSON không được có dấu ',' ở cuối object." }
            }
        }
        return result
    }
}

class Updater(private val context: Context) {
    private val updateDir = File(context.cacheDir, "updates")
    private val pendingUpdateFile = File(updateDir, "pending_update.json")

    fun isConfigured(): Boolean {
        val url = BuildConfig.UPDATE_FEED_URL.trim()
        return UpdateFeedParser.isAllowedUpdateUrl(url) && !url.contains("/OWNER/")
    }

    fun readyApk(info: UpdateInfo): File? {
        val file = File(updateDir, "update-${info.versionCode}.apk")
        if (!file.isFile || file.length() == 0L) return null
        return try {
            if (!HashUtils.sha256Hex(file).equals(info.sha256, ignoreCase = true)) return null
            verifyApkPackageAndSignature(file, info.versionCode)
            file
        } catch (_: SecurityException) {
            null
        } catch (_: IOException) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyApkPackageAndSignature(apkFile: File, expectedVersionCode: Int) {
        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        val error = "Gói cập nhật không khớp định danh hoặc chữ ký bảo mật của ứng dụng."

        fun signerHashes(info: PackageInfo): Set<String> {
            val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.signingInfo?.apkContentsSigners
            } else {
                info.signatures
            }
            val digest = MessageDigest.getInstance("SHA-256")
            return signatures.orEmpty().mapTo(mutableSetOf()) { signature ->
                digest.digest(signature.toByteArray()).joinToString("") { "%02x".format(Locale.ROOT, it) }
            }
        }

        val matches = try {
            val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, flags)
            if (archiveInfo == null || archiveInfo.packageName != context.packageName) {
                false
            } else {
                val version = PackageInfoCompat.getLongVersionCode(archiveInfo)
                if (version <= BuildConfig.VERSION_CODE.toLong() || version != expectedVersionCode.toLong()) {
                    false
                } else {
                    val installed = signerHashes(pm.getPackageInfo(context.packageName, flags))
                    installed.isNotEmpty() && installed == signerHashes(archiveInfo)
                }
            }
        } catch (cause: Exception) {
            apkFile.delete()
            throw SecurityException(error, cause)
        }
        if (!matches) {
            apkFile.delete()
            throw SecurityException(error)
        }
    }

    fun clearCache() {
        updateDir.listFiles()?.forEach(File::delete)
    }

    fun savePendingUpdate(info: UpdateInfo) {
        val json = JSONObject().apply {
            put("versionCode", info.versionCode)
            put("versionName", info.versionName)
            put("apkUrl", info.apkUrl)
            put("sha256", info.sha256)
            put("notes", info.notes)
        }.toString()
        updateDir.mkdirs()
        val temp = File.createTempFile("pending_update-", ".tmp", updateDir)
        try {
            temp.writeText(json, Charsets.UTF_8)
            Files.move(
                temp.toPath(),
                pendingUpdateFile.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING
            )
        } finally {
            temp.delete()
        }
    }

    fun loadPendingUpdate(): UpdateInfo? {
        if (!pendingUpdateFile.isFile) return null
        val info = try {
            UpdateFeedParser.parseAndValidate(
                pendingUpdateFile.readText(Charsets.UTF_8),
                BuildConfig.VERSION_CODE
            )
        } catch (_: IOException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        }
        if (info == null) clearPendingUpdate()
        return info
    }

    fun clearPendingUpdate() {
        pendingUpdateFile.delete()
    }

    suspend fun checkForUpdate(): UpdateInfo? {
        require(isConfigured()) {
            "Chưa cấu hình địa chỉ cập nhật hợp lệ trong gradle.properties."
        }
        val body = openHttps(BuildConfig.UPDATE_FEED_URL) { conn ->
            val out = ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(DEFAULT_BUFFER_SIZE)
                var total = 0L
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    require(total <= MAX_FEED_BYTES) { "Tệp thông tin phiên bản quá lớn." }
                    out.write(buf, 0, n)
                }
            }
            out.toString(Charsets.UTF_8.name())
        }
        return UpdateFeedParser.parseAndValidate(body, BuildConfig.VERSION_CODE)
    }

    suspend fun downloadAndVerify(info: UpdateInfo, onProgress: (Float?) -> Unit): File {
        readyApk(info)?.let {
            savePendingUpdate(info)
            onProgress(1f)
            return it
        }
        val target = File(updateDir, "update-${info.versionCode}.apk")
        var temp: File? = null
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            val downloaded = openHttps(info.apkUrl) { conn ->
                val totalLength = conn.contentLengthLong.takeIf { it > 0L }
                require(totalLength == null || totalLength <= MAX_APK_BYTES) {
                    "Tệp cài đặt vượt quá giới hạn 150 MB."
                }
                var copied = 0L
                conn.inputStream.use { input ->
                    updateDir.mkdirs()
                    // Keep .apk extension so PackageManager.getPackageArchiveInfo works on modern Android
                    val stagingFile = File.createTempFile(
                        "download-${info.versionCode}-",
                        STAGING_APK_SUFFIX,
                        updateDir
                    )
                    temp = stagingFile
                    stagingFile.outputStream().buffered().use { output ->
                        val buf = ByteArray(DEFAULT_BUFFER_SIZE * 2)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val n = input.read(buf)
                            if (n < 0) break
                            copied += n
                            require(copied <= MAX_APK_BYTES) { "Tệp cài đặt vượt quá giới hạn 150 MB." }
                            digest.update(buf, 0, n)
                            output.write(buf, 0, n)
                            onProgress(totalLength?.let { (copied.toFloat() / it).coerceIn(0f, 1f) })
                        }
                    }
                    stagingFile
                }
            }
            val actualHash = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
            require(actualHash.equals(info.sha256, ignoreCase = true)) {
                "Tệp cập nhật bị hỏng hoặc không khớp mã SHA-256."
            }
            verifyApkPackageAndSignature(downloaded, info.versionCode)
            currentCoroutineContext().ensureActive()
            updateDir.mkdirs()
            try {
                Files.move(
                    downloaded.toPath(),
                    target.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING
                )
            } catch (_: AtomicMoveNotSupportedException) {
                if (target.exists()) target.delete()
                check(downloaded.renameTo(target)) { "Không lưu được tệp cài đặt." }
            }
            savePendingUpdate(info)
            updateDir.listFiles()?.forEach { file ->
                if (file != target && file.name.startsWith("update-") && file.name.endsWith(".apk")) {
                    file.delete()
                }
            }
            onProgress(1f)
            return target
        } finally {
            temp?.delete()
        }
    }

    fun installApk(apkFile: File, expectedVersionCode: Int = 0): Boolean {
        if (expectedVersionCode > 0) verifyApkPackageAndSignature(apkFile, expectedVersionCode)
        val canInstall = context.packageManager.canRequestPackageInstalls()
        val intent = if (canInstall) {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } else {
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        val errMsg = if (canInstall) {
            "Không mở được trình cài đặt APK trên thiết bị."
        } else {
            "Không mở được cài đặt quyền cài ứng dụng từ nguồn này."
        }
        try {
            context.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            throw IllegalStateException(errMsg, e)
        } catch (e: SecurityException) {
            throw IllegalStateException(errMsg, e)
        }
        return canInstall
    }

    private suspend fun <T> openHttps(startUrl: String, block: suspend (HttpURLConnection) -> T): T {
        var current = startUrl.trim()
        repeat(MAX_REDIRECTS + 1) { hop ->
            currentCoroutineContext().ensureActive()
            require(UpdateFeedParser.isAllowedUpdateUrl(current)) {
                "Liên kết cập nhật phải dùng HTTPS từ máy chủ GitHub được phép."
            }
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 10_000
                readTimeout = 20_000
                useCaches = false
                setRequestProperty("Accept", "application/json, application/octet-stream")
                setRequestProperty("User-Agent", "TieuThuVien-Android/${BuildConfig.VERSION_NAME}")
            }
            try {
                val code = conn.responseCode
                if (code in REDIRECT_CODES) {
                    if (hop >= MAX_REDIRECTS) throw IOException("Chuyển hướng quá nhiều lần.")
                    val next = conn.getHeaderField("Location")
                        ?: throw IOException("Máy chủ chuyển hướng thiếu địa chỉ.")
                    current = URI(current).resolve(next).toString()
                } else {
                    require(code in 200..299) { describeHttpError(code) }
                    return block(conn)
                }
            } finally {
                conn.disconnect()
            }
        }
        throw IOException("Chuyển hướng quá nhiều lần.")
    }

    companion object {
        internal const val STAGING_APK_SUFFIX = ".apk"
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)

        internal fun describeHttpError(statusCode: Int): String = when (statusCode) {
            404 -> "Chưa tìm thấy bản phát hành công khai trên GitHub Releases (HTTP 404)."
            403 -> "GitHub từ chối truy cập hoặc vượt giới hạn yêu cầu (HTTP 403)."
            else -> "Máy chủ phản hồi lỗi (HTTP $statusCode)."
        }
    }
}

private const val MAX_FEED_BYTES = 64L * 1024
private const val MAX_APK_BYTES = 150L * 1024 * 1024
private const val MAX_REDIRECTS = 5
