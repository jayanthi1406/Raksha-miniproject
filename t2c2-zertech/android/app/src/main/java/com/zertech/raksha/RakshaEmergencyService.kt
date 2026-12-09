package com.zertech.raksha

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.TextView
import androidx.core.app.NotificationCompat
import kotlin.math.sqrt

/** User-enabled native shake monitor, optional overlay, and short alarm playback. */
class RakshaEmergencyService : Service(), SensorEventListener {
    companion object {
        const val ACTION_CONFIGURE = "com.zertech.raksha.CONFIGURE_EMERGENCY"
        const val ACTION_ALARM_START = "com.zertech.raksha.START_EMERGENCY_ALARM"
        const val ACTION_ALARM_STOP = "com.zertech.raksha.STOP_EMERGENCY_ALARM"
        private const val PREFS = "raksha_emergency_settings"
        private const val CHANNEL_ID = "raksha_emergency_access"
        private const val NOTIFICATION_ID = 7281
        private const val GRAVITY_FILTER = 0.8f
        private const val SHAKE_COOLDOWN_MS = 30_000L
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var sensorManager: SensorManager
    private lateinit var windowManager: WindowManager
    private var accelerometer: Sensor? = null
    private var bubble: TextView? = null
    private var toneGenerator: ToneGenerator? = null
    private var audioManager: AudioManager? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private var alarmRunnable: Runnable? = null
    private var alarmFailsafe: Runnable? = null
    private var gravityX = 0f
    private var gravityY = 0f
    private var gravityZ = 0f
    private var gravityInitialized = false
    private var lastShakePeak = 0L
    private var lastTrigger = 0L
    private var peakCount = 0
    private var registered = false
    private var alarmActive = false

    override fun onCreate() {
        super.onCreate()
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as SensorManager
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_ALARM_START -> startAlarm()
            ACTION_ALARM_STOP -> stopAlarm()
            ACTION_CONFIGURE, null -> refreshFeatures()
        }
        if (!hasEnabledFeature() && !alarmActive) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        showForegroundNotification()
        return START_STICKY
    }

    private fun settings() = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun hasEnabledFeature(): Boolean =
        settings().getBoolean("shake_enabled", false) || settings().getBoolean("bubble_enabled", false)

