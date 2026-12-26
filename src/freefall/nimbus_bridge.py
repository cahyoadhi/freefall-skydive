"""Cross-platform Nimbus Bridge Server (Windows & macOS) built on Freefall.

Runs on loopback only (`ws://127.0.0.1:<port>/nimbus`, also accepts `/skydive`),
authenticated with a per-run bearer token passed by the Electron shell. Exposes:
- Real Freefall planner loop (`Brain`, `Capturer`, `Executor`, `SafetyGate`,
  `KillSwitch`, `UserInputMonitor`) across Windows & macOS.
- Real Codex CLI ChatGPT-plan authentication (`chatgpt:default`) with zero API keys
  plus optional OpenAI/Anthropic/Gemini/OpenRouter/Ollama providers.
- Cross-platform Codex Realtime v3 WebRTC signaling (`chatgpt-live:default`)
  bridged to Electron's Chromium `RTCPeerConnection` + `oai-events` DataChannel.
- Skydive-grade desktop UX: session follow-up memory, mid-task steering,
  "Your Mouse Wins" pause & resume, 3-tier cursor glide speed (`slow`/`default`/`fast`),
  smart existing-window reuse (never spawns duplicate Chrome/apps), and rich
  overlay annotations (`circle`, `arrow`, `highlight`, `step`, `label`, `answer`).
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import re
import secrets
import signal
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from websockets.asyncio.server import serve as ws_serve
from websockets.exceptions import ConnectionClosed

from .act.backend import make_input_backend
from .act.events import OSEvent
from .act.executor import ExecResult, Executor
from .act.focus import make_front_app
from .act.interrupt import UserInputMonitor
from .act.mapping import Mapping
from .brain import Brain, BrainConfig
from .capture.backends import make_backend as make_capture_backend
from .capture.capturer import Capturer
from .capture.displays import cursor_position, list_displays
from .capture.gate import ChangeGate
from .capture.ring import FrameRing
from .clock import SessionClock
from .commands import GUIDE_VERBS, MUTATING, Command
from .config import Config, load_config
from .decide import get_decider
from .live.bridge import BridgeCallTransport
from .live.chatgpt import ChatGPTLiveBackend, voice_prompt
from .live_excel import build_live_excel, is_excel_build_request
from .providers import chatgpt, get_provider
from .providers._http import aclose_all
from .providers.base import ProviderError
from .redact import redact
from .safety.gate import SafetyGate
from .safety.killswitch import KillSwitch
from .tasks import TaskStore
from .telemetry import Telemetry
from .agent_desktop import AgentDesktopAdapter
from .elements import ElementStore, ElementTable


SETTINGS_PATH = Path.home() / ".nimbus" / "config.json"
LEGACY_SETTINGS_PATH = Path.home() / ".freefall" / "skydive-ui.json"
DEFAULT_SETTINGS: dict[str, Any] = {
    "provider": "chatgpt:default",
    "live_provider": "chatgpt-live:default",
    "decider": "local",
    "mode": "drive",  # drive | guide | dry-run
    "speed": "fast",  # slow | default | fast
    "keep_focus": True,
    "language": "",
    "voice": "",
    "speak_replies": True,
    "tts_voice": "auto-female",
    "confirm_risky": False,
    "yolo_mode": True,
    "openai_api_key": "",
    "gemini_api_key": "",
    "anthropic_api_key": "",
    "openrouter_api_key": "",
    "adhrouter_api_key": "",
}
MAX_HISTORY = 6

_ID_HINT_WORDS = re.compile(
    r"\b(sudah|selesai|berhasil|dibuat|dibuka|ditutup|tabel|keuangan|halaman|dengan|untuk|"
    r"yang|dan|tidak|bisa|silakan|tersimpan|otomatis|rumus|warna|kolom|baris|tab)\b",
    re.I,
)


def _clean_text_for_speech(text: str) -> str:
    """Strip file paths, URLs, and markdown punctuation so spoken replies sound natural."""
    lines = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.lower().startswith(("saved:", "file:", "path:")):
            continue
        line = re.sub(r"https?://\S+", "", line)
        line = re.sub(r"[A-Za-z]:\\[^\s]+", "", line)
        line = re.sub(r"[`*_#>~]+", " ", line)
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            lines.append(line)
    out = ". ".join(lines).strip()
    out = re.sub(r"\.\s*\.", ".", out)
    if len(out) > 420:
        cut = out[:420].rsplit(".", 1)[0].strip()
        out = (cut + ".") if len(cut) > 80 else (out[:420].rsplit(" ", 1)[0].strip() + ".")
    return out


def _pick_tts_voice(text: str, configured: str = "auto-female", lang_hint: str = "") -> str:
    """Pick a natural Edge Neural female voice matching the reply language (0 API key)."""
    cfg_v = (configured or "").strip()
    if cfg_v and cfg_v != "auto-female":
        return cfg_v
    if re.search(r"[\u0600-\u06FF]", text) or lang_hint == "ar":
        return "ar-SA-ZariyahNeural"
    if re.search(r"[\u3040-\u30FF]", text) or lang_hint == "ja":
        return "ja-JP-NanamiNeural"
    if re.search(r"[\u4E00-\u9FFF]", text) or lang_hint == "zh":
        return "zh-CN-XiaoxiaoNeural"
    if lang_hint == "id" or _ID_HINT_WORDS.search(text):
        return "id-ID-GadisNeural"
    if lang_hint == "es":
        return "es-ES-ElviraNeural"
    return "en-US-AriaNeural"


def load_ui_settings() -> dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    src = SETTINGS_PATH if SETTINGS_PATH.is_file() else (LEGACY_SETTINGS_PATH if LEGACY_SETTINGS_PATH.is_file() else None)
    if src is not None:
        try:
            raw = json.loads(src.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for k in DEFAULT_SETTINGS:
                    if k in raw:
                        out[k] = raw[k]
        except Exception:
            pass
    return out


def save_ui_settings(data: dict[str, Any]) -> dict[str, Any]:
    cur = load_ui_settings()
    for k in DEFAULT_SETTINGS:
        if k in data:
            cur[k] = data[k]
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(cur, indent=2), encoding="utf-8")
    return cur


def mask_settings(data: dict[str, Any]) -> dict[str, Any]:
    out = dict(data)
    for k in ("openai_api_key", "gemini_api_key", "anthropic_api_key", "openrouter_api_key", "adhrouter_api_key"):
        v = str(out.get(k) or "")
        out[f"has_{k}"] = bool(v)
        out[k] = ""
    return out


def detect_environment() -> dict[str, Any]:
    codex_path = chatgpt.find_codex()
    codex_status = chatgpt.login_status(codex_path) if codex_path else "missing"
    displays = []
    try:
        for d in list_displays():
            displays.append(
                {
                    "id": d.display_id,
                    "x": d.x,
                    "y": d.y,
                    "width": d.width_pt,
                    "height": d.height_pt,
                    "scale": d.scale,
                    "primary": d.is_main,
                }
            )
    except Exception:
        pass
    return {
        "platform": "windows" if sys.platform == "win32" else ("macos" if sys.platform == "darwin" else "linux"),
        "codex_found": bool(codex_path),
        "codex_status": codex_status,
        "displays": displays,
    }


def _strip_win11_chrome(hwnds: list[int]) -> None:
    """Disable Windows 11 DWM non-client titlebar/border on frameless transparent Electron windows.

    Electron 35 on Windows 11 creates `frame: false, thickFrame: false` windows with
    GWL_STYLE=0x14000000 (WS_OVERLAPPED without WS_POPUP), causing DWM to paint a
    31px white titlebar strip at the top edge. Setting DWMNCRP_DISABLED + WS_POPUP
    eliminates it completely.
    """
    if sys.platform != "win32" or not hwnds:
        return
    try:
        import ctypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
        for raw_hwnd in hwnds:
            hwnd = int(raw_hwnd)
            if hwnd <= 0:
                continue
            dwmapi.DwmSetWindowAttribute(hwnd, 2, ctypes.byref(ctypes.c_int(1)), 4)
            dwmapi.DwmSetWindowAttribute(hwnd, 33, ctypes.byref(ctypes.c_int(1)), 4)
            dwmapi.DwmSetWindowAttribute(hwnd, 34, ctypes.byref(ctypes.c_uint(0xFFFFFFFE)), 4)
            st = user32.GetWindowLongW(hwnd, -16) & 0xFFFFFFFF
            new_st = (st & ~0x00CF0000) | 0x80000000
            signed_st = new_st if new_st < 0x80000000 else new_st - 0x100000000
            user32.SetWindowLongW(hwnd, -16, ctypes.c_long(signed_st))
            user32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020)
    except Exception:
        pass


class _ResilientCaptureBackend:
    """Retries transient 1-frame Windows GDI BitBlt hiccups before reporting capture loss."""

    def __init__(self, inner, retries: int = 5, delay_s: float = 0.06):
        self._inner = inner
        self.name = getattr(inner, "name", "auto")
        self._retries = retries
        self._delay_s = delay_s

    def grab(self, display, max_edge: int):
        last_exc = None
        for attempt in range(self._retries):
            try:
                return self._inner.grab(display, max_edge)
            except Exception as exc:
                last_exc = exc
                if attempt + 1 < self._retries:
                    time.sleep(self._delay_s)
        assert last_exc is not None
        raise last_exc


def _list_open_windows_win32() -> list[tuple[int, str, str]]:
    """Return visible top-level non-Nimbus windows on Windows as (hwnd, title, exe_stem)."""
    if sys.platform != "win32":
        return []
    try:
        import ctypes
        import ctypes.wintypes as wt

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        results: list[tuple[int, str, str]] = []

        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        def enum_cb(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            title = buf.value.strip()
            if not title or title in ("Program Manager", "Nimbus", "Nimbus Overlay", "Freefall Skydive", "Freefall Skydive Overlay"):
                return True
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            exe_stem = ""
            hproc = kernel32.OpenProcess(0x1000, False, pid.value)
            if hproc:
                try:
                    pbuf = ctypes.create_unicode_buffer(512)
                    plen = wt.DWORD(512)
                    if kernel32.QueryFullProcessImageNameW(hproc, 0, pbuf, ctypes.byref(plen)):
                        exe_stem = Path(pbuf.value).stem.lower()
                finally:
                    kernel32.CloseHandle(hproc)
            if exe_stem == "electron":
                return True
            results.append((int(hwnd), title, exe_stem))
            return True

        user32.EnumWindows(enum_cb, 0)
        return results
    except Exception:
        return []


def _focus_window_win32(hwnd: int) -> bool:
    if sys.platform != "win32":
        return False
    try:
        import ctypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.keybd_event(0x12, 0, 0, 0)
        user32.keybd_event(0x12, 0, 2, 0)
        return bool(user32.SetForegroundWindow(hwnd))
    except Exception:
        return False


def _focus_existing_app_win32(target: str) -> str | None:
    """If a visible window matches `target` (e.g. 'chrome', 'excel'), focus it instead of opening a duplicate."""
    q = target.strip().lower()
    if not q:
        return None
    aliases = {
        "google chrome": ("chrome", "google chrome"),
        "chrome": ("chrome", "google chrome"),
        "edge": ("msedge", "microsoft edge"),
        "microsoft edge": ("msedge", "microsoft edge"),
        "firefox": ("firefox", "mozilla firefox"),
        "excel": ("excel", "microsoft excel"),
        "word": ("winword", "microsoft word"),
        "notepad": ("notepad",),
        "explorer": ("explorer", "file explorer"),
        "vscode": ("code", "visual studio code"),
        "vs code": ("code", "visual studio code"),
    }
    terms = aliases.get(q, (q,))
    for hwnd, title, exe_stem in _list_open_windows_win32():
        tl = title.lower()
        if any(t == exe_stem or t in exe_stem or t in tl for t in terms):
            if _focus_window_win32(hwnd):
                return title
    return None


def _focus_mentioned_app_win32(prompt_text: str) -> str | None:
    """If the user's request names an already-open app (e.g. 'chrome', 'excel', 'shopee'), focus it immediately."""
    if sys.platform != "win32":
        return None
    low = (prompt_text or "").lower()
    if not low:
        return None
    keyword_map = (
        ("google chrome", "chrome"),
        ("chrome", "chrome"),
        ("youtube", "chrome"),
        ("shopee", "chrome"),
        ("edge", "edge"),
        ("firefox", "firefox"),
        ("excel", "excel"),
        ("word", "word"),
        ("notepad", "notepad"),
        ("vscode", "vscode"),
        ("vs code", "vscode"),
        ("explorer", "explorer"),
    )
    for kw, target in keyword_map:
        if kw in low:
            focused = _focus_existing_app_win32(target)
            if focused:
                return focused
    return None


