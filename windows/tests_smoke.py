from __future__ import annotations

import os
import sys
import unittest
from unittest.mock import MagicMock, patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import QPoint
from PySide6.QtWidgets import QApplication

from api_client import ApiClientError, CheckResult, EngFixApiClient
from ui import FloatingTriggerButton, MiniToast, ReviewPopupCard, create_app_icon


class WindowsAppSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.app = QApplication.instance() or QApplication(sys.argv)

    def test_api_client_multi_endpoint_fallback(self) -> None:
        client = EngFixApiClient(
            endpoints=["https://primary.example", "https://backup.example"],
            app_token="tok-123",
        )

        mock_ok = MagicMock()
        mock_ok.status_code = 200
        mock_ok.json.return_value = {
            "grammar": "minor",
            "grammar_fa": "اصلاح جزئی",
            "naturalness": "okay",
            "naturalness_fa": "قابل قبول",
            "needs_change": True,
            "improved": "Hey, are we still on for tomorrow?",
        }

        import requests

        with patch("api_client.requests.post", side_effect=[requests.ConnectionError("blocked"), mock_ok]) as m:
            res = client.check_text("hey are we still on tmrw?")
            self.assertEqual(m.call_count, 2)
            self.assertEqual(res.grammar, "minor")
            self.assertEqual(res.grammar_fa, "اصلاح جزئی")
            self.assertTrue(res.needs_change)
            self.assertEqual(res.improved, "Hey, are we still on for tomorrow?")

    def test_api_client_stops_on_400_persian_error(self) -> None:
        client = EngFixApiClient(
            endpoints=["https://primary.example", "https://backup.example"],
            app_token="tok-123",
        )
        mock_400 = MagicMock()
        mock_400.status_code = 400
        mock_400.json.return_value = {
            "error": "no_english_text",
            "message_fa": "متن انگلیسی برای بررسی پیدا نشد.",
        }
        with patch("api_client.requests.post", return_value=mock_400) as m:
            with self.assertRaises(ApiClientError) as ctx:
                client.check_text("سلام")
            self.assertEqual(m.call_count, 1)
            self.assertIn("انگلیسی", ctx.exception.message_fa)

    def test_ui_widgets_instantiate_and_render(self) -> None:
        icon = create_app_icon(64)
        self.assertFalse(icon.isNull())

        btn = FloatingTriggerButton()
        btn.set_loading(True)
        btn.set_loading(False)

        toast = MiniToast()
        toast.show_message("تست پیام", QPoint(400, 400))
        toast.hide()

        card = ReviewPopupCard()
        res = CheckResult(
            grammar="needs_fix",
            grammar_fa="نیاز به اصلاح",
            naturalness="unnatural",
            naturalness_fa="غیرطبیعی",
            needs_change=True,
            improved="Hey bro, are we still on for the meeting tomorrow?",
        )
        card.show_result(res, QPoint(500, 500))
        self.assertEqual(card._text_edit.toPlainText(), res.improved)
        card.hide_card()


if __name__ == "__main__":
    unittest.main()
