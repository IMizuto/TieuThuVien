package io.tieuthuvien.app

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.math.floor

/**
 * Stateless, zero-log Microsoft Edge Neural TTS WebSocket client (Android Native).
 * Pure Kotlin/Java stdlib — zero extra Gradle dependencies.
 * Connects strictly via TLS (WSS) to speech.platform.bing.com:443 with SNI & hostname verification.
 */
object NativeEdgeTtsClient {
    const val WSS_HOST = "speech.platform.bing.com"
    const val WSS_PORT = 443
    const val TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
    const val CHROMIUM_FULL_VERSION = "143.0.3650.75"
    const val SEC_MS_GEC_VERSION = "2-$CHROMIUM_FULL_VERSION"
    private const val ORIGIN_HEADER = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
    private const val USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"

    private const val WIN_EPOCH_SEC = 11644473600.0
    private const val TICKS_PER_SECOND = 10_000_000.0
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 20_000
    private const val MAX_AUDIO_BYTES = 2 * 1024 * 1024
    private const val MAX_CACHE_ITEMS = 12
    private const val MAX_TEXT_CHARS = 2000
    private const val U32_MASK = 0xFFFFFFFFL

    private val RATE_RE = Regex("""^([+-]?)(\d{1,3})%$""")
    private val PITCH_RE = Regex("""^([+-]?)(\d{1,2})Hz$""", RegexOption.IGNORE_CASE)
    private val VOICE_RE = Regex("""^[A-Za-z0-9_-]{3,80}$""")
    private val RNG = SecureRandom()

