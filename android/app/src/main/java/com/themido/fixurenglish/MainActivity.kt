package com.themido.fixurenglish

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.LayoutInflater
import android.view.View
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.app.ActivityCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.File
import java.util.Locale

class MainActivity : AppCompatActivity() {

    companion object {
        private const val REQ_POST_NOTIFICATIONS = 2001
    }

    private val uiScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private lateinit var tvAppVersion: TextView
    private lateinit var tvFooterCredit: TextView
    private lateinit var statusDot: View
    private lateinit var switchMaster: SwitchCompat
    private lateinit var tvToggleDesc: TextView

    private lateinit var setupBannerCard: View
    private lateinit var tvSetupTitle: TextView
    private lateinit var tvSetupBody: TextView
    private lateinit var btnEnable: TextView
    private lateinit var restrictedHintCard: View
    private lateinit var btnOpenAppInfo: TextView

    private lateinit var rowAccessibility: View
    private lateinit var tvServiceStatus: TextView
    private lateinit var rowBattery: View
    private lateinit var tvBatteryStatus: TextView
    private lateinit var rowNotification: View
    private lateinit var tvNotifStatus: TextView
    private lateinit var switchChatContext: SwitchCompat
    private lateinit var rowUpdates: View
    private lateinit var tvUpdateBadge: TextView
    private lateinit var tvUpdateStatus: TextView
    private lateinit var rowServer: View
    private lateinit var tvServerResult: TextView

    private var cachedRelease: ReleaseInfo? = null
    private var pendingInstallApk: File? = null
    private var syncingSwitch = false

    private val serviceStateListener: () -> Unit = {
        refreshAllStatusUi()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvAppVersion = findViewById(R.id.tvAppVersion)
        tvFooterCredit = findViewById(R.id.tvFooterCredit)
        statusDot = findViewById(R.id.statusDot)
        switchMaster = findViewById(R.id.switchMaster)
        tvToggleDesc = findViewById(R.id.tvToggleDesc)

        setupBannerCard = findViewById(R.id.setupBannerCard)
        tvSetupTitle = findViewById(R.id.tvSetupTitle)
        tvSetupBody = findViewById(R.id.tvSetupBody)
        btnEnable = findViewById(R.id.btnEnableService)
        restrictedHintCard = findViewById(R.id.restrictedHintCard)
        btnOpenAppInfo = findViewById(R.id.btnOpenAppInfo)

        rowAccessibility = findViewById(R.id.rowAccessibility)
        tvServiceStatus = findViewById(R.id.tvServiceStatus)
        rowBattery = findViewById(R.id.rowBattery)
        tvBatteryStatus = findViewById(R.id.tvBatteryStatus)
        rowNotification = findViewById(R.id.rowNotification)
        tvNotifStatus = findViewById(R.id.tvNotifStatus)
        switchChatContext = findViewById(R.id.switchChatContext)
        rowUpdates = findViewById(R.id.rowUpdates)
        tvUpdateBadge = findViewById(R.id.tvUpdateBadge)
        tvUpdateStatus = findViewById(R.id.tvUpdateStatus)
        rowServer = findViewById(R.id.rowServer)
        tvServerResult = findViewById(R.id.tvServerTestResult)

        tvAppVersion.text = "v${BuildConfig.VERSION_NAME}"
        tvFooterCredit.text = "FixUrEnglish v${BuildConfig.VERSION_NAME}  ·  Made by Mido"

        switchMaster.setOnCheckedChangeListener { _, isChecked ->
            if (syncingSwitch) return@setOnCheckedChangeListener
            TelegramWatcherService.setMasterEnabled(this, isChecked)
            refreshAllStatusUi()

            if (isChecked) {
                if (!TelegramWatcherService.isRunning) {
                    val msg = if (isEnabledInSystemSettings()) {
                        "Service was stopped by Android — tap Restart Accessibility Service below."
                    } else {
                        "Enable FixUrEnglish in Accessibility Settings first."
                    }
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                } else if (!ShadeNotificationHelper.hasNotificationPermission(this)) {
                    requestNotificationPermission()
                }
            }
        }

        val openAccessibility = View.OnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        btnEnable.setOnClickListener(openAccessibility)
        rowAccessibility.setOnClickListener(openAccessibility)

        btnOpenAppInfo.setOnClickListener {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
        }

        rowBattery.setOnClickListener {
            requestBatteryOptimizationExemption()
        }

        rowNotification.setOnClickListener {
            if (!ShadeNotificationHelper.hasNotificationPermission(this)) {
                requestNotificationPermission()
            } else if (TelegramWatcherService.isRunning && TelegramWatcherService.isMasterEnabled(this)) {
                KeepAliveForegroundService.start(this)
                Toast.makeText(this, "Turn-off button is active in your top notification shade.", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "Notification shade toggle is ready.", Toast.LENGTH_SHORT).show()
            }
        }

        switchChatContext.isChecked = TelegramWatcherService.isChatContextEnabled(this)
        switchChatContext.setOnCheckedChangeListener { _, isChecked ->
            TelegramWatcherService.setChatContextEnabled(this, isChecked)
        }

        rowUpdates.setOnClickListener {
            val available = cachedRelease
            if (available != null) {
                showUpdateDialog(available)
            } else {
                runUpdateCheck(silent = false)
            }
        }

        rowServer.setOnClickListener {
            tvServerResult.text = "Checking connection..."
            tvServerResult.setTextColor(Color.parseColor("#8E9CB0"))
            rowServer.isEnabled = false
            uiScope.launch {
                val (ok, msg) = ApiClient.checkHealth()
                tvServerResult.text = msg
                tvServerResult.setTextColor(
                    Color.parseColor(if (ok) "#7EE787" else "#FF9492")
                )
                rowServer.isEnabled = true
            }
        }

        TelegramWatcherService.addStateListener(serviceStateListener)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !ShadeNotificationHelper.hasNotificationPermission(this)
        ) {
            requestNotificationPermission()
        }

