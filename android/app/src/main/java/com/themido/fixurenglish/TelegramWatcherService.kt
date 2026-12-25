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
        const val KEY_CHAT_CONTEXT_ENABLED = "chat_context_enabled"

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

        fun isChatContextEnabled(context: Context): Boolean {
            return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(KEY_CHAT_CONTEXT_ENABLED, true)
        }

        fun setChatContextEnabled(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_CHAT_CONTEXT_ENABLED, enabled)
                .apply()
        }

        private val ENGLISH_REGEX = Regex("[A-Za-z]")
        private val TIMESTAMP_REGEX = Regex("^(\\d{1,2}:\\d{2}(\\s?[APap][Mm])?|\\d{1,4}|Today|Yesterday|\\d{1,2}\\s+[A-Za-z]{3,9}|[A-Za-z]{3,9}\\s+\\d{1,2})$", RegexOption.IGNORE_CASE)
        private val TRAILING_TIME_REGEX = Regex("\\s+\\d{1,2}:\\d{2}(\\s?[APap][Mm])?$")
        private val UI_CHROME_LABELS = setOf(
            "emoji", "stickers", "attach", "attach media", "voice message", "video message",
            "send", "back", "go back", "search", "call", "more options", "close", "cancel",
            "message", "bot menu", "mute", "unmute", "reply", "forward", "delete", "copy",
            "pin", "edit", "scroll to bottom", "new message", "record voice message"
        )
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var checkJob: Job? = null
    private lateinit var overlay: OverlayController

    private var latestText = ""
    private var lastOriginalText = ""
    private var lastChatContext: ChatContextData? = null
    private var currentTone = "natural"

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onServiceConnected() {
        super.onServiceConnected()
        isRunning = true
        activeInstance = this
        overlay = OverlayController(
            context = this,
            onTriggerCheck = ::handleTriggerCheck,
            onApplyText = ::handleApplyText,
            onToneSelected = ::handleToneSelected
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
                serviceScope.launch { ApiClient.prewarm() }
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

        // Quietly cache the active editable box text & pre-warm TLS socket while typing
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED ||
            event.eventType == AccessibilityEvent.TYPE_VIEW_FOCUSED
        ) {
            val source = event.source
            if (source != null && source.isEditable && source.isVisibleToUser) {
                val txt = extractRealText(source)
                if (txt.isNotEmpty() || event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) {
                    latestText = txt
                }
                if (txt.length >= 2 && ENGLISH_REGEX.containsMatchIn(txt)) {
                    serviceScope.launch { ApiClient.prewarm() }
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

    private fun findMessageInputNode(root: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (root == null) return null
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

    private data class ScreenTextItem(
        val text: String,
        val top: Int,
        val bottom: Int,
        val isReplyHeader: Boolean
    )

    /**
     * Reads up to 4 visible chat messages and any active Reply-to preview bar
     * sitting directly above the Telegram message input box.
     */
    private fun extractChatContext(
        root: AccessibilityNodeInfo?,
        inputNode: AccessibilityNodeInfo?
    ): ChatContextData? {
        if (!isChatContextEnabled(this) || root == null || inputNode == null) return null

        val inputRect = Rect()
        inputNode.getBoundsInScreen(inputRect)
        val headerCutoffY = dp(100)
        if (inputRect.top <= headerCutoffY + dp(40)) return null

        val replyBandTop = (inputRect.top - dp(86)).coerceAtLeast(headerCutoffY)
        val items = mutableListOf<ScreenTextItem>()
        var hasReplyCancelBtn = false
        var visited = 0

        fun walk(node: AccessibilityNodeInfo?) {
            if (node == null || visited >= 260) return
            visited++
            if (!node.isVisibleToUser || node.isEditable) return

            val rect = Rect()
            node.getBoundsInScreen(rect)

            // Skip nodes below the message input box or completely off-screen
            if (rect.top >= inputRect.top + dp(4)) return

            // Detect close/cancel button inside the reply preview strip
            val descRaw = node.contentDescription?.toString()?.trim().orEmpty()
            if (rect.top >= replyBandTop && rect.bottom <= inputRect.top + dp(4)) {
                val descLower = descRaw.lowercase()
                if (descLower.contains("close") || descLower.contains("cancel") || descLower.contains("clear")) {
                    hasReplyCancelBtn = true
                }
            }

            if (rect.top >= headerCutoffY && rect.bottom <= inputRect.top + dp(4) && rect.height() > 0) {
                val primary = node.text?.toString()?.trim().orEmpty()
                val raw = if (primary.isNotEmpty()) primary else descRaw
                if (raw.length >= 2) {
                    val lower = raw.lowercase()
                    val isChrome = lower in UI_CHROME_LABELS || TIMESTAMP_REGEX.matches(raw)
                    if (!isChrome) {
                        val cleaned = raw
                            .replace(TRAILING_TIME_REGEX, "")
                            .replace(Regex("\\s+"), " ")
                            .trim()
                        if (cleaned.length >= 2 && !TIMESTAMP_REGEX.matches(cleaned)) {
                            val isReplyHdr = lower.startsWith("reply to ") ||
                                lower.startsWith("in reply to ") ||
                                lower.startsWith("edit message") ||
                                lower.startsWith("پاسخ به ")
                            items.add(ScreenTextItem(cleaned.take(180), rect.top, rect.bottom, isReplyHdr))
                        }
                    }
                }
            }

            for (i in 0 until node.childCount) {
                walk(node.getChild(i))
            }
        }

        try {
            walk(root)
        } catch (_: Exception) {
            return null
        }

        if (items.isEmpty()) return null

        // Deduplicate while preserving vertical reading order
        val ordered = items
            .sortedBy { it.top }
            .distinctBy { it.text }

        val replyBandItems = ordered.filter { it.top >= replyBandTop }
        val hasReplyStrip = hasReplyCancelBtn || replyBandItems.any { it.isReplyHeader }

        var replyTo: String? = null
        val messageItems = if (hasReplyStrip && replyBandItems.isNotEmpty()) {
            val nonHeaders = replyBandItems.filter { !it.isReplyHeader }
            replyTo = when {
                nonHeaders.isNotEmpty() -> nonHeaders.joinToString(" — ") { it.text }.take(160)
                else -> replyBandItems.last().text.take(160)
            }
            ordered.filter { it.top < replyBandTop && !it.isReplyHeader }
        } else {
            ordered.filter { !it.isReplyHeader }
        }

        val recent = messageItems
            .map { it.text.take(160) }
            .filter { it.isNotEmpty() && it != replyTo }
            .takeLast(4)

        val ctx = ChatContextData(recentMessages = recent, replyTo = replyTo)
        return if (ctx.isEmpty()) null else ctx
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

        val root = findActiveAppRoot()
        val editable = findMessageInputNode(root)
        val freshText = editable?.let { extractRealText(it) }?.ifEmpty { latestText } ?: latestText
        val textToCheck = freshText.trim()

        if (textToCheck.isEmpty() || !ENGLISH_REGEX.containsMatchIn(textToCheck)) {
            overlay.showToast("Type an English message first.")
            return
        }

        currentTone = "natural"
        lastOriginalText = textToCheck
        lastChatContext = extractChatContext(root, editable)

        overlay.hideReviewCard()
        overlay.setLoading(true)

        runCheck(textToCheck, currentTone, lastChatContext, isToneSwitch = false)
    }

    private fun handleToneSelected(tone: String) {
        if (tone == currentTone || lastOriginalText.isEmpty()) return
        currentTone = tone
        overlay.setCardToneLoading(tone)
        runCheck(lastOriginalText, tone, lastChatContext, isToneSwitch = true)
    }

    private fun runCheck(
        textToCheck: String,
        tone: String,
        contextData: ChatContextData?,
        isToneSwitch: Boolean
    ) {
        checkJob?.cancel()
        checkJob = serviceScope.launch {
            try {
                val result = ApiClient.checkText(
                    text = textToCheck,
                    tone = tone,
                    context = contextData
                )
                overlay.setLoading(false)
                if (isMasterEnabled(this@TelegramWatcherService)) {
                    overlay.showReviewCard(result, textToCheck)
                }
            } catch (e: ApiClientException) {
                overlay.setLoading(false)
                if (isToneSwitch) overlay.clearCardToneLoading()
                overlay.showToast(e.messageText)
            } catch (_: Exception) {
                overlay.setLoading(false)
                if (isToneSwitch) overlay.clearCardToneLoading()
                overlay.showToast("Unexpected error. Please try again.")
            }
        }
    }

    private fun handleApplyText(improvedText: String) {
        val target = findMessageInputNode(findActiveAppRoot())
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