    private val cacheLock = Any()
    private val audioCache = object : LinkedHashMap<String, String>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean {
            return size > MAX_CACHE_ITEMS
        }
    }

    @Volatile
    private var clockSkewSeconds: Double = 0.0

    data class SynthesizeResult(
        val audioBase64: String,
        val mime: String = "audio/mpeg",
        val cached: Boolean = false
    )

    /* ---- Sec-MS-GEC v2 Token (exact port of edge_tts/drm.py) ---- */

    private val SHA256_INITIAL = longArrayOf(
        0x6A09E667L, 0xBB67AE85L, 0x3C6EF372L, 0xA54FF53AL,
        0x510E527FL, 0x9B05688CL, 0x1F83D9ABL, 0x5BE0CD19L
    )
    private val SHA256_STATE = longArrayOf(
        0xFD9FBEA2L, 0x91243CE7L, 0xBE499094L, 0xCD2E1E0AL,
        0x6C006F49L, 0x04BD35ABL, 0xFEB0A7E4L, 0x03EFFBD2L
    )
    private val SHA256_SCHEDULE = longArrayOf(
        0xEB24BF9EL, 0x1558691FL, 0xA0C09EE2L, 0x0CFA32BAL,
        0xA622EE8CL, 0xD1DD9491L, 0xC0DD25A0L, 0xF9E70AB6L,
        0xF0C31573L, 0x7058CE4EL, 0x7188E606L, 0x00E5AB33L,
        0xD258B060L, 0x72766564L
    )
    private val SHA256_ROUND_CONSTANTS = longArrayOf(
        0x428A2F98L, 0x71374491L, 0xB5C0FBCFL, 0xE9B5DBA5L, 0x3956C25BL, 0x59F111F1L, 0x923F82A4L, 0xAB1C5ED5L,
        0xD807AA98L, 0x12835B01L, 0x243185BEL, 0x550C7DC3L, 0x72BE5D74L, 0x80DEB1FEL, 0x9BDC06A7L, 0xC19BF174L,
        0xE49B69C1L, 0xEFBE4786L, 0x0FC19DC6L, 0x240CA1CCL, 0x2DE92C6FL, 0x4A7484AAL, 0x5CB0A9DCL, 0x76F988DAL,
        0x983E5152L, 0xA831C66DL, 0xB00327C8L, 0xBF597FC7L, 0xC6E00BF3L, 0xD5A79147L, 0x06CA6351L, 0x14292967L,
        0x27B70A85L, 0x2E1B2138L, 0x4D2C6DFCL, 0x53380D13L, 0x650A7354L, 0x766A0ABBL, 0x81C2C92EL, 0x92722C85L,
        0xA2BFE8A1L, 0xA81A664BL, 0xC24B8B70L, 0xC76C51A3L, 0xD192E819L, 0xD6990624L, 0xF40E3585L, 0x106AA070L,
        0x19A4C116L, 0x1E376C08L, 0x2748774CL, 0x34B0BCB5L, 0x391C0CB3L, 0x4ED8AA4AL, 0x5B9CCA4FL, 0x682E6FF3L,
        0x748F82EEL, 0x78A5636FL, 0x84C87814L, 0x8CC70208L, 0x90BEFFFAL, 0xA4506CEBL, 0xBEF9A3F7L, 0xC67178F2L
    )
    private const val SHA256_ADJUSTMENT = 0xC9DC06A7L
    private const val SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80L
    private const val SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0L
    private val SHA256_BLOCK_CONSTANTS = SHA256_ROUND_CONSTANTS.clone().also { it[14] = SHA256_ADJUSTMENT }

    private val CS64_COEFFICIENTS = arrayOf(
        longArrayOf(0xE82E91B1L, 0xB32700D0L),
        longArrayOf(0x44DE24C6L, 0x88DFF51DL),
        longArrayOf(0x3BEB65BCL, 0x29514038L),
        longArrayOf(0xC89C5933L, 0xB328CBDFL),
        longArrayOf(0x8D1EC211L, 0xD405B4D5L),
        longArrayOf(0x314EF5D5L, 0x26E55F3CL),
        longArrayOf(0xE92491B1L, 0x607801C6L),
        longArrayOf(0xF0A5B9D5L, 0x82B2C1FBL),
        longArrayOf(0x06064CF3L, 0xFA51A3DAL),
        longArrayOf(0xDA79FA60L, 0x207CC464L),
        longArrayOf(0xBED20560L, 0x3C3C74F3L),
        longArrayOf(0x89F9C9F8L, 0xD2D14B61L),
        longArrayOf(0x35FA38C6L, 0xBB04A2C1L),
        longArrayOf(0xCB49E3C6L, 0xC5626167L)
    )
    private const val CS64_FACTOR = 0x82893933L
    private const val CS64_ADJUSTMENT0 = 0xF2F90B1AL
    private const val CS64_ADJUSTMENT1 = 0x0B1A0000L

    private fun rol16(v: Long): Long {
        val u = v and U32_MASK
        return ((u shl 16) or (u ushr 16)) and U32_MASK
    }

    private fun rotr32(v: Long, n: Int): Long {
        val u = v and U32_MASK
        return ((u ushr n) or (u shl (32 - n))) and U32_MASK
    }

    private fun sigma0(x: Long): Long =
        (rotr32(x, 7) xor rotr32(x, 18) xor ((x and U32_MASK) ushr 3)) and U32_MASK

    private fun sigma1(x: Long): Long =
        (rotr32(x, 17) xor rotr32(x, 19) xor ((x and U32_MASK) ushr 10)) and U32_MASK

    private fun expandSha256Schedule(words: LongArray, firstWord: Int) {
        for (i in firstWord until 64) {
            words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) and U32_MASK
        }
    }

    private fun sha256Rounds(state: LongArray, words: LongArray, firstRound: Int): LongArray {
        var a = state[0]
        var b = state[1]
        var c = state[2]
        var d = state[3]
        var e = state[4]
        var f = state[5]
        var g = state[6]
        var h = state[7]
        val constants = if (firstRound == 14) SHA256_BLOCK_CONSTANTS else SHA256_ROUND_CONSTANTS
        for (i in firstRound until 64) {
            val s1 = rotr32(e, 6) xor rotr32(e, 11) xor rotr32(e, 25)
            val ch = g xor (e and (f xor g))
            val t1 = (h + s1 + ch + constants[i] + words[i]) and U32_MASK
            val s0 = rotr32(a, 2) xor rotr32(a, 13) xor rotr32(a, 22)
            val maj = (a and b) or (c and (a or b))
            val t2 = (s0 + maj) and U32_MASK
            h = g
            g = f
            f = e
            e = (d + t1) and U32_MASK
            d = c
            c = b
            b = a
            a = (t1 + t2) and U32_MASK
        }
        return longArrayOf(a, b, c, d, e, f, g, h)
    }

    private fun sha256Init(data: ByteArray): LongArray {
        val words = LongArray(64)
        words[14] = (((data[0].toLong() and 0xFFL) shl 16) or
            ((data[1].toLong() and 0xFFL) shl 8) or
            (data[2].toLong() and 0xFFL)) and U32_MASK
        words[15] = (((data[3].toLong() and 0xFFL) shl 24) or
            ((data[4].toLong() and 0xFFL) shl 16) or
            ((data[5].toLong() and 0xFFL) shl 8) or
            (data[6].toLong() and 0xFFL)) and U32_MASK

        for (index in 16 until 30) {
            var value = SHA256_SCHEDULE[index - 16]
            if (index - 2 >= 14) {
                val s = sigma1(words[index - 2])
                value = (value + if (index == 16) (s xor SHA256_SIGMA1_ADJUSTMENT) else s) and U32_MASK
            }
            if (index - 7 >= 14) {
                value = (value + words[index - 7]) and U32_MASK
            }
            if (index - 15 >= 14) {
                val s = sigma0(words[index - 15])
                value = (value + if (index == 29) (s xor SHA256_SIGMA0_ADJUSTMENT) else s) and U32_MASK
            }
            words[index] = value and U32_MASK
        }
        words[30] = (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] +
            SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14]) and U32_MASK
        expandSha256Schedule(words, 31)
        val working = sha256Rounds(SHA256_STATE, words, 14)
        return LongArray(8) { i -> (SHA256_INITIAL[i] + working[i]) and U32_MASK }
    }

    private fun sha256Digest(data: ByteArray): ByteArray {
        require(data.size >= 7) { "Token salt must contain at least seven bytes" }
        val totalLen = 57L + data.size.toLong()
        val padZeros = ((55L - totalLen) % 64L + 64L) % 64L
        val out = ByteArrayOutputStream(data.size - 7 + 1 + padZeros.toInt() + 8)
        out.write(data, 7, data.size - 7)
        out.write(0x80)
        repeat(padZeros.toInt()) { out.write(0) }
        val bitLen = totalLen * 8L
        for (shift in 56 downTo 0 step 8) {
            out.write(((bitLen ushr shift) and 0xFFL).toInt())
        }
        val padded = out.toByteArray()
        var state = sha256Init(data)
        val words = LongArray(64)
        var off = 0
        while (off < padded.size) {
            for (i in 0 until 16) {
                val p = off + i * 4
                words[i] = (((padded[p].toLong() and 0xFFL) shl 24) or
                    ((padded[p + 1].toLong() and 0xFFL) shl 16) or
                    ((padded[p + 2].toLong() and 0xFFL) shl 8) or
                    (padded[p + 3].toLong() and 0xFFL)) and U32_MASK
            }
            expandSha256Schedule(words, 16)
            val working = sha256Rounds(state, words, 0)
            state = LongArray(8) { i -> (state[i] + working[i]) and U32_MASK }
            off += 64
        }
        val digest = ByteArray(32)
        for (i in 0 until 8) {
            val w = state[i]
            digest[i * 4] = ((w ushr 24) and 0xFFL).toByte()
            digest[i * 4 + 1] = ((w ushr 16) and 0xFFL).toByte()
            digest[i * 4 + 2] = ((w ushr 8) and 0xFFL).toByte()
            digest[i * 4 + 3] = (w and 0xFFL).toByte()
        }
        return digest
    }

    private fun readLe32(bytes: ByteArray, offset: Int): Long {
        return ((bytes[offset].toLong() and 0xFFL) or
            ((bytes[offset + 1].toLong() and 0xFFL) shl 8) or
            ((bytes[offset + 2].toLong() and 0xFFL) shl 16) or
            ((bytes[offset + 3].toLong() and 0xFFL) shl 24)) and U32_MASK
    }

    private fun wordsLe4Even(data: ByteArray): LongArray {
        val pad = ((-data.size) % 4 + 4) % 4
        val paddedLen = data.size + pad
        val rawWordCount = paddedLen / 4
        val evenCount = if (rawWordCount % 2 == 1) rawWordCount + 1 else rawWordCount
        val padded = data.copyOf(paddedLen)
        val out = LongArray(evenCount)
        for (i in 0 until rawWordCount) {
            out[i] = readLe32(padded, i * 4)
        }
        return out
    }

    private fun cs64Digest(data: ByteArray, digest: ByteArray): Pair<Long, Long> {
        val keyA = readLe32(digest, 0) or 1L
        val keyB = readLe32(digest, 4) or 1L
        val factor0 = (keyA * CS64_FACTOR) and U32_MASK
        val factor1 = (keyB * CS64_FACTOR) and U32_MASK

        val prefixed = ByteArray(data.size + 1)
        System.arraycopy(data, 0, prefixed, 1, data.size)
        val inputWords = wordsLe4Even(prefixed)

        val total = CS64_COEFFICIENTS.size + inputWords.size
        val terms = LongArray(total)
        val offsets = LongArray(total)
        for (i in CS64_COEFFICIENTS.indices) {
            val f = if (i % 2 == 0) factor0 else factor1
            terms[i] = (CS64_COEFFICIENTS[i][0] * f) and U32_MASK
            offsets[i] = CS64_COEFFICIENTS[i][1]
        }
        for (i in inputWords.indices) {
            val word = inputWords[i]
            val idx = CS64_COEFFICIENTS.size + i
            var term = (word * if (i % 2 == 0) keyA else keyB) and U32_MASK
            var offset = (rol16(word) * if (i % 2 == 0) 0xEF0569FBL else 0xC31713DBL) and U32_MASK
            if (i == 0) {
                term = (term + CS64_ADJUSTMENT0 * factor0) and U32_MASK
                offset = (offset + CS64_ADJUSTMENT1) and U32_MASK
            }
            terms[idx] = term
            offsets[idx] = offset
        }

        var swapAcc = 0L
        var swapLast = 0L
        var state = 0L
        var acc = 0L
        var i = 0
        while (i < total) {
            val x = terms[i]
            val y = terms[i + 1]
            var t = rol16((offsets[i] + x) and U32_MASK)
            var q = (t * 0x76F50F34L) and U32_MASK
            swapAcc = (swapAcc + (rol16(q) * 0xC3EFEA97L + q)) and U32_MASK
            t = rol16((offsets[i + 1] + y) and U32_MASK)
            q = (t * 0x1881CE3CL) and U32_MASK
            swapLast = (rol16(q) * 0x35BD1EC9L + q) and U32_MASK
            swapAcc = (swapAcc + swapLast) and U32_MASK

            state = (state * keyA + x) and U32_MASK
            state = (rol16(state) * 0xCF98B111L) and U32_MASK
            state = (rol16(state) * 0x87085B9FL) and U32_MASK
            state = (rol16(state) * 0x12CEB96DL) and U32_MASK
            state = (rol16(state) * 0x257E1D83L) and U32_MASK
            acc = (acc + state) and U32_MASK
            t = (state * keyB + y) and U32_MASK
            t = (rol16(t) * 0xA27416F5L) and U32_MASK
            t = (rol16(t) * 0xD38396FFL) and U32_MASK
            state = (rol16((rol16(t) * 0x7C932B89L) and U32_MASK) * 0xBFA49F69L) and U32_MASK
            acc = (acc + state) and U32_MASK
            i += 2
        }
        return Pair((swapLast xor state) and U32_MASK, (swapAcc xor acc) and U32_MASK)
    }

    private fun bytesToUpperHex(bytes: ByteArray): String {
        val hex = "0123456789ABCDEF"
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append(hex[v ushr 4])
            sb.append(hex[v and 0x0F])
        }
        return sb.toString()
    }

    private fun lePairToUpperHex(lo: Long, hi: Long): String {
        val out = ByteArray(8)
        for (i in 0 until 4) out[i] = ((lo ushr (i * 8)) and 0xFFL).toByte()
        for (i in 0 until 4) out[4 + i] = ((hi ushr (i * 8)) and 0xFFL).toByte()
        return bytesToUpperHex(out)
    }

    fun generateSecMsGecV2(unixSeconds: Double = currentUnixSeconds()): String {
        var ticks = unixSeconds + WIN_EPOCH_SEC
        ticks -= ticks % 300.0
        val ticks100ns = floor(ticks * TICKS_PER_SECOND).toLong()
        val input = "${ticks100ns}$TRUSTED_CLIENT_TOKEN".toByteArray(StandardCharsets.US_ASCII)
        val digest = sha256Digest(input)
        val (lo, hi) = cs64Digest(input, digest)
        return "${lePairToUpperHex(lo, hi)}-${bytesToUpperHex(digest)}"
    }

    private fun currentUnixSeconds(): Double =
        (System.currentTimeMillis() / 1000.0) + clockSkewSeconds

    private fun adjustClockSkewFromHttpDate(dateHeader: String) {
        try {
            val serverSec = ZonedDateTime.parse(dateHeader.trim(), DateTimeFormatter.RFC_1123_DATE_TIME)
                .toEpochSecond().toDouble()
            val localSec = System.currentTimeMillis() / 1000.0
            clockSkewSeconds = serverSec - localSec
        } catch (_: Exception) {
        }
    }

    /* ---- Parameter normalization & SSML ---- */

    fun normalizeRate(raw: String?): String {
        val s = raw?.trim().orEmpty()
        val m = RATE_RE.matchEntire(s) ?: return "+0%"
        val sign = m.groupValues[1]
        val num = m.groupValues[2].toIntOrNull() ?: return "+0%"
        val value = (if (sign == "-") -num else num).coerceIn(-50, 100)
        return if (value >= 0) "+$value%" else "$value%"
    }

    fun normalizePitch(raw: String?): String {
        val s = raw?.trim().orEmpty()
        val m = PITCH_RE.matchEntire(s) ?: return "+0Hz"
        val sign = m.groupValues[1]
        val num = m.groupValues[2].toIntOrNull() ?: return "+0Hz"
        val value = (if (sign == "-") -num else num).coerceIn(-30, 30)
        return if (value >= 0) "+${value}Hz" else "${value}Hz"
    }

    fun effectivePitchForVoice(voice: String, pitch: String): String {
        return if (voice.trim().lowercase(Locale.ROOT).startsWith("vi-vn-")) {
            "+0Hz"
        } else {
            normalizePitch(pitch)
        }
    }

    fun escapeXml(raw: String): String {
        val sb = StringBuilder(raw.length + 16)
        for (ch in raw) {
            when (ch) {
                '&' -> sb.append("&amp;")
                '<' -> sb.append("&lt;")
                '>' -> sb.append("&gt;")
                '"' -> sb.append("&quot;")
                '\'' -> sb.append("&apos;")
                else -> if (ch.code >= 0x20 || ch == '\t' || ch == '\n' || ch == '\r') sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun buildSsml(text: String, voice: String, rate: String, pitch: String): String {
        val cleanVoice = voice.trim()
        val safeRate = normalizeRate(rate)
        val safePitch = effectivePitchForVoice(cleanVoice, pitch)
        val safeText = escapeXml(text.trim())
        return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
            "<voice name='$cleanVoice'><prosody pitch='$safePitch' rate='$safeRate' volume='+0%'>" +
            "$safeText</prosody></voice></speak>"
    }

    /* ---- Cache & Synthesis ---- */

    private fun sha256HexShort(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val d = md.digest(text.toByteArray(StandardCharsets.UTF_8))
        return bytesToUpperHex(d.copyOf(12)).lowercase(Locale.ROOT)
    }

    private fun randomHex32(upper: Boolean = false): String {
        val id = UUID.randomUUID().toString().replace("-", "")
        return if (upper) id.uppercase(Locale.ROOT) else id.lowercase(Locale.ROOT)
    }

    private fun dateHeaderNow(): String =
        DateTimeFormatter.RFC_1123_DATE_TIME.format(ZonedDateTime.now(ZoneOffset.UTC))

    fun synthesize(text: String, voice: String, rate: String = "+0%", pitch: String = "+0Hz"): SynthesizeResult {
        val cleanText = text.trim().take(MAX_TEXT_CHARS)
        if (cleanText.isEmpty()) throw IllegalArgumentException("Nội dung đọc bị rỗng")
        val cleanVoice = voice.trim().ifEmpty { "vi-VN-HoaiMyNeural" }
        if (!VOICE_RE.matches(cleanVoice)) throw IllegalArgumentException("Tên giọng Neural không hợp lệ")
        val effRate = normalizeRate(rate)
        val effPitch = effectivePitchForVoice(cleanVoice, pitch)
        val cacheKey = "$cleanVoice|$effRate|$effPitch|${sha256HexShort(cleanText)}"

        synchronized(cacheLock) {
            val hit = audioCache[cacheKey]
            if (hit != null) return SynthesizeResult(audioBase64 = hit, cached = true)
        }

        val ssml = buildSsml(cleanText, cleanVoice, effRate, effPitch)
        val mp3Bytes = try {
            synthesizeAttempt(ssml, allowSkewRetry = true)
        } catch (ex: ClockSkewRetryException) {
            adjustClockSkewFromHttpDate(ex.serverDate)
            synthesizeAttempt(ssml, allowSkewRetry = false)
        }

        if (mp3Bytes.isEmpty()) {
            throw IOException("Microsoft Edge Neural không trả về âm thanh")
        }
        val b64 = NativeHttpIo.encodeBase64(mp3Bytes)
        synchronized(cacheLock) {
            audioCache[cacheKey] = b64
        }
        return SynthesizeResult(audioBase64 = b64, cached = false)
    }

    private class ClockSkewRetryException(val serverDate: String) : IOException("Clock skew retry")

    private fun synthesizeAttempt(ssml: String, allowSkewRetry: Boolean): ByteArray {
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        val socket = factory.createSocket() as SSLSocket
        try {
            socket.soTimeout = READ_TIMEOUT_MS
            val params = socket.sslParameters
            params.endpointIdentificationAlgorithm = "HTTPS"
            params.serverNames = listOf(SNIHostName(WSS_HOST))
            socket.sslParameters = params
            socket.connect(InetSocketAddress(WSS_HOST, WSS_PORT), CONNECT_TIMEOUT_MS)
            socket.startHandshake()
        } catch (_: SSLException) {
            try { socket.close() } catch (_: Exception) {}
            throw IOException("Lỗi chứng chỉ TLS/SSL khi kết nối Microsoft Edge Neural")
        } catch (ex: IOException) {
            try { socket.close() } catch (_: Exception) {}
            throw IOException("Không kết nối được tới Microsoft Edge Neural", ex)
        }

        socket.use { tls ->
            val connId = randomHex32(upper = false)
            val secMsGec = generateSecMsGecV2()
            val wsKeyBytes = ByteArray(16).also { RNG.nextBytes(it) }
            val wsKey = NativeHttpIo.encodeBase64(wsKeyBytes)
            val path = "/consumer/speech/synthesize/readaloud/edge/v1" +
                "?TrustedClientToken=$TRUSTED_CLIENT_TOKEN" +
                "&ConnectionId=$connId" +
                "&Sec-MS-GEC=$secMsGec" +
                "&Sec-MS-GEC-Version=$SEC_MS_GEC_VERSION"

            val req = StringBuilder(512)
                .append("GET ").append(path).append(" HTTP/1.1\r\n")
                .append("Host: ").append(WSS_HOST).append("\r\n")
                .append("Upgrade: websocket\r\n")
                .append("Connection: Upgrade\r\n")
                .append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
                .append("Sec-WebSocket-Version: 13\r\n")
                .append("Pragma: no-cache\r\n")
                .append("Cache-Control: no-cache\r\n")
                .append("Origin: ").append(ORIGIN_HEADER).append("\r\n")
                .append("User-Agent: ").append(USER_AGENT).append("\r\n")
                .append("Accept-Language: en-US,en;q=0.9\r\n")
                .append("Cookie: muid=").append(randomHex32(upper = true)).append(";\r\n\r\n")
                .toString()

            val out = tls.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.ISO_8859_1))
            out.flush()

            val input = tls.getInputStream()
            val statusLine = NativeHttpIo.readAsciiLine(input)
                ?: throw IOException("Phản hồi Microsoft Edge Neural rỗng")
            val parts = statusLine.trim().split(Regex("\\s+"), limit = 3)
            val status = parts.getOrNull(1)?.toIntOrNull()
                ?: throw IOException("Phản hồi nâng cấp WebSocket không hợp lệ")

            val headers = HashMap<String, String>()
            while (true) {
                val line = NativeHttpIo.readAsciiLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase(Locale.ROOT)] =
                        line.substring(colon + 1).trim()
                }
            }

            if (status == 403 && allowSkewRetry) {
                val serverDate = headers["date"].orEmpty()
                if (serverDate.isNotBlank()) throw ClockSkewRetryException(serverDate)
            }
            if (status != 101) {
                throw IOException("Edge Neural từ chối kết nối (HTTP $status)")
            }

            val ts = dateHeaderNow()
            val configMsg = "X-Timestamp:$ts\r\n" +
                "Content-Type:application/json; charset=utf-8\r\n" +
                "Path:speech.config\r\n\r\n" +
                "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{" +
                "\"sentenceBoundaryEnabled\":\"true\",\"wordBoundaryEnabled\":\"false\"" +
                "},\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}\r\n"
            sendWsFrame(out, opcode = 0x1, payload = configMsg.toByteArray(StandardCharsets.UTF_8))

            val ssmlMsg = "X-RequestId:${randomHex32(upper = false)}\r\n" +
                "Content-Type:application/ssml+xml\r\n" +
                "X-Timestamp:${ts}Z\r\n" +
                "Path:ssml\r\n\r\n$ssml"
            sendWsFrame(out, opcode = 0x1, payload = ssmlMsg.toByteArray(StandardCharsets.UTF_8))

            val audioOut = ByteArrayOutputStream(16_384)
            var fragOpcode = -1
            val fragBuf = ByteArrayOutputStream()

            while (true) {
                val frame = readWsFrame(input) ?: break
                val effectiveOpcode: Int
                val payload: ByteArray
                when {
                    frame.opcode in 0x8..0xA -> {
                        if (frame.opcode == 0x9) {
                            sendWsFrame(out, opcode = 0xA, payload = frame.payload)
                        } else if (frame.opcode == 0x8) {
                            break
                        }
                        continue
                    }
                    frame.opcode == 0x0 -> {
                        fragBuf.write(frame.payload)
                        if (!frame.fin) continue
                        effectiveOpcode = fragOpcode
                        payload = fragBuf.toByteArray()
                        fragBuf.reset()
                        fragOpcode = -1
                    }
                    !frame.fin -> {
                        fragOpcode = frame.opcode
                        fragBuf.reset()
                        fragBuf.write(frame.payload)
                        continue
                    }
                    else -> {
                        effectiveOpcode = frame.opcode
                        payload = frame.payload
                    }
                }

                if (effectiveOpcode == 0x1) {
                    val txt = String(payload, StandardCharsets.UTF_8)
                    if (txt.contains("Path:turn.end")) break
                } else if (effectiveOpcode == 0x2) {
                    if (payload.size < 2) continue
                    val headerLen = ((payload[0].toInt() and 0xFF) shl 8) or (payload[1].toInt() and 0xFF)
                    val dataStart = 2 + headerLen
                    if (dataStart > payload.size) continue
                    val hdr = String(payload, 2, headerLen, StandardCharsets.US_ASCII)
                    if (hdr.contains("Path:audio") && hdr.contains("Content-Type:audio/mpeg")) {
                        val chunkLen = payload.size - dataStart
                        if (chunkLen > 0) {
                            if (audioOut.size() + chunkLen > MAX_AUDIO_BYTES) {
                                throw IOException("Âm thanh Edge Neural vượt quá giới hạn 2 MB")
                            }
                            audioOut.write(payload, dataStart, chunkLen)
                        }
                    }
                }
            }
            return audioOut.toByteArray()
        }
    }

    private class WsFrame(val fin: Boolean, val opcode: Int, val payload: ByteArray)

    private fun sendWsFrame(out: java.io.OutputStream, opcode: Int, payload: ByteArray) {
        val len = payload.size
        val header = ByteArrayOutputStream(14)
        header.write(0x80 or (opcode and 0x0F))
        when {
            len <= 125 -> header.write(0x80 or len)
            len <= 65_535 -> {
                header.write(0x80 or 126)
                header.write((len ushr 8) and 0xFF)
                header.write(len and 0xFF)
            }
            else -> {
                header.write(0x80 or 127)
                val l = len.toLong()
                for (shift in 56 downTo 0 step 8) {
                    header.write(((l ushr shift) and 0xFFL).toInt())
                }
            }
        }
        val mask = ByteArray(4).also { RNG.nextBytes(it) }
        header.write(mask)
        val masked = ByteArray(len)
        for (i in 0 until len) {
            masked[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
        }
        out.write(header.toByteArray())
        out.write(masked)
        out.flush()
    }

    private fun readFully(input: InputStream, n: Int): ByteArray? {
        val buf = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(buf, off, n - off)
            if (r < 0) return if (off == 0) null else throw IOException("Luồng WebSocket bị ngắt đột ngột")
            off += r
        }
        return buf
    }

    private fun readWsFrame(input: InputStream): WsFrame? {
        val h2 = readFully(input, 2) ?: return null
        val b0 = h2[0].toInt() and 0xFF
        val b1 = h2[1].toInt() and 0xFF
        val fin = (b0 and 0x80) != 0
        val opcode = b0 and 0x0F
        val masked = (b1 and 0x80) != 0
        var payloadLen = (b1 and 0x7F).toLong()
        if (payloadLen == 126L) {
            val ext = readFully(input, 2) ?: throw IOException("Thiếu độ dài frame WebSocket")
            payloadLen = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
        } else if (payloadLen == 127L) {
            val ext = readFully(input, 8) ?: throw IOException("Thiếu độ dài frame WebSocket")
            payloadLen = 0L
            for (i in 0 until 8) {
                payloadLen = (payloadLen shl 8) or (ext[i].toLong() and 0xFFL)
            }
        }
        if (payloadLen < 0 || payloadLen > MAX_AUDIO_BYTES) {
            throw IOException("Frame WebSocket Edge Neural vượt quá giới hạn an toàn")
        }
        val maskKey = if (masked) readFully(input, 4) ?: throw IOException("Thiếu mask key") else null
        val payload = if (payloadLen > 0) {
            readFully(input, payloadLen.toInt()) ?: throw IOException("Thiếu payload frame WebSocket")
        } else {
            ByteArray(0)
        }
        if (maskKey != null) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
            }
        }
        return WsFrame(fin, opcode, payload)
    }
}
