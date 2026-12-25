"""ChatGPT plan Live backend: Codex realtime v3 over WebRTC (cross-platform).

With a ChatGPT sign-in, `codex app-server` starts a realtime session as
`version: "v3"` over WebRTC (the WebSocket transport requires an API key).
The client creates the SDP offer and carries audio + the `oai-events` data
channel; Codex handles auth and signaling (`thread/realtime/start` -> `thread/realtime/sdp`).

v3 is voice-only (`max_fps = 0`, rejects `session.tools`). When the user asks
for a desktop action or screen inspection, the model emits `delegation.created`,
which Freefall routes to the planner (also using ChatGPT login via `chatgpt:`)
and returns results via `delegation.context.append` / `session.context.append`.
"""

from __future__ import annotations

import asyncio
import sys
from typing import Any, AsyncIterator, Awaitable, Callable, Protocol, Sequence

from ..providers.base import ProviderError
from ..types import Frame, ToolSpec
from .base import LiveEvent, Usage

CONTEXT_APPEND_MAX_BYTES = 500
SDP_TIMEOUT_S = 20.0
DELEGATE_TOOL = "task"

_PLATFORM_NOUN = "Windows PC" if sys.platform == "win32" else "Mac"
VOICE_PROMPT = (
    f"You are Nimbus, a real-time desktop voice assistant acting on the user's {_PLATFORM_NOUN}. "
    "You cannot see the screen directly. Whenever the user asks to do something or check something "
    "on the computer, delegate it immediately in the user's own words, confirm in one short sentence "
    "that you are on it, and briefly read the result aloud when it comes back. Keep every reply concise."
)


def voice_prompt(language: str = "") -> str:
    if language:
        rule = f"The user speaks {language}. Always speak {language} unless the user asks for another language."
    else:
        rule = "Always answer in the same language the user speaks."
    return f"{VOICE_PROMPT} {rule}"


class CallTransport(Protocol):
    out_rate: int
    owns_client_audio: bool

    async def offer(self) -> str: ...
    async def answer(self, sdp: str) -> None: ...
    async def send_audio(self, pcm: bytes, rate: int) -> None: ...
    async def send_event(self, event: dict) -> None: ...
    def incoming(self) -> AsyncIterator[tuple[str, Any]]: ...
    async def close(self) -> None: ...


def chunks(text: str, limit: int = CONTEXT_APPEND_MAX_BYTES) -> list[str]:
    out: list[str] = []
    cur: list[str] = []
    size = 0
    for ch in text:
        n = len(ch.encode())
        if size + n > limit and cur:
            out.append("".join(cur))
            cur, size = [], 0
        cur.append(ch)
        size += n
    if cur:
        out.append("".join(cur))
    return out


def result_text(result: dict) -> str:
    if result.get("ok") is False:
        return f"Freefall could not start it: {result.get('error') or 'unknown error'}"
    note = result.get("note") or "Freefall started it."
    return str(note)


def usage_from(u: dict[str, Any]) -> Usage:
    i = u.get("input_token_details") or {}
    o = u.get("output_token_details") or {}
    return Usage(
        in_text=int(i.get("text_tokens") or 0),
        in_audio=int(i.get("audio_tokens") or 0),
        out_text=int(o.get("text_tokens") or 0),
        out_audio=int(o.get("audio_tokens") or 0),
    )


def map_event(ev: dict) -> LiveEvent | None:
    kind = ev.get("type")
    if kind == "input_transcript.added":
        return LiveEvent("transcript_in", text=str((ev.get("item") or {}).get("text") or ""))
    if kind == "output_transcript.added":
        return LiveEvent("transcript_out", text=str((ev.get("item") or {}).get("text") or ""))
    if kind == "turn.done":
        turn = ev.get("turn") or {}
        if turn.get("role") == "user":
            return LiveEvent("transcript_in", text=str(turn.get("transcript") or "").strip(), final=True)
        if turn.get("role") == "assistant":
            return LiveEvent("turn_complete")
        return None
    if kind == "delegation.created":
        item = ev.get("item") or {}
        if item.get("type") != "delegation" or item.get("target") != "client" or not item.get("id"):
            return None
        text = "".join(
            str(c.get("text") or "") for c in item.get("content") or () if c.get("type") == "input_text"
        ).strip()
        return LiveEvent(
            "tool_call", call_id=str(item["id"]), name=DELEGATE_TOOL, args={"op": "delegate", "text": text}
        )
    if kind == "session.usage.updated":
        u = ev.get("usage") if isinstance(ev.get("usage"), dict) else ev
        return LiveEvent("usage", usage=usage_from(u))
    if kind == "error":
        err = ev.get("error") or {}
        return LiveEvent("error", text=str(err.get("message") or "realtime error")[:300])
    return None


