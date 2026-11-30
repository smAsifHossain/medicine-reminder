package org.medcheck.reminder

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

class MainActivity : ComponentActivity() {
    private lateinit var store: LocalStore
    private var snapshot by mutableStateOf(JSONObject())
    private var reports by mutableStateOf<List<JSONObject>>(emptyList())
    private var session by mutableStateOf(false)
    private var waiting by mutableStateOf(false)
    private var reference by mutableStateOf("")
    private var notice by mutableStateOf("")
    private var busy by mutableStateOf(false)
    private var showingInbox by mutableStateOf(false)
    private var notificationReady by mutableStateOf(false)
    private var exactReady by mutableStateOf(false)
    private var alarmEnabled by mutableStateOf(false)
    private var spokenEnabled by mutableStateOf(true)
    private var privateSpeech by mutableStateOf(true)
    private var pushEnabled by mutableStateOf(false)

    // This activity uses Compose directly and has no Fragment dependency.
    @SuppressLint("InvalidFragmentVersionForActivityResult")
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        readLocal()
        if (it) refresh()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        store = LocalStore(this)
        showingInbox = intent.getBooleanExtra("guardian", false) || intent.hasExtra("alert_id")
        readLocal()
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Color(0xFF23614D), surface = Color(0xFFF0F5F2))) {
                Surface(Modifier.fillMaxSize()) { Screen() }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra("guardian", false) || intent.hasExtra("alert_id")) showingInbox = true
    }

    override fun onResume() {
        super.onResume()
        readLocal()
        if (waiting) finishPairing()
        else if (session) {
            Alarms.update(this)
            Sync.schedule(this)
            refresh()
        }
    }

    private fun readLocal() {
        snapshot = store.dashboard
        reports = store.outbox()
        session = store.session.isNotBlank()
        reference = store.pairing.optString("id").take(8).uppercase()
        waiting = reference.isNotBlank()
        notificationReady = Notifications.allowed(this)
        exactReady = Alarms.exact(this)
        alarmEnabled = store.alarms
        spokenEnabled = store.spoken
        privateSpeech = store.privateSpeech
        pushEnabled = store.pushEnabled
    }

    private fun runAction(action: suspend () -> Unit) {
        if (busy) return
        lifecycleScope.launch {
            busy = true
            try { action() }
            catch (error: CancellationException) { throw error }
            catch (error: ApiError) {
                notice = if (error.code == 401) "Your session expired. Reconnect your account to sync." else error.message.orEmpty()
            }
            catch (_: Exception) { notice = "Could not finish the request. Check your connection and try again." }
            finally {
                readLocal()
                busy = false
            }
        }
    }

    private fun refresh() = runAction {
        notice = Sync.refresh(this) ?: ""
    }

    private fun startPairing(origin: String) = runAction {
        val cleanOrigin = origin.trim().trimEnd('/')
        if (!Api.validOrigin(cleanOrigin)) {
            notice = "Enter the HTTPS address for the deployed web app."
            return@runAction
        }
        if (store.origin != cleanOrigin) store.clear()
        store.origin = cleanOrigin
        val link = withContext(Dispatchers.IO) { Pairing.start(store) }
        notice = "Approve the matching reference in your browser, then return here."
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)))
    }

    private fun finishPairing() = runAction {
        if (!waiting) return@runAction
        try {
            val connected = withContext(Dispatchers.IO) { Pairing.complete(this@MainActivity, store) }
            if (!connected) {
                notice = "Approve the reference in the browser first."
                return@runAction
            }
            Sync.schedule(this)
            notice = Sync.refresh(this) ?: "Account connected."
        } catch (error: ApiError) {
            if (error.code in listOf(409, 410)) store.pairing = JSONObject()
            throw error
        }
    }

    private fun record(dose: JSONObject, state: String, amount: String?) {
        try {
            store.queue(dose, state, amount)
            stopService(Intent(this, SpeechAlarmService::class.java))
            getSystemService(NotificationManager::class.java).cancel(Notifications.ALARM_ID)
            readLocal()
            notice = "Saved on this device. The report will sync when connected."
            Sync.request(this)
            refresh()
        } catch (error: Exception) {
            notice = error.message ?: "Could not save this report."
        }
    }

    private fun openWeb() {
        if (Api.validOrigin(store.origin)) startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(store.origin)))
    }

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
    }

    @OptIn(ExperimentalLayoutApi::class)
    @Composable
    private fun Screen() {
        var origin by remember { mutableStateOf(store.origin) }
        var doseDialog by remember { mutableStateOf<JSONObject?>(null) }
        var confirmLogout by remember { mutableStateOf(false) }
        var now by remember { mutableStateOf(System.currentTimeMillis()) }
        LaunchedEffect(Unit) {
            while (true) {
                delay(30000)
                now = System.currentTimeMillis()
                readLocal()
            }
        }
        LazyColumn(
            Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).padding(horizontal = 18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                Text("Med Check", style = MaterialTheme.typography.headlineLarge, modifier = Modifier.padding(top = 16.dp))
                Text("Medication reminders and guardian check-ins", style = MaterialTheme.typography.bodyMedium)
            }
            if (notice.isNotBlank()) item { Text(notice, color = MaterialTheme.colorScheme.primary) }
            if (!session) {
                item {
                    Card {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Text("Connect your account", style = MaterialTheme.typography.titleLarge)
                            OutlinedTextField(value = origin, onValueChange = { origin = it }, singleLine = true,
                                label = { Text("Web app HTTPS address") }, modifier = Modifier.fillMaxWidth())
                            Button(onClick = { startPairing(origin) }, enabled = !busy) { Text("Continue with Google") }
                            if (waiting) {
                                Text("Device reference: $reference")
                                OutlinedButton(onClick = { finishPairing() }, enabled = !busy) { Text("Finish connecting") }
                            }
                        }
                    }
                }
                return@LazyColumn
            }
            item {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { showingInbox = false }) { Text("Doses") }
                    Button(onClick = { showingInbox = true }) { Text("Guardian inbox") }
                    OutlinedButton(onClick = { refresh() }, enabled = !busy) { Text("Sync now") }
                }
                if (store.synced > 0) Text("Last synced " + showTime(store.synced), style = MaterialTheme.typography.bodySmall)
                if (!snapshot.optBoolean("schedulerHealthy")) Text("Guardian checks may be delayed. Check the web dashboard.")
                val conflicts = reports.count { it.has("conflict") }
                if (conflicts > 0) Text("$conflicts saved report(s) need review. Open the affected dose below or review it on the web.")
            }
            if (!showingInbox) {
                item { SettingsCard() }
                val doses = snapshot.rows("doses").filter {
                    it.optLong("due") in (now - 3 * 86400000L)..(now + 2 * 86400000L) ||
                        reports.any { report -> report.optString("id") == it.optString("id") }
                }.sortedWith(compareBy<JSONObject> { it.optLong("due") < now - 86400000L }.thenBy { it.optLong("due") })
                if (doses.isEmpty()) item { Text("No doses in this window. Use the web dashboard to add a schedule.") }
                items(doses, key = { it.getString("id") }) { dose ->
                    val report = reports.firstOrNull { it.optString("id") == dose.getString("id") }
                    Card {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            val med = dose.medicine()
                            val state = dose.optString("state")
                            val due = dose.optLong("due")
                            val deadline = dose.optLong("deadline")
                            Text(med.optString("name"), style = MaterialTheme.typography.titleMedium)
                            Text("${med.optString("amount")} ${med.optString("unit")} · " + showTime(due))
                            val label = when {
                                report?.has("conflict") == true -> report.optString("conflict")
                                report != null -> "Pending sync"
                                state == "taken" -> "Reported taken"
                                state == "skipped" -> "Reported skipped"
                                now < due -> "Upcoming"
                                now >= deadline -> "Unconfirmed"
                                else -> "Due"
                            }
                            Text(label, color = MaterialTheme.colorScheme.primary)
                            if (state == "taken" && !dose.isNull("amount")) Text("Reported amount: ${dose.optString("amount")} ${med.optString("unit")}")
                            if (due <= now && (report == null || report.has("conflict"))) {
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(onClick = { doseDialog = dose }) {
                                        Text(if (state == "pending") "Record" else "Correct report")
                                    }
                                    if (state == "pending" && alarmEnabled && now + 600000 < deadline) {
                                        OutlinedButton(onClick = {
                                            stopService(Intent(this@MainActivity, SpeechAlarmService::class.java))
                                            notice = if (Alarms.snooze(this@MainActivity, dose)) "Snoozed for 10 minutes." else "This dose can no longer be snoozed."
                                        }) { Text("Snooze 10 min") }
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                item { PushCard() }
                val alerts = snapshot.rows("alerts")
                if (alerts.isEmpty()) item { Text("No alerts.") }
                items(alerts, key = { it.getString("id") }) { alert ->
                    Card {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            val title = when {
                                alert.isNull("due") -> "Test alert"
                                alert.optString("state") == "skipped" -> "Dose reported skipped"
                                alert.optString("state") == "taken" -> "Intake reported after alert"
                                else -> "Dose not confirmed"
                            }
                            Text(title, style = MaterialTheme.typography.titleMedium)
                            if (!alert.isNull("due")) Text(alert.optString("patient_name") + " · " + showTime(alert.getLong("due")))
                            if (!alert.isNull("followup")) Text("Check-in recorded " + showTime(alert.getLong("followup")))
                            else if (!alert.isNull("acknowledged")) Text("Acknowledged " + showTime(alert.getLong("acknowledged")))
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (alert.isNull("acknowledged")) {
                                    OutlinedButton(onClick = { ack(alert, false) }, enabled = !busy) { Text("Acknowledge") }
                                }
                                if (!alert.isNull("due") && alert.isNull("followup") && alert.optString("state") != "taken") {
                                    Button(onClick = { ack(alert, true) }, enabled = !busy) { Text("Record check-in") }
                                }
                            }
                        }
                    }
                }
            }
            item {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(bottom = 20.dp)) {
                    OutlinedButton(onClick = { openWeb() }) { Text("Open web dashboard") }
                    TextButton(onClick = { confirmLogout = true }) { Text("Sign out") }
                    if (notice.startsWith("Your session expired")) {
                        TextButton(onClick = { startPairing(store.origin) }) { Text("Reconnect account") }
                        if (waiting) TextButton(onClick = { finishPairing() }) { Text("Finish connecting $reference") }
                    }
                }
            }
        }

        doseDialog?.let { dose ->
            val med = dose.medicine()
            var amount by remember(dose) { mutableStateOf(if (dose.isNull("amount")) med.optString("amount") else dose.optString("amount")) }
            var skip by remember(dose) { mutableStateOf(false) }
            val valid = Regex("(0|[1-9][0-9]{0,4})(\\.[0-9]{1,4})?").matches(amount) && (amount.toDoubleOrNull() ?: 0.0) > 0
            AlertDialog(onDismissRequest = { doseDialog = null },
                title = { Text(med.optString("name")) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Scheduled amount: ${med.optString("amount")} ${med.optString("unit")}")
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Switch(checked = skip, onCheckedChange = { skip = it }, modifier = Modifier.padding(end = 8.dp))
                            Text("Report skipped")
                        }
                        if (!skip) OutlinedTextField(value = amount, onValueChange = { amount = it }, singleLine = true,
                            label = { Text("Amount taken (${med.optString("unit")})") })
                    }
                },
                confirmButton = { Button(enabled = skip || valid, onClick = {
                    record(dose, if (skip) "skipped" else "taken", if (skip) null else amount)
                    doseDialog = null
                }) { Text("Save dose report") } },
                dismissButton = { TextButton(onClick = { doseDialog = null }) { Text("Cancel") } })
        }
        if (confirmLogout) AlertDialog(onDismissRequest = { confirmLogout = false },
            title = { Text("Sign out of this device?") },
            text = { Text(if (reports.isEmpty()) "This removes the saved schedule and cancels this phone’s alarms."
                else "Unsynced dose reports on this phone will be deleted, and its alarms will stop.") },
            confirmButton = { Button(onClick = {
                confirmLogout = false
                runAction { Sync.logout(this@MainActivity); notice = "Signed out." }
            }) { Text("Sign out") } },
            dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("Cancel") } })
    }

    @OptIn(ExperimentalLayoutApi::class)
    @Composable
    private fun SettingsCard() {
        Card {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Patient alarms", style = MaterialTheme.typography.titleMedium)
                Setting("Schedule alarms on this phone", alarmEnabled) {
                    store.alarms = it
                    if (it) Alarms.update(this@MainActivity, reset = true) else {
                        Alarms.clear(this@MainActivity)
                        stopService(Intent(this@MainActivity, SpeechAlarmService::class.java))
                    }
                    readLocal()
                }
                Setting("Spoken reminders", spokenEnabled) { store.spoken = it; readLocal() }
                Setting("Keep medication details private", privateSpeech) { store.privateSpeech = it; readLocal() }
                if (!exactReady) Text("Allow precise alarms for spoken reminders in the background.")
                if (!notificationReady) Text("Allow notifications to see alarms and guardian alerts.")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (!exactReady && Build.VERSION.SDK_INT >= 31) OutlinedButton(onClick = {
                        startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:$packageName")))
                    }) { Text("Allow precise alarms") }
                    if (!notificationReady) OutlinedButton(onClick = { askNotifications() }) { Text("Allow notifications") }
                    OutlinedButton(onClick = {
                        startForegroundService(Intent(this@MainActivity, SpeechAlarmService::class.java)
                            .putExtra("speech", "This is a Med Check test. You have a medication reminder."))
                    }) { Text("Play test alarm") }
                }
            }
        }
    }

    @Composable
    private fun PushCard() {
        Card {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Guardian notifications", style = MaterialTheme.typography.titleMedium)
                Setting("Use this phone for guardian push", pushEnabled) {
                    store.pushEnabled = it
                    readLocal()
                    if (it && !notificationReady) askNotifications()
                    else refresh()
                }
                Text(if (snapshot.optBoolean("pushRegistered")) "An Android device is registered for this account."
                    else "No Android device is registered. Alerts will still appear here.")
                OutlinedButton(enabled = !busy, onClick = {
                    runAction {
                        withContext(Dispatchers.IO) { Api(store).request("alert/test", "POST", JSONObject()) }
                        Sync.refresh(this@MainActivity)
                        notice = "Test alert queued. Check your notifications shortly."
                    }
                }) { Text("Queue test alert") }
            }
        }
    }

    @Composable
    private fun Setting(label: String, value: Boolean, changed: (Boolean) -> Unit) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Switch(checked = value, onCheckedChange = changed)
            Text(label)
        }
    }

    private fun ack(alert: JSONObject, followup: Boolean) = runAction {
        withContext(Dispatchers.IO) {
            Api(store).request("alert/ack", "POST", JSONObject().put("id", alert.getString("id")).put("followup", followup))
        }
        notice = Sync.refresh(this) ?: ""
    }

    private fun showTime(value: Long) = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(value))
}
