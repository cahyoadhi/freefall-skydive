<p align="center">
  <img src="desktop/nimbus.png" alt="Nimbus" width="84" />
</p>

<h1 align="center">Nimbus</h1>

<p align="center">
  <b>Cross-platform voice &amp; screen desktop co-pilot for macOS and Windows.</b><br/>
  Works directly with your existing ChatGPT plan via Codex CLI (zero API key required), or any API / local model.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT" />
  <img src="https://img.shields.io/badge/macOS-14%2B-111217?logo=apple" alt="macOS 14+" />
  <img src="https://img.shields.io/badge/Windows-10%2F11-0078D4?logo=windows" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/ChatGPT%20Plan-Codex%20CLI-10B981" alt="ChatGPT Plan via Codex CLI" />
</p>

<p align="center">
  <img src="assets/nimbus/nimbus-result.png" alt="Nimbus floating bar and result summary card" width="620" />
</p>

---

## Features

- **Minimal Floating Orb Bar (macOS & Windows):** Frameless, always-on-top translucent dark pill bar with a dynamic luminous voice orb that breathes and reacts live to audio, thinking, acting, and handover states.
- **Zero API Key Required (ChatGPT Plan via Codex CLI):** Uses your existing `codex login` (Plus / Pro / Business) for both screen planning (`chatgpt:default` — GPT-6.3 Astra, GPT-6.1 Terra, GPT-6 Luna) and **hands-free Live Voice over Codex WebRTC `v3`**. Also supports OpenAI, Anthropic, Gemini, OpenRouter, local Ollama, and a local adhRouter gateway.
- **Fast & Smart by Default:** Pre-warms Codex at startup, reuses already-open browser/app windows instead of spawning duplicates, blocks blind multi-batch hallucinations so popups get fresh screenshots, and defaults to **Drive + Fast + YOLO mode**.
- **Mid-Task Steering & Session Memory:** Remember earlier turns for natural follow-ups (*"scroll lagi"*, *"klik yang kedua"*), or type right into the bar mid-task to redirect Nimbus on the fly.
- **"Your Mouse Wins" Handover:** Touching your physical mouse or keyboard pauses Nimbus immediately and shows a **You're in control · Resume / Stop** banner. Press **`Esc` ×2** anytime for an instant kill-switch.
- **Smooth AI Virtual Cursor & Screen Annotations:** Glowing virtual cursor with soft motion trail and click ripples in `Drive` / `Dry-run`, plus SVG circles, arrows, highlights, and numbered step callouts in `Guide` mode.
- **Multilingual & RTL Ready:** Full Unicode input (including Arabic `العربية`, Indonesian, English, Japanese, Chinese, Spanish) without switching OS keyboard layouts, plus automatic RTL rendering.

<p align="center">
  <img src="assets/nimbus/nimbus-live.png" alt="Nimbus Live Voice active" width="520" /><br/>
  <img src="assets/nimbus/nimbus-handover.png" alt="Nimbus human handover banner" width="520" /><br/>
  <img src="assets/nimbus/nimbus-settings.png" alt="Nimbus settings drawer" width="520" />
</p>

---

## Quick Install

### Prerequisites
- **Python 3.11+** and **Node.js 20+**
- **Codex CLI** signed in with your ChatGPT account (no API key needed):
  ```bash
  npm i -g @openai/codex
  codex login
  codex login status   # should say "Logged in using ChatGPT"
  ```

### macOS (MacBook — 1 Command)
```bash
git clone https://github.com/cahyoadhi/nimbus.git ~/nimbus && cd ~/nimbus && chmod +x install-mac.sh && ./install-mac.sh
```
This installs the Python `.venv`, sets up Electron, and creates **`~/Applications/Nimbus.app`** so you can launch **Nimbus** directly from Spotlight (`Cmd+Space` → `Nimbus`).
> On first launch on macOS, grant **Screen Recording**, **Accessibility**, and **Microphone** permissions when prompted.

