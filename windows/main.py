from __future__ import annotations

import ctypes
import os
import sys
from typing import Optional

from PySide6.QtCore import QAbstractNativeEventFilter, QObject, QPoint, QThread, QTimer, Signal
from PySide6.QtGui import QAction
from PySide6.QtWidgets import QApplication, QMenu, QSystemTrayIcon

from api_client import ApiClientError, CheckResult, EngFixApiClient
from config import (
    APP_NAME,
    APP_VERSION,
    AppConfig,
)
from ui import FloatingTriggerButton, MiniToast, ReviewPopupCard, create_app_icon
from win32_bridge import (
    MOD_CONTROL,
    MOD_NOREPEAT,
    MOD_SHIFT,
    VK_G,
    WM_HOTKEY,
    WindowRect,
    get_foreground_hwnd,
    get_window_pid,
    get_window_rect,
    is_telegram_hwnd,
    read_text_from_telegram,
    replace_text_in_telegram,
    user32,
)

HOTKEY_ID = 0x5445  # 'TE'


class HotkeyEventFilter(QAbstractNativeEventFilter):
    def __init__(self, on_trigger) -> None:
        super().__init__()
        self._on_trigger = on_trigger

    def nativeEventFilter(self, eventType, message):
        if eventType in (b"windows_generic_MSG", b"windows_dispatcher_MSG"):
            msg = ctypes.wintypes.MSG.from_address(int(message))
            if msg.message == WM_HOTKEY and msg.wParam == HOTKEY_ID:
                self._on_trigger()
                return True, 0
        return False, 0


class CheckWorker(QThread):
    finished_ok = Signal(object, str)
    finished_err = Signal(str)

    def __init__(self, client: EngFixApiClient, text: str, tone: str = "natural") -> None:
        super().__init__()
        self._client = client
        self._text = text
        self._tone = tone

    def run(self) -> None:
        try:
            result = self._client.check_text(self._text, tone=self._tone)
            self.finished_ok.emit(result, self._text)
        except ApiClientError as exc:
            self.finished_err.emit(exc.message)
        except Exception:
            self.finished_err.emit("Unexpected error. Please try again.")


