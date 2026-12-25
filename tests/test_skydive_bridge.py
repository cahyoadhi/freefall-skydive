from __future__ import annotations

import asyncio
import json
import secrets

import pytest
import websockets

from freefall.act.quartz import DryRunBackend
from freefall.clock import SessionClock
from freefall.commands import parse_line
from freefall.live.bridge import BridgeCallTransport
from freefall.live.chatgpt import ChatGPTLiveBackend, map_event
from freefall.safety.killswitch import KillSwitch
from freefall.skydive_bridge import ObservableExecutor, SkydiveBridge, mask_settings, run_server
from freefall.types import DisplayGeometry, Frame


class FakeCodexClient:
    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.queues: dict[str, asyncio.Queue] = {}

    async def request(self, method: str, params: dict, timeout: float = 60):
        self.calls.append((method, params))
        if method == "thread/start":
            return {"thread": {"id": "thr_123"}}
        if method == "thread/realtime/start":
            tid = params["threadId"]
            self.queues[tid].put_nowait({"method": "thread/realtime/sdp", "params": {"sdp": "v=0\r\nanswer"}})
            return {}
        return {}

    def subscribe(self, thread_id: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        self.queues[thread_id] = q
        return q

    def unsubscribe(self, thread_id: str) -> None:
        self.queues.pop(thread_id, None)


def test_chatgpt_live_with_bridge_transport_delegates_and_replies():
    async def run():
        fake_client = FakeCodexClient()
        sent_answers: list[str] = []
        sent_events: list[dict] = []

        transport = BridgeCallTransport(
            request_offer=lambda: asyncio.sleep(0, result="v=0\r\noffer"),
            send_answer=lambda sdp: asyncio.sleep(0, result=sent_answers.append(sdp)),
            send_dc_event=lambda ev: asyncio.sleep(0, result=sent_events.append(ev)),
        )

        backend = ChatGPTLiveBackend(
            "",
            transport=transport,
            client=lambda: asyncio.sleep(0, result=fake_client),
        )
        await backend.connect("ignored", ())
        assert sent_answers == ["v=0\r\nanswer"]
        assert backend.owns_client_audio is True
        assert backend.max_fps == 0.0

        transport.push_event(
            {
                "type": "delegation.created",
                "item": {
                    "id": "del_1",
                    "type": "delegation",
                    "target": "client",
                    "content": [{"type": "input_text", "text": "open calculator"}],
                },
            }
        )

        ev = await asyncio.wait_for(backend.q.get(), timeout=2.0)
        assert ev.kind == "tool_call"
        assert ev.call_id == "del_1"
        assert ev.args == {"op": "delegate", "text": "open calculator"}

        await backend.send_tool_result("del_1", "task", {"ok": True, "note": "Calculator opened"})
        await backend.send_text("Done")
        assert sent_events[0]["type"] == "delegation.context.append"
        assert sent_events[0]["delegation_item_id"] == "del_1"
        assert sent_events[1]["type"] == "session.context.append"

        await backend.close()

    asyncio.run(run())


def test_mask_settings_never_leaks_api_keys():
    masked = mask_settings({"openai_api_key": "sk-secret", "gemini_api_key": ""})
    assert masked["openai_api_key"] == ""
    assert masked["has_openai_api_key"] is True
    assert masked["has_gemini_api_key"] is False


def test_skydive_bridge_ws_auth_and_hello():
    async def run():
        token = secrets.token_hex(16)
        # Start ephemeral loopback server inline
        from websockets.asyncio.server import serve as ws_serve

        async def handler(ws):
            path = getattr(ws.request, "path", "") or ""
            query = path.split("?", 1)[1] if "?" in path else ""
            params = dict(p.split("=", 1) for p in query.split("&") if "=" in p)
            if not secrets.compare_digest(params.get("token", ""), token):
                await ws.close(1008, "unauthorized")
                return
            bridge = SkydiveBridge(ws)
            try:
                async for raw in ws:
                    if isinstance(raw, str):
                        await bridge.handle(raw)
            finally:
                await bridge.close()

        async with ws_serve(handler, "127.0.0.1", 0) as srv:
            port = next(iter(srv.sockets)).getsockname()[1]

            # Unauthorized connection rejected
            with pytest.raises(websockets.exceptions.ConnectionClosed):
                async with websockets.connect(f"ws://127.0.0.1:{port}/skydive?token=wrong") as bad_ws:
                    await bad_ws.recv()

            # Authorized connection gets env + settings
            async with websockets.connect(f"ws://127.0.0.1:{port}/skydive?token={token}") as ws:
                await ws.send(json.dumps({"type": "hello", "data": {}}))
                reply = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                assert reply["type"] == "ready"
                assert "env" in reply["data"]
                assert "settings" in reply["data"]
                assert reply["data"]["settings"]["openai_api_key"] == ""

    asyncio.run(run())


def test_observable_executor_handles_real_commands_in_all_modes():
    async def run():
        visuals: list[tuple[str, dict]] = []
        clock = SessionClock()
        frame = Frame(
            seq=1,
            t=0.0,
            jpeg=b"",
            width=1280,
            height=800,
            display=DisplayGeometry(1, 0.0, 0.0, 1440.0, 900.0, 1.0, True),
        )

        # Dry-run mode: click, drag, type, press all succeed and emit cursor/badge visuals
        ex = ObservableExecutor(
            DryRunBackend(),
            clock,
            KillSwitch(),
            live=False,
            mode="dry-run",
            on_visual=lambda kind, payload: visuals.append((kind, payload)),
        )
        for line in ('click 640 400', 'drag 100 100 300 300', 'type "hello"', 'press enter', 'done "ok"'):
            cmd = parse_line(line)
            res = await ex.execute(cmd, frame)
            assert res.error is None, f"{line} failed: {res.error}"
        kinds = [k for k, _ in visuals]
        assert "cursor" in kinds
        assert "action_badge" in kinds

        # Guide mode: circle, arrow, answer emit draw visuals and never post input
        guide_visuals: list[tuple[str, dict]] = []
        gex = ObservableExecutor(
            DryRunBackend(),
            clock,
            KillSwitch(),
            live=False,
            mode="guide",
            on_visual=lambda kind, payload: guide_visuals.append((kind, payload)),
        )
        for line in ('circle 200 200 30', 'arrow 100 100 250 250', 'answer "Click here"', 'click 500 300'):
            cmd = parse_line(line)
            res = await gex.execute(cmd, frame)
            assert res.error is None
        assert all(k == "draw" for k, _ in guide_visuals)
        assert len(guide_visuals) == 4

    asyncio.run(run())


def test_confirm_ui_matches_safety_gate_signature():
    from freefall.safety.gate import Verdict

    async def run():
        sent: list[dict] = []

        class FakeWS:
            async def send(self, payload: str):
                sent.append(json.loads(payload))

        bridge = SkydiveBridge(FakeWS())
        bridge.settings["yolo_mode"] = False
        cmd = parse_line('type "مرحبا بالعالم"')
        verdict = Verdict("confirm", "typed text requires review", 0.7)

        task = asyncio.create_task(bridge._confirm_ui(cmd, verdict))
        await asyncio.sleep(0.05)
        assert len(sent) == 1
        assert sent[0]["type"] == "confirm.request"
        cid = sent[0]["data"]["id"]
        assert sent[0]["data"]["reason"] == "typed text requires review"

        bridge.resolve_confirm(cid, True)
        assert await task is True

        # With YOLO mode ON, auto-approves immediately without a confirm dialog
        sent.clear()
        bridge.settings["yolo_mode"] = True
        assert await bridge._confirm_ui(cmd, verdict) is True
        assert sent == []

    asyncio.run(run())


def test_voice_list_and_update_uses_codex_voice_settings(monkeypatch, tmp_path):
    from freefall import nimbus_bridge

    monkeypatch.setattr(nimbus_bridge, "SETTINGS_PATH", tmp_path / "config.json")
    monkeypatch.setattr(nimbus_bridge, "LEGACY_SETTINGS_PATH", tmp_path / "legacy.json")

    class VoiceFakeClient:
        def __init__(self):
            self.selected = "juniper"
            self.writes: list[str] = []

        async def request(self, method: str, params: dict, timeout: float = 15):
            if method == "account/voiceSettings/read":
                return {
                    "selected": self.selected,
                    "voices": [
                        {
                            "voice": "juniper",
                            "name": "Juniper",
                            "description": "Open and upbeat",
                            "accent": "English (United States)",
                            "previewUrl": "https://persistent.oaistatic.com/voice/previews/juniper.en.bidibidi.m4a",
                        },
                        {
                            "voice": "cove",
                            "name": "Cove",
                            "description": "Composed and direct",
                            "accent": "English (United States)",
                            "previewUrl": "https://persistent.oaistatic.com/voice/previews/cove.en.bidibidi.m4a",
                        },
                    ],
                }
            if method == "account/voiceSettings/write":
                self.writes.append(params["voice"])
                self.selected = params["voice"]
                return {}
            return {}

    fake_client = VoiceFakeClient()

    class FakePlanner:
        async def _client(self):
            return fake_client

    monkeypatch.setattr(nimbus_bridge.chatgpt, "create", lambda model, cfg: FakePlanner())

    async def run():
        sent: list[dict] = []

        class FakeWS:
            async def send(self, payload: str):
                sent.append(json.loads(payload))

        bridge = nimbus_bridge.NimbusBridge(FakeWS())
        await bridge._load_and_push_voices()
        assert sent[-1]["type"] == "voices.list"
        assert sent[-1]["data"]["available"] is True
        assert sent[-1]["data"]["selected"] == "juniper"
        assert len(sent[-1]["data"]["voices"]) == 2

        sent.clear()
        await bridge.handle(json.dumps({"type": "settings.update", "data": {"voice": "cove"}}))
        assert fake_client.writes == ["cove"]
        saved = [m for m in sent if m["type"] == "settings.saved"]
        assert saved and saved[-1]["data"]["settings"]["voice"] == "cove"
        listed = [m for m in sent if m["type"] == "voices.list"]
        assert listed and listed[-1]["data"]["selected"] == "cove"

    asyncio.run(run())


def test_text_reply_tts_cleaning_voice_selection_and_toggle(monkeypatch, tmp_path):
    from freefall import nimbus_bridge

    monkeypatch.setattr(nimbus_bridge, "SETTINGS_PATH", tmp_path / "config.json")
    monkeypatch.setattr(nimbus_bridge, "LEGACY_SETTINGS_PATH", tmp_path / "legacy.json")

    cleaned = nimbus_bridge._clean_text_for_speech(
        "**Template keuangan** sudah dibuat!\nSaved: C:\\Users\\Admin\\Documents\\Nimbus\\keuangan.xlsx"
    )
    assert "Saved:" not in cleaned
    assert "C:\\" not in cleaned
    assert "**" not in cleaned
    assert "Template keuangan sudah dibuat!" in cleaned

    assert nimbus_bridge._pick_tts_voice("Template keuangan sudah selesai dibuat.") == "id-ID-GadisNeural"
    assert nimbus_bridge._pick_tts_voice("تم إنشاء الملف بنجاح") == "ar-SA-ZariyahNeural"
    assert nimbus_bridge._pick_tts_voice("Closed all extra browser tabs cleanly.") == "en-US-AriaNeural"

    async def run():
        sent: list[dict] = []

        class FakeWS:
            async def send(self, payload: str):
                sent.append(json.loads(payload))

        bridge = nimbus_bridge.NimbusBridge(FakeWS())
        assert bridge.settings["speak_replies"] is True

        await bridge.handle(json.dumps({"type": "settings.update", "data": {"speak_replies": False}}))
        assert bridge.settings["speak_replies"] is False
        assert any(m["type"] == "tts.stop" for m in sent)

    asyncio.run(run())
