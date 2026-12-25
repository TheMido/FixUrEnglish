from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import List, Optional

import requests
from requests.adapters import HTTPAdapter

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
    tone: str = "natural"


class ApiClientError(Exception):
    def __init__(self, message: str, code: str = "error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class EngFixApiClient:
    """Persistent HTTP Keep-Alive client with TLS pre-warming and local LRU cache."""

    def __init__(self, endpoints: List[str], app_token: str, timeout_sec: float = 14.0) -> None:
        self.endpoints = [e.rstrip("/") for e in endpoints if e.strip()]
        self.app_token = app_token.strip()
        self.timeout_sec = timeout_sec

        # Persistent session reuses TCP + TLS sockets across clicks (~200-300ms faster per check)
        self._session = requests.Session()
        adapter = HTTPAdapter(pool_connections=4, pool_maxsize=8)
        self._session.mount("https://", adapter)
        self._session.mount("http://", adapter)
        self._session.headers.update(
            {
                "Content-Type": "application/json",
                "Connection": "keep-alive",
            }
        )

        self._cache: OrderedDict[tuple[str, str], CheckResult] = OrderedDict()
        self._cache_lock = threading.Lock()
        self._last_prewarm_at = 0.0

    def prewarm_async(self, min_interval_sec: float = 45.0) -> None:
        """Quietly warms TCP+TLS connection via lightweight 0-byte HEAD /api/health."""
        now = time.monotonic()
        if not self.endpoints or (now - self._last_prewarm_at) < min_interval_sec:
            return
        self._last_prewarm_at = now

        def _ping() -> None:
            try:
                self._session.head(f"{self.endpoints[0]}/api/health", timeout=4.0)
            except requests.RequestException:
                pass

        threading.Thread(target=_ping, daemon=True).start()

    def check_text(self, text: str, tone: str = "natural") -> CheckResult:
        if not self.endpoints:
            raise ApiClientError("Server URL is not configured.", "no_endpoints")

        clean_text = text.strip()
        clean_tone = (tone or "natural").strip().lower()
        if clean_tone not in ("natural", "casual", "formal"):
            clean_tone = "natural"

        cache_key = (clean_tone, clean_text)
        with self._cache_lock:
            cached = self._cache.get(cache_key)
            if cached is not None:
                self._cache.move_to_end(cache_key)
                return cached

        last_error: Optional[ApiClientError] = None
        headers = {
            "X-App-Token": self.app_token,
        }
        payload = {"text": clean_text, "tone": clean_tone}

        for base_url in self.endpoints:
            url = f"{base_url}/api/check"
            try:
                res = self._session.post(
                    url,
                    json=payload,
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
                result = CheckResult(
                    grammar=grammar,
                    grammar_label=GRAMMAR_EN.get(grammar, "Minor Fix"),
                    naturalness=naturalness,
                    naturalness_label=NATURALNESS_EN.get(naturalness, "Okay"),
                    needs_change=bool(data.get("needs_change", True)),
                    improved=str(data.get("improved", "")).strip(),
                    tone=clean_tone,
                )
                with self._cache_lock:
                    self._cache[cache_key] = result
                    self._cache.move_to_end(cache_key)
                    while len(self._cache) > 50:
                        self._cache.popitem(last=False)
                return result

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