class TelegramEngFixController(QObject):
    def __init__(self, app: QApplication) -> None:
        super().__init__()
        self._app = app
        self._own_pid = os.getpid()
        self._config = AppConfig.load()
        self._client = EngFixApiClient(self._config.endpoints, self._config.app_token)

        self._active_telegram_hwnd: Optional[int] = None
        self._active_telegram_rect: Optional[WindowRect] = None
        self._worker: Optional[CheckWorker] = None
        self._busy = False
        self._non_telegram_ticks = 0
        self._last_original_text = ""
        self._current_tone = "natural"

        # UI components
        self._icon = create_app_icon(64)
        self._app.setWindowIcon(self._icon)

        self._button = FloatingTriggerButton()
        self._button.clicked.connect(self.trigger_check)
        self._button.drag_finished.connect(self._on_button_dragged)

        self._popup = ReviewPopupCard()
        self._popup.apply_clicked.connect(self._on_apply_text)
        self._popup.tone_selected.connect(self._on_tone_selected)

        self._toast = MiniToast()

        # System Tray
        self._tray = QSystemTrayIcon(self._icon, self._app)
        self._tray.setToolTip(f"FixUrEnglish v{APP_VERSION} · Made by Mido")
        self._build_tray_menu()
        self._tray.show()

        if not self._config.first_run_shown:
            self._tray.showMessage(
                "FixUrEnglish is running ✨",
                "Open Telegram to see the ✨ button next to your message box (or press Ctrl+Shift+G).",
                self._icon,
                5000,
            )
            self._config.first_run_shown = True
            self._config.save()

        # Global hotkey (Ctrl+Shift+G)
        self._hotkey_filter = HotkeyEventFilter(self.trigger_check)
        self._app.installNativeEventFilter(self._hotkey_filter)
        user32.RegisterHotKey(None, HOTKEY_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_G)

        # Window tracker timer (~12 FPS, negligible CPU)
        self._track_timer = QTimer(self)
        self._track_timer.setInterval(85)
        self._track_timer.timeout.connect(self._poll_telegram_window)
        self._track_timer.start()

    def _build_tray_menu(self) -> None:
        menu = QMenu()
        quit_action = QAction("Exit", menu)
        quit_action.triggered.connect(self._quit)
        menu.addAction(quit_action)
        self._tray.setContextMenu(menu)

    def _physical_to_logical_bottom_right(self, rect: WindowRect) -> QPoint:
        """Converts physical Win32 bottom-right pixel to Qt logical screen coordinates."""
        screens = self._app.screens()
        target_screen = self._app.primaryScreen()
        for scr in screens:
            dpr = scr.devicePixelRatio()
            g = scr.geometry()
            phys_left = int(g.left() * dpr)
            phys_top = int(g.top() * dpr)
            phys_right = int((g.left() + g.width()) * dpr)
            phys_bottom = int((g.top() + g.height()) * dpr)
            cx = (rect.left + rect.right) // 2
            cy = (rect.top + rect.bottom) // 2
            if phys_left <= cx <= phys_right and phys_top <= cy <= phys_bottom:
                target_screen = scr
                break

        dpr = target_screen.devicePixelRatio() or 1.0
        return QPoint(int(round(rect.right / dpr)), int(round(rect.bottom / dpr)))

    def _reposition_button(self) -> None:
        if not self._active_telegram_rect or self._button.is_interacting:
            return
        br = self._physical_to_logical_bottom_right(self._active_telegram_rect)
        x = br.x() + self._config.offset_x
        y = br.y() + self._config.offset_y
        if self._button.pos() != QPoint(x, y):
            self._button.move(x, y)

    def _on_button_dragged(self, new_pos: QPoint) -> None:
        if not self._active_telegram_rect:
            return
        br = self._physical_to_logical_bottom_right(self._active_telegram_rect)
        self._config.offset_x = new_pos.x() - br.x()
        self._config.offset_y = new_pos.y() - br.y()
        self._config.save()

    def _poll_telegram_window(self) -> None:
        # Never fight the user or hide the button while they are pressing/dragging it
        if self._button.is_interacting:
            self._non_telegram_ticks = 0
            return

        fg = get_foreground_hwnd()
        if not fg:
            self._non_telegram_ticks += 1
            if self._non_telegram_ticks >= 3:
                self._hide_overlays()
            return

        fg_pid = get_window_pid(fg)
        if is_telegram_hwnd(fg):
            self._non_telegram_ticks = 0
            rect = get_window_rect(fg)
            if rect:
                self._active_telegram_hwnd = fg
                self._active_telegram_rect = rect
                self._reposition_button()
                if not self._button.isVisible():
                    self._button.show()
                    # Quietly warm TLS connection when user focuses Telegram
                    self._client.prewarm_async()
                return

        # Keep visible while user interacts with our popup or toast
        if fg_pid == self._own_pid and self._active_telegram_hwnd:
            self._non_telegram_ticks = 0
            rect = get_window_rect(self._active_telegram_hwnd)
            if rect:
                self._active_telegram_rect = rect
                self._reposition_button()
                return

        # Small grace period (~250ms) prevents brief flicker when Telegram opens tooltips/menus
        self._non_telegram_ticks += 1
        if self._non_telegram_ticks >= 3:
            self._hide_overlays()

    def _hide_overlays(self) -> None:
        if self._button.isVisible() and not self._busy:
            self._button.hide()
        if self._popup.isVisible() and get_window_pid(get_foreground_hwnd()) != self._own_pid:
            self._popup.hide()

    def trigger_check(self) -> None:
        if self._busy:
            return
        hwnd = self._active_telegram_hwnd
        if not hwnd:
            fg = get_foreground_hwnd()
            if is_telegram_hwnd(fg):
                hwnd = fg
                self._active_telegram_hwnd = fg
                self._active_telegram_rect = get_window_rect(fg)
        if not hwnd:
            return

        self._popup.hide()
        text = read_text_from_telegram(hwnd)
        anchor = self._button.pos() if self._button.isVisible() else QPoint(600, 500)

        if not text:
            self._toast.show_message(
                "Type an English message in Telegram first.",
                anchor,
                is_error=True,
            )
            return

        self._last_original_text = text
        self._start_check_worker(text, self._current_tone)

    def _on_tone_selected(self, tone: str) -> None:
        if self._busy or not self._last_original_text:
            return
        self._current_tone = tone
        self._start_check_worker(self._last_original_text, tone)

    def _start_check_worker(self, text: str, tone: str) -> None:
        self._busy = True
        self._button.set_loading(True)

        self._worker = CheckWorker(self._client, text, tone=tone)
        self._worker.finished_ok.connect(self._on_check_success)
        self._worker.finished_err.connect(self._on_check_error)
        self._worker.start()

    def _on_check_success(self, result: CheckResult, original_text: str) -> None:
        self._busy = False
        self._button.set_loading(False)
        anchor = self._button.pos() if self._button.isVisible() else QPoint(600, 500)
        self._popup.show_result(result, anchor, original_text=original_text)

    def _on_check_error(self, message_fa: str) -> None:
        self._busy = False
        self._button.set_loading(False)
        anchor = self._button.pos() if self._button.isVisible() else QPoint(600, 500)
        self._toast.show_message(message_fa, anchor, is_error=True, duration_ms=3600)

    def _on_apply_text(self, improved_text: str) -> None:
        hwnd = self._active_telegram_hwnd
        if not hwnd:
            return
        ok = replace_text_in_telegram(hwnd, improved_text)
        anchor = self._button.pos() if self._button.isVisible() else QPoint(600, 500)
        if ok:
            self._toast.show_message("Applied ✓", anchor, is_error=False, duration_ms=1600)
        else:
            self._toast.show_message("Couldn't replace text; use Copy instead.", anchor, is_error=True)

    def _quit(self) -> None:
        user32.UnregisterHotKey(None, HOTKEY_ID)
        self._tray.hide()
        self._app.quit()


def _acquire_single_instance_mutex():
    mutex = ctypes.windll.kernel32.CreateMutexW(None, False, "Local\\TelegramEngFix_SingleInstance_Mutex")
    ERROR_ALREADY_EXISTS = 183
    if ctypes.windll.kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        return None
    return mutex


def main() -> int:
    mutex = _acquire_single_instance_mutex()
    if mutex is None:
        return 0

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    app.setApplicationName(APP_NAME)

    controller = TelegramEngFixController(app)
    _ = controller
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
