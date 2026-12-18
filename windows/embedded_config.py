# فایل عمومی (امن برای گیت‌هاب) — مقادیر واقعی را در local_secrets.py بگذارید.
# فایل local_secrets.py در .gitignore قرار دارد و هرگز در گیت‌هاب آپلود نمی‌شود،
# اما هنگام اجرای build_exe.ps1 به صورت خودکار داخل فایل TelegramEngFix.exe قرار می‌گیرد.

EMBEDDED_ENDPOINTS = [
    "http://localhost:3000",
]

EMBEDDED_APP_TOKEN = "change-me-to-a-strong-secret-token"

try:
    from local_secrets import (  # type: ignore[import-not-found]
        EMBEDDED_APP_TOKEN as _LOCAL_TOKEN,
        EMBEDDED_ENDPOINTS as _LOCAL_ENDPOINTS,
    )

    if _LOCAL_ENDPOINTS:
        EMBEDDED_ENDPOINTS = list(_LOCAL_ENDPOINTS)
    if _LOCAL_TOKEN:
        EMBEDDED_APP_TOKEN = str(_LOCAL_TOKEN)
except ImportError:
    pass
