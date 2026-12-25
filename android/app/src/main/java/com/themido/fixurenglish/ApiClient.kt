package com.themido.fixurenglish

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.atomic.AtomicLong

data class ChatContextData(
    val recentMessages: List<String> = emptyList(),
    val replyTo: String? = null
) {
    fun isEmpty(): Boolean = recentMessages.isEmpty() && replyTo.isNullOrBlank()

    fun cacheFingerprint(): String {
        if (isEmpty()) return ""
        val r = replyTo?.trim().orEmpty()
        val m = recentMessages.joinToString("\u001f") { it.trim() }
        return "$r\u001e$m".hashCode().toString()
    }
}

data class CheckResult(
    val grammar: String,
    val grammarLabel: String,
    val naturalness: String,
    val naturalnessLabel: String,
    val needsChange: Boolean,
    val improved: String,
    val tone: String = "natural"
)

class ApiClientException(val messageText: String, val code: String = "error") : Exception(messageText)

object ApiClient {

    private val GRAMMAR_EN = mapOf(
        "perfect" to "Great",
        "minor" to "Minor Fix",
        "needs_fix" to "Needs Fix"
    )

    private val NATURALNESS_EN = mapOf(
        "natural" to "Natural",
        "okay" to "Okay",
        "unnatural" to "Unnatural"
    )

    private val VALID_TONES = setOf("natural", "casual", "formal")

    private val ERROR_MESSAGES_EN = mapOf(
        "unauthorized" to "Invalid access token.",
        "server_misconfigured" to "Server token is not configured.",
        "rate_limited" to "Too many requests. Please wait a few seconds.",
        "invalid_json" to "Invalid request format.",
        "empty_text" to "No text found to check.",
        "text_too_long" to "Message is too long (max 1500 characters).",
        "no_english_text" to "No English text found to check.",
        "no_providers" to "No AI providers are configured on the server.",
        "upstream_failed" to "AI service didn't respond. Please try again."
    )

    private const val PREWARM_MIN_INTERVAL_MS = 45_000L
    private const val LOCAL_CACHE_MAX = 40

    private val lastPrewarmAt = AtomicLong(0L)