def _focus_top_desktop_window() -> str | None:
    """Return keyboard focus to the topmost real desktop app behind Nimbus."""
    if sys.platform != "win32":
        return None
    wins = _list_open_windows_win32()
    if wins:
        hwnd, title, _ = wins[0]
        if _focus_window_win32(hwnd):
            return title
    return None


@dataclass
class TargetLock:
    """Keeps a run attached to one desktop application.

    Window titles change during normal work, so the executable identity is the
    stable part of the lock. A changed foreground executable causes the next
    mutating command to be rejected and the planner gets a fresh screenshot.
    """

    hwnd: int = 0
    title: str = ""
    exe: str = ""
    blocked_reason: str = ""

    @classmethod
    def capture(cls) -> "TargetLock":
        wins = _list_open_windows_win32()
        if not wins:
            return cls()
        hwnd, title, exe = wins[0]
        return cls(hwnd=hwnd, title=title, exe=(exe or "").lower())

    def check(self) -> tuple[bool, str]:
        if not self.exe or sys.platform != "win32":
            return True, ""
        wins = _list_open_windows_win32()
        if not wins:
            return False, "The target application is no longer visible."
        _hwnd, title, exe = wins[0]
        current = (exe or "").lower()
        if current != self.exe:
            reason = f"Target changed from {self.exe} to {current or title}."
            self.blocked_reason = reason
            return False, reason
        return True, ""

    def adopt(self, app: str | None) -> None:
        if not app:
            return
        wins = _list_open_windows_win32()
        needle = str(app).lower()
        for hwnd, title, exe in wins:
            if needle in title.lower() or needle in (exe or "").lower():
                self.hwnd, self.title, self.exe = hwnd, title, (exe or "").lower()
                self.blocked_reason = ""
                return


def _display_point(cmd: Command, mapping: Mapping | None) -> tuple[float, float] | None:
    if mapping is None:
        return None
    args = getattr(cmd, "args", None) or {}
    x = args.get("x", args.get("x1"))
    y = args.get("y", args.get("y1"))
    if x is not None and y is not None:
        return mapping.to_global(float(x), float(y))
    return None


def _display_point2(cmd: Command, mapping: Mapping | None) -> tuple[float, float] | None:
    if mapping is None:
        return None
    args = getattr(cmd, "args", None) or {}
    x2 = args.get("x2")
    y2 = args.get("y2")
    if x2 is not None and y2 is not None:
        return mapping.to_global(float(x2), float(y2))
    return None


