package com.themido.fixurenglish

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL

data class CheckResult(
    val grammar: String,
    val grammarLabel: String,
    val naturalness: String,
    val naturalnessLabel: String,
    val needsChange: Boolean,
    val improved: String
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

    private val endpoints: List<String> by lazy {
        BuildConfig.ENDPOINTS
            .split(",")
            .map { it.trim().trimEnd('/') }
            .filter { it.isNotEmpty() }
    }

    private val appToken: String
        get() = BuildConfig.APP_TOKEN.trim()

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
                }
                val code = conn.responseCode
                if (code == 200) {
                    val body = readStream(conn)
                    val json = JSONObject(body)
                    if (json.optBoolean("ok", false)) {
                        val providers = json.optInt("providersConfigured", 0)
                        return@withContext true to "Connected ✓ ($providers active endpoints)"
                    }
                }
            } catch (_: Exception) {
                // Try next mirror endpoint
            } finally {
                conn?.disconnect()
            }
        }
        false to "Could not reach server. Check your internet connection."
    }

    suspend fun checkText(text: String): CheckResult = withContext(Dispatchers.IO) {
        if (endpoints.isEmpty()) {
            throw ApiClientException("Server URL is not configured.", "no_endpoints")
        }

        var lastError: ApiClientException? = null
        val payload = JSONObject().put("text", text).toString()

        for (base in endpoints) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$base/api/check").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 10000
                    readTimeout = 15000
                    setRequestProperty("Content-Type", "application/json; charset=UTF-8")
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
                    return@withContext CheckResult(
                        grammar = grammar,
                        grammarLabel = GRAMMAR_EN[grammar] ?: "Minor Fix",
                        naturalness = naturalness,
                        naturalnessLabel = NATURALNESS_EN[naturalness] ?: "Okay",
                        needsChange = json.optBoolean("needs_change", true),
                        improved = json.optString("improved", "").trim()
                    )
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
                lastError = ApiClientException("Request timed out. Please try again.", "timeout")
            } catch (_: Exception) {
                lastError = ApiClientException("Could not reach server. Check your internet connection.", "network")
            } finally {
                conn?.disconnect()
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
