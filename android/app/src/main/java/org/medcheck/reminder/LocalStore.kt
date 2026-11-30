package org.medcheck.reminder

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }
fun JSONObject.rows(key: String): List<JSONObject> = optJSONArray(key)?.objects().orEmpty()
fun JSONObject.medicine(): JSONObject = optJSONObject("snapshot") ?: JSONObject()

class LocalStore(context: Context) {
    private val prefs = context.getSharedPreferences("medcheck", Context.MODE_PRIVATE)

    private fun key(): SecretKey = synchronized(lock) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val name = "medcheck_local_v1"
        (store.getKey(name, null) as? SecretKey) ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            }.generateKey()
    }

    private fun read(name: String): String? {
        val encoded = prefs.getString(name, null) ?: return null
        return runCatching {
            val values = encoded.split(':', limit = 2).map { Base64.decode(it, Base64.NO_WRAP) }
            Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, values[0]))
            }.doFinal(values[1]).toString(Charsets.UTF_8)
        }.getOrNull()
    }

    private fun write(name: String, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val encoded = listOf(cipher.iv, cipher.doFinal(value.toByteArray())).joinToString(":") {
            Base64.encodeToString(it, Base64.NO_WRAP)
        }
        check(prefs.edit().putString(name, encoded).commit()) { "Unable to save data on this device." }
    }

    var origin: String
        get() = prefs.getString("origin", BuildConfig.DEFAULT_ORIGIN).orEmpty()
        set(value) { prefs.edit().putString("origin", value).apply() }

    var session: String
        get() = read("session").orEmpty()
        set(value) { write("session", value) }

    var pairing: JSONObject
        get() = JSONObject(read("pair") ?: "{}")
        set(value) { write("pair", value.toString()) }

    var dashboard: JSONObject
        get() = JSONObject(read("dashboard") ?: "{}")
        set(value) { write("dashboard", value.toString()) }

    var firebase: JSONObject
        get() = JSONObject(read("firebase") ?: "{}")
        set(value) { write("firebase", value.toString()) }

    var spoken: Boolean
        get() = prefs.getBoolean("spoken", true)
        set(value) { prefs.edit().putBoolean("spoken", value).apply() }

    var privateSpeech: Boolean
        get() = prefs.getBoolean("privateSpeech", true)
        set(value) { prefs.edit().putBoolean("privateSpeech", value).apply() }

    var alarms: Boolean
        get() = prefs.getBoolean("alarms", false)
        set(value) { prefs.edit().putBoolean("alarms", value).apply() }

    var synced: Long
        get() = prefs.getLong("synced", 0L)
        set(value) { prefs.edit().putLong("synced", value).apply() }

    var registeredFcm: String
        get() = read("registeredFcm").orEmpty()
        set(value) { write("registeredFcm", value) }

    var pushEnabled: Boolean
        get() = prefs.getBoolean("pushEnabled", false)
        set(value) { prefs.edit().putBoolean("pushEnabled", value).apply() }

    fun dose(id: String) = dashboard.rows("doses").firstOrNull { it.optString("id") == id }
    fun outbox() = synchronized(lock) { JSONArray(read("outbox") ?: "[]").objects() }

    fun queue(dose: JSONObject, state: String, amount: String?) = synchronized(lock) {
        val id = dose.getString("id")
        check(outbox().none { it.optString("id") == id && !it.has("conflict") }) {
            "A report is already waiting to sync."
        }
        val event = JSONObject().put("id", id).put("version", dose.getInt("version"))
            .put("event", UUID.randomUUID().toString()).put("state", state)
            .put("amount", amount ?: JSONObject.NULL).put("reported", System.currentTimeMillis())
        write("outbox", JSONArray(outbox().filterNot { it.optString("id") == id } + event).toString())
    }

    fun resolve(event: String, error: String?) = synchronized(lock) {
        val next = outbox().mapNotNull {
            if (it.optString("event") != event) it
            else if (error != null) it.put("conflict", error)
            else null
        }
        write("outbox", JSONArray(next).toString())
    }

    fun clear() = synchronized(lock) {
        check(prefs.edit().remove("dashboard").remove("session").remove("outbox")
            .remove("pair").remove("registeredFcm").remove("synced").remove("alarms")
            .remove("pushEnabled").commit())
    }

    companion object { private val lock = Any() }
}