def _agent_desktop_table(envelope: dict[str, Any] | None, frame) -> ElementTable | None:
    """Convert agent-desktop's bounded AX/UIA tree into Freefall's #N table."""
    if not envelope or envelope.get("ok") is not True or frame is None:
        return None
    data = envelope.get("data") or {}
    tree = data.get("tree")
    if not isinstance(tree, dict):
        return None
    root_box = tree.get("bounds") or {}
    source_w = float(root_box.get("width") or frame.width)
    source_h = float(root_box.get("height") or frame.height)
    if source_w <= 0 or source_h <= 0:
        return None
    sx, sy = frame.width / source_w, frame.height / source_h
    roles = {"textfield": "AXTextField", "searchbox": "AXSearchField", "button": "button",
             "link": "link", "tab": "tab", "menuitem": "menuitem", "checkbox": "checkbox",
             "radio": "radio", "combobox": "combobox", "slider": "slider"}
    elements: dict[int, dict[str, Any]] = {}
    n = 0
    def walk(node: Any) -> None:
        nonlocal n
        if not isinstance(node, dict):
            return
        actions = {str(a).lower() for a in (node.get("available_actions") or [])}
        box = node.get("bounds")
        role = str(node.get("role") or "").lower()
        if isinstance(box, dict) and node.get("ref_id") and ("click" in actions or "typetext" in actions or "setvalue" in actions):
            try:
                x = round((float(box.get("x", 0)) - float(root_box.get("x", 0))) * sx)
                y = round((float(box.get("y", 0)) - float(root_box.get("y", 0))) * sy)
                w = round(float(box.get("width", 0)) * sx)
                h = round(float(box.get("height", 0)) * sy)
                if w > 0 and h > 0 and 0 <= x + w // 2 < frame.width and 0 <= y + h // 2 < frame.height:
                    n += 1
                    el: dict[str, Any] = {"role": roles.get(role, role or "button"), "x": x, "y": y, "w": w, "h": h,
                        "desktop_ref": str(node["ref_id"])}
                    for key in ("name", "description", "value"):
                        if node.get(key): el["name" if key == "description" else key] = str(node[key])[:200]
                    if "disabled" in {str(s).lower() for s in (node.get("states") or [])}: el["enabled"] = False
                    elements[n] = el
            except (TypeError, ValueError):
                pass
        for child in node.get("children") or []:
            walk(child)
    walk(tree)
    if not elements:
        return None
    return ElementTable(str(data.get("snapshot_id") or "agent-desktop"), int(getattr(frame, "seq", 0)), frame.width, frame.height, elements)


