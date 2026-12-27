package io.tieuthuvien.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FilterInputStream
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class MainActivity : ComponentActivity(), TtvAndroidBridge.Host {

    private data class PendingSave(
        val requestId: String,
        val fileName: String,
        val tempFile: File,
        val byteCount: Long
    )

    private data class StagedDownload(
        val file: File,
        val createdAtMs: Long
    )

    private val stagedDownloads = ConcurrentHashMap<String, StagedDownload>()

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private lateinit var nativeTts: NativeTtsManager
    private lateinit var updater: Updater
    private lateinit var androidBridge: TtvAndroidBridge

    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    @Volatile
    private var updateStateJson: String = JSONObject()
        .put("status", "idle")
        .put("currentVersionCode", BuildConfig.VERSION_CODE)
        .put("currentVersionName", BuildConfig.VERSION_NAME)
        .put("progress", -1)
        .put("message", "")
        .toString()
    private var latestUpdateInfo: UpdateInfo? = null
    private var isUpdateBusy: Boolean = false
    private var waitingInstallPermission: Boolean = false
    @Volatile
    private var ttsBackgroundActive: Boolean = false
    private var notificationPermAsked: Boolean = false

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* best-effort notification permission for lock-screen controls */ }

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingSave: PendingSave? = null
    private var exitArmedUntilElapsedMs: Long = 0L

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    private val createDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val pending = pendingSave
        pendingSave = null
        if (pending == null) return@registerForActivityResult

        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        if (uri == null) {
            pending.tempFile.delete()
            dispatchJsEvent(
                EVENT_SAVE_RESULT,
                JSONObject()
                    .put("requestId", pending.requestId)
                    .put("ok", false)
                    .put("cancelled", true)
                    .put("fileName", pending.fileName)
            )
            return@registerForActivityResult
        }

        activityScope.launch {
            val savedBytes = withContext(Dispatchers.IO) {
                try {
                    val out = contentResolver.openOutputStream(uri, "wt")
                        ?: throw IllegalStateException("Không mở được nơi lưu tệp")
                    out.use { output ->
                        pending.tempFile.inputStream().use { input ->
                            input.copyTo(output)
                        }
                    }
                    pending.byteCount
                } catch (_: Exception) {
                    -1L
                } finally {
                    pending.tempFile.delete()
                }
            }
            if (savedBytes >= 0L) {
                dispatchJsEvent(
                    EVENT_SAVE_RESULT,
                    JSONObject()
                        .put("requestId", pending.requestId)
                        .put("ok", true)
                        .put("cancelled", false)
                        .put("fileName", pending.fileName)
                        .put("bytes", savedBytes)
                )
            } else {
                dispatchJsEvent(
                    EVENT_SAVE_RESULT,
                    JSONObject()
                        .put("requestId", pending.requestId)
                        .put("ok", false)
                        .put("cancelled", false)
                        .put("fileName", pending.fileName)
                        .put("error", "Không thể ghi tệp vào vị trí đã chọn")
                )
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        val bgColor = resolveWindowBackgroundColor()

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
        }

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        nativeTts = NativeTtsManager(this) { detail ->
            dispatchJsEvent(EVENT_TTS, detail)
        }
        TtsPlaybackService.actionListener = { action ->
            dispatchJsEvent(EVENT_TTS_MEDIA_ACTION, JSONObject().put("action", action))
        }
        updater = Updater(this)
        androidBridge = TtvAndroidBridge(this)

        assetLoader = WebViewAssetLoader.Builder()
            .setDomain(APP_HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                @Suppress("DEPRECATION")
                databaseEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                textZoom = 100
                builtInZoomControls = false
                displayZoomControls = false
                setSupportMultipleWindows(false)
            }
            webViewClient = createWebViewClient()
            webChromeClient = createWebChromeClient()
            addJavascriptInterface(androidBridge, "TtvAndroid")
        }

        rootContainer.addView(webView)
        setContentView(rootContainer)

        setupBackNavigation()

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(APP_START_URL)
        }

        // Silent startup update check (delayed so initial render stays instant)
        activityScope.launch {
            delay(2500L)
            if (isFinishing || isDestroyed) return@launch
            val pending = withContext(Dispatchers.IO) {
                updater.loadPendingUpdate()?.takeIf { updater.readyApk(it) != null }
            }
            if (pending != null) {
                latestUpdateInfo = pending
                publishUpdateState(
                    status = "ready",
                    message = "Bản ${pending.versionName} đã tải sẵn — chạm để cài đặt.",
                    info = pending,
                    progress = 100
                )
            } else {
                runCheckUpdate(silent = true)
            }
        }
    }

    private fun resolveWindowBackgroundColor(): Int {
        val isNight = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        return if (isNight) Color.parseColor("#120D08") else Color.parseColor("#F5EFE1")
    }

    private fun createWebViewClient(): WebViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest
        ): WebResourceResponse? {
            val url = request.url ?: return null
            if (!APP_HOST.equals(url.host, ignoreCase = true)) {
                return null
            }
            val path = url.path.orEmpty()
            if (path.startsWith(STAGED_DOWNLOAD_PREFIX)) {
                return serveStagedDownload(path.removePrefix(STAGED_DOWNLOAD_PREFIX))
            }
            val response = assetLoader.shouldInterceptRequest(url) ?: return null
            val resolvedMime = AssetMimeTypes.resolve(url.path)
            if (resolvedMime != null) {
                response.mimeType = resolvedMime
            }
            return response
        }

        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest
        ): Boolean {
            val uri = request.url ?: return false
            return when (WebViewNavigationPolicy.decide(uri.toString(), APP_HOST, request.isForMainFrame)) {
                WebViewNavAction.ALLOW_IN_WEBVIEW -> false
                WebViewNavAction.OPEN_EXTERNAL -> openExternalUri(uri)
                WebViewNavAction.BLOCK -> true
            }
        }
    }

    private fun openExternalUri(uri: Uri): Boolean {
        return try {
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "Không tìm thấy ứng dụng để mở liên kết.", Toast.LENGTH_SHORT).show()
            true
        }
    }

    private fun createWebChromeClient(): WebChromeClient = object : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams
        ): Boolean {
            this@MainActivity.filePathCallback?.onReceiveValue(null)
            this@MainActivity.filePathCallback = filePathCallback

            val allowMultiple = fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }

            return try {
                fileChooserLauncher.launch(intent)
                true
            } catch (_: ActivityNotFoundException) {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = null
                Toast.makeText(
                    this@MainActivity,
                    "Không mở được trình chọn tệp trên thiết bị.",
                    Toast.LENGTH_SHORT
                ).show()
                false
            }
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){try{return typeof window.__ttvHandleBack==='function'&&Boolean(window.__ttvHandleBack());}catch(e){return false;}})()"
                ) { result ->
                    if (isFinishing || isDestroyed) return@evaluateJavascript
                    val webHandled = result == "true"
                    if (webHandled) {
                        exitArmedUntilElapsedMs = 0L
                        return@evaluateJavascript
                    }
                    if (webView.canGoBack()) {
                        exitArmedUntilElapsedMs = 0L
                        webView.goBack()
                        return@evaluateJavascript
                    }
                    val now = SystemClock.elapsedRealtime()
                    if (BackNavigationPolicy.isExitArmed(now, exitArmedUntilElapsedMs)) {
                        exitArmedUntilElapsedMs = 0L
                        finish()
                    } else {
                        exitArmedUntilElapsedMs = now + BackNavigationPolicy.EXIT_WINDOW_MS
                        Toast.makeText(
                            this@MainActivity,
                            "Nhấn Quay lại lần nữa để thoát",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
        })
    }

    /* ---- TtvAndroidBridge.Host ---- */

    override fun onSaveFileText(
        requestId: String,
        fileName: String,
        mimeType: String,
        textContent: String
    ) {
        val bytes = textContent.toByteArray(StandardCharsets.UTF_8)
        stageAndLaunchSave(requestId, fileName, mimeType, bytes)
    }

    override fun onSaveFileBase64(
        requestId: String,
        fileName: String,
        mimeType: String,
        base64Data: String
    ) {
        activityScope.launch {
            val bytes = withContext(Dispatchers.IO) {
                try {
                    Base64.decode(base64Data, Base64.DEFAULT)
                } catch (_: IllegalArgumentException) {
                    null
                }
            }
            if (bytes == null) {
                dispatchJsEvent(
                    EVENT_SAVE_RESULT,
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", "Dữ liệu tệp xuất bị lỗi mã hóa Base64")
                )
                return@launch
            }
            stageAndLaunchSave(requestId, fileName, mimeType, bytes)
        }
    }

    private fun stageAndLaunchSave(
        requestId: String,
        fileName: String,
        mimeType: String,
        bytes: ByteArray
    ) {
        if (bytes.size > MAX_EXPORT_BYTES) {
            dispatchJsEvent(
                EVENT_SAVE_RESULT,
                JSONObject()
                    .put("requestId", requestId)
                    .put("ok", false)
                    .put("error", "Tệp xuất vượt quá giới hạn 64 MB")
            )
            return
        }
        val safeName = FileNameSanitizer.sanitize(fileName, "tieu-thu-vien.bin")
        val cleanMime = mimeType.substringBefore(';').trim().ifEmpty { "application/octet-stream" }

        activityScope.launch {
            val tempFile = withContext(Dispatchers.IO) {
                try {
                    val dir = File(cacheDir, PENDING_EXPORTS_DIR).apply { mkdirs() }
                    val f = File(dir, "${UUID.randomUUID()}.tmp")
                    f.writeBytes(bytes)
                    f
                } catch (_: Exception) {
                    null
                }
            }
            if (tempFile == null) {
                dispatchJsEvent(
                    EVENT_SAVE_RESULT,
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", "Không thể tạo tệp tạm để lưu")
                )
                return@launch
            }

            pendingSave?.tempFile?.delete()
            pendingSave = PendingSave(
                requestId = requestId,
                fileName = safeName,
                tempFile = tempFile,
                byteCount = bytes.size.toLong()
            )

            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = cleanMime
                putExtra(Intent.EXTRA_TITLE, safeName)
            }
            try {
                createDocumentLauncher.launch(intent)
            } catch (_: ActivityNotFoundException) {
                pendingSave?.tempFile?.delete()
                pendingSave = null
                dispatchJsEvent(
                    EVENT_SAVE_RESULT,
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", "Thiết bị không hỗ trợ hộp thoại lưu tệp")
                )
            }
        }
    }

    override fun onGetTtsVoicesJson(): String =
        if (::nativeTts.isInitialized) nativeTts.getVoicesJson() else "[]"

    override fun onGetTtsEnginesJson(): String =
        if (::nativeTts.isInitialized) nativeTts.getEnginesJson() else "[]"

    override fun onSetTtsEngine(enginePackage: String): Boolean =
        if (::nativeTts.isInitialized) nativeTts.setEngine(enginePackage) else false

    override fun onTtsSpeak(
        utteranceId: String,
        text: String,
        langTag: String,
        voiceName: String,
        rate: Float,
        pitch: Float
    ) {
        if (::nativeTts.isInitialized) {
            nativeTts.speak(utteranceId, text, langTag, voiceName, rate, pitch)
        }
    }

    override fun onTtsStop() {
        if (::nativeTts.isInitialized) {
            nativeTts.stop()
        }
    }

    override fun onOpenTtsSettings(): Boolean {
        runOnUiThread {
            val candidates = listOf(
                Intent("com.android.settings.TTS_SETTINGS"),
                Intent(TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA),
                Intent(Settings.ACTION_SETTINGS)
            )
            for (intent in candidates) {
                try {
                    startActivity(intent)
                    return@runOnUiThread
                } catch (_: ActivityNotFoundException) {
                } catch (_: Exception) {
                }
            }
            Toast.makeText(this, "Không mở được Cài đặt TTS trên thiết bị.", Toast.LENGTH_SHORT).show()
        }
        return true
    }

    override fun onEdgeTtsSynthesize(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val res = NativeEdgeTtsClient.synthesize(
                        text = obj.optString("text"),
                        voice = obj.optString("voice"),
                        rate = obj.optString("rate", "+0%"),
                        pitch = obj.optString("pitch", "+0Hz")
                    )
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("audioBase64", res.audioBase64)
                        .put("mime", res.mime)
                        .put("cached", res.cached)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu Edge Neural không hợp lệ")
                } catch (e: Exception) {
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không kết nối được tới Microsoft Edge Neural"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_EDGE_TTS_RESULT, resultJson)
        }
    }

    override fun onGoogleTtsSynthesize(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val res = NativeHttpBridge.fetchGoogleTts(
                        text = obj.optString("text"),
                        lang = obj.optString("lang", "vi")
                    )
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("audioBase64", res.audioBase64)
                        .put("mime", res.mime)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu Google TTS không hợp lệ")
                } catch (e: Exception) {
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không kết nối được tới Google TTS"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_GOOGLE_TTS_RESULT, resultJson)
        }
    }

    override fun onTtsMediaSessionUpdate(payloadJson: String) {
        val obj = try {
            JSONObject(payloadJson)
        } catch (_: Exception) {
            return
        }
        val active = obj.optBoolean("active", false)
        val playing = obj.optBoolean("playing", false)
        val title = obj.optString("title", "")
        val subtitle = obj.optString("subtitle", "")
        ttsBackgroundActive = active && playing
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            if (active) {
                if (
                    playing &&
                    !notificationPermAsked &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                    android.content.pm.PackageManager.PERMISSION_GRANTED
                ) {
                    notificationPermAsked = true
                    try {
                        notificationPermissionLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                    } catch (_: Exception) {
                    }
                }
                TtsPlaybackService.update(this, playing, title, subtitle)
            } else {
                TtsPlaybackService.stop(this)
            }
        }
    }

    override fun onWebDavRequest(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val req = NativeWebDavClient.WebDavRequest(
                        method = obj.optString("method"),
                        url = obj.optString("url"),
                        auth = if (obj.isNull("auth")) null else obj.optString("auth"),
                        depth = if (obj.isNull("depth")) null else obj.optString("depth"),
                        contentType = if (obj.isNull("contentType")) null else obj.optString("contentType"),
                        ifMatch = if (obj.isNull("ifMatch")) null else obj.optString("ifMatch"),
                        body = if (obj.isNull("body")) null else obj.optString("body")
                    )
                    val resp = NativeWebDavClient.execute(req)
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("body", resp.body)
                        .put("etag", resp.etag)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu WebDAV không hợp lệ")
                } catch (e: Exception) {
                    // Zero-log compliance: never attach URL, auth headers or stack trace details
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không thể kết nối máy chủ WebDAV"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_WEBDAV_RESULT, resultJson)
        }
    }

    override fun onSourceFetch(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val maxBytes = if (obj.has("maxBytes") && !obj.isNull("maxBytes")) {
                        obj.optInt("maxBytes", NativeHttpBridge.DEFAULT_MAX_BYTES)
                    } else {
                        NativeHttpBridge.DEFAULT_MAX_BYTES
                    }
                    val req = NativeHttpBridge.SourceRequest(
                        url = obj.optString("url"),
                        charset = if (obj.isNull("charset")) null else obj.optString("charset"),
                        accept = if (obj.isNull("accept")) null else obj.optString("accept"),
                        acceptLanguage = if (obj.isNull("acceptLanguage")) null else obj.optString("acceptLanguage"),
                        maxBytes = maxBytes
                    )
                    val resp = NativeHttpBridge.execute(req)
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("finalUrl", resp.finalUrl)
                        .put("contentType", resp.contentType)
                        .put("charset", resp.charset)
                        .put("body", resp.body)
                        .put("bytes", resp.bytes)
                        .put("blocked", resp.blocked)
                        .put("blockedKind", resp.blockedKind)
                        .put("blockedMessage", resp.blockedMessage)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu tải nguồn truyện không hợp lệ")
                } catch (e: Exception) {
                    // Zero-log compliance: never echo URLs, headers or stack traces
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không thể tải nội dung từ nguồn truyện"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_SOURCE_RESULT, resultJson)
        }
    }

    override fun onSourceFetchImage(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val maxBytes = if (obj.has("maxBytes") && !obj.isNull("maxBytes")) {
                        obj.optInt("maxBytes", NativeHttpBridge.DEFAULT_IMAGE_MAX_BYTES)
                    } else {
                        NativeHttpBridge.DEFAULT_IMAGE_MAX_BYTES
                    }
                    val req = NativeHttpBridge.ImageRequest(
                        url = obj.optString("url"),
                        maxBytes = maxBytes
                    )
                    val resp = NativeHttpBridge.fetchImage(req)
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("finalUrl", resp.finalUrl)
                        .put("contentType", resp.contentType)
                        .put("bytes", resp.bytes)
                        .put("base64", resp.base64)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu tải ảnh bìa không hợp lệ")
                } catch (e: Exception) {
                    // Zero-log compliance: never echo URLs, headers or stack traces
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không thể tải ảnh bìa từ nguồn ngoài"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_SOURCE_IMAGE_RESULT, resultJson)
        }
    }

    private fun pruneExpiredDownloads(nowMs: Long = System.currentTimeMillis()) {
        val expired = mutableListOf<String>()
        for ((token, staged) in stagedDownloads) {
            if (nowMs - staged.createdAtMs > STAGED_DOWNLOAD_TTL_MS || !staged.file.isFile) {
                expired.add(token)
            }
        }
        for (token in expired) {
            stagedDownloads.remove(token)?.file?.delete()
        }
    }

    private fun serveStagedDownload(token: String): WebResourceResponse {
        val notFound = {
            WebResourceResponse(
                "text/plain",
                "utf-8",
                404,
                "Not Found",
                mapOf("Cache-Control" to "no-store"),
                ByteArrayInputStream(ByteArray(0))
            )
        }
        if (!STAGED_TOKEN_RE.matches(token)) return notFound()
        val staged = stagedDownloads.remove(token) ?: return notFound()
        val file = staged.file
        if (!file.isFile) return notFound()
        return try {
            val len = file.length().toString()
            val autoDeleteStream = object : FilterInputStream(file.inputStream()) {
                override fun close() {
                    try {
                        super.close()
                    } finally {
                        file.delete()
                    }
                }
            }
            WebResourceResponse(
                "application/octet-stream",
                null,
                200,
                "OK",
                mapOf("Cache-Control" to "no-store", "Content-Length" to len),
                autoDeleteStream
            )
        } catch (_: Exception) {
            file.delete()
            notFound()
        }
    }

    override fun onSourceFetchFile(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val maxBytes = if (obj.has("maxBytes") && !obj.isNull("maxBytes")) {
                        obj.optInt("maxBytes", NativeHttpBridge.HARD_FILE_MAX_BYTES)
                    } else {
                        NativeHttpBridge.HARD_FILE_MAX_BYTES
                    }
                    val req = NativeHttpBridge.FileRequest(
                        url = obj.optString("url"),
                        maxBytes = maxBytes,
                        encodeBase64 = false
                    )
                    val resp = NativeHttpBridge.fetchFile(req)
                    var fileUrl = ""
                    if (!resp.blocked && !resp.isHtmlPage && resp.rawBytes.isNotEmpty()) {
                        pruneExpiredDownloads()
                        val token = UUID.randomUUID().toString().replace("-", "")
                        val dir = File(cacheDir, PENDING_DOWNLOADS_DIR).apply { mkdirs() }
                        val stagedFile = File(dir, "$token.bin")
                        stagedFile.writeBytes(resp.rawBytes)
                        stagedDownloads[token] = StagedDownload(stagedFile, System.currentTimeMillis())
                        fileUrl = "https://$APP_HOST$STAGED_DOWNLOAD_PREFIX$token"
                    }
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("finalUrl", resp.finalUrl)
                        .put("contentType", resp.contentType)
                        .put("fileName", resp.fileName)
                        .put("bytes", resp.bytes)
                        .put("fileUrl", fileUrl)
                        .put("blocked", resp.blocked)
                        .put("blockedKind", resp.blockedKind)
                        .put("blockedMessage", resp.blockedMessage)
                        .put("isHtmlPage", resp.isHtmlPage)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu tải tệp không hợp lệ")
                } catch (e: Exception) {
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không thể tải tệp từ nguồn ngoài"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_SOURCE_FILE_RESULT, resultJson)
        }
    }

    override fun onLlmProxyPost(requestId: String, payloadJson: String) {
        activityScope.launch {
            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val obj = JSONObject(payloadJson)
                    val url = obj.optString("url")
                    val bodyRaw = if (obj.has("body") && !obj.isNull("body")) obj.opt("body") else null
                    val bodyStr = when (bodyRaw) {
                        is String -> bodyRaw
                        is JSONObject -> bodyRaw.toString()
                        is org.json.JSONArray -> bodyRaw.toString()
                        else -> ""
                    }
                    if (bodyStr.isEmpty()) {
                        throw IllegalArgumentException("Thiếu nội dung body yêu cầu AI")
                    }
                    val headersMap = LinkedHashMap<String, String>()
                    val headersObj = obj.optJSONObject("headers")
                    if (headersObj != null) {
                        val keys = headersObj.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            if (!headersObj.isNull(k)) {
                                headersMap[k] = headersObj.optString(k, "")
                            }
                        }
                    }
                    val responseMode = obj.optString("responseMode", "text")
                    val resp = NativeHttpBridge.postLlm(
                        NativeHttpBridge.LlmRequest(
                            url = url,
                            headers = headersMap,
                            body = bodyStr,
                            responseMode = responseMode
                        )
                    )
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("contentType", resp.contentType)
                        .put("retryAfter", resp.retryAfter)
                        .put("body", resp.body)
                        .put("bodyBase64", resp.bodyBase64)
                        .put("isBinary", resp.isBinary)
                } catch (e: IllegalArgumentException) {
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "Yêu cầu AI không hợp lệ")
                } catch (e: Exception) {
                    // Zero-log compliance: never echo URLs, API keys, bodies or stack traces
                    val msg = e.message?.takeIf { it.isNotBlank() }
                        ?: "Không thể kết nối tới máy chủ AI"
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", msg)
                }
            }
            dispatchJsEvent(EVENT_LLM_RESULT, resultJson)
        }
    }

    override fun onGetUpdateStateJson(): String = updateStateJson

    override fun onCheckUpdate() {
        runOnUiThread {
            runCheckUpdate(silent = false)
        }
    }

    override fun onDownloadAndInstallUpdate() {
        runOnUiThread {
            runDownloadAndInstall()
        }
    }

    private fun publishUpdateState(
        status: String,
        message: String,
        info: UpdateInfo? = latestUpdateInfo,
        progress: Int = -1
    ) {
        val obj = JSONObject()
            .put("status", status)
            .put("currentVersionCode", BuildConfig.VERSION_CODE)
            .put("currentVersionName", BuildConfig.VERSION_NAME)
            .put("remoteVersionCode", info?.versionCode ?: 0)
            .put("remoteVersionName", info?.versionName.orEmpty())
            .put("notes", info?.notes.orEmpty())
            .put("progress", progress)
            .put("message", message)
        updateStateJson = obj.toString()
        dispatchJsEvent(EVENT_UPDATE_STATUS, obj)
    }

    private fun runCheckUpdate(silent: Boolean) {
        if (isUpdateBusy || !::updater.isInitialized) return
        if (!updater.isConfigured()) {
            if (!silent) {
                publishUpdateState("error", "Chưa cấu hình địa chỉ cập nhật GitHub Releases.", info = null)
            }
            return
        }
        isUpdateBusy = true
        if (!silent) {
            publishUpdateState("checking", "Đang kiểm tra bản cập nhật mới…", info = latestUpdateInfo)
        }
        activityScope.launch {
            try {
                val found = withContext(Dispatchers.IO) { updater.checkForUpdate() }
                if (found != null) {
                    latestUpdateInfo = found
                    val ready = withContext(Dispatchers.IO) { updater.readyApk(found) != null }
                    if (ready) {
                        publishUpdateState(
                            "ready",
                            "Bản ${found.versionName} đã sẵn sàng cài đặt.",
                            info = found,
                            progress = 100
                        )
                    } else {
                        publishUpdateState(
                            "available",
                            "Có bản mới v${found.versionName} (mã ${found.versionCode}).",
                            info = found
                        )
                    }
                } else {
                    latestUpdateInfo = null
                    if (!silent) {
                        publishUpdateState(
                            "up_to_date",
                            "Bạn đang dùng phiên bản mới nhất (v${BuildConfig.VERSION_NAME}).",
                            info = null
                        )
                    }
                }
            } catch (e: Exception) {
                if (!silent) {
                    publishUpdateState(
                        "error",
                        e.message?.takeIf { it.isNotBlank() }
                            ?: "Không thể kiểm tra cập nhật lúc này (kiểm tra mạng hoặc GitHub Releases).",
                        info = null
                    )
                }
            } finally {
                isUpdateBusy = false
            }
        }
    }

    private fun runDownloadAndInstall() {
        val info = latestUpdateInfo ?: return
        if (isUpdateBusy || !::updater.isInitialized) return
        isUpdateBusy = true
        activityScope.launch {
            try {
                var apk = withContext(Dispatchers.IO) { updater.readyApk(info) }
                if (apk == null) {
                    var lastPct = -1
                    publishUpdateState("downloading", "Đang tải v${info.versionName}…", info = info, progress = 0)
                    apk = withContext(Dispatchers.IO) {
                        updater.downloadAndVerify(info) { frac ->
                            val pct = frac?.let { (it * 100f).toInt().coerceIn(0, 100) } ?: -1
                            if (pct != lastPct) {
                                lastPct = pct
                                val label = if (pct >= 0) "Đang tải v${info.versionName} ($pct%)…" else "Đang tải v${info.versionName}…"
                                publishUpdateState("downloading", label, info = info, progress = pct)
                            }
                        }
                    }
                }
                val launched = updater.installApk(apk)
                if (launched) {
                    waitingInstallPermission = false
                    publishUpdateState(
                        "ready",
                        "Đã mở trình cài đặt v${info.versionName}.",
                        info = info,
                        progress = 100
                    )
                } else {
                    waitingInstallPermission = true
                    publishUpdateState(
                        "need_permission",
                        "Vui lòng bật quyền 'Cài đặt ứng dụng không rõ nguồn gốc', sau đó quay lại và chạm 'Cài đặt bản cập nhật'.",
                        info = info,
                        progress = 100
                    )
                }
            } catch (e: Exception) {
                publishUpdateState(
                    "error",
                    e.message?.takeIf { it.isNotBlank() } ?: "Không thể tải hoặc xác thực bản cập nhật.",
                    info = info
                )
            } finally {
                isUpdateBusy = false
            }
        }
    }

    private fun dispatchJsEvent(eventName: String, detail: JSONObject) {
        if (isFinishing || isDestroyed || !::webView.isInitialized) return
        val safeName = JSONObject.quote(eventName)
        val safeDetail = detail.toString()
        val js = "window.dispatchEvent(new CustomEvent($safeName,{detail:$safeDetail}));"
        runOnUiThread {
            if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        if (::nativeTts.isInitialized) nativeTts.notifyResumed()
        if (waitingInstallPermission && ::updater.isInitialized && packageManager.canRequestPackageInstalls()) {
            waitingInstallPermission = false
            val info = latestUpdateInfo
            if (info != null) {
                activityScope.launch {
                    val ready = withContext(Dispatchers.IO) { updater.readyApk(info) != null }
                    if (ready) {
                        publishUpdateState(
                            "ready",
                            "Đã cấp quyền — chạm 'Cài đặt bản cập nhật' để cài v${info.versionName}.",
                            info = info,
                            progress = 100
                        )
                    }
                }
            }
        }
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.evaluateJavascript(
                "(function(){try{if(typeof window.__ttvFlushReadState==='function')window.__ttvFlushReadState();}catch(e){}})()",
                null
            )
            if (ttsBackgroundActive) {
                // Keep WebView timers alive so pooled <audio> & prefetch keep advancing while screen is off
                webView.resumeTimers()
            } else {
                webView.onPause()
            }
        }
        super.onPause()
    }

    override fun onDestroy() {
        ttsBackgroundActive = false
        TtsPlaybackService.actionListener = null
        TtsPlaybackService.stop(this)
        activityScope.cancel()
        pendingSave?.tempFile?.delete()
        pendingSave = null
        File(cacheDir, PENDING_EXPORTS_DIR).deleteRecursively()
        stagedDownloads.values.forEach { it.file.delete() }
        stagedDownloads.clear()
        File(cacheDir, PENDING_DOWNLOADS_DIR).deleteRecursively()
        if (::nativeTts.isInitialized) {
            nativeTts.release()
        }
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        if (::webView.isInitialized) {
            rootContainer.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    companion object {
        const val APP_HOST = "appassets.androidplatform.net"
        const val APP_START_URL = "https://$APP_HOST/assets/www/index.html"
        private const val EVENT_SAVE_RESULT = "ttv-native-save-result"
        private const val EVENT_WEBDAV_RESULT = "ttv-native-webdav-result"
        private const val EVENT_SOURCE_RESULT = "ttv-native-source-result"
        private const val EVENT_SOURCE_IMAGE_RESULT = "ttv-native-source-image-result"
        private const val EVENT_SOURCE_FILE_RESULT = "ttv-native-source-file-result"
        private const val EVENT_LLM_RESULT = "ttv-native-llm-result"
        private const val EVENT_TTS = "ttv-native-tts"
        private const val EVENT_EDGE_TTS_RESULT = "ttv-native-edge-tts-result"
        private const val EVENT_GOOGLE_TTS_RESULT = "ttv-native-gtts-result"
        private const val EVENT_TTS_MEDIA_ACTION = "ttv-native-tts-media"
        private const val EVENT_UPDATE_STATUS = "ttv-update-status"
        private const val PENDING_EXPORTS_DIR = "pending_exports"
        private const val PENDING_DOWNLOADS_DIR = "pending_downloads"
        private const val STAGED_DOWNLOAD_PREFIX = "/_ttv_dl/"
        private const val STAGED_DOWNLOAD_TTL_MS = 5 * 60 * 1000L
        private val STAGED_TOKEN_RE = Regex("^[a-f0-9]{32}$")
        private const val MAX_EXPORT_BYTES = 64 * 1024 * 1024
    }
}
