package io.tieuthuvien.app

import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * WebView JavaScript bridge exposed as `window.TtvAndroid`.
 * All heavy I/O and network operations are dispatched asynchronously by Host.
 */
class TtvAndroidBridge(private val host: Host) {

    interface Host {
        fun onSaveFileText(requestId: String, fileName: String, mimeType: String, textContent: String)
        fun onSaveFileBase64(requestId: String, fileName: String, mimeType: String, base64Data: String)
        fun onGetTtsVoicesJson(): String
        fun onGetTtsEnginesJson(): String
        fun onSetTtsEngine(enginePackage: String): Boolean
        fun onTtsSpeak(utteranceId: String, text: String, langTag: String, voiceName: String, rate: Float, pitch: Float)
        fun onTtsStop()
        fun onOpenTtsSettings(): Boolean
        fun onEdgeTtsSynthesize(requestId: String, payloadJson: String)
        fun onGoogleTtsSynthesize(requestId: String, payloadJson: String)
        fun onTtsMediaSessionUpdate(payloadJson: String)
        fun onWebDavRequest(requestId: String, payloadJson: String)
        fun onSourceFetch(requestId: String, payloadJson: String)
        fun onSourceFetchImage(requestId: String, payloadJson: String)
        fun onSourceFetchFile(requestId: String, payloadJson: String)
        fun onLlmProxyPost(requestId: String, payloadJson: String)
        fun onGetUpdateStateJson(): String
        fun onCheckUpdate()
        fun onDownloadAndInstallUpdate()
    }

    @JavascriptInterface
    fun isAndroidApp(): Boolean = true

    @JavascriptInterface
    fun getVersionJson(): String {
        return JSONObject()
            .put("versionCode", BuildConfig.VERSION_CODE)
            .put("versionName", BuildConfig.VERSION_NAME)
            .toString()
    }

    @JavascriptInterface
    fun saveFileText(requestId: String, fileName: String, mimeType: String, textContent: String) {
        host.onSaveFileText(requestId, fileName, mimeType, textContent)
    }

    @JavascriptInterface
    fun saveFileBase64(requestId: String, fileName: String, mimeType: String, base64Data: String) {
        host.onSaveFileBase64(requestId, fileName, mimeType, base64Data)
    }

    @JavascriptInterface
    fun getTtsVoicesJson(): String = host.onGetTtsVoicesJson()

    @JavascriptInterface
    fun getTtsEnginesJson(): String = host.onGetTtsEnginesJson()

    @JavascriptInterface
    fun setTtsEngine(enginePackage: String): Boolean = host.onSetTtsEngine(enginePackage)

    @JavascriptInterface
    fun ttsSpeak(utteranceId: String, text: String, langTag: String, voiceName: String, rate: Float) {
        host.onTtsSpeak(utteranceId, text, langTag, voiceName, rate, 1.0f)
    }

    @JavascriptInterface
    fun ttsSpeakWithPitch(utteranceId: String, text: String, langTag: String, voiceName: String, rate: Float, pitch: Float) {
        host.onTtsSpeak(utteranceId, text, langTag, voiceName, rate, pitch)
    }

    @JavascriptInterface
    fun ttsStop() {
        host.onTtsStop()
    }

    @JavascriptInterface
    fun openTtsSettings(): Boolean = host.onOpenTtsSettings()

    @JavascriptInterface
    fun edgeTtsSynthesize(requestId: String, payloadJson: String) {
        host.onEdgeTtsSynthesize(requestId, payloadJson)
    }

    @JavascriptInterface
    fun googleTtsSynthesize(requestId: String, payloadJson: String) {
        host.onGoogleTtsSynthesize(requestId, payloadJson)
    }

    @JavascriptInterface
    fun ttsMediaSessionUpdate(payloadJson: String) {
        host.onTtsMediaSessionUpdate(payloadJson)
    }

    @JavascriptInterface
    fun webdavRequest(requestId: String, payloadJson: String) {
        host.onWebDavRequest(requestId, payloadJson)
    }

    @JavascriptInterface
    fun sourceFetch(requestId: String, payloadJson: String) {
        host.onSourceFetch(requestId, payloadJson)
    }

    @JavascriptInterface
    fun sourceFetchImage(requestId: String, payloadJson: String) {
        host.onSourceFetchImage(requestId, payloadJson)
    }

    @JavascriptInterface
    fun sourceFetchFile(requestId: String, payloadJson: String) {
        host.onSourceFetchFile(requestId, payloadJson)
    }

    @JavascriptInterface
    fun llmProxyPost(requestId: String, payloadJson: String) {
        host.onLlmProxyPost(requestId, payloadJson)
    }

    @JavascriptInterface
    fun getUpdateStateJson(): String = host.onGetUpdateStateJson()

    @JavascriptInterface
    fun checkUpdate() {
        host.onCheckUpdate()
    }

    @JavascriptInterface
    fun downloadAndInstallUpdate() {
        host.onDownloadAndInstallUpdate()
    }
}