    private fun refreshFeatures() {
        if (settings().getBoolean("shake_enabled", false) && accelerometer != null) {
            if (!registered) {
                registered = sensorManager.registerListener(this, accelerometer, SensorManager.SENSOR_DELAY_GAME)
            }
        } else if (registered) {
            sensorManager.unregisterListener(this)
            registered = false
        }
        if (!settings().getBoolean("alarm_enabled", true)) stopAlarm()
        if (settings().getBoolean("bubble_enabled", false) && Settings.canDrawOverlays(this)) {
            showBubble()
        } else {
            removeBubble()
        }
    }

    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_ACCELEROMETER || !settings().getBoolean("shake_enabled", false)) return
        val alpha = GRAVITY_FILTER
        if (!gravityInitialized) {
            gravityX = event.values[0]
            gravityY = event.values[1]
            gravityZ = event.values[2]
            gravityInitialized = true
            return
        }
        gravityX = alpha * gravityX + (1 - alpha) * event.values[0]
        gravityY = alpha * gravityY + (1 - alpha) * event.values[1]
        gravityZ = alpha * gravityZ + (1 - alpha) * event.values[2]
        val x = event.values[0] - gravityX
        val y = event.values[1] - gravityY
        val z = event.values[2] - gravityZ
        val acceleration = sqrt(x * x + y * y + z * z)
        val sensitivity = settings().getInt("shake_sensitivity", 3).coerceIn(1, 3)
        val threshold = when (sensitivity) {
            3 -> 2.2f // High: intentionally sensitive; requires a two-peak shake gesture.
            2 -> 3.0f
            else -> 4.0f
        }
        val now = System.currentTimeMillis()
        if (now - lastTrigger < SHAKE_COOLDOWN_MS) return
        if (acceleration >= threshold && now - lastShakePeak > 100L) {
            if (lastShakePeak != 0L && now - lastShakePeak <= 1_000L) peakCount++ else peakCount = 1
            lastShakePeak = now
            if (peakCount >= 2) {
                peakCount = 0
                lastShakePeak = 0L
                lastTrigger = now
                requestSosActivation()
            }
        } else if (lastShakePeak != 0L && now - lastShakePeak > 1_000L) {
            peakCount = 0
            lastShakePeak = 0L
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

    private fun showBubble() {
        if (bubble != null || !Settings.canDrawOverlays(this)) return
        val view = TextView(this).apply {
            text = "SOS"
            contentDescription = "RAKSHA emergency SOS button"
            textSize = 14f
            setTextColor(0xFFFFFFFF.toInt())
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(0xFFE11D48.toInt())
                setStroke(dp(2), 0xFFFFB4C3.toInt())
            }
            elevation = dp(8).toFloat()
        }
        val params = WindowManager.LayoutParams(
            dp(58), dp(58),
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else WindowManager.LayoutParams.TYPE_PHONE,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            x = dp(12)
            y = 0
        }
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        var moved = false
        view.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX; downY = event.rawY
                    startX = params.x; startY = params.y; moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - downX).toInt()
                    val dy = (event.rawY - downY).toInt()
                    if (kotlin.math.abs(dx) > dp(6) || kotlin.math.abs(dy) > dp(6)) moved = true
                    if (moved) {
                        params.x = (startX - dx).coerceAtLeast(0)
                        params.y = startY + dy
                        try { windowManager.updateViewLayout(view, params) } catch (_: IllegalArgumentException) { }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) requestSosActivation()
                    true
                }
                else -> true
            }
        }
        try {
            windowManager.addView(view, params)
            bubble = view
        } catch (_: Exception) {
            bubble = null
        }
    }

    private fun removeBubble() {
        bubble?.let { try { windowManager.removeView(it) } catch (_: Exception) { } }
        bubble = null
    }

    private fun requestSosActivation() {
        // Start the bounded alarm even when Android defers the background Activity launch.
        // The shared WebView controller starts the countdown as soon as the activity is visible.
        startAlarm()
        val intent = Intent(this, MainActivity::class.java).apply {
            putExtra(MainActivity.START_SOS_EXTRA, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        getSystemService(NotificationManager::class.java).notify(
            NOTIFICATION_ID,
            buildNotification("Emergency gesture detected. Tap to open the RAKSHA SOS countdown.")
        )
        handler.postDelayed({ if (hasEnabledFeature()) showForegroundNotification() }, 6_000L)
        try {
            startActivity(intent)
        } catch (_: Exception) {
            // Android can block background activity launches; the notification remains actionable.
        }
    }

    private fun startAlarm() {
        if (!settings().getBoolean("alarm_enabled", true) || alarmActive) return
        val manager = audioManager ?: return
        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener { change ->
                    if (change < AudioManager.AUDIOFOCUS_GAIN) handler.post { stopAlarm() }
                }
                .build()
            audioFocusRequest = request
            if (manager.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return
        }
        try {
            toneGenerator = ToneGenerator(AudioManager.STREAM_ALARM, 78)
            alarmActive = true
            val beep = object : Runnable {
                override fun run() {
                    if (!alarmActive) return
                    toneGenerator?.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, 900)
                    handler.postDelayed(this, 1_000)
                }
            }
            alarmRunnable = beep
            handler.post(beep)
            val failsafe = Runnable {
                stopAlarm()
                if (!hasEnabledFeature()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
            alarmFailsafe = failsafe
            handler.postDelayed(failsafe, 8_000L)
        } catch (_: RuntimeException) {
            stopAlarm()
        }
    }

    private fun stopAlarm() {
        alarmActive = false
        alarmRunnable?.let(handler::removeCallbacks)
        alarmRunnable = null
        alarmFailsafe?.let(handler::removeCallbacks)
        alarmFailsafe = null
        toneGenerator?.stopTone()
        toneGenerator?.release()
        toneGenerator = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) audioFocusRequest?.let { audioManager?.abandonAudioFocusRequest(it) }
        audioFocusRequest = null
    }

    private fun showForegroundNotification() {
        val notification = buildNotification(
            if (alarmActive) "Emergency countdown active. Return to RAKSHA to cancel."
            else "Emergency access is enabled. Android may restrict background shake alerts."
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(message: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            putExtra(MainActivity.OPEN_EMERGENCY_EXTRA, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val pendingIntent = PendingIntent.getActivity(
            this, 7282, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_sos_access)
            .setContentTitle("RAKSHA Emergency Access")
            .setContentText(message)
            .setContentIntent(pendingIntent)
            .setOngoing(hasEnabledFeature() || alarmActive)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "RAKSHA emergency access", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    override fun onDestroy() {
        if (registered) sensorManager.unregisterListener(this)
        registered = false
        removeBubble()
        stopAlarm()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
