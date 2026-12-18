package com.themido.fixurenglish

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

data class ReleaseInfo(
    val versionName: String,
    val tagName: String,
    val changelog: String,
    val apkDownloadUrl: String?,
    val releasePageUrl: String,
    val apkSizeBytes: Long
)

sealed class UpdateCheckOutcome {
    data class UpdateAvailable(val release: ReleaseInfo) : UpdateCheckOutcome()
    data class UpToDate(val currentVersion: String) : UpdateCheckOutcome()
    data class Error(val messageText: String) : UpdateCheckOutcome()
}

object UpdateChecker {

    private const val GITHUB_LATEST_RELEASE_API =
        "https://api.github.com/repos/TheMido/FixUrEnglish/releases/latest"

    suspend fun checkForUpdates(currentVersion: String = BuildConfig.VERSION_NAME): UpdateCheckOutcome =
        withContext(Dispatchers.IO) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(GITHUB_LATEST_RELEASE_API).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 10000
                    readTimeout = 10000
                    setRequestProperty("Accept", "application/vnd.github+json")
                    setRequestProperty("User-Agent", "FixUrEnglish-Android/$currentVersion")
                }

                val code = conn.responseCode
                if (code == 404) {
                    return@withContext UpdateCheckOutcome.UpToDate(currentVersion)
                }
                if (code != 200) {
                    return@withContext UpdateCheckOutcome.Error("Failed to check GitHub Releases (HTTP $code).")
                }

                val body = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use {
                    it.readText()
                }
                val json = JSONObject(body)
                val tag = json.optString("tag_name", "").trim()
                val latestVersion = normalizeVersion(tag)
                if (latestVersion.isEmpty()) {
                    return@withContext UpdateCheckOutcome.UpToDate(currentVersion)
                }

                if (!isNewerVersion(latestVersion, normalizeVersion(currentVersion))) {
                    return@withContext UpdateCheckOutcome.UpToDate(currentVersion)
                }

                val changelog = json.optString("body", "")
                    .trim()
                    .ifEmpty { "Performance improvements and bug fixes." }
                val htmlUrl = json.optString(
                    "html_url",
                    "https://github.com/TheMido/FixUrEnglish/releases/latest"
                )

                var apkUrl: String? = null
                var apkSize = 0L
                val assets = json.optJSONArray("assets")
                if (assets != null) {
                    for (i in 0 until assets.length()) {
                        val asset = assets.optJSONObject(i) ?: continue
                        val name = asset.optString("name", "")
                        if (name.endsWith(".apk", ignoreCase = true)) {
                            apkUrl = asset.optString("browser_download_url", "").ifEmpty { null }
                            apkSize = asset.optLong("size", 0L)
                            if (name.contains("FixUrEnglish", ignoreCase = true)) {
                                break
                            }
                        }
                    }
                }

                UpdateCheckOutcome.UpdateAvailable(
                    ReleaseInfo(
                        versionName = latestVersion,
                        tagName = tag,
                        changelog = changelog,
                        apkDownloadUrl = apkUrl,
                        releasePageUrl = htmlUrl,
                        apkSizeBytes = apkSize
                    )
                )
            } catch (_: Exception) {
                UpdateCheckOutcome.Error("Could not reach GitHub. Check your internet connection.")
            } finally {
                conn?.disconnect()
            }
        }

    suspend fun downloadApk(
        context: Context,
        downloadUrl: String,
        onProgress: (percent: Int) -> Unit
    ): File = withContext(Dispatchers.IO) {
        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val targetFile = File(updatesDir, "FixUrEnglish-update.apk")
        if (targetFile.exists()) targetFile.delete()

        var currentUrl = downloadUrl
        var conn: HttpURLConnection? = null
        try {
            var redirects = 0
            while (redirects < 5) {
                conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 15000
                    readTimeout = 30000
                    setRequestProperty("User-Agent", "FixUrEnglish-Android/${BuildConfig.VERSION_NAME}")
                }
                val code = conn.responseCode
                if (code in 300..399) {
                    val location = conn.getHeaderField("Location")
                        ?: throw IllegalStateException("Redirect without location")
                    conn.disconnect()
                    currentUrl = location
                    redirects += 1
                } else {
                    break
                }
            }

            val finalConn = conn ?: throw IllegalStateException("No connection")
            if (finalConn.responseCode != 200) {
                throw IllegalStateException("HTTP ${finalConn.responseCode}")
            }

            val totalBytes = finalConn.contentLengthLong
            var downloaded = 0L
            var lastReported = -1

            finalConn.inputStream.use { input ->
                FileOutputStream(targetFile).use { output ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read == -1) break
                        output.write(buffer, 0, read)
                        downloaded += read
                        if (totalBytes > 0) {
                            val pct = ((downloaded * 100) / totalBytes).toInt().coerceIn(0, 100)
                            if (pct != lastReported) {
                                lastReported = pct
                                withContext(Dispatchers.Main) { onProgress(pct) }
                            }
                        }
                    }
                    output.flush()
                }
            }

            withContext(Dispatchers.Main) { onProgress(100) }
            targetFile
        } finally {
            conn?.disconnect()
        }
    }

    fun buildInstallIntent(context: Context, apkFile: File): Intent {
        val apkUri: Uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )
        } else {
            Uri.fromFile(apkFile)
        }

        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    fun normalizeVersion(raw: String): String {
        val cleaned = raw.trim().removePrefix("v").removePrefix("V")
        val match = Regex("""\d+(\.\d+)*""").find(cleaned)
        return match?.value.orEmpty()
    }

    fun isNewerVersion(candidate: String, current: String): Boolean {
        val a = candidate.split(".").map { it.toIntOrNull() ?: 0 }
        val b = current.split(".").map { it.toIntOrNull() ?: 0 }
        val len = maxOf(a.size, b.size)
        for (i in 0 until len) {
            val av = a.getOrElse(i) { 0 }
            val bv = b.getOrElse(i) { 0 }
            if (av != bv) return av > bv
        }
        return false
    }
}