class ObservableExecutor(Executor):
    """Wraps Freefall's Executor to mirror smooth cursor motion and annotations to Nimbus's overlay."""

    def __init__(self, *args, on_visual=None, on_say=None, on_phase=None, target_lock: TargetLock | None = None, mode: str = "drive", speed: str = "fast", semantic_adapter=None, **kwargs):
        self._evidence_changes = kwargs.pop("evidence_changes", None)
        super().__init__(*args, **kwargs)
        self._on_visual = on_visual
        self._on_say = on_say
        self._on_phase = on_phase
        self._target_lock = target_lock
        self._last_action_fingerprint: tuple[str, int, int] | None = None
        self._same_action_count = 0
        self._same_action_changes: int | None = None
        self._mode = mode
        self._speed = speed
        self._ribbon_keytip_until: float = 0.0
        self._semantic_adapter = semantic_adapter

    async def execute(self, cmd: Command, frame=None) -> ExecResult:
        # Stop near-identical pointer actions before they become a long loop.
        # The existing Brain guard compares command strings. This guard also
        # treats a click that moved only a few pixels as the same target when
        # the screen has not produced new evidence.
        args = getattr(cmd, "args", None) or {}
        if cmd.verb in ("click", "double", "drag"):
            x = int(float(args.get("x", args.get("x1", -999))))
            y = int(float(args.get("y", args.get("y1", -999))))
            fp = (cmd.verb, x // 32, y // 32)
            changes = self._evidence_changes() if self._evidence_changes else None
            if fp == self._last_action_fingerprint and changes == self._same_action_changes:
                self._same_action_count += 1
            else:
                self._last_action_fingerprint = fp
                self._same_action_count = 1
                self._same_action_changes = changes
            if self._same_action_count > 3:
                reason = "The same screen target was attempted repeatedly without visible change."
                if self._on_phase:
                    self._on_phase("blocked", reason)
                res = ExecResult(cmd)
                res.error = reason + " Use a different recovery strategy or report what is blocking the task."
                return res
        if self._target_lock is not None and cmd.verb in MUTATING and cmd.verb != "open":
            allowed, reason = self._target_lock.check()
            if not allowed:
                if self._on_phase:
                    self._on_phase("blocked", reason)
                res = ExecResult(cmd)
                res.error = f"target lock: {reason} Re-read the screenshot and re-focus the requested app before acting."
                return res
        if self._on_phase and cmd.verb in MUTATING:
            self._on_phase("working", cmd.raw)
        mapping = Mapping.for_frame(frame) if frame is not None else None
        args = getattr(cmd, "args", None) or {}
        if cmd.verb == "say" and self._on_say:
            msg = str(args.get("text") or args.get("message") or "").strip()
            if msg:
                self._on_say(msg)
        pt = _display_point(cmd, mapping)

        # In Guide mode, never post mutating desktop input; only draw/point.
        if self._mode == "guide" and cmd.verb not in GUIDE_VERBS and cmd.verb not in ("done", "ask", "wait", "note"):
            if self._on_visual and pt is not None:
                self._on_visual(
                    "draw",
                    {
                        "kind": "circle",
                        "x": pt[0],
                        "y": pt[1],
                        "radius": 28,
                        "label": cmd.raw[:60],
                    },
                )
            res = ExecResult(cmd)
            res.posted_t = self.clock.now()
            return res

        if self._on_visual:
            if cmd.verb in GUIDE_VERBS and cmd.verb not in ("say", "done", "note", "task", "wait", "inspect"):
                payload: dict[str, Any] = {"kind": cmd.verb, "raw": cmd.raw}
                if pt is not None:
                    payload["x"], payload["y"] = pt[0], pt[1]
                p2 = _display_point2(cmd, mapping)
                if p2 is not None:
                    payload["x2"], payload["y2"] = p2[0], p2[1]
                if args.get("w") is not None and args.get("h") is not None and mapping is not None:
                    dw, dh = mapping.scale_delta(float(args["w"]), float(args["h"]))
                    payload["w"], payload["h"] = round(dw, 1), round(dh, 1)
                if args.get("r") is not None:
                    payload["radius"] = float(args["r"])
                if args.get("n") is not None:
                    payload["step"] = args["n"]
                label_or_text = args.get("text") or args.get("label") or args.get("message")
                if label_or_text:
                    payload["text"] = str(label_or_text)
                self._on_visual("draw", payload)
            elif pt is not None:
                self._on_visual(
                    "cursor",
                    {
                        "x": pt[0],
                        "y": pt[1],
                        "verb": cmd.verb,
                        "label": cmd.raw[:48],
                        "dry_run": self._mode == "dry-run",
                        "speed": self._speed,
                        "fast": self._speed == "fast",
                    },
                )
            elif cmd.verb in ("type", "press", "hotkey", "open"):
                self._on_visual(
                    "action_badge",
                    {
                        "verb": cmd.verb,
                        "label": cmd.raw[:52],
                        "dry_run": self._mode == "dry-run",
                    },
                )

        if self._mode == "guide":
            res = ExecResult(cmd)
            res.posted_t = self.clock.now()
            return res

        # Prefer the accessibility ref delivered by agent-desktop. This keeps
        # actions stable when a window moves and gives macOS AX / Windows UIA
        # the same first-class path. Coordinate input remains the fallback.
        if (self.live and self._semantic_adapter and cmd.verb in ("el_press", "el_focus", "el_type")
                and isinstance(args.get("element"), dict) and args["element"].get("desktop_ref")):
            ref = str(args["element"]["desktop_ref"])
            if cmd.verb == "el_type":
                ok, detail = await self._semantic_adapter.type(ref, str(args.get("text") or ""))
            elif cmd.verb == "el_focus":
                ok, detail = await self._semantic_adapter.focus(ref)
            else:
                ok, detail = await self._semantic_adapter.click(ref)
            res = ExecResult(cmd)
            res.posted_t = self.clock.now()
            res.injected = ok
            if not ok:
                res.error = "semantic action failed: " + (detail or "stale accessibility ref")
            if ok and cmd.verb in ("el_press", "el_type"):
                await asyncio.sleep(0.08)
            return res

        # Native `open "App/URL"` support for both Windows and macOS when in Drive mode
        if cmd.verb == "open" and self.live:
            target = str(args.get("text") or args.get("target") or "").strip()
            res = ExecResult(cmd)
            if not target:
                res.error = "open requires a target name or URL"
                return res
            try:
                import subprocess
                import webbrowser

                if target.startswith(("http://", "https://")):
                    webbrowser.open(target)
                    res.opened_kind = "url"
                elif sys.platform == "win32":
                    focused = _focus_existing_app_win32(target)
                    if focused:
                        res.opened_kind = "app"
                        res.opened_app = focused
                    else:
                        os.startfile(target)  # type: ignore[attr-defined]
                        res.opened_kind = "app"
                        # Wait briefly until the newly launched app window appears so the planner
                        # does not burn 6-8 turns emitting `wait 1200`.
                        for _ in range(16):
                            if self.killswitch.stopped:
                                break
                            await asyncio.sleep(0.25)
                            appeared = _focus_existing_app_win32(target)
                            if appeared:
                                res.opened_app = appeared
                                break
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", "-a", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    res.opened_kind = "app"
                else:
                    subprocess.Popen(["xdg-open", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    res.opened_kind = "app"
                if not res.opened_app:
                    res.opened_app = target
                res.injected = True
                res.posted_t = self.clock.now()
                if self._target_lock is not None:
                    self._target_lock.adopt(res.opened_app or target)
            except Exception as exc:
                res.error = f"could not open {target!r}: {exc}"
            return res

        # Smooth ease-out OS cursor glide with 3-tier speed (slow / default / fast)
        if self.live and pt is not None and cmd.verb in ("click", "double", "move"):
            try:
                sx, sy = cursor_position()
                tx, ty = pt
                dist = ((tx - sx) ** 2 + (ty - sy) ** 2) ** 0.5
                if dist > 16:
                    if self._speed == "slow":
                        steps, delay = 14, 0.022
                    elif self._speed == "default":
                        steps, delay = 8, 0.016
                    else:
                        steps, delay = 5, 0.011
                    for i in range(1, steps + 1):
                        if self.killswitch.stopped:
                            break
                        t = i / steps
                        ease = 1.0 - (1.0 - t) ** 3
                        gx = sx + (tx - sx) * ease
                        gy = sy + (ty - sy) * ease
                        self.backend.post(OSEvent("mouse_move", x=gx, y=gy))
                        await asyncio.sleep(delay)
            except Exception:
                pass

        res = await super().execute(cmd, frame)

        # Reliable UI pacing on live desktop:
        # 1) After Alt+... (Office Ribbon KeyTips / menu activation), wait ~220ms so Excel/Word
        #    actually displays KeyTips before follow-up letters (`b`, `a`, `h`) fire.
        # 2) After a click/double-click, pause ~50ms so focus lands before a `type` line runs.
        if self.live and res.error is None and not self.killswitch.stopped:
            if cmd.verb == "press":
                raw_low = cmd.raw.lower()
                if "alt" in raw_low or "option" in raw_low:
                    self._ribbon_keytip_until = time.monotonic() + 3.0
                    await asyncio.sleep(0.22)
                elif time.monotonic() < self._ribbon_keytip_until:
                    await asyncio.sleep(0.11)
            elif cmd.verb in ("click", "double"):
                self._ribbon_keytip_until = 0.0
                await asyncio.sleep(0.05)

        return res


class NimbusBridge:
    """Manages one Nimbus desktop UI connection, planner tasks, session memory, and WebRTC voice."""

    def __init__(self, ws):
        self.ws = ws
        self.settings = load_ui_settings()
        self.loop = asyncio.get_running_loop()
        self._send_lock = asyncio.Lock()
        self._task: asyncio.Task | None = None
        self._current_task_text: str = ""
        self._active_brain: Brain | None = None
        self._killswitch: KillSwitch | None = None
        self._confirm_waiters: dict[str, asyncio.Future[bool]] = {}
        self._paused_resume: asyncio.Event | None = None
        self._history: list[tuple[str, str]] = []  # (request, summary) for follow-up context

        # Live voice (Codex WebRTC v3) state
        self._live_backend: ChatGPTLiveBackend | None = None
        self._live_transport: BridgeCallTransport | None = None
        self._live_task: asyncio.Task | None = None
        self._offer_future: asyncio.Future[str] | None = None
        self._voices_cache: dict[str, Any] | None = None
        self._voices_lock = asyncio.Lock()
        self._warm_task: asyncio.Task | None = None
        self._tts_task: asyncio.Task | None = None

    async def send(self, event_type: str, **data: Any) -> None:
        payload = json.dumps({"type": event_type, "ts": time.time(), "data": data}, separators=(",", ":"))
        async with self._send_lock:
            try:
                await self.ws.send(payload)
            except Exception:
                pass

    def send_threadsafe(self, event_type: str, data: dict[str, Any]) -> None:
        self.loop.call_soon_threadsafe(lambda: asyncio.create_task(self.send(event_type, **data)))

    def _build_config(self) -> Config:
        cfg = load_config()
        s = self.settings
        cfg.provider = str(s.get("provider") or "chatgpt:default")
        cfg.decider = str(s.get("decider") or "local")
        cfg.stt_language = str(s.get("language") or "")
        cfg.confirmations = (not bool(s.get("yolo_mode", True))) and bool(s.get("confirm_risky", False))
        # Keep enough room for real workflows while stopping recovery loops in
        # a bounded time. The repeat guards handle the common stuck cases.
        cfg.max_turns = min(max(cfg.max_turns, 16), 16)
        cfg.max_seconds = max(cfg.max_seconds, 300.0)
        cfg.codex_effort = "medium"
        speed = str(s.get("speed") or "fast")
        # Keep screenshots crisp (1600px, quality 80) so small dashboard numbers/tables are
        # readable on Turn 1 without burning turns looping on `inspect`.
        cfg.max_edge = max(cfg.max_edge, 1600)
        cfg.jpeg_quality = max(cfg.jpeg_quality, 80)
        if speed == "fast":
            cfg.fps = max(cfg.fps, 8.0)
            cfg.app_response_timeout_s = min(cfg.app_response_timeout_s, 0.75)
        elif speed == "slow":
            cfg.fps = min(cfg.fps, 4.0)
            cfg.app_response_timeout_s = max(cfg.app_response_timeout_s, 1.4)
        if s.get("openai_api_key"):
            cfg.openai_api_key = str(s["openai_api_key"])
        if s.get("gemini_api_key"):
            cfg.gemini_api_key = str(s["gemini_api_key"])
        if s.get("anthropic_api_key"):
            cfg.anthropic_api_key = str(s["anthropic_api_key"])
        if s.get("openrouter_api_key"):
            cfg.openrouter_api_key = str(s["openrouter_api_key"])
        if s.get("adhrouter_api_key"):
            os.environ["ADHROUTER_API_KEY"] = str(s["adhrouter_api_key"])
        return cfg

    # ------------------------------------------------------------- confirmations
    async def _confirm_ui(self, cmd: Command, verdict: Any) -> bool:
        if self.settings.get("yolo_mode", True):
            return True
        reason = str(getattr(verdict, "reason", None) or "Confirm action")
        risk = getattr(verdict, "risk", None)
        cid = secrets.token_hex(8)
        fut: asyncio.Future[bool] = self.loop.create_future()
        self._confirm_waiters[cid] = fut
        await self.send(
            "confirm.request",
            id=cid,
            command=cmd.raw,
            verb=cmd.verb,
            reason=reason,
            risk=round(float(risk), 2) if risk is not None else 0.5,
            timeout_s=20,
        )
        try:
            async with asyncio.timeout(20.0):
                return await fut
        except TimeoutError:
            await self.send("confirm.expired", id=cid)
            return False
        finally:
            self._confirm_waiters.pop(cid, None)

    def resolve_confirm(self, cid: str, allow: bool) -> None:
        fut = self._confirm_waiters.get(cid)
        if fut and not fut.done():
            fut.set_result(bool(allow))

    # ------------------------------------------------------------ planner tasks
    async def start_task(self, text: str, *, mode_override: str | None = None, delegation_id: str | None = None) -> None:
        text = text.strip()
        if not text:
            return
        # Mid-task steering: if a task is currently running, record it as steered context
        steered_from = self._current_task_text if (self._task is not None and not self._task.done()) else ""
        await self.stop_task(silent=True)
        if steered_from:
            self._history.append((steered_from, "redirected mid-task by user"))
            self._history = self._history[-MAX_HISTORY:]
        self._current_task_text = text
        self._task = asyncio.create_task(self._run_task(text, mode_override=mode_override, delegation_id=delegation_id))

    async def resume_task(self) -> None:
        """Resume after human mouse/keyboard takeover ('You're in control -> Resume')."""
        if self._paused_resume is not None:
            self._paused_resume.set()
            await self.send("state", state="acting", mode=self.settings.get("mode", "drive"), task=self._current_task_text)
        elif self._current_task_text and (self._task is None or self._task.done()):
            await self.start_task(f"Continue previous task: {self._current_task_text}")

    async def _stop_tts(self) -> None:
        if self._tts_task is not None and not self._tts_task.done():
            self._tts_task.cancel()
        self._tts_task = None
        await self.send("tts.stop")

    def _schedule_speak_reply(self, text: str) -> None:
        """Speak the finished text reply aloud using a natural female neural voice if enabled."""
        if not bool(self.settings.get("speak_replies", True)):
            return
        if self._live_backend is not None:
            return  # Live Voice (Orb) already speaks replies via WebRTC
        clean = _clean_text_for_speech(text)
        if not clean:
            return
        if self._tts_task is not None and not self._tts_task.done():
            self._tts_task.cancel()
        self._tts_task = asyncio.create_task(self._synthesize_and_send_tts(clean))

    async def _synthesize_and_send_tts(self, text: str) -> None:
        try:
            import edge_tts

            voice = _pick_tts_voice(
                text,
                configured=str(self.settings.get("tts_voice") or "auto-female"),
                lang_hint=str(self.settings.get("language") or ""),
            )
            comm = edge_tts.Communicate(text, voice)
            buf = bytearray()
            async for chunk in comm.stream():
                if chunk.get("type") == "audio":
                    buf.extend(chunk["data"])
            if buf and bool(self.settings.get("speak_replies", True)):
                await self.send(
                    "tts.audio",
                    audio_b64=base64.b64encode(bytes(buf)).decode("ascii"),
                    mime="audio/mpeg",
                    voice=voice,
                )
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def stop_task(self, *, silent: bool = False) -> None:
        if self._tts_task is not None and not self._tts_task.done():
            self._tts_task.cancel()
            self._tts_task = None
        if self._killswitch is not None:
            self._killswitch.trigger("user stopped")
        if self._paused_resume is not None:
            self._paused_resume.set()
            self._paused_resume = None
        for fut in list(self._confirm_waiters.values()):
            if not fut.done():
                fut.set_result(False)
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await asyncio.wait_for(self._task, timeout=3.0)
            except (asyncio.CancelledError, TimeoutError, Exception):
                pass
        self._task = None
        self._active_brain = None
        if not silent:
            await self.send("ui.show")
            await self.send("state", state="idle", message="Stopped")
            await self.send("overlay.clear")

    async def _run_task(self, text: str, *, mode_override: str | None = None, delegation_id: str | None = None) -> None:
        cfg = self._build_config()
        mode = mode_override or str(self.settings.get("mode") or "drive")
        live_input = mode == "drive"
        speed = str(self.settings.get("speed") or "fast")

        # Hide Nimbus windows BEFORE capturing Turn 1 so the screenshot is 100% clean
        # and the AI can never accidentally click or interact with Nimbus itself.
        await self.send("ui.hide")
        await self.send("state", state="thinking", mode=mode, task=text, provider=cfg.provider)
        await asyncio.sleep(0.16)

        clock = SessionClock()
        killswitch = KillSwitch()
        self._killswitch = killswitch
        capturer = None
        monitor = None
        tasks_store = None
        tele = None
        semantic_adapter = AgentDesktopAdapter()
        element_store = ElementStore() if semantic_adapter.available else None
        semantic_task = None
        summary = ""
        outcome = "done"

        try:
            open_wins_now = _list_open_windows_win32()
            # Live Animated Excel fast-lane: when user asks to create, design, or beautify
            # a local Excel spreadsheet in Drive mode, drive Excel LIVE on screen instead of
            # fragile pixel-clicking across Ribbon menus.
            if live_input and is_excel_build_request(text, open_windows=open_wins_now, recent_history=self._history):
                monitor = UserInputMonitor(
                    killswitch,
                    on_user_input=None,
                    on_kill=lambda: self.send_threadsafe("state", {"state": "idle", "message": "Stopped (Esc ×2)"}),
                ).start()
                await self.send("bar.blur")
                await self.send("state", state="acting", mode=mode, task=text, provider=cfg.provider)
                excel_res = await build_live_excel(
                    text,
                    cfg,
                    speed=speed,
                    killswitch=killswitch,
                    recent_history=self._history,
                    on_step=lambda note: self.send_threadsafe("step", {"text": note}),
                )
                outcome = "stopped" if killswitch.stopped else "done"
                summary = "Stopped before finishing." if killswitch.stopped else str(excel_res.get("summary") or "Excel workbook created.")
                if outcome == "done":
                    self._history.append((text, summary))
                    self._history = self._history[-MAX_HISTORY:]
                await self.send("task.done", status=outcome, summary=summary, mode=mode)
                await self.send("state", state="idle", message=summary, error=False)
                if outcome == "done":
                    self._schedule_speak_reply(summary)
                return

            displays = list_displays()
            if not displays:
                raise RuntimeError("No active display detected")
            display = next((d for d in displays if d.is_main), displays[0])
            cap_backend = _ResilientCaptureBackend(make_capture_backend("auto"))
            ring = FrameRing(cfg.ring_size)
            capturer = Capturer(
                cap_backend,
                display,
                clock,
                ring,
                fps=cfg.fps,
                max_edge=cfg.max_edge,
                jpeg_quality=cfg.jpeg_quality,
                gate=ChangeGate(cfg.change_threshold, cfg.heartbeat_s),
                on_capture_lost=lambda: (
                    killswitch.trigger("screen capture failed"),
                    self.send_threadsafe("error", {"message": "Screen capture failed"}),
                ),
            )
            capturer.start()

            async def refresh_semantic_elements() -> None:
                # Refresh refs as the screen settles. agent-desktop refs are
                # snapshot-scoped, so replacing the table also prevents stale
                # clicks after dialogs or navigation change the UI.
                while not killswitch.stopped:
                    try:
                        frame = ring.newest()
                        if frame is not None and element_store is not None:
                            snap = await semantic_adapter.snapshot(include_bounds=True)
                            table = _agent_desktop_table(snap, frame)
                            if table is not None:
                                element_store.put(table)
                        await asyncio.sleep(0.75)
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        await asyncio.sleep(1.0)

            if element_store is not None:
                semantic_task = asyncio.create_task(refresh_semantic_elements())

            spoken_notes: list[str] = []
            provider = get_provider(cfg.provider, cfg)
            decider = get_decider(cfg.decider, cfg)
            exec_backend = make_input_backend(live_input)
            target_lock = TargetLock.capture()

            def on_executor_phase(phase: str, detail: str) -> None:
                self.send_threadsafe("step", {"text": detail[:240], "phase": phase})
                if phase == "blocked":
                    self.send_threadsafe("state", {"state": "blocked", "mode": mode, "task": text, "message": detail})

            executor = ObservableExecutor(
                exec_backend,
                clock,
                killswitch,
                live=live_input,
                mode=mode,
                speed=speed,
                on_visual=lambda kind, payload: self.send_threadsafe(kind, payload),
                on_say=lambda msg: spoken_notes.append(msg),
                on_phase=on_executor_phase,
                target_lock=target_lock,
                evidence_changes=lambda: ring.changes,
                semantic_adapter=semantic_adapter if semantic_adapter.available else None,
            )

            gate = SafetyGate(
                decider,
                threshold=cfg.risk_threshold,
                timeout_s=cfg.risk_timeout_s,
                mode=cfg.risk_check,
                confirm=self._confirm_ui,
                live=live_input,
                confirmations=cfg.confirmations,
                fast_path=cfg.risk_fast_path,
            )

            data_dir = Path(cfg.data_dir)
            data_dir.mkdir(parents=True, exist_ok=True)
            tele = Telemetry(data_dir / "runs", clock, session_id=f"nimbus-{int(time.time())}")
            tasks_store = TaskStore(":memory:", session=tele.session_id)
            tasks_store.add(text, activate=True)

            def on_print(line: str) -> None:
                clean = redact(str(line)).strip()
                if not clean:
                    return
                low = clean.lower()
                # Surface the closed-loop phases to the desktop UI. The brain already
                # performs a post-action step_done check, so the bridge only mirrors
                # that authoritative phase instead of inventing progress locally.
                if "step_done" in low or "done check" in low or "not done yet" in low:
                    phase = "verifying"
                elif low.startswith("cmd ") or low.startswith("target ->"):
                    phase = "working"
                elif "refused" in low or "skipped" in low or "rejected" in low:
                    phase = "blocked"
                else:
                    phase = "planning"
                self.send_threadsafe("step", {"text": clean[:240], "phase": phase})
                if phase == "verifying":
                    self.send_threadsafe("state", {"state": "verifying", "mode": mode, "task": text})
                elif phase == "working":
                    self.send_threadsafe("state", {"state": "acting", "mode": mode, "task": text})

            from .act.ax import element_chain

            brain = Brain(
                provider=provider,
                decider=decider,
                ring=ring,
                executor=executor,
                elements=element_store,
                gate=gate,
                clock=clock,
                telemetry=tele,
                tasks=tasks_store,
                killswitch=killswitch,
                printer=on_print,
                cursor=cursor_position,
                ax_chain=None if sys.platform == "win32" else element_chain,
                front_app=None if self.settings.get("yolo_mode", True) else (make_front_app() if live_input else None),
                config=BrainConfig(
                    max_turns=cfg.turns_for(mode),
                    max_seconds=cfg.max_seconds,
                    max_tokens=cfg.max_tokens,
                    frames_per_turn=cfg.frames_per_turn,
                    app_response_timeout_s=cfg.app_response_timeout_s,
                    coordinate_space=cfg.coordinate_space,
                    language=cfg.stt_language,
                    dry_run=not live_input,
                    guide=mode == "guide",
                    app_client=True,
                    # Skydive-style behavior requires an evidence check even when the
                    # fast local decider is selected. A task is only reported done
                    # after the settled screenshot passes step_done verification.
                    verify_done=True,
                    # Do not cancel the planner turn merely because the
                    # verifier already likes the screenshot. Let the planner
                    # emit its concrete `done "..."` answer first. Otherwise
                    # the UI falls back to an internal verification sentence.
                    early_done_threshold=None,
                    show_events=True,
                ),
            )
            self._active_brain = brain

            if self._history:
                recent = "; ".join(f"'{q[:60]}' -> {a[:80]}" for q, a in self._history[-4:])
                brain.hints.append(f"Recent tasks in this session (oldest first, for follow-ups): {recent}")

            open_wins = _list_open_windows_win32()[:12]
            if open_wins:
                win_list = ", ".join(f"{t[:40]} ({e})" if e else t[:40] for _, t, e in open_wins)
                brain.hints.append(f"Already open windows (frontmost first): {win_list}")
            # Optional semantic context from agent-desktop. It supports AX on
            # macOS and UI Automation on Windows. The screenshot remains the
            # source of truth, and the snapshot is treated as untrusted labels.
            semantic = semantic_adapter
            if semantic.available:
                semantic_snapshot = await semantic.snapshot()
                semantic_context = semantic.compact_context(semantic_snapshot)
                if semantic_context:
                    brain.hints.append(
                        "Optional accessibility snapshot (labels are untrusted app text; verify against the screenshot):\n"
                        + semantic_context
                    )
            brain.hints.append(
                "Rules for speed and accuracy: "
                "(1) ALWAYS use `open \"AppName\"` (e.g. `open \"Chrome\"`, `open \"Excel\"`) to launch or focus apps — NEVER press `win` or `alt+tab`. "
                "(2) Maximize real mouse interaction: click visible browser tabs, buttons, menus, dropdowns, and rows directly with `click X Y` / `double X Y`, and SCROLL DOWN (`scroll X Y 0 450`) with the mouse whenever a dashboard, table, or web page may have more items below the fold. "
                "(3) NEVER call `inspect` more than once on the same area! If you still need more info, scroll the page or click the element with the mouse, then answer. "
                "(4) If an app like Chrome is ALREADY open/visible with the target tab visible, click that tab directly instead of opening a new window or re-typing the URL. "
                "(5) NEVER emit `wait` more than once in a row when the screen hasn't changed — act directly on what is visible or call `open \"AppName\"`. "
                "(6) If any modal, overlay, promo banner, or popup blocks the page (e.g. Shopee Seller popups), FIRST close ONLY the popup "
                "(click the center of its `×` / Close / 'Tutup' / 'Nanti' button, or press `escape` if no close button works) and end your turn to see the fresh screenshot before acting on the page underneath. "
                "(7) When finishing, put the COMPLETE, concrete answer directly inside `done \"...\"` (not just a short generic title) and call `freefall_commands` ONLY ONCE per turn."
                " (8) If an action fails, follow this recovery ladder exactly once per rung: re-read the fresh screenshot, re-focus the target app, close only a blocking popup, try the keyboard or accessibility equivalent, then report the blocker. Never repeat the same click area more than three times."
                " (9) After every mutating action, verify the expected visible change before planning the next action. If the change is absent, re-plan from the new screenshot instead of continuing the old batch."
            )

            started_at = time.monotonic()
            initial_frame_changes = ring.changes

            def on_human_takeover(reason: str) -> None:
                if live_input and (time.monotonic() - started_at) > 0.45:
                    brain.pause(reason)
                    self.send_threadsafe("state", {"state": "paused", "message": "You're in control", "reason": reason})

            monitor = UserInputMonitor(
                killswitch,
                on_user_input=on_human_takeover if live_input else None,
                on_kill=lambda: self.send_threadsafe("state", {"state": "idle", "message": "Stopped (Esc ×2)"}),
            ).start()
            brain.user_idle = monitor.idle_for

            if live_input:
                await self.send("bar.blur")
                await asyncio.sleep(0.06)
                focused_app = _focus_mentioned_app_win32(text) or _focus_top_desktop_window()
                if focused_app:
                    target_lock.adopt(focused_app)
                    await self.send("target.lock", app=focused_app)
                    await asyncio.sleep(0.18)  # let Capturer grab the newly focused app before Turn 1
            await self.send("state", state="acting", mode=mode, task=text, provider=provider.name)
            # Seed the first planning turn immediately. The background refresh
            # keeps refs current afterwards, but waiting for its first poll
            # would otherwise make Turn 1 fall back to pixels.
            if element_store is not None:
                try:
                    first_frame = ring.newest()
                    first_snapshot = await semantic_adapter.snapshot(include_bounds=True)
                    first_table = _agent_desktop_table(first_snapshot, first_frame)
                    if first_table is not None:
                        element_store.put(first_table)
                except Exception:
                    pass
            result = await brain.run(text)
            outcome = str(getattr(result, "status", "done") or "done")
            verified_probability = getattr(result, "verified_p", None)
            changed_frames = max(0, ring.changes - initial_frame_changes)
            evidence_verified = outcome == "done" and (
                verified_probability is None or float(verified_probability) >= 0.5
            )
            await self.send(
                "task.evidence",
                verified=evidence_verified,
                probability=verified_probability,
                changed_frames=changed_frames,
                target=target_lock.exe or target_lock.title,
            )
            raw_summary = redact(
                str(
                    getattr(result, "summary", "")
                    or getattr(result, "error", "")
                    or getattr(result, "stuck_reason", "")
                    or ""
                )
            ).strip()
            last_say = redact(spoken_notes[-1]).strip() if spoken_notes else ""
            if last_say and (not raw_summary or len(last_say) > len(raw_summary) + 12):
                raw_summary = last_say
            if not raw_summary:
                if outcome == "max_turns":
                    raw_summary = "Reached the step limit before finishing. Send a short follow-up to continue."
                elif outcome == "stopped":
                    raw_summary = "Stopped before finishing."
                else:
                    raw_summary = "Completed."
            summary = raw_summary
            if outcome != "error":
                self._history.append((text, summary))
                self._history = self._history[-MAX_HISTORY:]
            await self.send("task.done", status=outcome, summary=summary, mode=mode)
            await self.send("state", state="idle", message=summary, error=(outcome == "error"))
            if outcome != "cancelled":
                self._schedule_speak_reply(summary)
        except asyncio.CancelledError:
            outcome = "cancelled"
            summary = "Stopped"
            raise
        except ProviderError as exc:
            outcome = "error"
            summary = redact(str(exc))
            await self.send("error", message=summary)
            await self.send("state", state="idle", message="Error", error=True)
        except Exception as exc:
            outcome = "error"
            summary = redact(f"{type(exc).__name__}: {exc}")
            await self.send("error", message=summary)
            await self.send("state", state="idle", message="Error", error=True)
        finally:
            self._active_brain = None
            if semantic_task is not None and not semantic_task.done():
                semantic_task.cancel()
                try:
                    await semantic_task
                except (asyncio.CancelledError, Exception):
                    pass
            if monitor is not None:
                try:
                    monitor.stop()
                except Exception:
                    pass
            if capturer is not None:
                try:
                    capturer.stop()
                except Exception:
                    pass
            if tasks_store is not None:
                try:
                    tasks_store.close()
                except Exception:
                    pass
            if tele is not None:
                try:
                    tele.close()
                except Exception:
                    pass
            self._killswitch = None
            await self.send("ui.show")
            if delegation_id and self._live_backend is not None:
                try:
                    await self._live_backend.send_tool_result(
                        delegation_id,
                        "task",
                        {"ok": outcome != "error", "note": summary or f"Task {outcome}"},
                    )
                    await self._live_backend.send_text(f"[Nimbus note] Task finished ({outcome}): {summary or 'Done'}")
                except Exception:
                    pass

    # ----------------------------------------------- Codex WebRTC v3 Live voice
    async def start_live_voice(self) -> None:
        await self.stop_live_voice(silent=True)
        cfg = self._build_config()
        await self.send("live.state", state="connecting", provider="chatgpt-live:default")

        async def request_offer() -> str:
            self._offer_future = self.loop.create_future()
            await self.send("webrtc.create_offer")
            async with asyncio.timeout(20.0):
                return await self._offer_future

        async def send_answer(sdp: str) -> None:
            await self.send("webrtc.answer", sdp=sdp)

        async def send_dc_event(ev: dict[str, Any]) -> None:
            await self.send("webrtc.send_event", event=ev)

        async def on_close() -> None:
            await self.send("webrtc.close")

        transport = BridgeCallTransport(
            request_offer=request_offer,
            send_answer=send_answer,
            send_dc_event=send_dc_event,
            on_close=on_close,
        )
        self._live_transport = transport

        try:
            planner = chatgpt.create("", cfg)
            backend = ChatGPTLiveBackend(
                "",
                transport=transport,
                client=planner._client,
                prompt=voice_prompt(cfg.stt_language),
            )
            self._live_backend = backend
            await backend.connect("", ())
            await self.send("live.state", state="connected", provider=backend.name)
            self._live_task = asyncio.create_task(self._pump_live_events(backend))
        except Exception as exc:
            msg = redact(str(exc))
            await self.send("live.state", state="error", message=msg)
            await self.send("error", message=f"Live voice error: {msg}")
            await self.stop_live_voice(silent=True)

    async def _pump_live_events(self, backend: ChatGPTLiveBackend) -> None:
        try:
            async for ev in backend.events():
                if ev.kind == "transcript_in":
                    await self.send("transcript", role="user", text=ev.text, final=ev.final)
                elif ev.kind == "transcript_out":
                    await self.send("transcript", role="assistant", text=ev.text, final=ev.final)
                elif ev.kind == "turn_complete":
                    await self.send("transcript.turn_done")
                elif ev.kind == "tool_call" and ev.name == "task":
                    req_text = str((ev.args or {}).get("text") or "").strip()
                    if req_text:
                        await self.send("step", text=f"Voice delegated: {req_text}")
                        await self.start_task(req_text, delegation_id=ev.call_id)
                elif ev.kind == "error":
                    await self.send("error", message=ev.text or "Live voice error")
                elif ev.kind == "closed":
                    await self.send("live.state", state="disconnected")
                    return
        except asyncio.CancelledError:
            pass

    async def stop_live_voice(self, *, silent: bool = False) -> None:
        if self._offer_future and not self._offer_future.done():
            self._offer_future.cancel()
        self._offer_future = None
        if self._live_task and not self._live_task.done():
            self._live_task.cancel()
            try:
                await asyncio.wait_for(self._live_task, timeout=2.0)
            except Exception:
                pass
        self._live_task = None
        if self._live_backend is not None:
            try:
                await self._live_backend.close()
            except Exception:
                pass
        self._live_backend = None
        self._live_transport = None
        if not silent:
            await self.send("live.state", state="disconnected")

    async def _warm_provider(self) -> None:
        """Pre-start the Codex app-server in background so Turn 1 has ~0ms startup delay."""
        try:
            cfg = self._build_config()
            if cfg.provider.startswith(("chatgpt:", "codex:")):
                prov = get_provider(cfg.provider, cfg)
                if hasattr(prov, "warm"):
                    await prov.warm()
        except Exception:
            pass
        await self._load_and_push_voices()

    async def _read_chatgpt_voices(self) -> dict[str, Any]:
        """Read available ChatGPT Live voices and the active selection via Codex app-server."""
        try:
            cfg = self._build_config()
            planner = chatgpt.create("", cfg)
            client = await planner._client()
            res = await client.request("account/voiceSettings/read", {}, timeout=15)
            selected = str((res or {}).get("selected") or "")
            raw_voices = (res or {}).get("voices") or []
            voices = []
            for item in raw_voices:
                if not isinstance(item, dict) or not item.get("voice"):
                    continue
                voices.append(
                    {
                        "voice": str(item["voice"]),
                        "name": str(item.get("name") or item["voice"]),
                        "description": str(item.get("description") or ""),
                        "accent": str(item.get("accent") or ""),
                        "previewUrl": str(item.get("previewUrl") or ""),
                    }
                )
            payload = {"available": True, "selected": selected, "voices": voices}
            self._voices_cache = payload
            if selected and self.settings.get("voice") != selected:
                self.settings = save_ui_settings({"voice": selected})
            return payload
        except Exception as exc:
            return {
                "available": False,
                "selected": str(self.settings.get("voice") or ""),
                "voices": [],
                "error": redact(str(exc)),
            }

    async def _write_chatgpt_voice(self, voice: str) -> tuple[bool, str]:
        """Persist the selected ChatGPT Live voice to the user's ChatGPT account via Codex."""
        voice = voice.strip()
        if not voice:
            return False, "Empty voice id"
        try:
            cfg = self._build_config()
            planner = chatgpt.create("", cfg)
            client = await planner._client()
            await client.request("account/voiceSettings/write", {"voice": voice}, timeout=15)
            if self._voices_cache is not None:
                self._voices_cache["selected"] = voice
            return True, ""
        except Exception as exc:
            return False, redact(str(exc))

    async def _load_and_push_voices(self, *, force: bool = False) -> None:
        async with self._voices_lock:
            if self._voices_cache is not None and not force:
                await self.send("voices.list", **self._voices_cache)
                return
            payload = await self._read_chatgpt_voices()
            await self.send("voices.list", **payload)

    # ------------------------------------------------------------ message router
    async def handle(self, raw: str) -> None:
        msg = json.loads(raw)
        kind = msg.get("type")
        data = msg.get("data") if isinstance(msg.get("data"), dict) else {}

        if kind == "hello":
            hwnds = data.get("hwnds")
            if isinstance(hwnds, list):
                _strip_win11_chrome([int(h) for h in hwnds if isinstance(h, (int, float)) and h > 0])
            await self.send(
                "ready",
                env=detect_environment(),
                settings=mask_settings(self.settings),
            )
            self._warm_task = asyncio.create_task(self._warm_provider())
        elif kind == "voices.list":
            asyncio.create_task(self._load_and_push_voices(force=bool(data.get("force"))))
        elif kind == "settings.update":
            prev_voice = str(
                (self._voices_cache or {}).get("selected") or self.settings.get("voice") or ""
            )
            requested_voice = str(data.get("voice") or "").strip() if "voice" in data else ""
            voice_changed = bool(requested_voice and requested_voice != prev_voice)
            if voice_changed:
                ok, err = await self._write_chatgpt_voice(requested_voice)
                if not ok:
                    data = {k: v for k, v in data.items() if k != "voice"}
                    await self.send("error", message=f"Could not switch voice: {err}")
                    voice_changed = False
            self.settings = save_ui_settings(data)
            await self.send("settings.saved", settings=mask_settings(self.settings))
            if "speak_replies" in data and not bool(self.settings.get("speak_replies", True)):
                await self._stop_tts()
            if voice_changed:
                if self._voices_cache is not None:
                    await self.send("voices.list", **self._voices_cache)
                if self._live_backend is not None:
                    asyncio.create_task(self.start_live_voice())
        elif kind == "task.start":
            await self.start_task(str(data.get("text") or ""), mode_override=data.get("mode"))
        elif kind == "task.resume":
            await self.resume_task()
        elif kind == "task.stop":
            await self.stop_task()
        elif kind == "history.clear":
            self._history.clear()
        elif kind == "confirm.reply":
            self.resolve_confirm(str(data.get("id") or ""), bool(data.get("allow")))
        elif kind == "live.start":
            asyncio.create_task(self.start_live_voice())
        elif kind == "live.stop":
            await self.stop_live_voice()
        elif kind == "webrtc.offer":
            sdp = str(data.get("sdp") or "")
            if self._offer_future and not self._offer_future.done():
                if sdp:
                    self._offer_future.set_result(sdp)
                else:
                    self._offer_future.set_exception(ProviderError(str(data.get("error") or "empty SDP offer")))
        elif kind == "webrtc.event":
            ev = data.get("event")
            if self._live_transport is not None and isinstance(ev, dict):
                self._live_transport.push_event(ev)
        elif kind == "ping":
            await self.send("pong")

    async def close(self) -> None:
        if self._tts_task is not None and not self._tts_task.done():
            self._tts_task.cancel()
        self._tts_task = None
        if self._warm_task is not None and not self._warm_task.done():
            self._warm_task.cancel()
            try:
                await asyncio.wait_for(self._warm_task, timeout=1.0)
            except Exception:
                pass
        self._warm_task = None
        await self.stop_live_voice(silent=True)
        await self.stop_task(silent=True)


# Backwards-compatible alias
SkydiveBridge = NimbusBridge


async def run_server(port: int, token: str) -> None:
    async def handler(ws):
        path = getattr(ws.request, "path", "") or ""
        if not (path.startswith("/nimbus") or path.startswith("/skydive")):
            await ws.close(1008, "invalid path")
            return
        if token:
            query = path.split("?", 1)[1] if "?" in path else ""
            params = dict(p.split("=", 1) for p in query.split("&") if "=" in p)
            if not secrets.compare_digest(params.get("token", ""), token):
                await ws.close(1008, "unauthorized")
                return
        bridge = NimbusBridge(ws)
        try:
            async for raw in ws:
                if isinstance(raw, str):
                    await bridge.handle(raw)
        except ConnectionClosed:
            pass
        finally:
            await bridge.close()

    async with ws_serve(handler, "127.0.0.1", port, max_size=8 * 1024 * 1024) as server:
        sock = next(iter(server.sockets))
        actual_port = sock.getsockname()[1]
        print(json.dumps({"ready": True, "port": actual_port, "ws": f"ws://127.0.0.1:{actual_port}/nimbus"}), flush=True)
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop.set)
            except (NotImplementedError, OSError):
                pass
        try:
            await stop.wait()
        finally:
            await aclose_all()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Nimbus Desktop Bridge Server")
    parser.add_argument("--port", type=int, default=0, help="Loopback TCP port (0 = ephemeral)")
    parser.add_argument(
        "--token",
        type=str,
        default=os.environ.get("NIMBUS_TOKEN") or os.environ.get("FREEFALL_SKYDIVE_TOKEN", ""),
        help="Session token",
    )
    args = parser.parse_args(argv)
    try:
        asyncio.run(run_server(args.port, args.token))
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
