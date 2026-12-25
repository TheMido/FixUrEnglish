from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import os
import time
from dataclasses import dataclass
from typing import Dict, Optional

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
dwmapi = ctypes.windll.dwmapi

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
DWMWA_EXTENDED_FRAME_BOUNDS = 9

GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOOLWINDOW = 0x00000080

INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002

VK_CONTROL = 0x11
VK_SHIFT = 0x10
VK_MENU = 0x12  # Alt
VK_RIGHT = 0x27
VK_A = 0x41
VK_C = 0x43
VK_V = 0x56

WM_HOTKEY = 0x0312
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_NOREPEAT = 0x4000
VK_G = 0x47

CF_TEXT = 1
CF_OEMTEXT = 7
CF_DIB = 8
CF_UNICODETEXT = 13
CF_HDROP = 15
CF_LOCALE = 16
CF_DIBV5 = 17
GMEM_MOVEABLE = 0x0002

# GDI / non-HGLOBAL formats that must NOT be copied with GlobalLock/GlobalSize
_UNSAFE_NON_MEMORY_FORMATS = {2, 3, 9, 14, 0x0082, 0x0083, 0x008E}
_MAX_SAVED_CLIPBOARD_BYTES = 16 * 1024 * 1024  # 16 MB safety cap per format

CLIPBOARD_SENTINEL = "__TELEGRAM_ENG_FIX_EMPTY_SENTINEL_9f3a__"

TELEGRAM_PROCESS_NAMES = {
    "telegram.exe",
    "ayugram.exe",
    "kotatogram.exe",
    "64gram.exe",
    "unigram.exe",
    "materialgram.exe",
}

ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("_pad", ctypes.c_byte * 32)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUT_UNION)]


# Configure 64-bit safe ctypes signatures
user32.GetForegroundWindow.restype = wintypes.HWND
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindow.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsIconic.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetWindowRect.restype = wintypes.BOOL
user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT
user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
user32.GetAsyncKeyState.restype = ctypes.c_short

user32.OpenClipboard.argtypes = [wintypes.HWND]
user32.OpenClipboard.restype = wintypes.BOOL
user32.CloseClipboard.restype = wintypes.BOOL
user32.EmptyClipboard.restype = wintypes.BOOL
user32.EnumClipboardFormats.argtypes = [wintypes.UINT]
user32.EnumClipboardFormats.restype = wintypes.UINT
user32.GetClipboardSequenceNumber.restype = wintypes.DWORD
user32.GetClipboardData.argtypes = [wintypes.UINT]
user32.GetClipboardData.restype = wintypes.HANDLE
user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
user32.SetClipboardData.restype = wintypes.HANDLE

kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.LPWSTR,
    ctypes.POINTER(wintypes.DWORD),
]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
kernel32.GlobalSize.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalSize.restype = ctypes.c_size_t
kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalUnlock.restype = wintypes.BOOL

dwmapi.DwmGetWindowAttribute.argtypes = [
    wintypes.HWND,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.DWORD,
]
dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long

try:
    GetWindowLongPtr = user32.GetWindowLongPtrW
    SetWindowLongPtr = user32.SetWindowLongPtrW
except AttributeError:
    GetWindowLongPtr = user32.GetWindowLongW
    SetWindowLongPtr = user32.SetWindowLongW

GetWindowLongPtr.argtypes = [wintypes.HWND, ctypes.c_int]
GetWindowLongPtr.restype = ctypes.c_ssize_t
SetWindowLongPtr.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
SetWindowLongPtr.restype = ctypes.c_ssize_t


@dataclass
class WindowRect:
    hwnd: int
    left: int
    top: int
    right: int
    bottom: int

    @property
    def width(self) -> int:
        return self.right - self.left

    @property
    def height(self) -> int:
        return self.bottom - self.top


def make_window_no_activate(hwnd: int) -> None:
    """Apply WS_EX_NOACTIVATE so clicking our floating button never steals focus from Telegram."""
    if not hwnd:
        return
    style = GetWindowLongPtr(hwnd, GWL_EXSTYLE)
    SetWindowLongPtr(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW)


def get_process_name_for_hwnd(hwnd: int) -> Optional[str]:
    if not hwnd:
        return None
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return None

    h_proc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not h_proc:
        return None
    try:
        buf_size = wintypes.DWORD(512)
        buf = ctypes.create_unicode_buffer(buf_size.value)
        if kernel32.QueryFullProcessImageNameW(h_proc, 0, buf, ctypes.byref(buf_size)):
            return os.path.basename(buf.value).lower()
        return None
    finally:
        kernel32.CloseHandle(h_proc)


def get_window_pid(hwnd: int) -> int:
    if not hwnd:
        return 0
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return int(pid.value)


def get_window_rect(hwnd: int) -> Optional[WindowRect]:
    if not hwnd or not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
        return None
    rect = wintypes.RECT()
    hr = dwmapi.DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        ctypes.byref(rect),
        ctypes.sizeof(rect),
    )
    if hr != 0:
        if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return None
    if rect.right <= rect.left or rect.bottom <= rect.top:
        return None
    return WindowRect(hwnd=hwnd, left=rect.left, top=rect.top, right=rect.right, bottom=rect.bottom)


def get_foreground_hwnd() -> int:
    return int(user32.GetForegroundWindow() or 0)


def is_telegram_hwnd(hwnd: int) -> bool:
    name = get_process_name_for_hwnd(hwnd)
    return name in TELEGRAM_PROCESS_NAMES if name else False


def _open_clipboard_retry(retries: int = 8, delay: float = 0.01) -> bool:
    for _ in range(retries):
        if user32.OpenClipboard(None):
            return True
        time.sleep(delay)
    return False


