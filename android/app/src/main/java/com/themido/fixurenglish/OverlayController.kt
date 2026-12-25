package com.themido.fixurenglish

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.method.ScrollingMovementMethod
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.util.Log
import android.view.Gravity
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import kotlin.math.abs

class OverlayController(
    private val context: Context,
    private val onTriggerCheck: () -> Unit,
    private val onApplyText: (String) -> Unit,
    private val onToneSelected: (String) -> Unit
) {
    companion object {
        private const val TAG = "FixUrEnglish"
        private val TOKEN_REGEX = Regex("\\S+|\\s+")
        private val NORMALIZE_WORD_REGEX = Regex("^[^\\p{L}\\p{N}]+|[^\\p{L}\\p{N}]+$")
    }

    private val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val prefs = context.getSharedPreferences("tef_overlay_prefs", Context.MODE_PRIVATE)
    private val density = context.resources.displayMetrics.density

    private var buttonView: View? = null
    private var buttonParams: WindowManager.LayoutParams? = null
    var isButtonVisible: Boolean = false
        private set
    private var isLoading = false

    private var cardView: View? = null
    private var isCardVisible = false
    private var currentPlainImproved = ""

    private fun dp(value: Int): Int = (value * density).toInt()

    private fun clampedPosition(): Pair<Int, Int> {
        val display = context.resources.displayMetrics
        val minX = dp(6)
        val maxX = maxOf(minX, display.widthPixels - dp(54))
        val minY = dp(48)
        val maxY = maxOf(minY, display.heightPixels - dp(120))

        val defaultX = maxX
        val defaultY = (display.heightPixels * 0.44f).toInt().coerceIn(minY, maxY)
        val x = prefs.getInt("btn_x", defaultX).coerceIn(minX, maxX)
        val y = prefs.getInt("btn_y", defaultY).coerceIn(minY, maxY)
        return x to y
    }

    @SuppressLint("ClickableViewAccessibility", "InflateParams")
    fun showFloatingButton() {
        if (isButtonVisible && buttonView != null) {
            reclampButtonToScreen()
            return
        }

        // Clean any stale view before adding fresh
        detachFloatingButton()

        val view = LayoutInflater.from(context).inflate(R.layout.overlay_floating_button, null)
        val (savedX, savedY) = clampedPosition()

        val params = WindowManager.LayoutParams(
            dp(48),
            dp(48),
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = savedX
            y = savedY
        }

        var initialX = 0
        var initialY = 0
        var initialTouchX = 0f
        var initialTouchY = 0f
        var moved = false
        val dragSlop = dp(8)

        view.setOnTouchListener { _, event ->
            val p = buttonParams ?: return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    initialX = p.x
                    initialY = p.y
                    initialTouchX = event.rawX
                    initialTouchY = event.rawY
                    moved = false
                    true
                }

                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - initialTouchX).toInt()
                    val dy = (event.rawY - initialTouchY).toInt()
                    if (!moved && (abs(dx) > dragSlop || abs(dy) > dragSlop)) {
                        moved = true
                    }
                    if (moved) {
                        val metrics = context.resources.displayMetrics
                        p.x = (initialX + dx).coerceIn(dp(4), maxOf(dp(4), metrics.widthPixels - dp(52)))
                        p.y = (initialY + dy).coerceIn(dp(36), maxOf(dp(36), metrics.heightPixels - dp(64)))
                        try {
                            windowManager.updateViewLayout(view, p)
                        } catch (_: Exception) {
                        }
                    }
                    true
                }

                MotionEvent.ACTION_UP -> {
                    if (moved) {
                        prefs.edit()
                            .putInt("btn_x", p.x)
                            .putInt("btn_y", p.y)
                            .apply()
                    } else if (!isLoading) {
                        onTriggerCheck()
                    }
                    true
                }

                else -> false
            }
        }

        try {
            windowManager.addView(view, params)
            buttonView = view
            buttonParams = params
            isButtonVisible = true
            setLoading(isLoading)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to add floating button overlay", e)
            buttonView = null
            buttonParams = null
            isButtonVisible = false
        }
    }

    fun reclampButtonToScreen() {
        val view = buttonView ?: return
        val params = buttonParams ?: return
        if (!isButtonVisible) return
        val (x, y) = clampedPosition()
        if (params.x != x || params.y != y) {
            params.x = x
            params.y = y
            try {
                windowManager.updateViewLayout(view, params)
            } catch (_: Exception) {
            }
        }
    }

    fun setLoading(loading: Boolean) {
        isLoading = loading
        val view = buttonView ?: return
        val ivSparkle = view.findViewById<ImageView>(R.id.ivSparkle)
        val pbLoading = view.findViewById<ProgressBar>(R.id.pbLoading)
        ivSparkle.visibility = if (loading) View.GONE else View.VISIBLE
        pbLoading.visibility = if (loading) View.VISIBLE else View.GONE
    }

    fun detachFloatingButton() {
        val view = buttonView
        buttonView = null
        buttonParams = null
        isButtonVisible = false
        if (view != null) {
            try {
                windowManager.removeViewImmediate(view)
            } catch (_: Exception) {
                try {
                    windowManager.removeView(view)
                } catch (_: Exception) {
                }
            }
        }
    }

    fun setCardToneLoading(tone: String) {
        val view = cardView ?: return
        if (!isCardVisible) return
        styleToneChips(view, tone)
        view.findViewById<ProgressBar>(R.id.pbToneLoading).visibility = View.VISIBLE
    }

    fun clearCardToneLoading() {
        val view = cardView ?: return
        if (!isCardVisible) return
        view.findViewById<ProgressBar>(R.id.pbToneLoading).visibility = View.GONE
    }

    @SuppressLint("InflateParams", "ClickableViewAccessibility")
    fun showReviewCard(result: CheckResult, originalText: String = "") {
        val existing = cardView
        val view = if (isCardVisible && existing != null) {
            existing
        } else {
            hideReviewCard()
            val inflated = LayoutInflater.from(context).inflate(R.layout.overlay_review_card, null)
            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
                PixelFormat.TRANSLUCENT
            ).apply {
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                y = dp(72)
            }

            inflated.setOnTouchListener { _, event ->
                if (event.action == MotionEvent.ACTION_OUTSIDE) {
                    hideReviewCard()
                    true
                } else {
                    false
                }
            }

            try {
                windowManager.addView(inflated, params)
                cardView = inflated
                isCardVisible = true
            } catch (e: Exception) {
                Log.e(TAG, "Failed to show review card", e)
                isCardVisible = false
                return
            }
            inflated
        }

        currentPlainImproved = result.improved

        val tvGrammar = view.findViewById<TextView>(R.id.tvGrammarBadge)
        val tvNatural = view.findViewById<TextView>(R.id.tvNaturalBadge)
        val btnClose = view.findViewById<TextView>(R.id.btnClose)
        val chipNatural = view.findViewById<TextView>(R.id.chipToneNatural)
        val chipCasual = view.findViewById<TextView>(R.id.chipToneCasual)
        val chipFormal = view.findViewById<TextView>(R.id.chipToneFormal)
        val pbTone = view.findViewById<ProgressBar>(R.id.pbToneLoading)
        val tvPerfect = view.findViewById<TextView>(R.id.tvPerfectBanner)
        val tvTitle = view.findViewById<TextView>(R.id.tvSuggestionTitle)
        val tvImproved = view.findViewById<TextView>(R.id.tvImprovedText)
        val actionRow = view.findViewById<View>(R.id.actionRow)
        val btnApply = view.findViewById<TextView>(R.id.btnApply)
        val btnCopy = view.findViewById<TextView>(R.id.btnCopy)

        pbTone.visibility = View.GONE
        styleBadge(tvGrammar, "Grammar: ${result.grammarLabel}", result.grammar)
        styleBadge(tvNatural, "Naturalness: ${result.naturalnessLabel}", result.naturalness)
        styleToneChips(view, result.tone)

        chipNatural.setOnClickListener { onToneSelected("natural") }
        chipCasual.setOnClickListener { onToneSelected("casual") }
        chipFormal.setOnClickListener { onToneSelected("formal") }

        tvImproved.text = if (originalText.isNotBlank() && result.improved.isNotBlank()) {
            buildDiffSpannable(originalText, result.improved)
        } else {
            result.improved
        }
        tvImproved.movementMethod = ScrollingMovementMethod()
        btnCopy.text = "Copy"

        if (result.needsChange && result.improved.isNotEmpty()) {
            tvPerfect.visibility = View.GONE
            tvTitle.visibility = View.VISIBLE
            tvImproved.visibility = View.VISIBLE
            actionRow.visibility = View.VISIBLE
        } else {
            tvPerfect.visibility = View.VISIBLE
            tvTitle.visibility = View.GONE
            tvImproved.visibility = View.GONE
            actionRow.visibility = View.GONE
        }

        btnClose.setOnClickListener { hideReviewCard() }

        btnApply.setOnClickListener {
            val plain = currentPlainImproved
            hideReviewCard()
            onApplyText(plain)
        }

        btnCopy.setOnClickListener {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("FixUrEnglish", currentPlainImproved))
            btnCopy.text = "Copied"
        }
    }

    private fun styleToneChips(root: View, activeTone: String) {
        val pairs = listOf(
            "natural" to root.findViewById<TextView>(R.id.chipToneNatural),
            "casual" to root.findViewById<TextView>(R.id.chipToneCasual),
            "formal" to root.findViewById<TextView>(R.id.chipToneFormal)
        )
        for ((tone, chip) in pairs) {
            if (tone == activeTone) {
                chip.setBackgroundResource(R.drawable.bg_chip_active)
                chip.setTextColor(Color.parseColor("#E8F1FA"))
            } else {
                chip.setBackgroundResource(R.drawable.bg_chip_idle)
                chip.setTextColor(Color.parseColor("#8E9CB0"))
            }
        }
    }

    /**
     * Highlights upgraded / changed words in emerald green using word-level LCS diff.
     * Zero extra AI tokens; original plain text is still used on Apply / Copy.
     */
    private fun buildDiffSpannable(original: String, improved: String): CharSequence {
        val origTokens = TOKEN_REGEX.findAll(original).map { it.value }.toList()
        val impTokens = TOKEN_REGEX.findAll(improved).map { it.value }.toList()

        val origWords = origTokens.filter { it.isNotBlank() }
        val impWordIndices = mutableListOf<Int>()
        val impWords = mutableListOf<String>()
        impTokens.forEachIndexed { idx, tok ->
            if (tok.isNotBlank()) {
                impWordIndices.add(idx)
                impWords.add(tok)
            }
        }

        // Guard against very long essays so diff remains instantaneous (<2ms)
        if (origWords.isEmpty() || impWords.isEmpty() || origWords.size > 160 || impWords.size > 160) {
            return improved
        }

        val a = origWords.map { normalizeWord(it) }
        val b = impWords.map { normalizeWord(it) }
        val n = a.size
        val m = b.size

        val dp = Array(n + 1) { IntArray(m + 1) }
        for (i in n - 1 downTo 0) {
            for (j in m - 1 downTo 0) {
                dp[i][j] = if (a[i] == b[j] && a[i].isNotEmpty()) {
                    dp[i + 1][j + 1] + 1
                } else {
                    maxOf(dp[i + 1][j], dp[i][j + 1])
                }
            }
        }

        val matchedImprovedWordPos = BooleanArray(m)
        var i = 0
        var j = 0
        while (i < n && j < m) {
            if (a[i] == b[j] && a[i].isNotEmpty()) {
                matchedImprovedWordPos[j] = true
                i++
                j++
            } else if (dp[i + 1][j] >= dp[i][j + 1]) {
                i++
            } else {
                j++
            }
        }

        val changedTokenIdx = mutableSetOf<Int>()
        for (k in 0 until m) {
            if (!matchedImprovedWordPos[k]) {
                changedTokenIdx.add(impWordIndices[k])
            }
        }

        if (changedTokenIdx.isEmpty()) return improved

        val builder = SpannableStringBuilder()
        val fgColor = Color.parseColor("#7EE787")
        val bgColor = Color.parseColor("#163526")

        impTokens.forEachIndexed { idx, tok ->
            val start = builder.length
            builder.append(tok)
            val end = builder.length
            if (idx in changedTokenIdx) {
                builder.setSpan(ForegroundColorSpan(fgColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                builder.setSpan(BackgroundColorSpan(bgColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                builder.setSpan(StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        return builder
    }

    private fun normalizeWord(token: String): String {
        val cleaned = NORMALIZE_WORD_REGEX.replace(token, "").lowercase()
        return cleaned.ifEmpty { token.lowercase() }
    }

    fun hideReviewCard() {
        val view = cardView
        cardView = null
        isCardVisible = false
        if (view != null) {
            try {
                windowManager.removeViewImmediate(view)
            } catch (_: Exception) {
                try {
                    windowManager.removeView(view)
                } catch (_: Exception) {
                }
            }
        }
    }

    fun hideAll() {
        hideReviewCard()
        detachFloatingButton()
    }

    fun showToast(message: String) {
        Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    }

    private fun styleBadge(view: TextView, text: String, level: String) {
        view.text = text
        when (level) {
            "perfect", "natural" -> {
                view.setBackgroundResource(R.drawable.bg_badge_green)
                view.setTextColor(Color.parseColor("#7EE787"))
            }

            "minor", "okay" -> {
                view.setBackgroundResource(R.drawable.bg_badge_amber)
                view.setTextColor(Color.parseColor("#F2CC60"))
            }

            else -> {
                view.setBackgroundResource(R.drawable.bg_badge_red)
                view.setTextColor(Color.parseColor("#FF9492"))
            }
        }
    }
}
