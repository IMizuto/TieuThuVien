package io.tieuthuvien.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.content.ContextCompat

/**
 * Pure state/command helper for TtsPlaybackService so JVM unit tests need no Robolectric.
 */
object TtsMediaState {
    const val ACTION_UPDATE = "io.tieuthuvien.app.action.TTS_UPDATE"
    const val ACTION_STOP = "io.tieuthuvien.app.action.TTS_STOP"
    const val ACTION_CMD_PLAY = "io.tieuthuvien.app.action.TTS_CMD_PLAY"
    const val ACTION_CMD_PAUSE = "io.tieuthuvien.app.action.TTS_CMD_PAUSE"
    const val ACTION_CMD_TOGGLE = "io.tieuthuvien.app.action.TTS_CMD_TOGGLE"
    const val ACTION_CMD_PREV = "io.tieuthuvien.app.action.TTS_CMD_PREV"
    const val ACTION_CMD_NEXT = "io.tieuthuvien.app.action.TTS_CMD_NEXT"
    const val ACTION_CMD_CLOSE = "io.tieuthuvien.app.action.TTS_CMD_CLOSE"

    const val EXTRA_PLAYING = "playing"
    const val EXTRA_TITLE = "title"
    const val EXTRA_SUBTITLE = "subtitle"

    const val MAX_TITLE_LEN = 80
    const val MAX_SUBTITLE_LEN = 100

    // Android PlaybackState bitmasks (stable since API 21)
    internal const val FLAG_STOP = 1L shl 0
    internal const val FLAG_PAUSE = 1L shl 1
    internal const val FLAG_PLAY = 1L shl 2
    internal const val FLAG_SKIP_TO_PREV = 1L shl 4
    internal const val FLAG_SKIP_TO_NEXT = 1L shl 5
    internal const val FLAG_PLAY_PAUSE = 1L shl 9

    private val WHITESPACE_RE = Regex("""\s+""")

    fun normalizeTitle(raw: String?): String {
        val clean = raw?.replace(WHITESPACE_RE, " ")?.trim().orEmpty()
        if (clean.isEmpty()) return "Tiểu Thư Viện"
        return if (clean.length > MAX_TITLE_LEN) clean.take(MAX_TITLE_LEN - 1) + "…" else clean
    }

    fun normalizeSubtitle(raw: String?): String {
        val clean = raw?.replace(WHITESPACE_RE, " ")?.trim().orEmpty()
        if (clean.isEmpty()) return "Đang đọc sách"
        return if (clean.length > MAX_SUBTITLE_LEN) clean.take(MAX_SUBTITLE_LEN - 1) + "…" else clean
    }

    fun resolveCommandFromAction(intentAction: String?): String? {
        return when (intentAction) {
            ACTION_CMD_PLAY -> "play"
            ACTION_CMD_PAUSE -> "pause"
            ACTION_CMD_TOGGLE -> "toggle"
            ACTION_CMD_PREV -> "prev"
            ACTION_CMD_NEXT -> "next"
            ACTION_CMD_CLOSE -> "stop"
            else -> null
        }
    }

    fun buildSupportedActions(playing: Boolean): Long {
        val base = FLAG_PLAY_PAUSE or FLAG_SKIP_TO_PREV or FLAG_SKIP_TO_NEXT or FLAG_STOP
        return base or (if (playing) FLAG_PAUSE else FLAG_PLAY)
    }
}

/**
 * Local-first Media Foreground Service keeping TTS alive when the screen turns off.
 * Zero-log compliance (Luật 91/2025/QH15): never logs book titles or reading content.
 */
class TtsPlaybackService : Service() {
    private lateinit var notificationManager: NotificationManager
    private lateinit var audioManager: AudioManager
    private lateinit var mediaSession: MediaSession
    private var audioFocusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var noisyReceiverRegistered = false