        refreshAllStatusUi()
        runUpdateCheck(silent = true)
    }

    override fun onResume() {
        super.onResume()
        refreshAllStatusUi()

        val pending = pendingInstallApk
        if (pending != null && pending.exists() && canInstallApks()) {
            pendingInstallApk = null
            launchApkInstaller(pending)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_POST_NOTIFICATIONS) {
            refreshAllStatusUi()
            if (ShadeNotificationHelper.hasNotificationPermission(this) &&
                TelegramWatcherService.isRunning &&
                TelegramWatcherService.isMasterEnabled(this)
            ) {
                KeepAliveForegroundService.start(this)
            }
        }
    }

    override fun onDestroy() {
        TelegramWatcherService.removeStateListener(serviceStateListener)
        uiScope.cancel()
        super.onDestroy()
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
                REQ_POST_NOTIFICATIONS
            )
        }
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryOptimizationExemption() {
        if (isBatteryUnrestricted()) {
            Toast.makeText(this, "Background stability is already unrestricted ✓", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
        } catch (_: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (_: Exception) {
            }
        }
    }

    private fun isBatteryUnrestricted(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun refreshAllStatusUi() {
        val masterOn = TelegramWatcherService.isMasterEnabled(this)
        val running = TelegramWatcherService.isRunning
        val enabledInSettings = isEnabledInSystemSettings()

        syncingSwitch = true
        switchMaster.isChecked = masterOn
        syncingSwitch = false

        when {
            running && masterOn -> {
                statusDot.setBackgroundResource(R.drawable.dot_green)
                tvToggleDesc.text = "Pinned on screen until turned off"
            }

            running && !masterOn -> {
                statusDot.setBackgroundResource(R.drawable.dot_muted)
                tvToggleDesc.text = "Paused — button is hidden"
            }

            enabledInSettings -> {
                statusDot.setBackgroundResource(R.drawable.dot_muted)
                tvToggleDesc.text = "Service stopped by phone — restart below"
            }

            else -> {
                statusDot.setBackgroundResource(R.drawable.dot_muted)
                tvToggleDesc.text = "Waiting for Accessibility Service"
            }
        }

        // Honest Accessibility status (NEVER claims Active when Android put the service in Crashed state!)
        when {
            running -> {
                tvServiceStatus.text = "Active"
                tvServiceStatus.setBackgroundResource(R.drawable.bg_badge_green)
                tvServiceStatus.setTextColor(Color.parseColor("#7EE787"))
                setupBannerCard.visibility = View.GONE
            }

            enabledInSettings -> {
                tvServiceStatus.text = "Restart"
                tvServiceStatus.setBackgroundResource(R.drawable.bg_badge_red)
                tvServiceStatus.setTextColor(Color.parseColor("#FF9492"))
                tvSetupTitle.text = "Service was stopped by Android"
                tvSetupBody.text =
                    "Your phone paused the background service. Tap below, open 'Downloaded apps' (Xiaomi) or 'Installed apps', and toggle FixUrEnglish OFF then back ON."
                btnEnable.text = "Restart Accessibility Service"
                setupBannerCard.visibility = View.VISIBLE
                restrictedHintCard.visibility = View.GONE
            }

            else -> {
                tvServiceStatus.text = "Setup"
                tvServiceStatus.setBackgroundResource(R.drawable.bg_badge_amber)
                tvServiceStatus.setTextColor(Color.parseColor("#F2CC60"))
                tvSetupTitle.text = "One-time setup required"
                tvSetupBody.text =
                    "Open Accessibility Settings, go to 'Downloaded apps' (Xiaomi) or 'Installed apps' (Samsung / Pixel), and enable FixUrEnglish."
                btnEnable.text = "Enable Accessibility Service"
                setupBannerCard.visibility = View.VISIBLE
                restrictedHintCard.visibility =
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) View.VISIBLE else View.GONE
            }
        }

        // Battery optimization row
        if (isBatteryUnrestricted()) {
            tvBatteryStatus.text = "Optimal"
            tvBatteryStatus.setBackgroundResource(R.drawable.bg_badge_green)
            tvBatteryStatus.setTextColor(Color.parseColor("#7EE787"))
        } else {
            tvBatteryStatus.text = "Allow"
            tvBatteryStatus.setBackgroundResource(R.drawable.bg_badge_amber)
            tvBatteryStatus.setTextColor(Color.parseColor("#F2CC60"))
        }

        // Notification permission row
        if (ShadeNotificationHelper.hasNotificationPermission(this)) {
            tvNotifStatus.text = "Ready"
            tvNotifStatus.setBackgroundResource(R.drawable.bg_badge_green)
            tvNotifStatus.setTextColor(Color.parseColor("#7EE787"))
        } else {
            tvNotifStatus.text = "Allow"
            tvNotifStatus.setBackgroundResource(R.drawable.bg_badge_amber)
            tvNotifStatus.setTextColor(Color.parseColor("#F2CC60"))
        }
    }

    private fun runUpdateCheck(silent: Boolean) {
        if (!silent) {
            tvUpdateStatus.text = "Checking GitHub Releases..."
            tvUpdateStatus.setTextColor(Color.parseColor("#8E9CB0"))
            rowUpdates.isEnabled = false
        }

        uiScope.launch {
            when (val outcome = UpdateChecker.checkForUpdates(BuildConfig.VERSION_NAME)) {
                is UpdateCheckOutcome.UpdateAvailable -> {
                    cachedRelease = outcome.release
                    tvUpdateBadge.visibility = View.VISIBLE
                    tvUpdateBadge.text = "v${outcome.release.versionName}"
                    tvUpdateStatus.text = "Tap to view changelog & install"
                    tvUpdateStatus.setTextColor(Color.parseColor("#7EE787"))
                    if (!silent) {
                        showUpdateDialog(outcome.release)
                    }
                }

                is UpdateCheckOutcome.UpToDate -> {
                    cachedRelease = null
                    tvUpdateBadge.visibility = View.GONE
                    if (!silent) {
                        tvUpdateStatus.text = "Up to date (v${outcome.currentVersion})"
                        tvUpdateStatus.setTextColor(Color.parseColor("#7EE787"))
                    }
                }

                is UpdateCheckOutcome.Error -> {
                    if (!silent) {
                        tvUpdateStatus.text = outcome.messageText
                        tvUpdateStatus.setTextColor(Color.parseColor("#FF9492"))
                    }
                }
            }
            rowUpdates.isEnabled = true
        }
    }

    private fun showUpdateDialog(release: ReleaseInfo) {
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_update, null)
        val tvVersions = view.findViewById<TextView>(R.id.tvUpdateVersions)
        val tvChangelog = view.findViewById<TextView>(R.id.tvChangelog)
        val progressArea = view.findViewById<View>(R.id.downloadProgressArea)
        val tvProgress = view.findViewById<TextView>(R.id.tvDownloadProgress)
        val pbDownload = view.findViewById<ProgressBar>(R.id.pbDownload)
        val btnInstall = view.findViewById<TextView>(R.id.btnDownloadInstall)
        val btnCancel = view.findViewById<TextView>(R.id.btnCancelUpdate)

        val sizeText = if (release.apkSizeBytes > 0) {
            val mb = release.apkSizeBytes / (1024.0 * 1024.0)
            String.format(Locale.US, " (%.1f MB)", mb)
        } else {
            ""
        }

        tvVersions.text = "v${BuildConfig.VERSION_NAME}  →  v${release.versionName}$sizeText"
        tvChangelog.text = release.changelog

        val dialog = AlertDialog.Builder(this)
            .setView(view)
            .create()
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))

        btnCancel.setOnClickListener { dialog.dismiss() }

        btnInstall.setOnClickListener {
            val url = release.apkDownloadUrl
            if (url.isNullOrEmpty()) {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(release.releasePageUrl)))
                dialog.dismiss()
                return@setOnClickListener
            }

            btnInstall.isEnabled = false
            btnInstall.text = "Downloading..."
            btnCancel.visibility = View.GONE
            progressArea.visibility = View.VISIBLE
            dialog.setCancelable(false)

            uiScope.launch {
                try {
                    val apkFile = UpdateChecker.downloadApk(this@MainActivity, url) { pct ->
                        pbDownload.progress = pct
                        tvProgress.text = "Downloading... $pct%"
                    }
                    dialog.dismiss()
                    installOrRequestPermission(apkFile)
                } catch (_: Exception) {
                    dialog.setCancelable(true)
                    btnInstall.isEnabled = true
                    btnInstall.text = "Retry Download"
                    btnCancel.visibility = View.VISIBLE
                    tvProgress.text = "Download failed. Please check your connection."
                }
            }
        }

        dialog.show()
    }

    private fun canInstallApks(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    private fun installOrRequestPermission(apkFile: File) {
        if (!canInstallApks() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            pendingInstallApk = apkFile
            Toast.makeText(
                this,
                "Allow installing updates for FixUrEnglish, then come back.",
                Toast.LENGTH_LONG
            ).show()
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
            return
        }
        launchApkInstaller(apkFile)
    }

    private fun launchApkInstaller(apkFile: File) {
        try {
            startActivity(UpdateChecker.buildInstallIntent(this, apkFile))
        } catch (_: Exception) {
            Toast.makeText(this, "Could not open package installer.", Toast.LENGTH_LONG).show()
        }
    }

    private fun isEnabledInSystemSettings(): Boolean {
        val expected = "${packageName}/${TelegramWatcherService::class.java.name}"
        val enabledServices = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        return enabledServices.split(":").any {
            it.equals(expected, ignoreCase = true) ||
                it.equals("$packageName/.TelegramWatcherService", ignoreCase = true)
        }
    }
}
