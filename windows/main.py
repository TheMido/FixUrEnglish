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
    DEFAULT_OFFSET_X,
    DEFAULT_OFFSET_Y,
    AppConfig,
    is_autostart_enabled,
    set_autostart,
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
    finished_ok = Signal(object)
    finished_err = Signal(str)

    def __init__(self, client: EngFixApiClient, text: str) -> None:
        super().__init__()
        self._client = client
        self._text = text

    def run(self) -> None:
        try:
            result = self._client.check_text(self._text)
            self.finished_ok.emit(result)
        except ApiClientError as exc:
            self.finished_err.emit(exc.message_fa)
        except Exception:
            self.finished_err.emit("خطای غیرمنتظره رخ داد، دوباره امتحان کن.")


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

        # UI components
        self._icon = create_app_icon(64)
        self._app.setWindowIcon(self._icon)

        self._button = FloatingTriggerButton()
        self._button.clicked.connect(self.trigger_check)
        self._button.drag_finished.connect(self._on_button_dragged)

        self._popup = ReviewPopupCard()
        self._popup.apply_clicked.connect(self._on_apply_text)

        self._toast = MiniToast()

        # System Tray
        self._tray = QSystemTrayIcon(self._icon, self._app)
        self._tray.setToolTip(f"{APP_NAME} — دستیار اصلاح متن انگلیسی تلگرام")
        self._build_tray_menu()
        self._tray.show()

        if not self._config.first_run_shown:
            self._tray.showMessage(
                "TelegramEngFix فعال شد ✨",
                "وقتی تلگرام را باز کنید، دکمه ✨ کنار کادر تایپ ظاهر می‌شود (یا Ctrl+Shift+G بزنید).",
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

        status_action = QAction("✨ فعال کنار تلگرام", menu)
        status_action.setEnabled(False)
        menu.addAction(status_action)
        menu.addSeparator()

        check_now = QAction("بررسی متن الان (Ctrl+Shift+G)", menu)
        check_now.triggered.connect(self.trigger_check)
        menu.addAction(check_now)

        self._autostart_action = QAction("اجرای خودکار هنگام روشن شدن ویندوز", menu)
        self._autostart_action.setCheckable(True)
        self._autostart_action.setChecked(is_autostart_enabled())
        self._autostart_action.triggered.connect(self._toggle_autostart)
        menu.addAction(self._autostart_action)

        reset_pos = QAction("برگرداندن جای دکمه به حالت پیش‌فرض", menu)
        reset_pos.triggered.connect(self._reset_button_offset)
        menu.addAction(reset_pos)

        menu.addSeparator()
        quit_action = QAction("خروج", menu)
        quit_action.triggered.connect(self._quit)
        menu.addAction(quit_action)

        self._tray.setContextMenu(menu)

    def _toggle_autostart(self, checked: bool) -> None:
        ok = set_autostart(checked)
        if not ok:
            self._autostart_action.setChecked(not checked)

    def _reset_button_offset(self) -> None:
        self._config.offset_x = DEFAULT_OFFSET_X
        self._config.offset_y = DEFAULT_OFFSET_Y
        self._config.save()
        self._reposition_button()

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
        if not self._active_telegram_rect:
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
        fg = get_foreground_hwnd()
        if not fg:
            self._hide_overlays()
            return

        fg_pid = get_window_pid(fg)
        if is_telegram_hwnd(fg):
            rect = get_window_rect(fg)
            if rect:
                self._active_telegram_hwnd = fg
                self._active_telegram_rect = rect
                self._reposition_button()
                if not self._button.isVisible():
                    self._button.show()
                return

        # Keep visible while user interacts with our popup or toast
        if fg_pid == self._own_pid and self._active_telegram_hwnd:
            rect = get_window_rect(self._active_telegram_hwnd)
            if rect:
                self._active_telegram_rect = rect
                self._reposition_button()
                return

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
                "اول متن انگلیسی رو توی کادر تایپ تلگرام بنویس.",
                anchor,
                is_error=True,
            )
            return

        self._busy = True
        self._button.set_loading(True)

        self._worker = CheckWorker(self._client, text)
        self._worker.finished_ok.connect(self._on_check_success)
        self._worker.finished_err.connect(self._on_check_error)
        self._worker.start()

    def _on_check_success(self, result: CheckResult) -> None:
        self._busy = False
        self._button.set_loading(False)
        anchor = self._button.pos() if self._button.isVisible() else QPoint(600, 500)
        self._popup.show_result(result, anchor)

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
            self._toast.show_message("اصلاح با موفقیت اعمال شد ✓", anchor, is_error=False, duration_ms=1600)
        else:
            self._toast.show_message("جایگزینی انجام نشد؛ متن را کپی کن.", anchor, is_error=True)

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