    private var isPlaying = false
    private var curTitle = "Tiểu Thư Viện"
    private var curSubtitle = "Đang đọc sách"

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY && isPlaying) {
                actionListener?.invoke("pause")
            }
        }
    }

    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                if (isPlaying) actionListener?.invoke("pause")
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        notificationManager = getSystemService(NotificationManager::class.java)
        audioManager = getSystemService(AudioManager::class.java)
        ensureNotificationChannel()

        mediaSession = MediaSession(this, "TieuThuVienTts").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    actionListener?.invoke("play")
                }

                override fun onPause() {
                    actionListener?.invoke("pause")
                }

                override fun onSkipToPrevious() {
                    actionListener?.invoke("prev")
                }

                override fun onSkipToNext() {
                    actionListener?.invoke("next")
                }

                override fun onStop() {
                    actionListener?.invoke("stop")
                    stopSelfCleanly()
                }
            })
            isActive = true
        }

        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        audioFocusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setAcceptsDelayedFocusGain(false)
            .setOnAudioFocusChangeListener(audioFocusListener)
            .build()

        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TieuThuVien:TtsWakeLock")?.apply {
            setReferenceCounted(false)
        }

        try {
            val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("DEPRECATION")
                registerReceiver(noisyReceiver, filter)
            }
            noisyReceiverRegistered = true
        } catch (_: Exception) {
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == TtsMediaState.ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        val cmd = TtsMediaState.resolveCommandFromAction(action)
        if (cmd != null) {
            actionListener?.invoke(cmd)
            if (cmd == "stop") stopSelfCleanly()
            return START_NOT_STICKY
        }

        if (action == TtsMediaState.ACTION_UPDATE || action == null) {
            isPlaying = intent?.getBooleanExtra(TtsMediaState.EXTRA_PLAYING, false) ?: false
            curTitle = TtsMediaState.normalizeTitle(intent?.getStringExtra(TtsMediaState.EXTRA_TITLE))
            curSubtitle = TtsMediaState.normalizeSubtitle(intent?.getStringExtra(TtsMediaState.EXTRA_SUBTITLE))
            syncFocusAndWakeLock()
            updateMediaSession()
            promoteOrNotify()
        }
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseFocusAndWakeLock()
        if (noisyReceiverRegistered) {
            try {
                unregisterReceiver(noisyReceiver)
            } catch (_: Exception) {
            }
            noisyReceiverRegistered = false
        }
        if (::mediaSession.isInitialized) {
            try {
                mediaSession.isActive = false
                mediaSession.release()
            } catch (_: Exception) {
            }
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun ensureNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Đọc to sách (TTS)",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Điều khiển phát âm thanh đọc sách khi tắt màn hình"
            setShowBadge(false)
            enableVibration(false)
            enableLights(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        notificationManager.createNotificationChannel(channel)
    }

    private fun syncFocusAndWakeLock() {
        if (isPlaying) {
            audioFocusRequest?.let { req ->
                try {
                    audioManager.requestAudioFocus(req)
                } catch (_: Exception) {
                }
            }
            try {
                wakeLock?.let { wl ->
                    if (!wl.isHeld) wl.acquire(WAKE_LOCK_TIMEOUT_MS)
                }
            } catch (_: Exception) {
            }
        } else {
            releaseFocusAndWakeLock()
        }
    }

    private fun releaseFocusAndWakeLock() {
        audioFocusRequest?.let { req ->
            try {
                audioManager.abandonAudioFocusRequest(req)
            } catch (_: Exception) {
            }
        }
        try {
            wakeLock?.let { wl ->
                if (wl.isHeld) wl.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun updateMediaSession() {
        val metadata = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, curTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, curSubtitle)
            .build()
        mediaSession.setMetadata(metadata)

        val state = if (isPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
        val pbState = PlaybackState.Builder()
            .setActions(TtsMediaState.buildSupportedActions(isPlaying))
            .setState(state, PlaybackState.PLAYBACK_POSITION_UNKNOWN, if (isPlaying) 1f else 0f)
            .build()
        mediaSession.setPlaybackState(pbState)
    }

    private fun makeActionIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, TtsPlaybackService::class.java).setAction(action)
        return PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            this,
            REQ_OPEN,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val toggleIcon = if (isPlaying) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        val toggleLabel = if (isPlaying) "Tạm dừng" else "Phát"

        val prevAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_previous),
            "Trước",
            makeActionIntent(TtsMediaState.ACTION_CMD_PREV, REQ_PREV)
        ).build()
        val toggleAction = Notification.Action.Builder(
            Icon.createWithResource(this, toggleIcon),
            toggleLabel,
            makeActionIntent(TtsMediaState.ACTION_CMD_TOGGLE, REQ_TOGGLE)
        ).build()
        val nextAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_next),
            "Sau",
            makeActionIntent(TtsMediaState.ACTION_CMD_NEXT, REQ_NEXT)
        ).build()
        val closeAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "Đóng",
            makeActionIntent(TtsMediaState.ACTION_CMD_CLOSE, REQ_CLOSE)
        ).build()

        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle(curTitle)
            .setContentText(curSubtitle)
            .setContentIntent(contentPi)
            .setOngoing(isPlaying)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .addAction(prevAction)
            .addAction(toggleAction)
            .addAction(nextAction)
            .addAction(closeAction)
            .setStyle(
                Notification.MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun promoteOrNotify() {
        val notification = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIF_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } else {
                startForeground(NOTIF_ID, notification)
            }
        } catch (_: Exception) {
            try {
                notificationManager.notify(NOTIF_ID, notification)
            } catch (_: Exception) {
            }
        }
    }

    private fun stopSelfCleanly() {
        isPlaying = false
        releaseFocusAndWakeLock()
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf()
    }

    companion object {
        private const val CHANNEL_ID = "ttv_tts_playback"
        private const val NOTIF_ID = 4102
        private const val WAKE_LOCK_TIMEOUT_MS = 45L * 60L * 1000L

        private const val REQ_OPEN = 100
        private const val REQ_PREV = 101
        private const val REQ_TOGGLE = 102
        private const val REQ_NEXT = 103
        private const val REQ_CLOSE = 104

        @Volatile
        var actionListener: ((String) -> Unit)? = null

        fun update(context: Context, playing: Boolean, title: String, subtitle: String) {
            val intent = Intent(context, TtsPlaybackService::class.java).apply {
                action = TtsMediaState.ACTION_UPDATE
                putExtra(TtsMediaState.EXTRA_PLAYING, playing)
                putExtra(TtsMediaState.EXTRA_TITLE, title)
                putExtra(TtsMediaState.EXTRA_SUBTITLE, subtitle)
            }
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
                try {
                    context.startService(intent)
                } catch (_: Exception) {
                }
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, TtsPlaybackService::class.java))
            } catch (_: Exception) {
            }
        }
    }
}
