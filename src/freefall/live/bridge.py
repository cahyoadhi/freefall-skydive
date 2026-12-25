"""Cross-platform WebRTC call transport bridged to an external client (Electron/browser).

Instead of requiring a macOS-only WKWebView Swift helper or a Windows-only WebView2
host, the desktop app (Electron/Chromium on both Windows and macOS) owns the
`RTCPeerConnection`, microphone, speaker, hardware echo cancellation, live waveform
analyser, and the `oai-events` DataChannel.

This transport bridges offer/answer SDP and DataChannel JSON events over async queues.
"""

from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator, Awaitable, Callable


class BridgeCallTransport:
    """CallTransport backed by the desktop UI's Chromium RTCPeerConnection."""

    out_rate = 24_000
    owns_client_audio = True

    def __init__(
        self,
        *,
        request_offer: Callable[[], Awaitable[str]],
        send_answer: Callable[[str], Awaitable[None]],
        send_dc_event: Callable[[dict[str, Any]], Awaitable[None]],
        on_close: Callable[[], Awaitable[None]] | None = None,
    ):
        self._request_offer = request_offer
        self._send_answer = send_answer
        self._send_dc_event = send_dc_event
        self._on_close = on_close
        self._incoming: asyncio.Queue[tuple[str, Any] | None] = asyncio.Queue()
        self._closed = False

    async def offer(self) -> str:
        return await self._request_offer()

    async def answer(self, sdp: str) -> None:
        await self._send_answer(sdp)

    async def send_audio(self, pcm: bytes, rate: int) -> None:
        # Electron's RTCPeerConnection streams microphone audio directly.
        return None

    async def send_event(self, event: dict[str, Any]) -> None:
        if not self._closed:
            await self._send_dc_event(event)

    def push_event(self, event: dict[str, Any]) -> None:
        """Called by the bridge server when Electron forwards an `oai-events` message."""
        if not self._closed:
            self._incoming.put_nowait(("event", event))

    async def incoming(self) -> AsyncIterator[tuple[str, Any]]:
        while True:
            item = await self._incoming.get()
            if item is None:
                return
            yield item

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._incoming.put_nowait(None)
        if self._on_close is not None:
            try:
                await self._on_close()
            except Exception:
                pass
