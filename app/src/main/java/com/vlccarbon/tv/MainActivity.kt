package com.vlccarbon.tv

import android.annotation.SuppressLint
import android.graphics.Color
import android.graphics.SurfaceTexture
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import org.videolan.libvlc.LibVLC
import org.videolan.libvlc.Media
import org.videolan.libvlc.MediaPlayer
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : AppCompatActivity(), TextureView.SurfaceTextureListener {

    private lateinit var rootLayout: FrameLayout
    private lateinit var textureView: TextureView
    private lateinit var webView: WebView

    private var libVlc: LibVLC? = null
    private var mediaPlayer: MediaPlayer? = null
    private var pairingServer: TvPairingServer? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newCachedThreadPool()
    private val activeRequests = ConcurrentHashMap<String, AtomicBoolean>()

    @Volatile private var isPlayerActive = false
    @Volatile private var isInputFocused = false
    @Volatile private var pendingResumeMs: Long = 0L
    @Volatile private var resumeApplied = false
    @Volatile private var currentTitle: String = "VLC Carbon TV"
    @Volatile private var currentSubtitle: String = ""
    @Volatile private var lastEmitTimeMs: Long = 0L

    private val progressTicker = object : Runnable {
        override fun run() {
            val mp = mediaPlayer
            if (isPlayerActive && mp != null) {
                val pos = mp.time.coerceAtLeast(0L)
                val dur = mp.length.coerceAtLeast(0L)
                val playing = mp.isPlaying
                val seekable = mp.isSeekable

                if (pendingResumeMs > 5000L && !resumeApplied && seekable && dur > 0L) {
                    if (pos < pendingResumeMs - 4000L) {
                        mp.time = pendingResumeMs.coerceAtMost((dur - 3000L).coerceAtLeast(0L))
                    }
                    resumeApplied = true
                }

                val payload = JSONObject().apply {
                    put("timeMs", pos)
                    put("durationMs", dur)
                    put("isPlaying", playing)
                    put("isSeekable", seekable)
                }
                emitJs("window.__onPlayerTick && window.__onPlayerTick($payload)")
            }
            mainHandler.postDelayed(this, 500L)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }

        textureView = TextureView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            surfaceTextureListener = this@MainActivity
            visibility = View.GONE
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.BLACK)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(CarbonBridge(), "CarbonNative")
            isFocusable = true
            isFocusableInTouchMode = true
        }

        rootLayout.addView(textureView)
        rootLayout.addView(webView)
        setContentView(rootLayout)

        initVlc()

        MediaPlaybackService.onRemoteAction = { action ->
            mainHandler.post {
                when (action) {
                    "play" -> { mediaPlayer?.play(); updateServiceState(true) }
                    "pause" -> { mediaPlayer?.pause(); updateServiceState(false) }
                    "toggle" -> togglePlayPause()
                    "next" -> emitJs("window.__onTvKey && window.__onTvKey('NEXT')")
                    "prev" -> emitJs("window.__onTvKey && window.__onTvKey('PREV')")
                    "stop" -> {
                        stopPlaybackInternal()
                        emitJs("window.__onPlayerStopped && window.__onPlayerStopped()")
                    }
                }
            }
        }

        webView.loadUrl("file:///android_asset/index.html")
        mainHandler.post(progressTicker)
    }

    private fun initVlc() {
        val args = arrayListOf(
            "--aout=opensles",
            "--audio-time-stretch",
            "--network-caching=1500",
            "--file-caching=1500",
            "--drop-late-frames",
            "--skip-frames"
        )
        libVlc = LibVLC(this, args)
        mediaPlayer = MediaPlayer(libVlc).apply {
            setEventListener { ev ->
                when (ev.type) {
                    MediaPlayer.Event.Playing -> {
                        mainHandler.post {
                            updateServiceState(true)
                            emitJs("window.__onPlayerEvent && window.__onPlayerEvent('playing')")
                            emitTracksAndChapters()
                        }
                    }
                    MediaPlayer.Event.Paused -> {
                        mainHandler.post {
                            updateServiceState(false)
                            emitJs("window.__onPlayerEvent && window.__onPlayerEvent('paused')")
                        }
                    }
                    MediaPlayer.Event.Buffering -> {
                        val now = System.currentTimeMillis()
                        if (now - lastEmitTimeMs > 250L) {
                            lastEmitTimeMs = now
                            val pct = ev.buffering.toInt()
                            mainHandler.post {
                                emitJs("window.__onPlayerBuffering && window.__onPlayerBuffering($pct)")
                            }
                        }
                    }
                    MediaPlayer.Event.EndReached -> {
                        mainHandler.post {
                            emitJs("window.__onPlayerEvent && window.__onPlayerEvent('ended')")
                        }
                    }
                    MediaPlayer.Event.EncounteredError -> {
                        mainHandler.post {
                            emitJs("window.__onPlayerEvent && window.__onPlayerEvent('error')")
                        }
                    }
                }
            }
        }
    }

    private fun attachVideoSurface() {
        val mp = mediaPlayer ?: return
        val vout = mp.vlcVout
        if (!vout.areViewsAttached() && textureView.isAvailable) {
            vout.setVideoView(textureView)
            vout.attachViews()
            vout.setWindowSize(textureView.width.coerceAtLeast(1), textureView.height.coerceAtLeast(1))
        }
    }

    private fun detachVideoSurface() {
        val mp = mediaPlayer ?: return
        val vout = mp.vlcVout
        if (vout.areViewsAttached()) {
            vout.detachViews()
        }
    }

    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
        if (isPlayerActive) {
            attachVideoSurface()
            mediaPlayer?.vlcVout?.setWindowSize(width, height)
        }
    }

    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
        mediaPlayer?.vlcVout?.setWindowSize(width, height)
    }

    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
        detachVideoSurface()
        return true
    }

    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit

    private fun startPlaybackInternal(url: String, title: String, subtitle: String, startMs: Long) {
        val vlc = libVlc ?: return
        val mp = mediaPlayer ?: return

        isPlayerActive = true
        currentTitle = title
        currentSubtitle = subtitle
        pendingResumeMs = startMs.coerceAtLeast(0L)
        resumeApplied = false

        textureView.visibility = View.VISIBLE
        webView.setBackgroundColor(Color.TRANSPARENT)
        if (textureView.isAvailable) {
            attachVideoSurface()
        }

        mp.stop()
        val media = Media(vlc, Uri.parse(url)).apply {
            setHWDecoderEnabled(true, false)
            addOption(":network-caching=1500")
            if (startMs > 5000L) {
                addOption(":start-time=${startMs / 1000L}")
            }
        }
        mp.media = media
        media.release()
        mp.play()
        updateServiceState(true)
    }

    private fun stopPlaybackInternal() {
        isPlayerActive = false
        pendingResumeMs = 0L
        resumeApplied = false
        runCatching { mediaPlayer?.stop() }
        detachVideoSurface()
        textureView.visibility = View.GONE
        webView.setBackgroundColor(Color.BLACK)
        MediaPlaybackService.stop(this)
    }

    private fun togglePlayPause() {
        val mp = mediaPlayer ?: return
        if (mp.isPlaying) {
            mp.pause()
            updateServiceState(false)
        } else {
            mp.play()
            updateServiceState(true)
        }
    }

    private fun updateServiceState(isPlaying: Boolean) {
        if (isPlayerActive) {
            MediaPlaybackService.startOrUpdate(this, currentTitle, currentSubtitle, isPlaying)
        }
    }

    private fun emitTracksAndChapters() {
        val mp = mediaPlayer ?: return
        val audioArr = JSONArray()
        mp.audioTracks?.forEach { t ->
            audioArr.put(JSONObject().apply {
                put("id", t.id)
                put("name", t.name ?: "Audio ${t.id}")
            })
        }
        val subArr = JSONArray()
        mp.spuTracks?.forEach { t ->
            subArr.put(JSONObject().apply {
                put("id", t.id)
                put("name", t.name ?: "Subtitle ${t.id}")
            })
        }
        val chapArr = JSONArray()
        runCatching {
            mp.getChapters(-1)?.forEach { c ->
                chapArr.put(JSONObject().apply {
                    put("name", c.name ?: "")
                    put("startMs", c.timeOffset)
                    put("durationMs", c.duration)
                })
            }
        }
        val data = JSONObject().apply {
            put("audio", audioArr)
            put("subtitles", subArr)
            put("currentAudio", mp.audioTrack)
            put("currentSubtitle", mp.spuTrack)
            put("chapters", chapArr)
        }
        emitJs("window.__onTracksAndChapters && window.__onTracksAndChapters($data)")
    }

    private fun emitJs(script: String) {
        mainHandler.post {
            webView.evaluateJavascript(script, null)
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            val code = event.keyCode
            if (isInputFocused) {
                if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
                    emitJs("window.__onTvKey && window.__onTvKey('BACK')")
                    return true
                }
                return super.dispatchKeyEvent(event)
            }
            val keyName = when (code) {
                KeyEvent.KEYCODE_DPAD_UP -> "UP"
                KeyEvent.KEYCODE_DPAD_DOWN -> "DOWN"
                KeyEvent.KEYCODE_DPAD_LEFT -> "LEFT"
                KeyEvent.KEYCODE_DPAD_RIGHT -> "RIGHT"
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "SELECT"
                KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_ESCAPE -> "BACK"
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_SPACE -> "PLAY_PAUSE"
                KeyEvent.KEYCODE_MEDIA_PLAY -> "PLAY"
                KeyEvent.KEYCODE_MEDIA_PAUSE -> "PAUSE"
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> "FF"
                KeyEvent.KEYCODE_MEDIA_REWIND -> "REW"
                KeyEvent.KEYCODE_MEDIA_NEXT -> "NEXT"
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> "PREV"
                else -> null
            }
            if (keyName != null) {
                emitJs("window.__onTvKey && window.__onTvKey('$keyName')")
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onPause() {
        super.onPause()
        pairingServer?.stop()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(progressTicker)
        pairingServer?.stop()
        activeRequests.values.forEach { it.set(true) }
        activeRequests.clear()
        stopPlaybackInternal()
        runCatching { mediaPlayer?.release() }
        runCatching { libVlc?.release() }
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    inner class CarbonBridge {

        @JavascriptInterface
        fun setInputFocused(focused: Boolean) {
            isInputFocused = focused
        }

        @JavascriptInterface
        fun exitApp() {
            mainHandler.post { finish() }
        }

        @JavascriptInterface
        fun startPairingServer(): String {
            if (pairingServer == null) {
                pairingServer = TvPairingServer { payload ->
                    emitJs("window.__onTvPairPayload && window.__onTvPairPayload($payload)")
                }
            }
            return runCatching { pairingServer!!.start().toString() }
                .getOrElse { JSONObject().put("error", it.message ?: "Failed to start pairing server").toString() }
        }

        @JavascriptInterface
        fun stopPairingServer() {
            pairingServer?.stop()
        }

        @JavascriptInterface
        fun discoverServers(reqId: String) {
            val cancelFlag = AtomicBoolean(false)
            activeRequests[reqId] = cancelFlag
            ioExecutor.execute {
                val servers = JellyfinDiscovery.discover(2500, cancelFlag)
                activeRequests.remove(reqId)
                if (!cancelFlag.get()) {
                    emitJs("window.__onDiscoveryResult && window.__onDiscoveryResult(${JSONObject.quote(reqId)}, $servers)")
                }
            }
        }

        @JavascriptInterface
        fun cancelRequest(reqId: String) {
            activeRequests.remove(reqId)?.set(true)
        }

        @JavascriptInterface
        fun nativeFetch(reqId: String, method: String, urlStr: String, headersJson: String, body: String?) {
            val cancelFlag = AtomicBoolean(false)
            activeRequests[reqId] = cancelFlag
            ioExecutor.execute {
                var conn: HttpURLConnection? = null
                try {
                    val url = URL(urlStr)
                    conn = (url.openConnection() as HttpURLConnection).apply {
                        requestMethod = method
                        connectTimeout = 7000
                        readTimeout = 10000
                        doInput = true
                        val hdrs = runCatching { JSONObject(headersJson) }.getOrNull()
                        hdrs?.keys()?.forEach { k ->
                            setRequestProperty(k, hdrs.optString(k))
                        }
                        if (body != null && (method == "POST" || method == "PUT" || method == "DELETE")) {
                            doOutput = true
                            OutputStreamWriter(outputStream, Charsets.UTF_8).use { it.write(body) }
                        }
                    }

                    if (cancelFlag.get()) return@execute

                    val code = conn.responseCode
                    val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                    val respText = if (stream != null) {
                        BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
                    } else ""

                    if (cancelFlag.get()) return@execute
                    val resObj = JSONObject().apply {
                        put("ok", code in 200..299)
                        put("status", code)
                        put("body", respText)
                    }
                    emitJs("window.__onNativeFetch && window.__onNativeFetch(${JSONObject.quote(reqId)}, $resObj)")
                } catch (e: Exception) {
                    if (!cancelFlag.get()) {
                        val errObj = JSONObject().apply {
                            put("ok", false)
                            put("status", 0)
                            put("error", e.message ?: "Network error")
                        }
                        emitJs("window.__onNativeFetch && window.__onNativeFetch(${JSONObject.quote(reqId)}, $errObj)")
                    }
                } finally {
                    activeRequests.remove(reqId)
                    runCatching { conn?.disconnect() }
                }
            }
        }

        @JavascriptInterface
        fun playMedia(url: String, title: String, subtitle: String, startMs: Long) {
            mainHandler.post { startPlaybackInternal(url, title, subtitle, startMs) }
        }

        @JavascriptInterface
        fun stopMedia() {
            mainHandler.post { stopPlaybackInternal() }
        }

        @JavascriptInterface
        fun togglePlay() {
            mainHandler.post { togglePlayPause() }
        }

        @JavascriptInterface
        fun seekTo(ms: Long) {
            mainHandler.post {
                val mp = mediaPlayer ?: return@post
                if (mp.isSeekable) {
                    val dur = mp.length
                    val target = if (dur > 0) ms.coerceIn(0L, (dur - 1500L).coerceAtLeast(0L)) else ms.coerceAtLeast(0L)
                    mp.time = target
                }
            }
        }

        @JavascriptInterface
        fun seekBy(deltaMs: Long) {
            mainHandler.post {
                val mp = mediaPlayer ?: return@post
                if (mp.isSeekable) {
                    val target = (mp.time + deltaMs).coerceAtLeast(0L)
                    val dur = mp.length
                    mp.time = if (dur > 0) target.coerceAtMost((dur - 1500L).coerceAtLeast(0L)) else target
                }
            }
        }

        @JavascriptInterface
        fun setAudioTrack(id: Int) {
            mainHandler.post {
                mediaPlayer?.audioTrack = id
                emitTracksAndChapters()
            }
        }

        @JavascriptInterface
        fun setSubtitleTrack(id: Int) {
            mainHandler.post {
                mediaPlayer?.spuTrack = id
                emitTracksAndChapters()
            }
        }

        @JavascriptInterface
        fun refreshTracks() {
            mainHandler.post { emitTracksAndChapters() }
        }
    }
}
