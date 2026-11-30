package org.medcheck.reminder

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

object Notifications {
    const val GUARDIAN = "guardian"
    const val ALARM = "due"
    const val SPEECH = "spoken"
    const val ALARM_ID = 31

    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    fun channels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(GUARDIAN, "Guardian check-ins", NotificationManager.IMPORTANCE_HIGH))
        val alarm = NotificationChannel(ALARM, "Medication chime", NotificationManager.IMPORTANCE_HIGH).apply {
            enableVibration(true)
            setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
        }
        manager.createNotificationChannel(alarm)
        manager.createNotificationChannel(NotificationChannel(SPEECH, "Spoken alarm", NotificationManager.IMPORTANCE_DEFAULT).apply {
            setSound(null, null)
            enableVibration(true)
        })
    }

    fun build(context: Context, channel: String, title: String, body: String, guardian: Boolean = false): Notification {
        val open = PendingIntent.getActivity(context, if (guardian) 2 else 1,
            Intent(context, MainActivity::class.java).putExtra("guardian", guardian),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_med).setContentTitle(title).setContentText(body)
            .setContentIntent(open).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE)
        if (channel == SPEECH) {
            val silence = PendingIntent.getService(context, 3, Intent(context, SpeechAlarmService::class.java).setAction("silence"),
                PendingIntent.FLAG_IMMUTABLE)
            notification.addAction(Notification.Action.Builder(null, "Silence", silence).build())
        }
        return notification.build()
    }

    fun chime(context: Context) {
        if (!allowed(context)) return
        context.getSystemService(NotificationManager::class.java).notify(ALARM_ID,
            build(context, ALARM, "Medication reminder", "Open Med Check to review your dose."))
    }
}

object Alarms {
    private fun manager(context: Context) = context.getSystemService(AlarmManager::class.java)
    private fun preferences(context: Context) = context.getSharedPreferences("alarm_slots", Context.MODE_PRIVATE)

    fun exact(context: Context) = Build.VERSION.SDK_INT < 31 || manager(context).canScheduleExactAlarms()

    private fun intent(context: Context, id: String, flags: Int, exact: Boolean = false): PendingIntent? =
        PendingIntent.getBroadcast(context, 0, Intent(context, AlarmReceiver::class.java).apply {
            data = Uri.parse("medcheck://alarm/" + Uri.encode(id))
            putExtra("exact", exact)
        }, flags or PendingIntent.FLAG_IMMUTABLE)

    private fun add(context: Context, key: String, whenMs: Long) {
        val isExact = exact(context)
        val pending = intent(context, key, PendingIntent.FLAG_UPDATE_CURRENT, isExact) ?: return
        if (isExact) {
            try {
                manager(context).setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenMs, pending)
                return
            } catch (_: SecurityException) { /* Permission can change between check and scheduling. */ }
        }
        val fallback = intent(context, key, PendingIntent.FLAG_UPDATE_CURRENT) ?: return
        manager(context).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenMs, fallback)
    }

    @Synchronized
    fun update(context: Context, reset: Boolean = false) {
        val store = LocalStore(context)
        val pref = preferences(context)
        val now = System.currentTimeMillis()
        val reported = store.outbox().map { it.optString("id") }.toSet()
        val next = if (!store.alarms || store.session.isBlank()) emptySet() else store.dashboard.rows("doses")
            .filter { it.optString("state") == "pending" && it.optString("id") !in reported && it.optLong("due") > now }
            .map { "due:" + it.getLong("due") }.toSet()
        val prior = pref.getStringSet("times", emptySet()).orEmpty()
        val isExact = exact(context)
        for (old in prior - next) {
            if (old.substringAfter(':').toLongOrNull()?.let { it > now || !store.alarms } == true) {
                intent(context, old, PendingIntent.FLAG_NO_CREATE)?.let { manager(context).cancel(it); it.cancel() }
            }
        }
        val fresh = if (reset || isExact != pref.getBoolean("exact", false)) next else next - prior
        for (alarm in fresh) add(context, alarm, alarm.substringAfter(':').toLong())
        pref.edit().putStringSet("times", next).putBoolean("exact", isExact).apply()
    }

    fun snooze(context: Context, dose: JSONObject): Boolean {
        val whenMs = System.currentTimeMillis() + 10 * 60000
        if (whenMs >= dose.optLong("deadline")) return false
        val key = "snooze:" + dose.getString("id")
        add(context, key, whenMs)
        val pref = preferences(context)
        pref.edit().putStringSet("snoozes", pref.getStringSet("snoozes", emptySet()).orEmpty() + key).apply()
        return true
    }

    fun consumeSnooze(context: Context, key: String) {
        val pref = preferences(context)
        pref.edit().putStringSet("snoozes", pref.getStringSet("snoozes", emptySet()).orEmpty() - key).apply()
    }

    @Synchronized
    fun clear(context: Context) {
        val pref = preferences(context)
        val alarms = pref.getStringSet("times", emptySet()).orEmpty() + pref.getStringSet("snoozes", emptySet()).orEmpty()
        for (alarm in alarms) intent(context, alarm, PendingIntent.FLAG_NO_CREATE)?.let { manager(context).cancel(it); it.cancel() }
        pref.edit().clear().apply()
    }
}

class RecoveryReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Alarms.update(context, reset = true)
        if (LocalStore(context).session.isNotBlank()) Sync.request(context)
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val store = LocalStore(context)
        if (!store.alarms || store.session.isBlank()) return
        val key = intent.data?.lastPathSegment ?: return
        val now = System.currentTimeMillis()
        val reported = store.outbox().map { it.optString("id") }.toSet()
        val candidates = when {
            key.startsWith("due:") -> store.dashboard.rows("doses").filter { it.optLong("due").toString() == key.substringAfter(':') }
            key.startsWith("snooze:") -> {
                Alarms.consumeSnooze(context, key)
                listOfNotNull(store.dose(key.substringAfter(':')))
            }
            else -> return
        }.filter { dose ->
            dose.optString("state") == "pending" && dose.optString("id") !in reported &&
                dose.optLong("due") <= now + 5000 && now < dose.optLong("deadline")
        }
        if (candidates.isEmpty()) return
        if (!store.spoken || !intent.getBooleanExtra("exact", false)) {
            Notifications.chime(context)
            return
        }
        val message = if (store.privateSpeech || now - store.synced > 24 * 3600000L) "You have a medication reminder."
        else candidates.joinToString(" ") {
            val med = it.medicine()
            "It is time for ${med.optString("name")}. Your recorded dose is ${med.optString("amount")} ${med.optString("unit")}."
        }
        try {
            context.startForegroundService(Intent(context, SpeechAlarmService::class.java).putExtra("speech", message))
        } catch (_: IllegalStateException) { Notifications.chime(context) }
        catch (_: SecurityException) { Notifications.chime(context) }
    }
}

class SpeechAlarmService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private var engine: TextToSpeech? = null
    private var tone: ToneGenerator? = null
    private var ready = false
    private var speech = ""

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "silence" || intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        speech = intent.getStringExtra("speech") ?: return START_NOT_STICKY.also { stopSelf() }
        startForeground(Notifications.ALARM_ID, Notifications.build(this, Notifications.SPEECH,
            "Medication reminder", "Open Med Check to review your dose."))
        tone?.release()
        tone = runCatching { ToneGenerator(AudioManager.STREAM_ALARM, 80) }.getOrNull()
        tone?.startTone(ToneGenerator.TONE_PROP_BEEP2, 300)
        handler.removeCallbacksAndMessages(null)
        handler.postDelayed({ if (ready) speak() }, 450)
        if (engine == null) {
            engine = TextToSpeech(this) { status ->
                handler.postDelayed({
                    if (status != TextToSpeech.SUCCESS) fallback()
                    else {
                        ready = true
                        speak()
                    }
                }, 500)
            }
        }
        handler.postDelayed({ stopSelf() }, 35000)
        return START_NOT_STICKY
    }

    private fun speak() {
        val tts = engine ?: return fallback()
        val voice = tts.voices?.firstOrNull { !it.isNetworkConnectionRequired && it.locale.language == "en" }
            ?: return fallback()
        if (tts.setVoice(voice) != TextToSpeech.SUCCESS) return fallback()
        tts.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) = Unit
            override fun onDone(utteranceId: String?) { handler.post { stopSelf() } }
            @Deprecated("Android listener compatibility")
            override fun onError(utteranceId: String?) { handler.post { fallback() } }
        })
        if (tts.speak(speech, TextToSpeech.QUEUE_FLUSH, null, "dose") != TextToSpeech.SUCCESS) fallback()
    }

    private fun fallback() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        Notifications.chime(this)
        stopSelf()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        engine?.stop()
        engine?.shutdown()
        tone?.release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

class GuardianMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) { Sync.request(this) }
    override fun onMessageReceived(message: RemoteMessage) {
        if (!LocalStore(this).pushEnabled || !Notifications.allowed(this)) return
        val id = message.data["alert_id"] ?: return
        val notification = Notifications.build(this, Notifications.GUARDIAN,
            message.notification?.title ?: "Medication check-in", "Open the app to review.", guardian = true)
        getSystemService(NotificationManager::class.java).notify(id, 1, notification)
    }
}
