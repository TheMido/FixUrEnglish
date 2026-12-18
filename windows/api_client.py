from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

import requests

GRAMMAR_EN = {
    "perfect": "Great",
    "minor": "Minor Fix",
    "needs_fix": "Needs Fix",
}

NATURALNESS_EN = {
    "natural": "Natural",
    "okay": "Okay",
    "unnatural": "Unnatural",
}

ERROR_MESSAGES_EN = {
    "unauthorized": "Invalid access token.",
    "server_misconfigured": "Server token is not configured.",
    "rate_limited": "Too many requests. Please wait a few seconds.",
    "invalid_json": "Invalid request format.",
    "empty_text": "No text found to check.",
    "text_too_long": "Message is too long (max 1500 characters).",
    "no_english_text": "No English text found to check.",
    "no_providers": "No AI providers are configured on the server.",
    "upstream_failed": "AI service didn't respond. Please try again.",
}


@dataclass
class CheckResult:
    grammar: str
    grammar_label: str
    naturalness: str
    naturalness_label: str
    needs_change: bool
    improved: str


class ApiClientError(Exception):
    def __init__(self, message: str, code: str = "error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class EngFixApiClient:
    def __init__(self, endpoints: List[str], app_token: str, timeout_sec: float = 14.0) -> None:
        self.endpoints = [e.rstrip("/") for e in endpoints if e.strip()]
        self.app_token = app_token.strip()
        self.timeout_sec = timeout_sec

    def check_text(self, text: str) -> CheckResult:
        if not self.endpoints:
            raise ApiClientError("Server URL is not configured.", "no_endpoints")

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
                    "Request timed out. Please try again.", "timeout"
                )
                continue
            except requests.RequestException:
                last_error = ApiClientError(
                    "Could not reach server. Check your internet connection.", "network"
                )
                continue

            try:
                data = res.json()
            except ValueError:
                last_error = ApiClientError("Invalid server response.", "bad_response")
                continue

            if res.status_code == 200:
                grammar = str(data.get("grammar", "minor")).lower()
                naturalness = str(data.get("naturalness", "okay")).lower()
                return CheckResult(
                    grammar=grammar,
                    grammar_label=GRAMMAR_EN.get(grammar, "Minor Fix"),
                    naturalness=naturalness,
                    naturalness_label=NATURALNESS_EN.get(naturalness, "Okay"),
                    needs_change=bool(data.get("needs_change", True)),
                    improved=str(data.get("improved", "")).strip(),
                )

            err_code = str(data.get("error") or f"http_{res.status_code}")
            msg = ERROR_MESSAGES_EN.get(err_code)

            if res.status_code in (400, 401, 429):
                raise ApiClientError(
                    msg or "Invalid request or rate limit reached.",
                    err_code,
                )

            last_error = ApiClientError(
                msg or "Service temporarily unavailable. Please try again.",
                err_code,
            )

        raise last_error or ApiClientError("Unexpected server error.", "unknown")
