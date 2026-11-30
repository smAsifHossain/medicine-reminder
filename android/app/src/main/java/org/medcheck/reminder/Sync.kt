package org.medcheck.reminder

import android.app.Application
import android.content.Context
import android.util.Base64
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

class ApiError(val code: Int, message: String) : Exception(message)

class Api(private val store: LocalStore) {
    fun request(path: String, method: String = "GET", body: JSONObject? = null, auth: Boolean = true): JSONObject {
        val origin = store.origin
        require(validOrigin(origin)) { "Enter the HTTPS web address for Med Check." }
        val connection = URI.create("$origin/api/$path").toURL().openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            connection.requestMethod = method
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "MedCheck-Android/0.1")
            if (auth && store.session.isNotEmpty()) connection.setRequestProperty("Authorization", "Bearer " + store.session)
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            val content = (if (code in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            val result = runCatching { JSONObject(content) }.getOrDefault(JSONObject())
            if (code !in 200..299) throw ApiError(code, result.optString("error", "Server request failed ($code)."))
            return result
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        fun validOrigin(value: String): Boolean = runCatching {
            val uri = URI(value)
            uri.scheme == "https" && uri.host != null && uri.userInfo == null &&
                uri.rawPath.isNullOrEmpty() && uri.query == null && uri.fragment == null &&
                (uri.port == -1 || uri.port in 1..65535)
        }.getOrDefault(false)
    }
}

object Pairing {
    private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    fun start(store: LocalStore): String {
        val proof = encode(ByteArray(32).also { SecureRandom().nextBytes(it) })
        val challenge = encode(MessageDigest.getInstance("SHA-256").digest(proof.toByteArray()))
        val result = Api(store).request("pair/start", "POST", JSONObject().put("challenge", challenge), auth = false)
        val id = result.getString("id")
        require(Regex("[a-f0-9-]{36}").matches(id))
        store.pairing = JSONObject().put("id", id).put("proof", proof)
        return store.origin + "/?pair=" + id
    }

    fun complete(context: Context, store: LocalStore): Boolean {
        val pairing = store.pairing
        val api = Api(store)
        store.dashboard.optJSONObject("user")?.optString("id")?.takeIf { it.isNotBlank() }?.let { pairing.put("expected", it) }
        val result = api.request("pair/exchange", "POST", pairing, auth = false)
        if (result.optBoolean("pending")) return false
        store.session = result.getString("token")
        store.pairing = JSONObject()
        runCatching {
            store.firebase = api.request("config").optJSONObject("android") ?: JSONObject()
            configureFirebase(context, store.firebase)
        }
        return true
    }
}

fun configureFirebase(context: Context, config: JSONObject): Boolean {
    val existing = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
    if (existing != null && existing.options.applicationId == config.optString("appId")) return true
    existing?.delete()
    if (config.optString("appId").isBlank() || config.optString("apiKey").isBlank() ||
        config.optString("projectId").isBlank() || config.optString("messagingSenderId").isBlank()) return false
    FirebaseApp.initializeApp(context, FirebaseOptions.Builder()
        .setApplicationId(config.getString("appId")).setApiKey(config.getString("apiKey"))
        .setProjectId(config.getString("projectId")).setGcmSenderId(config.getString("messagingSenderId")).build())
    return true
}

class MedApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifications.channels(this)
        runCatching { configureFirebase(this, LocalStore(this).firebase) }
    }
}

object Sync {
    private val lock = Mutex()
    private val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    fun schedule(context: Context) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork("medcheck-periodic",
            ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).build())
    }

    fun request(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork("medcheck-sync", ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<SyncWorker>().setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build())
    }

    suspend fun refresh(context: Context): String? = withContext(Dispatchers.IO) {
        lock.withLock {
            val store = LocalStore(context)
            if (store.session.isBlank()) return@withLock null
            val api = Api(store)
            for (event in store.outbox().filterNot { it.has("conflict") }) {
                try {
                    api.request("dose", "POST", event)
                    store.resolve(event.getString("event"), null)
                } catch (error: ApiError) {
                    if (error.code !in listOf(400, 409, 410)) throw error
                    store.resolve(event.getString("event"), error.message ?: "Review the report.")
                }
            }
            store.dashboard = api.request("dashboard")
            store.synced = System.currentTimeMillis()
            Alarms.update(context)
            if (store.pushEnabled && Notifications.allowed(context)) {
                runCatching {
                    if (store.firebase.length() == 0) store.firebase = api.request("config").optJSONObject("android") ?: JSONObject()
                    if (configureFirebase(context, store.firebase)) {
                        val token = Tasks.await(FirebaseMessaging.getInstance().token, 8, TimeUnit.SECONDS)
                        if (token != store.registeredFcm || !store.dashboard.optBoolean("pushRegistered")) {
                            api.request("device", "POST", JSONObject().put("token", token))
                            store.registeredFcm = token
                        }
                    } else error("Push is waiting for deployment configuration.")
                }.exceptionOrNull()?.let { return@withLock "Your schedule synced. Guardian push is unavailable on this device." }
            } else if (store.registeredFcm.isNotEmpty()) {
                api.request("device", "DELETE")
                store.registeredFcm = ""
            }
            null
        }
    }

    suspend fun logout(context: Context) = withContext(Dispatchers.IO) {
        lock.withLock {
            val store = LocalStore(context)
            if (store.session.isNotBlank()) {
                try { Api(store).request("logout", "POST", JSONObject()) }
                catch (error: ApiError) { if (error.code != 401) throw error }
            }
            WorkManager.getInstance(context).cancelUniqueWork("medcheck-periodic")
            WorkManager.getInstance(context).cancelUniqueWork("medcheck-sync")
            Alarms.clear(context)
            context.stopService(android.content.Intent(context, SpeechAlarmService::class.java))
            store.clear()
        }
    }
}

class SyncWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = try {
        Sync.refresh(applicationContext)
        Result.success()
    } catch (error: ApiError) {
        if (error.code in listOf(401, 403)) Result.failure() else Result.retry()
    } catch (error: kotlinx.coroutines.CancellationException) {
        throw error
    } catch (_: Exception) {
        Result.retry()
    }
}