    private val localCache = object : LinkedHashMap<String, CheckResult>(48, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CheckResult>?): Boolean {
            return size > LOCAL_CACHE_MAX
        }
    }

    private val endpoints: List<String> by lazy {
        BuildConfig.ENDPOINTS
            .split(",")
            .map { it.trim().trimEnd('/') }
            .filter { it.isNotEmpty() }
    }

    private val appToken: String
        get() = BuildConfig.APP_TOKEN.trim()

    private fun normalizeTone(tone: String?): String {
        val t = tone?.trim()?.lowercase().orEmpty()
        return if (t in VALID_TONES) t else "natural"
    }

    /**
     * Silently warms the TCP + TLS Keep-Alive socket to the primary endpoint while the user types.
     * Throttled to once every 45 seconds and uses HEAD /api/health (zero AI tokens).
     */
    suspend fun prewarm() = withContext(Dispatchers.IO) {
        val base = endpoints.firstOrNull() ?: return@withContext
        val now = System.currentTimeMillis()
        val prev = lastPrewarmAt.get()
        if (now - prev < PREWARM_MIN_INTERVAL_MS) return@withContext
        if (!lastPrewarmAt.compareAndSet(prev, now)) return@withContext

        var conn: HttpURLConnection? = null
        try {
            conn = (URL("$base/api/health").openConnection() as HttpURLConnection).apply {
                requestMethod = "HEAD"
                connectTimeout = 4000
                readTimeout = 4000
                setRequestProperty("Connection", "keep-alive")
            }
            conn.responseCode
            // Drain stream cleanly (if any) without calling disconnect() so the socket stays pooled
            try {
                conn.inputStream?.use { it.readBytes() }
            } catch (_: Exception) {
            }
        } catch (_: Exception) {
            conn?.disconnect()
        }
    }

    suspend fun checkHealth(): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        if (endpoints.isEmpty()) {
            return@withContext false to "Server URL is not configured."
        }
        for (base in endpoints) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$base/api/health").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 8000
                    readTimeout = 8000
                    setRequestProperty("Connection", "keep-alive")
                }
                val code = conn.responseCode
                val body = readStream(conn)
                if (code == 200) {
                    val json = JSONObject(body)
                    if (json.optBoolean("ok", false)) {
                        val providers = json.optInt("providersConfigured", 0)
                        return@withContext true to "Connected ✓ ($providers active endpoints)"
                    }
                }
            } catch (_: Exception) {
                conn?.disconnect()
            }
        }
        false to "Could not reach server. Check your internet connection."
    }

    suspend fun checkText(
        text: String,
        tone: String = "natural",
        context: ChatContextData? = null
    ): CheckResult = withContext(Dispatchers.IO) {
        if (endpoints.isEmpty()) {
            throw ApiClientException("Server URL is not configured.", "no_endpoints")
        }

        val normTone = normalizeTone(tone)
        val trimmed = text.trim()
        val ctxFp = context?.cacheFingerprint().orEmpty()
        val cacheKey = "$normTone|$ctxFp|$trimmed"

        synchronized(localCache) {
            localCache[cacheKey]?.let { return@withContext it }
        }

        val payloadJson = JSONObject()
            .put("text", trimmed)
            .put("tone", normTone)

        if (context != null && !context.isEmpty()) {
            val ctxObj = JSONObject()
            if (context.recentMessages.isNotEmpty()) {
                val arr = JSONArray()
                context.recentMessages.takeLast(4).forEach { msg ->
                    val cleaned = msg.trim().take(160)
                    if (cleaned.isNotEmpty()) arr.put(cleaned)
                }
                if (arr.length() > 0) ctxObj.put("recentMessages", arr)
            }
            val replyClean = context.replyTo?.trim()?.take(160).orEmpty()
            if (replyClean.isNotEmpty()) {
                ctxObj.put("replyTo", replyClean)
            }
            if (ctxObj.length() > 0) {
                payloadJson.put("context", ctxObj)
            }
        }

        val payload = payloadJson.toString()
        var lastError: ApiClientException? = null

        for (base in endpoints) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$base/api/check").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 8000
                    readTimeout = 14000
                    setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                    setRequestProperty("Connection", "keep-alive")
                    setRequestProperty("X-App-Token", appToken)
                }

                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(payload)
                    writer.flush()
                }

                val status = conn.responseCode
                val rawBody = readStream(conn)
                val json = try {
                    JSONObject(rawBody)
                } catch (_: Exception) {
                    lastError = ApiClientException("Invalid server response.", "bad_response")
                    continue
                }

                if (status == 200) {
                    val grammar = json.optString("grammar", "minor").lowercase()
                    val naturalness = json.optString("naturalness", "okay").lowercase()
                    val result = CheckResult(
                        grammar = grammar,
                        grammarLabel = GRAMMAR_EN[grammar] ?: "Minor Fix",
                        naturalness = naturalness,
                        naturalnessLabel = NATURALNESS_EN[naturalness] ?: "Okay",
                        needsChange = json.optBoolean("needs_change", true),
                        improved = json.optString("improved", "").trim(),
                        tone = normalizeTone(json.optString("tone", normTone))
                    )
                    synchronized(localCache) {
                        localCache[cacheKey] = result
                    }
                    lastPrewarmAt.set(System.currentTimeMillis())
                    return@withContext result
                }

                val errCode = json.optString("error", "http_$status")
                val msg = ERROR_MESSAGES_EN[errCode]

                if (status == 400 || status == 401 || status == 429) {
                    throw ApiClientException(
                        msg ?: "Invalid request or rate limit reached.",
                        errCode
                    )
                }

                lastError = ApiClientException(
                    msg ?: "Service temporarily unavailable. Please try again.",
                    errCode
                )
            } catch (e: ApiClientException) {
                throw e
            } catch (_: SocketTimeoutException) {
                conn?.disconnect()
                lastError = ApiClientException("Request timed out. Please try again.", "timeout")
            } catch (_: Exception) {
                conn?.disconnect()
                lastError = ApiClientException("Could not reach server. Check your internet connection.", "network")
            }
        }

        throw lastError ?: ApiClientException("Unexpected server error.", "unknown")
    }

    private fun readStream(conn: HttpURLConnection): String {
        val stream = try {
            if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        } catch (_: Exception) {
            conn.errorStream
        } ?: return ""
        return BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
    }
}
