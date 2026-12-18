from __future__ import annotations

import math
from typing import Optional

from PySide6.QtCore import (
    QEasingCurve,
    QPoint,
    QPropertyAnimation,
    QRectF,
    Qt,
    QTimer,
    Signal,
)
from PySide6.QtGui import (
    QColor,
    QCursor,
    QFont,
    QIcon,
    QKeySequence,
    QPainter,
    QPainterPath,
    QPen,
    QPixmap,
    QShortcut,
)
from PySide6.QtWidgets import (
    QApplication,
    QFrame,
    QGraphicsDropShadowEffect,
    QHBoxLayout,
    QLabel,
    QPlainTextEdit,
    QPushButton,
    QVBoxLayout,
    QWidget,
)

from api_client import CheckResult
from win32_bridge import make_window_no_activate


def create_app_icon(size: int = 64) -> QIcon:
    """Programmatically draws a crisp Telegram-blue sparkle icon."""
    pix = QPixmap(size, size)
    pix.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pix)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)

    # Circle background
    painter.setBrush(QColor("#2B8AE2"))
    painter.setPen(Qt.PenStyle.NoPen)
    painter.drawEllipse(2, 2, size - 4, size - 4)

    # 4-point sparkle star in center
    cx, cy = size / 2.0, size / 2.0
    r_outer = size * 0.30
    r_inner = size * 0.10
    path = QPainterPath()
    for i in range(8):
        angle = i * math.pi / 4.0 - math.pi / 2.0
        r = r_outer if i % 2 == 0 else r_inner
        x = cx + r * math.cos(angle)
        y = cy + r * math.sin(angle)
        if i == 0:
            path.moveTo(x, y)
        else:
            path.lineTo(x, y)
    path.closeSubpath()
    painter.setBrush(QColor("#FFFFFF"))
    painter.drawPath(path)

    # Tiny accent star
    sx, sy = cx + size * 0.19, cy - size * 0.19
    sr = size * 0.075
    painter.drawEllipse(QRectF(sx - sr / 2, sy - sr / 2, sr, sr))

    painter.end()
    return QIcon(pix)


def _badge_colors(level: str) -> tuple[str, str, str]:
    if level in ("perfect", "natural"):
        return ("#163526", "#2EA043", "#7EE787")
    if level in ("minor", "okay"):
        return ("#3A2D15", "#D29922", "#F2CC60")
    return ("#3B1C22", "#F85149", "#FF9492")


