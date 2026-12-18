# FixUrEnglish ✨

One-click English grammar & naturalness checker docked directly on **Telegram Desktop** (Windows), backed by a free serverless **Multi-Provider AI Relay** (Vercel / Netlify) so your friends never need to configure API keys or install anything.

---

## Features

- **Native-feeling Telegram Overlay (Windows):** A subtle floating `✨` button appears only beside active Telegram Desktop clients (`Telegram.exe`, `AyuGram`, `Kotatogram`, `64Gram`, `Unigram`, `MaterialGram`), moves with the window, and never steals focus.
- **One-Click Check & Apply:** Reads the message box without losing your clipboard, evaluates **Grammar** & **Naturalness**, suggests a cleaner natural version (no clutter), and replaces the message in one click (`Enter` or click). Also supports global shortcut `Ctrl + Shift + G`.
- **Zero-Install Portable `.exe`:** Builds into a single standalone `TelegramEngFix.exe` with pre-configured endpoints & token so non-technical friends just double-click and go.
- **Free Multi-Provider AI Relay (`server/`):**
  - Built with [Hono](https://hono.dev/) — deploy for free on **Vercel** and/or **Netlify** (with multi-endpoint fallback in the client).
  - Automatic **multi-provider & multi-key failover** across **Groq**, **Google Gemini**, **OpenRouter**, **OpenAI**, **DeepSeek**, and custom OpenAI-compatible APIs.
  - Protected with `X-App-Token`, rate limiting, and non-English filtering to protect your API quota.
- **Secret-Safe by Design:** All AI API keys stay strictly in serverless Environment Variables; local build secrets live in git-ignored `windows/local_secrets.py`.

---

## Repository Structure

```text
FixUrEnglish/
├── server/          # Hono multi-provider AI relay (Vercel & Netlify ready)
│   ├── src/         # Core app, prompt spec, multi-provider failover
│   ├── api/         # Vercel Serverless entry
│   ├── netlify/     # Netlify Functions entry
│   └── tests/       # Automated unit & failover tests
├── windows/         # Windows Telegram overlay app (Python + PySide6)
│   ├── main.py      # Tray controller, hotkey, Telegram window tracker
│   ├── ui.py        # Floating ✨ button, Telegram-dark review popup, toast
│   ├── win32_bridge.py  # Non-destructive clipboard & Win32 window helpers
│   ├── api_client.py    # Multi-endpoint fallback client
│   └── build_exe.ps1    # Single-file portable .exe packager
└── docs/
    └── DEPLOY_AND_USE.md  # Step-by-step Persian deployment & sharing guide
```

---

## Quick Start

### 1. Deploy the Relay Server (`server/`)
1. Import this repo on [Vercel](https://vercel.com) (Hobby free plan) and set **Root Directory** to `server`.
2. Add Environment Variables (see `server/.env.example`):
   - `APP_TOKENS` — private access token shared between your builds and the server
   - `PROVIDER_ORDER` — e.g. `groq,gemini,openrouter,openai`
   - Any combination of `GROQ_API_KEYS`, `GEMINI_API_KEYS`, `OPENROUTER_API_KEYS`, `OPENAI_API_KEYS`, `DEEPSEEK_API_KEYS`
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
3. Share `windows/dist/TelegramEngFix.exe` with your trusted friends (do not upload builds containing your private `APP_TOKEN` to public releases).

For the full Persian setup guide, see [docs/DEPLOY_AND_USE.md](docs/DEPLOY_AND_USE.md).

---

## Roadmap

- [x] **Phase 1:** Free serverless multi-provider AI relay (Vercel + Netlify)
- [x] **Phase 2:** Windows portable Telegram overlay app (`TelegramEngFix.exe`)
- [ ] **Phase 3:** Native Android app (Kotlin + AccessibilityService overlay for Telegram)
