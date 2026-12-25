# Freefall Skydive (macOS & Windows)

Cross-platform port of [Freefall](https://github.com/walidboulanouar/freefall) with an **OpenAI Skydive**-style floating desktop UI, smooth animated cursor, transparent click-through overlay, **YOLO + Fast** defaults, Arabic/Indonesian/English RTL & Unicode support, and **zero-API-key ChatGPT Plan support via Codex CLI** (`chatgpt:gpt-6.1-terra` planner + `chatgpt-live` WebRTC `v3` voice).

## Install in 1 Command

### macOS (MacBook — Apple Silicon / Intel)
Make sure you have Python 3.11+, Node.js 20+, and `codex login` (ChatGPT plan):
```bash
git clone https://github.com/cahyoadhi/freefall-skydive.git ~/freefall-skydive && cd ~/freefall-skydive && chmod +x install-mac.sh && ./install-mac.sh
```
Then open **Freefall Skydive** from Spotlight (`Cmd+Space` → `Freefall Skydive`) or `~/Applications`.
> Grant **Screen Recording**, **Accessibility**, and **Microphone** permissions when macOS prompts.

### Windows
```powershell
git clone https://github.com/cahyoadhi/freefall-skydive.git "$env:USERPROFILE\freefall-skydive"; cd "$env:USERPROFILE\freefall-skydive"; .\install-win.ps1
```
Then launch **Freefall Skydive** from the Desktop or Start Menu shortcut (no black console window).

### Install via AI Coding Agent (MacBook Prompt)
Just paste this into Claude Code / Codex / Antigravity on your MacBook:
> Clone `https://github.com/cahyoadhi/freefall-skydive`, run `./install-mac.sh`, verify `codex login status` shows ChatGPT, and launch `Freefall Skydive.app`.

## Default Configuration
- **Model:** `chatgpt:default` (**GPT-6.3 Astra**, smartest & pre-warmed at startup, zero API key). You can switch to `chatgpt:gpt-6.1-terra` or `chatgpt:gpt-6-luna` in Settings.
- **Mode:** `Drive` + **YOLO mode ON** (no confirmation popups) + **Action speed: Fast** (sharp `1280px` frames, smart existing-window focus so it reuses open Chrome/apps instead of spawning duplicates, fast settle, smooth cursor glide).
- **Live Voice:** Click the waveform button to talk via Codex WebRTC `v3` using your ChatGPT login (works identically on macOS and Windows via Electron's Chromium WebRTC).
- **Shortcuts:** `Option+Space` (macOS) / `Alt+Space` (Windows) to summon · **`Esc` ×2** emergency stop · Moving your mouse immediately pauses.