class FloatingTriggerButton(QWidget):
    clicked = Signal()
    drag_finished = Signal(QPoint)

    SIZE = 40

    def __init__(self) -> None:
        super().__init__(
            None,
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
            | Qt.WindowType.WindowDoesNotAcceptFocus,
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating, True)
        self.setFixedSize(self.SIZE + 8, self.SIZE + 8)
        self.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self.setToolTip("بررسی و بهبود متن انگلیسی (کلیک یا Ctrl+Shift+G)")

        self._hovered = False
        self._loading = False
        self._spin_angle = 0
        self._press_global: Optional[QPoint] = None
        self._press_win_pos: Optional[QPoint] = None
        self._dragging = False
        self._pressed = False

        self._spin_timer = QTimer(self)
        self._spin_timer.setInterval(30)
        self._spin_timer.timeout.connect(self._on_spin_tick)

    @property
    def is_interacting(self) -> bool:
        return self._pressed or self._dragging

    def showEvent(self, event) -> None:
        super().showEvent(event)
        make_window_no_activate(int(self.winId()))

    def set_loading(self, loading: bool) -> None:
        self._loading = loading
        if loading:
            self._spin_timer.start()
        else:
            self._spin_timer.stop()
        self.update()

    def _on_spin_tick(self) -> None:
        self._spin_angle = (self._spin_angle + 12) % 360
        self.update()

    def enterEvent(self, event) -> None:
        self._hovered = True
        self.update()
        super().enterEvent(event)

    def leaveEvent(self, event) -> None:
        self._hovered = False
        self.update()
        super().leaveEvent(event)

    def mousePressEvent(self, event) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._pressed = True
            self._press_global = event.globalPosition().toPoint()
            self._press_win_pos = self.pos()
            self._dragging = False
            event.accept()

    def mouseMoveEvent(self, event) -> None:
        if self._pressed and self._press_global is not None and self._press_win_pos is not None:
            delta = event.globalPosition().toPoint() - self._press_global
            if not self._dragging and (abs(delta.x()) > 4 or abs(delta.y()) > 4):
                self._dragging = True
                self.setCursor(QCursor(Qt.CursorShape.ClosedHandCursor))
            if self._dragging:
                self.move(self._press_win_pos + delta)
            event.accept()

    def mouseReleaseEvent(self, event) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            was_dragging = self._dragging
            self._pressed = False
            self._press_global = None
            self._press_win_pos = None
            self._dragging = False
            self.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
            if was_dragging:
                self.drag_finished.emit(self.pos())
            elif not self._loading:
                self.clicked.emit()
            event.accept()

    def paintEvent(self, event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)

        margin = 4
        diameter = self.SIZE
        rect = QRectF(margin, margin, diameter, diameter)

        # Subtle shadow ring
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor(0, 0, 0, 85))
        painter.drawEllipse(QRectF(margin, margin + 2, diameter, diameter))

        # Main circle
        bg = QColor("#3699F5") if self._hovered else QColor("#2481D6")
        if self._loading:
            bg = QColor("#1D5FA0")
        painter.setBrush(bg)
        painter.setPen(QPen(QColor(255, 255, 255, 55), 1.2))
        painter.drawEllipse(rect)

        cx = margin + diameter / 2.0
        cy = margin + diameter / 2.0

        if self._loading:
            pen = QPen(QColor("#FFFFFF"), 2.6, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap)
            painter.setPen(pen)
            painter.setBrush(Qt.BrushStyle.NoBrush)
            arc_rect = QRectF(cx - 10, cy - 10, 20, 20)
            painter.drawArc(arc_rect, -self._spin_angle * 16, 250 * 16)
        else:
            # Crisp 4-point sparkle icon
            r_outer = 10.5
            r_inner = 3.4
            path = QPainterPath()
            for i in range(8):
                angle = i * math.pi / 4.0 - math.pi / 2.0
                r = r_outer if i % 2 == 0 else r_inner
                x = cx + r * math.cos(angle)
                y = cy + r * math.sin(angle)
                if i == 0:
                    path.moveTo(x, y)
                else:
                    path.lineTo(x, y)
            path.closeSubpath()
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("#FFFFFF"))
            painter.drawPath(path)

            # Secondary mini star
            painter.drawEllipse(QRectF(cx + 6.5, cy - 9.5, 3.4, 3.4))

        painter.end()


class MiniToast(QWidget):
    """Non-intrusive floating Persian notification banner."""

    def __init__(self) -> None:
        super().__init__(
            None,
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
            | Qt.WindowType.WindowDoesNotAcceptFocus,
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating, True)
        self.setLayoutDirection(Qt.LayoutDirection.RightToLeft)

        layout = QVBoxLayout(self)
        layout.setContentsMargins(6, 6, 6, 6)

        self._label = QLabel()
        self._label.setWordWrap(True)
        self._label.setMaximumWidth(340)
        self._label.setFont(QFont("Segoe UI", 9))
        layout.addWidget(self._label)

        self._timer = QTimer(self)
        self._timer.setSingleShot(True)
        self._timer.timeout.connect(self.hide)

    def showEvent(self, event) -> None:
        super().showEvent(event)
        make_window_no_activate(int(self.winId()))

    def show_message(self, text: str, anchor: QPoint, is_error: bool = False, duration_ms: int = 2800) -> None:
        border = "#F85149" if is_error else "#2EA043"
        self._label.setText(text)
        self._label.setStyleSheet(
            f"""
            QLabel {{
                background-color: #17212B;
                color: #F0F6FC;
                border: 1px solid {border};
                border-radius: 10px;
                padding: 8px 14px;
            }}
            """
        )
        self.adjustSize()

        screen = QApplication.screenAt(anchor) or QApplication.primaryScreen()
        geo = screen.availableGeometry()
        x = min(max(geo.left() + 10, anchor.x() - self.width() + 40), geo.right() - self.width() - 10)
        y = max(geo.top() + 10, anchor.y() - self.height() - 10)
        self.move(x, y)
        self.show()
        self._timer.start(duration_ms)


