package io.tieuthuvien.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject

/**
 * Offline-capable Android TextToSpeech wrapper with AudioFocus management and
 * word-level range callbacks (API 26+ onRangeStart) for karaoke highlighting.
 */
class NativeTtsManager(
    context: Context,
    private val onEvent: (JSONObject) -> Unit
) {
    private data class PendingSpeech(
        val utteranceId: String,
        val text: String,
        val langTag: String,
        val voiceName: String?,
        val rate: Float,
        val pitch: Float
    )

    private val main = Handler(Looper.getMainLooper())
    private val audio = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private var focusRequest: AudioFocusRequest? = null
    private var ready: Boolean? = null
    private var released = false
    private var activeUtteranceId: String? = null
    private var pendingSpeech: PendingSpeech? = null

    private val tts = TextToSpeech(context.applicationContext) { status ->
        main.post {
            if (released) return@post
            ready = status == TextToSpeech.SUCCESS
            val pending = pendingSpeech
            pendingSpeech = null
            if (pending != null) {
                executeSpeak(pending)
            }
        }
    }

    init {
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || id != activeUtteranceId) return@post
                    emitEvent(id, "start")
                }
            }

            override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
                val id = utteranceId ?: return
                main.post {
                    if (released || id != activeUtteranceId) return@post
                    emitEvent(id, "range", start = start, end = end)
                }
            }

            override fun onDone(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "done")
                }
            }

            @Deprecated("Android callback")
            override fun onError(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "error", error = "tts_error")
                }
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                val id = utteranceId ?: return
                main.post {
                    if (released || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "error", error = "tts_error_$errorCode")
                }
            }
        })
    }

    fun getVoicesJson(): String {
        if (released || ready != true) return "[]"
        val voices = try {
            tts.voices.orEmpty()
        } catch (_: Exception) {
            emptySet<Voice>()
        }

        val allowedLangs = setOf("vi", "en", "zh", "ja", "ko")
        val filtered = voices
            .filter { v ->
                allowedLangs.contains(v.locale?.language?.lowercase(Locale.ROOT).orEmpty())
            }
            .sortedWith(
                compareBy<Voice>(
                    { langPriority(it.locale?.language?.lowercase(Locale.ROOT).orEmpty()) },
                    { if (it.isNetworkConnectionRequired) 1 else 0 },
                    { it.quality * -1 },
                    { it.locale?.country.orEmpty() },
                    { it.name }
                )
            )
            .take(60)

        val arr = JSONArray()
        for (v in filtered) {
            val lang = v.locale?.language?.lowercase(Locale.ROOT).orEmpty()
            val localeTag = v.locale?.toLanguageTag().orEmpty()
            val shortName = v.name.substringAfterLast('-').ifBlank { v.name }
            val qualityTag = voiceTagLabel(v.quality, v.isNetworkConnectionRequired)
            val label = "${v.locale?.displayLanguage ?: lang} ($localeTag · $shortName · $qualityTag)"
            arr.put(
                JSONObject()
                    .put("id", v.name)
                    .put("lang", lang)
                    .put("label", label)
                    .put("quality", v.quality)
                    .put("network", v.isNetworkConnectionRequired)
                    .put("supportsPitch", true)
            )
        }
        return arr.toString()
    }

    fun speak(
        utteranceId: String,
        text: String,
        langTag: String,
        voiceName: String?,
        rate: Float,
        pitch: Float = 1.0f
    ) {
        main.post {
            if (released) return@post
            val cleanId = utteranceId.trim()
            val cleanText = text.trim().take(MAX_UTTERANCE_CHARS)
            if (cleanId.isEmpty() || cleanText.isEmpty()) {
                emitEvent(cleanId, "error", error = "empty_text")
                return@post
            }

            stopInternal(emitCancelled = false)

            val req = PendingSpeech(
                utteranceId = cleanId,
                text = cleanText,
                langTag = langTag.trim().ifEmpty { "vi-VN" },
                voiceName = voiceName?.trim()?.takeIf { it.isNotEmpty() && it != "auto" },
                rate = clampRate(rate),
                pitch = clampPitch(pitch)
            )

            activeUtteranceId = cleanId
            if (ready == null) {
                pendingSpeech = req
            } else {
                executeSpeak(req)
            }
        }
    }

    private fun executeSpeak(req: PendingSpeech) {
        if (ready != true) {
            activeUtteranceId = null
            emitEvent(req.utteranceId, "error", error = "tts_unavailable")
            return
        }

        val voiceApplied = req.voiceName?.let { wanted ->
            try {
                val match = tts.voices?.firstOrNull { it.name == wanted }
                if (match != null) {
                    tts.voice = match
                    true
                } else {
                    false
                }
            } catch (_: Exception) {
                false
            }
        } ?: false

        if (!voiceApplied) {
            val langOk = applyLanguageWithFallback(req.langTag)
            if (!langOk) {
                activeUtteranceId = null
                val wantLang = Locale.forLanguageTag(req.langTag).language.lowercase(Locale.ROOT)
                val errCode = if (wantLang == "vi") "tts_vi_unavailable" else "tts_language_unavailable"
                emitEvent(req.utteranceId, "error", error = errCode)
                return
            }
        }

        val reqOwner = req.utteranceId
        val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(attributes)
            .setOnAudioFocusChangeListener({ change ->
                if (activeUtteranceId == reqOwner && change == AudioManager.AUDIOFOCUS_LOSS) {
                    stop()
                }
            }, main)
            .build()

        if (audio != null && audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            activeUtteranceId = null
            emitEvent(req.utteranceId, "error", error = "audio_focus_denied")
            return
        }
        focusRequest = focus

        tts.setAudioAttributes(attributes)
        tts.setSpeechRate(req.rate)
        tts.setPitch(req.pitch)
        val res = tts.speak(req.text, TextToSpeech.QUEUE_FLUSH, null, req.utteranceId)
        if (res == TextToSpeech.ERROR) {
            activeUtteranceId = null
            abandonFocus()
            emitEvent(req.utteranceId, "error", error = "tts_error")
        }
    }

    private fun applyLanguageWithFallback(langTag: String): Boolean {
        val wantLocale = Locale.forLanguageTag(langTag)
        val wantLang = wantLocale.language.lowercase(Locale.ROOT)

        val preferredLocales = if (wantLang == "vi") {
            listOf(Locale.forLanguageTag("vi-VN"), Locale("vi"))
        } else {
            listOf(wantLocale, Locale(wantLang))
        }

        for (loc in preferredLocales) {
            val res = try {
                tts.setLanguage(loc)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            if (res >= TextToSpeech.LANG_AVAILABLE) {
                return true
            }
        }

        // Try matching an installed voice for the requested language (offline first, then network)
        val bestMatchingVoice = try {
            tts.voices.orEmpty()
                .filter { v -> v.locale?.language?.lowercase(Locale.ROOT) == wantLang }
                .sortedWith(
                    compareBy<Voice>(
                        { if (it.isNetworkConnectionRequired) 1 else 0 },
                        { it.quality * -1 }
                    )
                )
                .firstOrNull()
        } catch (_: Exception) {
            null
        }
        if (bestMatchingVoice != null) {
            val applied = try {
                tts.voice = bestMatchingVoice
                true
            } catch (_: Exception) {
                false
            }
            if (applied) return true
        }

        // Never silently read Vietnamese text with Locale.US
        if (!shouldFallbackToUs(langTag)) {
            return false
        }

        for (loc in listOf(Locale.US, Locale.getDefault())) {
            val res = try {
                tts.setLanguage(loc)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            if (res >= TextToSpeech.LANG_AVAILABLE) {
                return true
            }
        }
        return false
    }

    fun stop() {
        main.post {
            stopInternal(emitCancelled = false)
        }
    }

    private fun stopInternal(emitCancelled: Boolean) {
        val prevId = activeUtteranceId
        pendingSpeech = null
        activeUtteranceId = null
        try {
            tts.stop()
        } catch (_: Exception) {
        }
        abandonFocus()
        if (emitCancelled && !prevId.isNullOrEmpty()) {
            emitEvent(prevId, "done")
        }
    }

    private fun abandonFocus() {
        val f = focusRequest ?: return
        focusRequest = null
        try {
            audio?.abandonAudioFocusRequest(f)
        } catch (_: Exception) {
        }
    }

    private fun emitEvent(
        utteranceId: String,
        type: String,
        start: Int? = null,
        end: Int? = null,
        error: String? = null
    ) {
        val obj = JSONObject()
            .put("utteranceId", utteranceId)
            .put("type", type)
        if (start != null) obj.put("start", start)
        if (end != null) obj.put("end", end)
        if (!error.isNullOrEmpty()) obj.put("error", error)
        onEvent(obj)
    }

    fun release() {
        released = true
        pendingSpeech = null
        activeUtteranceId = null
        try {
            tts.stop()
        } catch (_: Exception) {
        }
        abandonFocus()
        try {
            tts.shutdown()
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val MAX_UTTERANCE_CHARS = 4000

        fun clampRate(rate: Float): Float =
            if (rate.isNaN() || rate.isInfinite()) 1.0f else rate.coerceIn(0.5f, 2.5f)

        fun clampPitch(pitch: Float): Float =
            if (pitch.isNaN() || pitch.isInfinite()) 1.0f else pitch.coerceIn(0.6f, 1.6f)

        fun qualityLabel(quality: Int): String =
            if (quality >= Voice.QUALITY_HIGH) "Cao" else "Chuẩn"

        fun voiceTagLabel(quality: Int, isNetwork: Boolean): String {
            val q = qualityLabel(quality)
            return if (isNetwork) "$q · Mạng" else "$q · Offline"
        }

        fun shouldFallbackToUs(langTag: String): Boolean {
            val lang = Locale.forLanguageTag(langTag).language.lowercase(Locale.ROOT)
            return lang != "vi"
        }

        private fun langPriority(lang: String): Int = when (lang) {
            "vi" -> 0
            "en" -> 1
            "zh" -> 2
            "ja" -> 3
            "ko" -> 4
            else -> 9
        }
    }
}
