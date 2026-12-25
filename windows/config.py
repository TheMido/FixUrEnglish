from __future__ import annotations

import json
import os
import sys
import winreg
from dataclasses import dataclass, field
from pathlib import Path
from typing import List

from embedded_config import EMBEDDED_APP_TOKEN, EMBEDDED_ENDPOINTS

APP_NAME = "TelegramEngFix"
APP_VERSION = "1.1.0"
RUN_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"

DEFAULT_OFFSET_X = -118  # Distance from right edge of Telegram window (logical px)
DEFAULT_OFFSET_Y = -58   # Distance from bottom edge of Telegram window (logical px)


def get_appdata_dir() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home())
    path = Path(base) / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_settings_path() -> Path:
    return get_appdata_dir() / "settings.json"


def get_local_override_path() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent / "config.local.json"
    return Path(__file__).parent / "config.local.json"


@dataclass
class AppConfig:
    endpoints: List[str] = field(default_factory=lambda: list(EMBEDDED_ENDPOINTS))
    app_token: str = EMBEDDED_APP_TOKEN
    offset_x: int = DEFAULT_OFFSET_X
    offset_y: int = DEFAULT_OFFSET_Y
    first_run_shown: bool = False

    def save(self) -> None:
        data = {
            "offset_x": self.offset_x,
            "offset_y": self.offset_y,
            "first_run_shown": self.first_run_shown,
        }
        try:
            get_settings_path().write_text(
                json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        except OSError:
            pass

    @classmethod
    def load(cls) -> "AppConfig":
        cfg = cls()

        # 1. Load user persisted UI preferences (position offset, first run flag)
        settings_path = get_settings_path()
        if settings_path.exists():
            try:
                raw = json.loads(settings_path.read_text(encoding="utf-8"))
                if isinstance(raw.get("offset_x"), int):
                    cfg.offset_x = raw["offset_x"]
                if isinstance(raw.get("offset_y"), int):
                    cfg.offset_y = raw["offset_y"]
                if isinstance(raw.get("first_run_shown"), bool):
                    cfg.first_run_shown = raw["first_run_shown"]
                if isinstance(raw.get("endpoints"), list) and raw["endpoints"]:
                    cfg.endpoints = [str(u).strip().rstrip("/") for u in raw["endpoints"] if str(u).strip()]
                if isinstance(raw.get("app_token"), str) and raw["app_token"].strip():
                    cfg.app_token = raw["app_token"].strip()
            except (OSError, ValueError):
                pass

        # 2. Optional local developer override file next to script/exe
        local_override = get_local_override_path()
        if local_override.exists():
            try:
                raw = json.loads(local_override.read_text(encoding="utf-8"))
                if isinstance(raw.get("endpoints"), list) and raw["endpoints"]:
                    cfg.endpoints = [str(u).strip().rstrip("/") for u in raw["endpoints"] if str(u).strip()]
                if isinstance(raw.get("app_token"), str) and raw["app_token"].strip():
                    cfg.app_token = raw["app_token"].strip()
            except (OSError, ValueError):
                pass

        # Normalize endpoints
        cfg.endpoints = [u.strip().rstrip("/") for u in cfg.endpoints if u.strip()]
        return cfg


def is_autostart_enabled() -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, APP_NAME)
            return bool(val)
    except OSError:
        return False


def set_autostart(enabled: bool) -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                if getattr(sys, "frozen", False):
                    cmd = f'"{sys.executable}"'
                else:
                    pythonw = Path(sys.executable).with_name("pythonw.exe")
                    exe = str(pythonw if pythonw.exists() else sys.executable)
                    script = str(Path(__file__).with_name("main.py").resolve())
                    cmd = f'"{exe}" "{script}"'
                winreg.SetValueEx(key, APP_NAME, 0, winreg.REG_SZ, cmd)
            else:
                try:
                    winreg.DeleteValue(key, APP_NAME)
                except FileNotFoundError:
                    pass
        return True
    except OSError:
        return False
