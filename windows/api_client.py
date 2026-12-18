from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

import requests


@dataclass
class CheckResult:
    grammar: str
    grammar_fa: str
    naturalness: str
    naturalness_fa: str
    needs_change: bool
    improved: str


class ApiClientError(Exception):
    def __init__(self, message_fa: str, code: str = "error") -> None:
        super().__init__(message_fa)
        self.message_fa = message_fa
        self.code = code


class EngFixApiClient:
    def __init__(self, endpoints: List[str], app_token: str, timeout_sec: float = 14.0) -> None:
        self.endpoints = [e.rstrip("/") for e in endpoints if e.strip()]
        self.app_token = app_token.strip()
        self.timeout_sec = timeout_sec

    def check_text(self, text: str) -> CheckResult:
        if not self.endpoints:
            raise ApiClientError("آدرس سرور تنظیم نشده است.", "no_endpoints")

        last_error: Optional[ApiClientError] = None
        headers = {
            "Content-Type": "application/json",
            "X-App-Token": self.app_token,
        }

        for base_url in self.endpoints:
            url = f"{base_url}/api/check"
            try:
                res = requests.post(
                    url,
                    json={"text": text},
                    headers=headers,
                    timeout=self.timeout_sec,
                )
            except requests.Timeout:
                last_error = ApiClientError(
                    "زمان اتصال به سرور تمام شد، دوباره امتحان کن.", "timeout"
                )
                continue
            except requests.RequestException:
                last_error = ApiClientError(
                    "اتصال به سرور برقرار نشد. اینترنت خود را بررسی کن.", "network"
                )
                continue

            try:
                data = res.json()
            except ValueError:
                last_error = ApiClientError("پاسخ سرور نامعتبر بود.", "bad_response")
                continue

            if res.status_code == 200:
                return CheckResult(
                    grammar=str(data.get("grammar", "minor")),
                    grammar_fa=str(data.get("grammar_fa", "نامشخص")),
                    naturalness=str(data.get("naturalness", "okay")),
                    naturalness_fa=str(data.get("naturalness_fa", "نامشخص")),
                    needs_change=bool(data.get("needs_change", True)),
                    improved=str(data.get("improved", "")).strip(),
                )

            msg_fa = str(data.get("message_fa") or "")
            err_code = str(data.get("error") or f"http_{res.status_code}")

            # Client-side validation / auth errors shouldn't retry another mirror unnecessarily
            if res.status_code in (400, 401, 429):
                raise ApiClientError(
                    msg_fa or "درخواست معتبر نیست یا محدودیت ارسال فعال شده است.",
                    err_code,
                )

            # 5xx errors -> try fallback endpoint if available
            last_error = ApiClientError(
                msg_fa or "سرویس موقتاً در دسترس نیست، دوباره امتحان کن.",
                err_code,
            )

        raise last_error or ApiClientError("خطای ناشناخته در ارتباط با سرور.", "unknown")
