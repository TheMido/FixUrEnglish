package com.themido.fixurenglish

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class ToggleActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_TURN_OFF = "com.themido.fixurenglish.ACTION_TURN_OFF"
        const val ACTION_TURN_ON = "com.themido.fixurenglish.ACTION_TURN_ON"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        when (intent?.action) {
            ACTION_TURN_OFF -> TelegramWatcherService.setMasterEnabled(context, false)
            ACTION_TURN_ON -> TelegramWatcherService.setMasterEnabled(context, true)
        }
    }
}

/**
 * Lightweight Foreground Service tied to the silent "FixUrEnglish is active — Turn Off"
 * notification. Prevents aggressive OEMs (Xiaomi HyperOS/MIUI, Samsung, Huawei, Oppo)
 * from killing the AccessibilityService in the background or when swiped from Recents.
 */
class KeepAliveForegroundService : Service() {

    companion object {
        private const val ACTION_STOP = "com.themido.fixurenglish.STOP_KEEPALIVE"

        fun start(context: Context) {
            val intent = Intent(context, KeepAliveForegroundService::class.java)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
                // Fallback to regular notification if OS blocks FGS start from background
                ShadeNotificationHelper.showActiveNotification(context)
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, KeepAliveForegroundService::class.java))
            } catch (_: Exception) {
            }
            ShadeNotificationHelper.cancelNotification(context)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP || !TelegramWatcherService.isMasterEnabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notification = ShadeNotificationHelper.buildActiveNotification(this)
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        try {
            ServiceCompat.startForeground(
                this,
                ShadeNotificationHelper.NOTIFICATION_ID,
                notification,
                fgsType
            )
        } catch (_: Exception) {
            ShadeNotificationHelper.showActiveNotification(this)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        ShadeNotificationHelper.cancelNotification(this)
        super.onDestroy()
    }
}

object ShadeNotificationHelper {
    const val CHANNEL_ID = "fix_ur_english_control"
    const val NOTIFICATION_ID = 1042

    fun hasNotificationPermission(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                context,
                android.Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Floating Button Control",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Quick button to turn off the floating FixUrEnglish icon"
                setShowBadge(false)
                enableLights(false)
                enableVibration(false)
            }
            manager.createNotificationChannel(channel)
        }
    }

    fun buildActiveNotification(context: Context): Notification {
        ensureChannel(context)

        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

        val openAppIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val openAppPending = PendingIntent.getActivity(context, 1, openAppIntent, pendingFlags)

        val turnOffIntent = Intent(context, ToggleActionReceiver::class.java).apply {
            action = ToggleActionReceiver.ACTION_TURN_OFF
        }
        val turnOffPending = PendingIntent.getBroadcast(context, 2, turnOffIntent, pendingFlags)

        return NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_sparkle)
            .setContentTitle("FixUrEnglish is active")
            .setContentText("Floating button is pinned on screen")
            .setContentIntent(openAppPending)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(0, "Turn Off", turnOffPending)
            .build()
    }

    fun showActiveNotification(context: Context) {
        if (!hasNotificationPermission(context)) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            manager.notify(NOTIFICATION_ID, buildActiveNotification(context))
        } catch (_: SecurityException) {
        }
    }

    fun cancelNotification(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(NOTIFICATION_ID)
    }
}
