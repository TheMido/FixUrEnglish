# FixUrEnglish ✨

[![Release](https://img.shields.io/github/v/release/TheMido/FixUrEnglish?style=flat-square&color=2AABEE&label=release)](https://github.com/TheMido/FixUrEnglish/releases/latest)
[![Android](https://img.shields.io/badge/Android-6.0%E2%80%9316-3DDC84?style=flat-square&logo=android&logoColor=white)](https://github.com/TheMido/FixUrEnglish/releases/latest)
[![Windows](https://img.shields.io/badge/Windows-10%2F11-0078D6?style=flat-square&logo=windows&logoColor=white)](#2-build-the-portable-windows-app-windows)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

One-click English grammar & naturalness checker for **Telegram** on **Android** and **Windows**, backed by a free serverless **Multi-Provider AI Relay** (Vercel / Netlify) so friends never need to configure API keys or install dependencies.

---

## Download (Android)

Download the latest universal APK from **[GitHub Releases](https://github.com/TheMido/FixUrEnglish/releases/latest)** (`FixUrEnglish-v1.1.0.apk`, works on Android 6.0 – 16 across all 32/64-bit devices):

1. Install **`FixUrEnglish-v1.1.0.apk`** (upgrades seamlessly over `v1.0.0` — or update directly from inside the app via **Check for Updates**).
2. Open **Accessibility Service** → go to **Downloaded apps** (Xiaomi) or **Installed apps** (Samsung / Pixel) and enable **FixUrEnglish**.
3. Tap **Background Stability → Allow** so your phone never stops the floating button in the background.

---

## Features

- **Semantic & Idiomatic Upgrades:** Goes beyond spelling and grammar — elevates weak phrasing into natural native English (e.g. *"very hungry"* → *"starving"*, *"very tired"* → *"exhausted"*), and rescues mixed **Persian / Finglish** words mid-sentence.
- **One-Tap Tone Selector & Word Diff:** Switch between **Natural**, **Casual**, and **Formal** directly inside the review card, with green **word-level diff highlighting** showing exactly what changed (applied cleanly as plain text).
- **Chat & Reply Context (Android):** Optionally reads the last few visible chat messages and any active **Reply-to** preview bar so suggestions match the conversation (toggleable in settings).
- **Native Android App (`android/`):** Universal single APK (`minSdk 23`, `targetSdk 35`, `v1 + v2` signed) with a steady pinned floating button, silent top notification-shade **Turn Off** button, Quick Settings tile, TLS Keep-Alive pre-warming + local LRU cache, 1-tap Background Stability exemption, and built-in **GitHub Releases Update Checker**.
- **Native-feeling Telegram Overlay (`windows/`):** A subtle floating `✨` button appears beside active Telegram Desktop clients (`Telegram.exe`, `AyuGram`, `Kotatogram`, `64Gram`, `Unigram`, `MaterialGram`), moves smoothly with the window, preserves multi-format clipboard contents (images, files, HTML), and uses persistent Keep-Alive connections.
- **Zero-Install Portable `.exe`:** Builds into a single standalone `TelegramEngFix.exe` with pre-configured endpoints & token so non-technical friends just double-click and go.
- **Fast Multi-Provider AI Relay (`server/`):**
  - Built with [Hono](https://hono.dev/) on **Vercel** (`fra1` Frankfurt) and/or **Netlify** with **Vercel Runtime Cache** shared across all users.
  - **Complexity-based routing** (ultra-fast **Groq LPU** for everyday chat messages, frontier models for longer multi-line messages), hedged racing, round-robin multi-key rotation, periodic model benchmarking, and automatic **quarantine of retired (`404`/`410`) models**.
  - Protected with `X-App-Token`, rate limiting, and non-English filtering to protect your API quota.
- **Secret-Safe by Design:** All AI API keys stay strictly in serverless Environment Variables; local build secrets live in git-ignored `windows/local_secrets.py` and `android/local.secrets.properties`.

---

## Repository Structure

```text
FixUrEnglish/
├── server/          # Hono multi-provider AI relay (Vercel & Netlify ready)
│   ├── src/         # Core app, prompt spec, multi-provider & multi-key failover
│   ├── api/         # Vercel Serverless entry
│   ├── netlify/     # Netlify Functions entry
│   └── tests/       # Automated unit & failover tests
├── windows/         # Windows Telegram overlay app (Python + PySide6)
│   ├── main.py      # Tray controller, hotkey, Telegram window tracker
│   ├── ui.py        # Floating ✨ button, Telegram-dark review popup, toast
│   ├── win32_bridge.py  # Non-destructive clipboard & Win32 window helpers
│   ├── api_client.py    # Multi-endpoint fallback client
│   └── build_exe.ps1    # Single-file portable .exe packager
├── android/         # Native Android app (Kotlin + AccessibilityService)
│   ├── app/src/     # Main UI, overlay controller, keep-alive FGS, updater
│   ├── version.properties  # App version metadata (v1.1.0)
│   └── build_apk.ps1       # Portable universal release APK builder
```

---

## Self-Hosting & Building

### 1. Deploy the Relay Server (`server/`)
1. Import this repo on [Vercel](https://vercel.com) (Hobby free plan) and set **Root Directory** to `server`.
2. Add Environment Variables (see `server/.env.example`):
   - `APP_TOKENS` — private access token shared between your builds and the server
   - `PROVIDER_ORDER` — e.g. `custom,groq,gemini,openrouter`
   - Any combination of `CUSTOM_PROVIDERS_JSON`, `GROQ_API_KEYS`, `GEMINI_API_KEYS`, `OPENROUTER_API_KEYS`, `OPENAI_API_KEYS`, `DEEPSEEK_API_KEYS`
3. Deploy and verify `GET https://<your-app>.vercel.app/api/health`.

Local server tests:
```bash
cd server
npm install
npm run typecheck
npm test
```

### 2. Build the Portable Windows App (`windows/`)
1. Copy `windows/local_secrets.example.py` to `windows/local_secrets.py` (git-ignored) and fill in your deployed server URL(s) and `APP_TOKEN`.
2. Run the build script on Windows:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\windows\build_exe.ps1
   ```
3. Share `windows/dist/TelegramEngFix.exe` with your trusted friends.

### 3. Build the Universal Android APK (`android/`)
1. Copy `android/local.secrets.example.properties` to `android/local.secrets.properties` (git-ignored) and fill in your deployed server URL(s) and `APP_TOKEN`.
2. Run the build script on Windows:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\android\build_apk.ps1
   ```
3. Share `android/dist/FixUrEnglish-v1.1.0.apk` (compatible with Android 6.0 – 16).

---

## License

Released under the [MIT License](LICENSE).  
*Made by Mido*
