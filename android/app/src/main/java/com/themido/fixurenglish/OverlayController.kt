package com.themido.fixurenglish

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.text.method.ScrollingMovementMethod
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
    private val onApplyText: (String) -> Unit
) {
    companion object {
        private const val TAG = "FixUrEnglish"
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

    @SuppressLint("InflateParams")
    fun showReviewCard(result: CheckResult) {
        hideReviewCard()

        val view = LayoutInflater.from(context).inflate(R.layout.overlay_review_card, null)

        val tvGrammar = view.findViewById<TextView>(R.id.tvGrammarBadge)
        val tvNatural = view.findViewById<TextView>(R.id.tvNaturalBadge)
        val btnClose = view.findViewById<TextView>(R.id.btnClose)
        val tvPerfect = view.findViewById<TextView>(R.id.tvPerfectBanner)
        val tvTitle = view.findViewById<TextView>(R.id.tvSuggestionTitle)
        val tvImproved = view.findViewById<TextView>(R.id.tvImprovedText)
        val actionRow = view.findViewById<View>(R.id.actionRow)
        val btnApply = view.findViewById<TextView>(R.id.btnApply)
        val btnCopy = view.findViewById<TextView>(R.id.btnCopy)

        styleBadge(tvGrammar, "Grammar: ${result.grammarLabel}", result.grammar)
        styleBadge(tvNatural, "Naturalness: ${result.naturalnessLabel}", result.naturalness)

        tvImproved.text = result.improved
        tvImproved.movementMethod = ScrollingMovementMethod()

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
            hideReviewCard()
            onApplyText(result.improved)
        }

        btnCopy.setOnClickListener {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("FixUrEnglish", result.improved))
            btnCopy.text = "Copied"
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(76)
        }

        view.setOnTouchListener { _, event ->
            if (event.action == MotionEvent.ACTION_OUTSIDE) {
                hideReviewCard()
                true
            } else {
                false
            }
        }

        try {
            windowManager.addView(view, params)
            cardView = view
            isCardVisible = true
        } catch (e: Exception) {
            Log.e(TAG, "Failed to show review card", e)
            isCardVisible = false
        }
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