def snapshot_clipboard() -> Dict[int, bytes]:
    """Saves all HGLOBAL clipboard formats (text, images/DIB, files/HDROP, HTML) so nothing is lost."""
    saved: Dict[int, bytes] = {}
    if not _open_clipboard_retry():
        return saved
    try:
        fmt = 0
        while True:
            fmt = int(user32.EnumClipboardFormats(fmt))
            if fmt == 0:
                break
            if fmt in _UNSAFE_NON_MEMORY_FORMATS:
                continue
            handle = user32.GetClipboardData(fmt)
            if not handle:
                continue
            size = int(kernel32.GlobalSize(handle))
            if size <= 0 or size > _MAX_SAVED_CLIPBOARD_BYTES:
                continue
            ptr = kernel32.GlobalLock(handle)
            if not ptr:
                continue
            try:
                saved[fmt] = ctypes.string_at(ptr, size)
            finally:
                kernel32.GlobalUnlock(handle)
    except Exception:
        pass
    finally:
        user32.CloseClipboard()
    return saved


def restore_clipboard(saved: Dict[int, bytes]) -> None:
    """Restores all previously snapshotted clipboard formats."""
    if not saved:
        return
    if not _open_clipboard_retry():
        return
    try:
        user32.EmptyClipboard()
        for fmt, raw in saved.items():
            if not raw:
                continue
            h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw))
            if not h_mem:
                continue
            ptr = kernel32.GlobalLock(h_mem)
            if not ptr:
                continue
            try:
                ctypes.memmove(ptr, raw, len(raw))
            finally:
                kernel32.GlobalUnlock(h_mem)
            user32.SetClipboardData(fmt, h_mem)
    except Exception:
        pass
    finally:
        user32.CloseClipboard()


def get_clipboard_text() -> Optional[str]:
    if not _open_clipboard_retry():
        return None
    try:
        handle = user32.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return None
        ptr = kernel32.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(handle)
    finally:
        user32.CloseClipboard()


def set_clipboard_text(text: str) -> bool:
    if not _open_clipboard_retry():
        return False
    try:
        user32.EmptyClipboard()
        encoded = (text + "\0").encode("utf-16-le")
        h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(encoded))
        if not h_mem:
            return False
        ptr = kernel32.GlobalLock(h_mem)
        if not ptr:
            return False
        ctypes.memmove(ptr, encoded, len(encoded))
        kernel32.GlobalUnlock(h_mem)
        return bool(user32.SetClipboardData(CF_UNICODETEXT, h_mem))
    finally:
        user32.CloseClipboard()


def _make_key_input(vk: int, key_up: bool = False) -> INPUT:
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    inp.u.ki = KEYBDINPUT(
        wVk=vk,
        wScan=0,
        dwFlags=KEYEVENTF_KEYUP if key_up else 0,
        time=0,
        dwExtraInfo=0,
    )
    return inp


def _send_inputs(inputs: list[INPUT]) -> None:
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def _release_modifiers() -> None:
    to_release = []
    for vk in (VK_SHIFT, VK_MENU, VK_CONTROL):
        if user32.GetAsyncKeyState(vk) & 0x8000:
            to_release.append(_make_key_input(vk, key_up=True))
    if to_release:
        _send_inputs(to_release)
        time.sleep(0.012)


def _send_ctrl_combo(vk_key: int) -> None:
    _send_inputs(
        [
            _make_key_input(VK_CONTROL, False),
            _make_key_input(vk_key, False),
            _make_key_input(vk_key, True),
            _make_key_input(VK_CONTROL, True),
        ]
    )


def _send_single_key(vk_key: int) -> None:
    _send_inputs(
        [
            _make_key_input(vk_key, False),
            _make_key_input(vk_key, True),
        ]
    )


def read_text_from_telegram(telegram_hwnd: int) -> str:
    """Fast, multi-format clipboard-safe read using GetClipboardSequenceNumber polling."""
    if not telegram_hwnd or not user32.IsWindow(telegram_hwnd):
        return ""

    saved_clip = snapshot_clipboard()
    try:
        set_clipboard_text(CLIPBOARD_SENTINEL)
        seq_before = int(user32.GetClipboardSequenceNumber())
        _release_modifiers()
        if get_foreground_hwnd() != telegram_hwnd:
            user32.SetForegroundWindow(telegram_hwnd)
            time.sleep(0.025)

        _send_ctrl_combo(VK_A)
        time.sleep(0.015)
        _send_ctrl_combo(VK_C)

        copied: Optional[str] = None
        for _ in range(25):  # Up to 200ms max, typically finishes in ~16-32ms!
            time.sleep(0.008)
            if int(user32.GetClipboardSequenceNumber()) != seq_before:
                current = get_clipboard_text()
                if current is not None and current != CLIPBOARD_SENTINEL:
                    copied = current
                    break

        _send_single_key(VK_RIGHT)
        return (copied or "").strip()
    finally:
        if saved_clip:
            restore_clipboard(saved_clip)


def replace_text_in_telegram(telegram_hwnd: int, new_text: str) -> bool:
    """Replaces text inside Telegram's message box while preserving all user clipboard formats."""
    if not telegram_hwnd or not user32.IsWindow(telegram_hwnd):
        return False

    saved_clip = snapshot_clipboard()
    try:
        if not set_clipboard_text(new_text):
            return False
        _release_modifiers()
        user32.SetForegroundWindow(telegram_hwnd)
        time.sleep(0.03)
        _send_ctrl_combo(VK_A)
        time.sleep(0.015)
        _send_ctrl_combo(VK_V)
        time.sleep(0.07)
        return True
    finally:
        if saved_clip:
            restore_clipboard(saved_clip)
