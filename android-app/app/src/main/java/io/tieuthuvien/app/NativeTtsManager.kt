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
 * Offline-capable Android TextToSpeech wrapper with selectable TTS engines,
 * AudioFocus management and word-level range callbacks (API 26+ onRangeStart).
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

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val audio = appContext.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private var focusRequest: AudioFocusRequest? = null
    private var ready: Boolean? = null
    private var released = false
    private var activeUtteranceId: String? = null
    private var pendingSpeech: PendingSpeech? = null
    private var tts: TextToSpeech? = null
    private var activeEngine: String = prefs.getString(KEY_ENGINE, "")?.trim().orEmpty()
    private var initGeneration: Int = 0

    init {
        initTts(
            enginePackage = activeEngine.ifEmpty { null },
            autoFallbackToGoogle = activeEngine.isEmpty()
        )
    }

    private fun initTts(enginePackage: String?, autoFallbackToGoogle: Boolean) {
        initGeneration += 1
        val gen = initGeneration
        ready = null

        val prev = tts
        tts = null
        if (prev != null) {
            try { prev.stop() } catch (_: Exception) {}
            try { prev.shutdown() } catch (_: Exception) {}
        }

        val cleanEngine = enginePackage?.trim()?.takeIf { it.isNotEmpty() }
        lateinit var instance: TextToSpeech
        val listener = TextToSpeech.OnInitListener { status ->
            main.post {
                if (released || gen != initGeneration) return@post
                val ok = status == TextToSpeech.SUCCESS
                ready = ok
                if (ok) {
                    if (autoFallbackToGoogle && activeEngine.isEmpty() && !hasVietnameseSupport(instance)) {
                        val defaultEng = try { instance.defaultEngine.orEmpty() } catch (_: Exception) { "" }
                        val hasGoogle = try {
                            instance.engines.orEmpty().any { it.name == GOOGLE_TTS_PACKAGE }
                        } catch (_: Exception) {
                            false
                        }
                        if (hasGoogle && defaultEng != GOOGLE_TTS_PACKAGE) {
                            initTts(GOOGLE_TTS_PACKAGE, autoFallbackToGoogle = false)
                            return@post
                        }
                    }
                    emitEvent("", "voices_ready")
                    // Google TTS and some 3rd-party engines populate voices shortly after onInit.
                    main.postDelayed({
                        if (!released && gen == initGeneration && ready == true) {
                            emitEvent("", "voices_ready")
                        }
                    }, 800L)
                }
                val pending = pendingSpeech
                pendingSpeech = null
                if (pending != null) {
                    executeSpeak(pending)
                }
            }
        }

        instance = try {
            if (cleanEngine != null) {
                TextToSpeech(appContext, listener, cleanEngine)
            } else {
                TextToSpeech(appContext, listener)
            }
        } catch (_: Exception) {
            ready = false
            return
        }

        instance.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || gen != initGeneration || id != activeUtteranceId) return@post
                    emitEvent(id, "start")
                }
            }

            override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
                val id = utteranceId ?: return
                main.post {
                    if (released || gen != initGeneration || id != activeUtteranceId) return@post
                    emitEvent(id, "range", start = start, end = end)
                }
            }

            override fun onDone(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || gen != initGeneration || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "done")
                }
            }

            @Deprecated("Android callback")
            override fun onError(utteranceId: String?) {
                val id = utteranceId ?: return
                main.post {
                    if (released || gen != initGeneration || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "error", error = "tts_error")
                }
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                val id = utteranceId ?: return
                main.post {
                    if (released || gen != initGeneration || id != activeUtteranceId) return@post
                    activeUtteranceId = null
                    abandonFocus()
                    emitEvent(id, "error", error = "tts_error_$errorCode")
                }
            }
        })

        tts = instance
    }

    private fun currentEngineName(engine: TextToSpeech? = tts): String {
        if (activeEngine.isNotEmpty()) return activeEngine
        return try { engine?.defaultEngine.orEmpty() } catch (_: Exception) { "" }
    }

    fun getEnginesJson(): String {
        if (released) return "[]"
        val cur = tts ?: return "[]"
        val engineList = try {
            cur.engines.orEmpty()
        } catch (_: Exception) {
            emptyList()
        }
        val defaultEng = try {
            cur.defaultEngine.orEmpty()
        } catch (_: Exception) {
            ""
        }
        val current = currentEngineName(cur)
        val sorted = engineList.sortedWith(
            compareBy<TextToSpeech.EngineInfo>(
                { if (it.name == GOOGLE_TTS_PACKAGE) 0 else 1 },
                { if (it.name == defaultEng) 0 else 1 },
                { (it.label ?: it.name).lowercase(Locale.ROOT) }
            )
        )
        val arr = JSONArray()
        for (e in sorted) {
            val pkg = e.name.orEmpty()
            if (pkg.isEmpty()) continue
            arr.put(
                JSONObject()
                    .put("name", pkg)
                    .put("label", e.label?.takeIf { it.isNotBlank() } ?: pkg)
                    .put("isDefault", pkg == defaultEng)
                    .put("active", pkg == current)
            )
        }
        return arr.toString()
    }

    fun setEngine(enginePackage: String?): Boolean {
        val clean = enginePackage?.trim().orEmpty().let { if (it == "auto") "" else it }
        activeEngine = clean
        prefs.edit().putString(KEY_ENGINE, clean).apply()
        main.post {
            if (released) return@post
            stopInternal(emitCancelled = false)
            initTts(
                enginePackage = clean.ifEmpty { null },
                autoFallbackToGoogle = clean.isEmpty()
            )
        }
        return true
    }

    fun notifyResumed() {
        main.post {
            if (!released && ready == true) {
                emitEvent("", "voices_ready")
            }
        }
    }

    private fun isVietnameseLanguageAvailable(engine: TextToSpeech): Boolean {
        for (loc in listOf(Locale.forLanguageTag("vi-VN"), Locale("vi"))) {
            val res = try {
                engine.isLanguageAvailable(loc)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            if (res >= TextToSpeech.LANG_AVAILABLE) return true
        }
        return false
    }

    private fun hasVietnameseSupport(engine: TextToSpeech): Boolean {
        val hasViVoice = try {
            engine.voices.orEmpty().any { v ->
                classifyVoiceLang(v.locale?.language, v.name) == "vi"
            }
        } catch (_: Exception) {
            false
        }
        return hasViVoice || isVietnameseLanguageAvailable(engine)
    }

    fun getVoicesJson(): String {
        if (released || ready != true) return "[]"
        val cur = tts ?: return "[]"
        val voices = try {
            cur.voices.orEmpty()
        } catch (_: Exception) {
            emptySet<Voice>()
        }

        val allowedLangs = setOf("vi", "en", "zh", "ja", "ko")
        val classified = voices.map { v ->
            v to classifyVoiceLang(v.locale?.language, v.name)
        }
        val primary = classified.filter { (_, lang) -> allowedLangs.contains(lang) }
        // Keep all voices from 3rd-party engines (MultiTTS/Vbee/SherpaTTS...) if standard filter yields none.
        val chosen = if (primary.isNotEmpty()) primary else classified

        val sorted = chosen
            .sortedWith(
                compareBy<Pair<Voice, String>>(
                    { langPriority(it.second) },
                    { if (it.first.isNetworkConnectionRequired) 1 else 0 },
                    { it.first.quality * -1 },
                    { it.first.locale?.country.orEmpty() },
                    { it.first.name }
                )
            )
            .take(80)

        val arr = JSONArray()
        for ((v, lang) in sorted) {
            val localeTag = v.locale?.toLanguageTag().orEmpty()
            val shortName = v.name.substringAfterLast('-').ifBlank { v.name }
            val qualityTag = voiceTagLabel(v.quality, v.isNetworkConnectionRequired)
            val langDisplay = when {
                lang == "vi" -> "Tiếng Việt"
                !v.locale?.displayLanguage.isNullOrBlank() -> v.locale.displayLanguage
                else -> lang
            }
            val tagPart = if (localeTag.isNotBlank() && localeTag != "und") "$localeTag · " else ""
            val label = "$langDisplay ($tagPart$shortName · $qualityTag)"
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

        if (arr.length() == 0 && isVietnameseLanguageAvailable(cur)) {
            arr.put(
                JSONObject()
                    .put("id", SYNTHETIC_VI_VOICE_ID)
                    .put("lang", "vi")
                    .put("label", "Tiếng Việt (Mặc định bộ đọc)")
                    .put("quality", 300)
                    .put("network", false)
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
        val cur = tts
        if (ready != true || cur == null) {
            activeUtteranceId = null
            emitEvent(req.utteranceId, "error", error = "tts_unavailable")
            return
        }

        val voiceApplied = req.voiceName
            ?.takeIf { it != SYNTHETIC_VI_VOICE_ID }
            ?.let { wanted ->
                try {
                    val match = cur.voices?.firstOrNull { it.name == wanted }
                    if (match != null) {
                        cur.voice = match
                        true
                    } else {
                        false
                    }
                } catch (_: Exception) {
                    false
                }
            } ?: false

        if (!voiceApplied) {
            val langOk = applyLanguageWithFallback(cur, req.langTag)
            if (!langOk) {
                activeUtteranceId = null
                val wantLang = normalizeLangCode(req.langTag)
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

        cur.setAudioAttributes(attributes)
        cur.setSpeechRate(req.rate)
        cur.setPitch(req.pitch)
        val res = cur.speak(req.text, TextToSpeech.QUEUE_FLUSH, null, req.utteranceId)
        if (res == TextToSpeech.ERROR) {
            activeUtteranceId = null
            abandonFocus()
            emitEvent(req.utteranceId, "error", error = "tts_error")
        }
    }

    private fun applyLanguageWithFallback(cur: TextToSpeech, langTag: String): Boolean {
        val wantLocale = Locale.forLanguageTag(langTag)
        val wantLang = normalizeLangCode(langTag)

        val preferredLocales = if (wantLang == "vi") {
            listOf(Locale.forLanguageTag("vi-VN"), Locale("vi"))
        } else {
            listOf(wantLocale, Locale(wantLang))
        }

        for (loc in preferredLocales) {
            val res = try {
                cur.setLanguage(loc)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            if (res >= TextToSpeech.LANG_AVAILABLE) {
                return true
            }
        }

        // Try matching an installed voice for the requested language (offline first, then network)
        val bestMatchingVoice = try {
            cur.voices.orEmpty()
                .filter { v -> classifyVoiceLang(v.locale?.language, v.name) == wantLang }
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
                cur.voice = bestMatchingVoice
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
                cur.setLanguage(loc)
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
            tts?.stop()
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
        val cur = tts
        tts = null
        if (cur != null) {
            try { cur.stop() } catch (_: Exception) {}
            try { cur.shutdown() } catch (_: Exception) {}
        }
        abandonFocus()
    }

    companion object {
        private const val MAX_UTTERANCE_CHARS = 4000
        private const val PREFS_NAME = "ttv_tts_prefs"
        private const val KEY_ENGINE = "tts_engine"
        const val GOOGLE_TTS_PACKAGE = "com.google.android.tts"
        const val SYNTHETIC_VI_VOICE_ID = "__lang_vi__"

        private val VI_NAME_MARKERS = listOf(
            "vi-vn", "vi_vn", "vietnam", "vietnamese",
            "hoaimy", "namminh", "ngochuyen", "linhsan", "vbee"
        )

        fun normalizeLangCode(raw: String?): String {
            val base = raw?.trim()?.lowercase(Locale.ROOT)
                ?.substringBefore('-')
                ?.substringBefore('_')
                .orEmpty()
            return when (base) {
                "" -> "other"
                "vi", "vie" -> "vi"
                "en", "eng" -> "en"
                "zh", "zho", "chi", "cmn" -> "zh"
                "ja", "jpn" -> "ja"
                "ko", "kor" -> "ko"
                else -> base.take(8)
            }
        }

        fun classifyVoiceLang(langRaw: String?, voiceName: String?): String {
            val norm = normalizeLangCode(langRaw)
            if (norm == "vi") return "vi"
            val name = voiceName?.lowercase(Locale.ROOT).orEmpty()
            if (name.isNotEmpty() && VI_NAME_MARKERS.any { name.contains(it) }) {
                return "vi"
            }
            return norm
        }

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
            return normalizeLangCode(langTag) != "vi"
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
