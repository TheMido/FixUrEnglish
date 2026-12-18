from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtWidgets import QApplication
from ui import create_app_icon


def main() -> None:
    app = QApplication(sys.argv)
    icon = create_app_icon(256)
    pix = icon.pixmap(256, 256)
    out = Path(__file__).parent / "app_icon.ico"
    pix.save(str(out), "ICO")
    print(f"Generated {out}")
    app.quit()


if __name__ == "__main__":
    main()