class ChatGPTLiveBackend:
    max_fps = 0.0
    prefers_crops = False
    audio_rate = 24_000
    delegates_only = True

    def __init__(
        self,
        model: str = "",
        *,
        transport: CallTransport | None,
        client: Callable[[], Awaitable[Any]],
        prompt: str = VOICE_PROMPT,
        sdp_timeout_s: float = SDP_TIMEOUT_S,
    ):
        self.model = "" if model in ("", "default") else model
        self.name = f"chatgpt-live:{self.model or 'default'}"
        self._transport = transport
        self._client_factory = client
        self.prompt = prompt
        self.sdp_timeout_s = sdp_timeout_s
        self._client: Any = None
        self.thread_id: str | None = None
        self._notes: asyncio.Queue | None = None
        self.q: asyncio.Queue[LiveEvent] = asyncio.Queue()
        self._pumps: list[asyncio.Task] = []
        self._closed = False
        self.frames_sent = 0
        self.reconnects = 0

    @property
    def transport(self) -> CallTransport:
        if self._transport is None:
            raise ProviderError("ChatGPT Live needs a WebRTC transport (start from the Skydive desktop app).")
        return self._transport

    @property
    def owns_client_audio(self) -> bool:
        return getattr(self._transport, "owns_client_audio", False) is True

    async def connect(self, system: str, tools: Sequence[ToolSpec]) -> None:
        transport = self.transport
        self._client = await self._client_factory()
        started = await self._client.request(
            "thread/start", {"ephemeral": True, "sandbox": "read-only", "approvalPolicy": "never"}
        )
        self.thread_id = str(((started or {}).get("thread") or {}).get("id") or "")
        if not self.thread_id:
            raise ProviderError("Codex started no thread for ChatGPT Live")
        self._notes = self._client.subscribe(self.thread_id)
        offer = await transport.offer()
        params: dict[str, Any] = {
            "threadId": self.thread_id,
            "version": "v3",
            "outputModality": "audio",
            "includeStartupContext": False,
            "clientManagedHandoffs": True,
            "prompt": self.prompt,
            "transport": {"type": "webrtc", "sdp": offer},
        }
        if self.model:
            params["model"] = self.model
        await self._client.request("thread/realtime/start", params)
        await transport.answer(await self._wait_sdp())
        self._pumps = [asyncio.create_task(self._pump_codex()), asyncio.create_task(self._pump_call())]

    async def _wait_sdp(self) -> str:
        assert self._notes is not None
        try:
            async with asyncio.timeout(self.sdp_timeout_s):
                while True:
                    msg = await self._notes.get()
                    if msg is None:
                        raise ProviderError("the Codex CLI stopped before ChatGPT Live connected")
                    method, p = msg.get("method"), msg.get("params") or {}
                    if method == "thread/realtime/sdp" and p.get("sdp"):
                        return str(p["sdp"])
                    if method == "thread/realtime/error":
                        raise ProviderError(f"ChatGPT Live: {p.get('message') or 'realtime error'}")
                    if method == "thread/realtime/closed":
                        raise ProviderError("ChatGPT Live closed before it connected")
        except TimeoutError as exc:
            raise ProviderError(f"Codex sent no WebRTC answer in {self.sdp_timeout_s:.0f} s") from exc

    async def _pump_codex(self) -> None:
        assert self._notes is not None
        while True:
            msg = await self._notes.get()
            if msg is None:
                await self.q.put(LiveEvent("error", text="the Codex CLI stopped"))
                await self.q.put(LiveEvent("closed"))
                return
            method, p = msg.get("method"), msg.get("params") or {}
            if method == "thread/realtime/error":
                await self.q.put(LiveEvent("error", text=str(p.get("message") or "realtime error")[:300]))
            elif method == "thread/realtime/closed":
                await self.q.put(LiveEvent("closed"))
                return

    async def _pump_call(self) -> None:
        async for kind, payload in self.transport.incoming():
            if kind == "audio":
                from .base import resample_pcm16

                pcm = resample_pcm16(payload, self.transport.out_rate, self.audio_rate)
                await self.q.put(LiveEvent("audio_out", audio=pcm))
            elif kind == "event" and isinstance(payload, dict):
                ev = map_event(payload)
                if ev is not None:
                    await self.q.put(ev)

    async def send_audio(self, pcm: bytes, rate: int) -> None:
        await self.transport.send_audio(pcm, rate)

    async def send_frame(self, frame: Frame, note: str = "") -> bool:
        return False

    async def send_text(self, text: str) -> None:
        for part in chunks(text):
            await self.transport.send_event(
                {"type": "session.context.append", "content": [{"type": "input_text", "text": part}]}
            )

    async def send_tool_result(self, call_id: str, name: str, result: dict) -> None:
        if name != DELEGATE_TOOL or not call_id:
            return
        for part in chunks(result_text(result)):
            await self.transport.send_event(
                {
                    "type": "delegation.context.append",
                    "delegation_item_id": call_id,
                    "content": [{"type": "input_text", "text": part}],
                }
            )

    async def events(self) -> AsyncIterator[LiveEvent]:
        while True:
            ev = await self.q.get()
            yield ev
            if ev.kind == "closed":
                return

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for t in self._pumps:
            t.cancel()
        if self._client is not None and self.thread_id:
            try:
                await self._client.request("thread/realtime/stop", {"threadId": self.thread_id}, timeout=10)
            except ProviderError:
                pass
            self._client.unsubscribe(self.thread_id)
        if self._transport is not None:
            await self._transport.close()
        await self.q.put(LiveEvent("closed"))


def create(model: str, config, transport: CallTransport | None = None, **kw) -> ChatGPTLiveBackend:
    from ..audio.stt import language_name
    from ..providers import chatgpt as provider

    planner = provider.create("", config)
    kw.pop("speak", None)
    kw.pop("silence_ms", None)
    kw.setdefault("prompt", voice_prompt(language_name(getattr(config, "stt_language", ""))))
    return ChatGPTLiveBackend(model, transport=transport, client=planner._client, **kw)