class ReviewPopupCard(QWidget):
    apply_clicked = Signal(str)
    closed = Signal()

    def __init__(self) -> None:
        super().__init__(
            None,
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool,
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setLayoutDirection(Qt.LayoutDirection.RightToLeft)
        self.setFixedWidth(400)

        root = QVBoxLayout(self)
        root.setContentsMargins(10, 10, 10, 10)

        card = QFrame()
        card.setObjectName("Card")
        card.setStyleSheet(
            """
            QFrame#Card {
                background-color: #17212B;
                border: 1px solid #2B3B4C;
                border-radius: 14px;
            }
            """
        )
        shadow = QGraphicsDropShadowEffect(self)
        shadow.setBlurRadius(22)
        shadow.setOffset(0, 6)
        shadow.setColor(QColor(0, 0, 0, 150))
        card.setGraphicsEffect(shadow)
        root.addWidget(card)

        card_layout = QVBoxLayout(card)
        card_layout.setContentsMargins(14, 12, 14, 12)
        card_layout.setSpacing(10)

        # Header badges row (Grammar + Naturalness)
        badges_row = QHBoxLayout()
        badges_row.setSpacing(8)

        self._grammar_badge = QLabel()
        self._grammar_badge.setFont(QFont("Segoe UI", 9, QFont.Weight.DemiBold))
        self._natural_badge = QLabel()
        self._natural_badge.setFont(QFont("Segoe UI", 9, QFont.Weight.DemiBold))

        badges_row.addWidget(self._grammar_badge)
        badges_row.addWidget(self._natural_badge)
        badges_row.addStretch()

        close_x = QPushButton("✕")
        close_x.setFixedSize(26, 26)
        close_x.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        close_x.setStyleSheet(
            """
            QPushButton {
                background: transparent;
                color: #8B9BB0;
                border: none;
                border-radius: 13px;
                font-size: 13px;
            }
            QPushButton:hover {
                background-color: #243447;
                color: #FFFFFF;
            }
            """
        )
        close_x.clicked.connect(self.hide_card)
        badges_row.addWidget(close_x)
        card_layout.addLayout(badges_row)

        # Status note (shown when text is already great)
        self._perfect_banner = QLabel("✓ متن شما عالی و طبیعی است و نیازی به تغییر ندارد.")
        self._perfect_banner.setFont(QFont("Segoe UI", 9, QFont.Weight.DemiBold))
        self._perfect_banner.setStyleSheet(
            """
            QLabel {
                background-color: #163526;
                color: #7EE787;
                border: 1px solid #2EA043;
                border-radius: 9px;
                padding: 8px 10px;
            }
            """
        )
        self._perfect_banner.hide()
        card_layout.addWidget(self._perfect_banner)

        # Suggested improved version label + editable text box (LTR)
        self._suggestion_label = QLabel("نسخه پیشنهادی:")
        self._suggestion_label.setFont(QFont("Segoe UI", 9))
        self._suggestion_label.setStyleSheet("color: #9EB0C5;")
        card_layout.addWidget(self._suggestion_label)

        self._text_edit = QPlainTextEdit()
        self._text_edit.setLayoutDirection(Qt.LayoutDirection.LeftToRight)
        self._text_edit.setFont(QFont("Segoe UI", 10))
        self._text_edit.setMinimumHeight(68)
        self._text_edit.setMaximumHeight(150)
        self._text_edit.setStyleSheet(
            """
            QPlainTextEdit {
                background-color: #0E1621;
                color: #F0F6FC;
                border: 1px solid #263648;
                border-radius: 10px;
                padding: 8px 10px;
                selection-background-color: #2B5278;
            }
            QPlainTextEdit:focus {
                border: 1px solid #3D95E5;
            }
            """
        )
        card_layout.addWidget(self._text_edit)

        # Action buttons row
        btn_row = QHBoxLayout()
        btn_row.setSpacing(8)

        self._apply_btn = QPushButton("✓ اعمال با یک کلیک")
        self._apply_btn.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self._apply_btn.setFont(QFont("Segoe UI", 9, QFont.Weight.Bold))
        self._apply_btn.setStyleSheet(
            """
            QPushButton {
                background-color: #2481D6;
                color: #FFFFFF;
                border: none;
                border-radius: 9px;
                padding: 9px 16px;
            }
            QPushButton:hover {
                background-color: #3699F5;
            }
            QPushButton:pressed {
                background-color: #1B6AB3;
            }
            """
        )
        self._apply_btn.clicked.connect(self._on_apply)

        self._copy_btn = QPushButton("کپی")
        self._copy_btn.setCursor(QCursor(Qt.CursorShape.PointingHandCursor))
        self._copy_btn.setFont(QFont("Segoe UI", 9))
        self._copy_btn.setStyleSheet(
            """
            QPushButton {
                background-color: #232E3C;
                color: #D6E1EC;
                border: 1px solid #304154;
                border-radius: 9px;
                padding: 9px 14px;
            }
            QPushButton:hover {
                background-color: #2C3B4D;
            }
            """
        )
        self._copy_btn.clicked.connect(self._on_copy)

        btn_row.addWidget(self._apply_btn, 1)
        btn_row.addWidget(self._copy_btn)
        card_layout.addLayout(btn_row)

        # Shortcuts
        QShortcut(QKeySequence("Escape"), self, self.hide_card)
        QShortcut(QKeySequence("Ctrl+Return"), self, self._on_apply)

    def _style_badge(self, label: QLabel, title: str, value: str, level: str) -> None:
        bg, border, fg = _badge_colors(level)
        label.setText(f"{title}: {value}")
        label.setStyleSheet(
            f"""
            QLabel {{
                background-color: {bg};
                color: {fg};
                border: 1px solid {border};
                border-radius: 8px;
                padding: 4px 9px;
            }}
            """
        )

    def show_result(self, result: CheckResult, anchor: QPoint) -> None:
        self._style_badge(self._grammar_badge, "گرامر", result.grammar_fa, result.grammar)
        self._style_badge(self._natural_badge, "طبیعی‌بودن", result.naturalness_fa, result.naturalness)

        self._text_edit.setPlainText(result.improved)
        self._copy_btn.setText("کپی")

        if result.needs_change:
            self._perfect_banner.hide()
            self._suggestion_label.show()
            self._text_edit.show()
            self._apply_btn.show()
            self._copy_btn.show()
        else:
            self._perfect_banner.show()
            self._suggestion_label.hide()
            self._text_edit.hide()
            self._apply_btn.hide()
            self._copy_btn.hide()

        self.adjustSize()

        screen = QApplication.screenAt(anchor) or QApplication.primaryScreen()
        geo = screen.availableGeometry()
        x = min(max(geo.left() + 10, anchor.x() - self.width() + 44), geo.right() - self.width() - 10)
        y = max(geo.top() + 10, anchor.y() - self.height() - 8)
        self.move(x, y)

        self.show()
        self.raise_()
        self.activateWindow()

    def _on_apply(self) -> None:
        text = self._text_edit.toPlainText().strip()
        self.hide()
        if text:
            self.apply_clicked.emit(text)

    def _on_copy(self) -> None:
        text = self._text_edit.toPlainText().strip()
        if text:
            QApplication.clipboard().setText(text)
            self._copy_btn.setText("کپی شد ✓")

    def hide_card(self) -> None:
        self.hide()
        self.closed.emit()
