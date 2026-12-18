package com.themido.fixurenglish

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class TelegramWatcherService : AccessibilityService() {

    companion object {
        const val PREFS_NAME = "tef_settings"
        const val KEY_ASSISTANT_ENABLED = "assistant_enabled"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        private var activeInstance: TelegramWatcherService? = null

        private val stateListeners = mutableSetOf<() -> Unit>()

        fun addStateListener(listener: () -> Unit) {
            synchronized(stateListeners) { stateListeners.add(listener) }
        }

        fun removeStateListener(listener: () -> Unit) {
            synchronized(stateListeners) { stateListeners.remove(listener) }
        }

        private fun notifyListeners() {
            val copy = synchronized(stateListeners) { stateListeners.toList() }
            Handler(Looper.getMainLooper()).post { copy.forEach { it() } }
        }

        fun isMasterEnabled(context: Context): Boolean {
            return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(KEY_ASSISTANT_ENABLED, true)
        }

        fun setMasterEnabled(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_ASSISTANT_ENABLED, enabled)
                .apply()

            val instance = activeInstance
            if (instance != null && isRunning) {
                instance.applyMasterToggle(enabled)
            } else if (!enabled) {
                KeepAliveForegroundService.stop(context)
            }

            QuickToggleTileService.requestSync(context)
            notifyListeners()
        }

        private val ENGLISH_REGEX = Regex("[A-Za-z]")
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var checkJob: Job? = null
    private lateinit var overlay: OverlayController

    private var latestText = ""

    override fun onServiceConnected() {
        super.onServiceConnected()
        isRunning = true
        activeInstance = this
        overlay = OverlayController(
            context = this,
            onTriggerCheck = ::handleTriggerCheck,
            onApplyText = ::handleApplyText
        )
        applyMasterToggle(isMasterEnabled(this))
        QuickToggleTileService.requestSync(this)
        notifyListeners()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::overlay.isInitialized && overlay.isButtonVisible) {
            overlay.reclampButtonToScreen()
        }
    }

    private fun applyMasterToggle(enabled: Boolean) {
        mainHandler.post {
            if (!::overlay.isInitialized) return@post
            if (enabled) {
                overlay.showFloatingButton()
                KeepAliveForegroundService.start(this)
            } else {
                checkJob?.cancel()
                overlay.setLoading(false)
                overlay.hideAll()
                KeepAliveForegroundService.stop(this)
            }
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || !::overlay.isInitialized) return
        if (!isMasterEnabled(this)) return

        // Ensure button stays pinned whenever enabled
        if (!overlay.isButtonVisible) {
            overlay.showFloatingButton()
            KeepAliveForegroundService.start(this)
        }

        // Quietly cache the active editable box text for instant 1-tap checks
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED ||
            event.eventType == AccessibilityEvent.TYPE_VIEW_FOCUSED
        ) {
            val source = event.source
            if (source != null && source.isEditable && source.isVisibleToUser) {
                val txt = extractRealText(source)
                if (txt.isNotEmpty() || event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) {
                    latestText = txt
                }
            }
        }
    }

    override fun onInterrupt() {
        if (::overlay.isInitialized) {
            overlay.hideAll()
        }
        KeepAliveForegroundService.stop(this)
    }

    override fun onDestroy() {
        isRunning = false
        if (activeInstance === this) activeInstance = null
        mainHandler.removeCallbacksAndMessages(null)
        serviceScope.cancel()
        if (::overlay.isInitialized) {
            overlay.hideAll()
        }
        KeepAliveForegroundService.stop(this)
        QuickToggleTileService.requestSync(this)
        notifyListeners()
        super.onDestroy()
    }

    private fun extractRealText(node: AccessibilityNodeInfo): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText) {
            return ""
        }
        val text = node.text?.toString()?.trim().orEmpty()
        if (text.isEmpty()) return ""
        val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            node.hintText?.toString()?.trim().orEmpty()
        } else {
            ""
        }
        return if (hint.isNotEmpty() && text == hint) "" else text
    }

    private fun findActiveAppRoot(): AccessibilityNodeInfo? {
        val activeRoot = try {
            rootInActiveWindow
        } catch (_: Exception) {
            null
        }
        if (activeRoot != null && activeRoot.packageName?.toString() != packageName) {
            return activeRoot
        }
        val windowList = try {
            windows
        } catch (_: Exception) {
            null
        } ?: return activeRoot

        return windowList
            .filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            .sortedByDescending {
                if (it.isFocused) Int.MAX_VALUE else if (it.isActive) Int.MAX_VALUE - 1 else it.layer
            }
            .mapNotNull {
                try {
                    it.root
                } catch (_: Exception) {
                    null
                }
            }
            .firstOrNull { it.packageName?.toString() != packageName }
            ?: activeRoot
    }

    private fun findMessageInputNode(): AccessibilityNodeInfo? {
        val root = findActiveAppRoot() ?: return null
        val candidates = mutableListOf<AccessibilityNodeInfo>()
        collectEditableNodes(root, candidates)
        if (candidates.isEmpty()) return null

        candidates.firstOrNull { it.isFocused }?.let { return it }

        val rect = Rect()
        return candidates.maxByOrNull { node ->
            node.getBoundsInScreen(rect)
            rect.bottom
        }
    }

    private fun collectEditableNodes(
        node: AccessibilityNodeInfo?,
        out: MutableList<AccessibilityNodeInfo>
    ) {
        if (node == null) return
        if (node.isEditable && node.isVisibleToUser) {
            out.add(node)
        }
        for (i in 0 until node.childCount) {
            collectEditableNodes(node.getChild(i), out)
        }
    }

    private fun handleTriggerCheck() {
        val activePkg = try {
            rootInActiveWindow?.packageName?.toString().orEmpty()
        } catch (_: Exception) {
            ""
        }
        if (activePkg == packageName) {
            overlay.showToast("Open Telegram, type an English message, then tap this button.")
            return
        }

        val editable = findMessageInputNode()
        val freshText = editable?.let { extractRealText(it) }?.ifEmpty { latestText } ?: latestText
        val textToCheck = freshText.trim()

        if (textToCheck.isEmpty() || !ENGLISH_REGEX.containsMatchIn(textToCheck)) {
            overlay.showToast("Type an English message first.")
            return
        }

        overlay.hideReviewCard()
        overlay.setLoading(true)

        checkJob?.cancel()
        checkJob = serviceScope.launch {
            try {
                val result = ApiClient.checkText(textToCheck)
                overlay.setLoading(false)
                if (isMasterEnabled(this@TelegramWatcherService)) {
                    overlay.showReviewCard(result)
                }
            } catch (e: ApiClientException) {
                overlay.setLoading(false)
                overlay.showToast(e.messageText)
            } catch (_: Exception) {
                overlay.setLoading(false)
                overlay.showToast("Unexpected error. Please try again.")
            }
        }
    }

    private fun handleApplyText(improvedText: String) {
        val target = findMessageInputNode()
        if (target != null) {
            val args = Bundle().apply {
                putCharSequence(
                    AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                    improvedText
                )
            }
            val replaced = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            if (replaced) {
                val selArgs = Bundle().apply {
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, improvedText.length)
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, improvedText.length)
                }
                target.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selArgs)
                latestText = improvedText
                overlay.showToast("Applied")
                return
            }
        }

        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("FixUrEnglish", improvedText))
        overlay.showToast("Copied to clipboard")
    }
}