### Semantic desktop controls
Nimbus can use the optional `agent-desktop` accessibility runtime for stable
button, field, menu, and tab actions. Install it once on either Windows or
macOS with `npm install -g agent-desktop`. On macOS, also allow the terminal or
Nimbus in **System Settings → Privacy & Security → Accessibility**. If the
helper is unavailable, Nimbus automatically falls back to screenshot-based
mouse and keyboard input.

### Windows (1 Command in PowerShell)
```powershell
git clone https://github.com/cahyoadhi/nimbus.git "$env:USERPROFILE\nimbus"; cd "$env:USERPROFILE\nimbus"; .\install-win.ps1
```
Creates Desktop & Start Menu shortcuts (**Nimbus**) with zero console window.

### Install via AI Coding Agent (MacBook / Windows Prompt)
Paste this into Claude Code, Codex, or Antigravity on another machine:
> Clone `https://github.com/cahyoadhi/nimbus`, run `./install-mac.sh` (or `.\install-win.ps1` on Windows), verify `codex login status` shows ChatGPT, and launch Nimbus.

### Updating Nimbus
- **1-click inside the app:** Open **Settings → Update** (or right-click the **Nimbus** tray icon → **Check for Updates**). Nimbus pulls the latest commits from GitHub, updates dependencies if needed, and restarts automatically.
- **Or via terminal:** run `./update-nimbus.sh` (macOS) or `.\update-nimbus.ps1` (Windows).

---

## Modes & Controls

| Mode | Behavior |
|---|---|
| **`Drive`** *(default)* | Full mouse & keyboard execution with smooth cursor glide and click ripples. |
| **`Guide`** | Never clicks — draws circles, arrows, highlights, and numbered steps on your screen. |
| **`Dry-run`** | Plans and previews cursor targets on the overlay without posting OS input. |

### Shortcuts
- **Summon / focus Nimbus:** `Option+Space` (macOS) · `Alt+Space` (Windows)
- **Live Voice (Codex WebRTC `v3`):** Click the glowing **Orb** on the left of the bar
- **Emergency stop:** **`Esc` ×2** (or `Cmd+Shift+X` / `Ctrl+Shift+X`, or red Stop button)
- **Dismiss summary / settings:** `Esc`

### Switching Models
Click the **Settings** sliders icon on the right of the bar → choose **Model**:
- `ChatGPT · GPT-6.3 Astra` *(default — smartest)*
- `ChatGPT · GPT-6.1 Terra` *(fast computer-use model)*
- `ChatGPT · GPT-6 Luna` *(ultra-fast for simple tasks)*
- `adhRouter · cx/gpt-5.5-image` *(local OpenAI-compatible gateway)*
- Or switch to OpenAI API, Anthropic Claude, Google Gemini, OpenRouter, local Ollama, or adhRouter (`Optional API keys` inside Settings).

For adhRouter, start the local gateway on its usual port `20128`, then select the adhRouter model in Settings. The endpoint can be overridden with `FREEFALL_ADHROUTER_BASE_URL`, for example `http://127.0.0.1:20128/v1`.

---

## Architecture

```mermaid
flowchart LR
  UI["Nimbus Electron UI<br/>(macOS & Windows)"] <-->|Loopback WS + Token| BR["Nimbus Python Bridge<br/>(nimbus_bridge.py)"]
  UI <-->|Chromium WebRTC + oai-events| V3["Codex Realtime v3<br/>(ChatGPT Login)"]
  BR --> PLAN["Freefall Brain + SafetyGate<br/>(ChatGPT Codex / Any Model)"]
  PLAN --> ACT["Native Capture & Input<br/>(Win32/mss · Quartz/SCK)"]
  BR -->|Cursor Trail & Drawings| OV["Transparent Click-Through<br/>Overlay Window"]
```

---

## Credits & License

Built on top of the open-source **[Freefall](https://github.com/walidboulanouar/freefall)** engine (MIT License), extended with:
- Cross-platform **Nimbus** Electron floating orb UI & click-through overlay for macOS and Windows
- Native Windows Codex CLI DACL trust checks & discovery
- Cross-platform Chromium WebRTC `v3` bridge for ChatGPT-plan Live Voice
- Session follow-up memory, mid-task steering, smart existing-window focus, and single-batch-per-turn popup handling

Licensed under the [MIT License](LICENSE).
