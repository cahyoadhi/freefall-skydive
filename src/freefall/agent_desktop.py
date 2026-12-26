"""Optional agent-desktop accessibility bridge.

The adapter is deliberately subprocess based. Nimbus remains usable without the
native helper, while macOS AX and Windows UI Automation can be added when the
user installs the matching agent-desktop release.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from typing import Any


class AgentDesktopAdapter:
    def __init__(self, command: str | None = None):
        self.command = command or os.environ.get("NIMBUS_AGENT_DESKTOP") or shutil.which("agent-desktop")

    @property
    def available(self) -> bool:
        return bool(self.command)

    async def snapshot(self, app: str | None = None, include_bounds: bool = False) -> dict[str, Any] | None:
        if not self.command:
            return None
        args = [self.command, "snapshot", "-i"]
        if include_bounds:
            args.append("--include-bounds")
        if app:
            args[2:2] = ["--app", app]
        try:
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={**os.environ, "NO_COLOR": "1"},
            )
            out, _err = await asyncio.wait_for(proc.communicate(), timeout=4.0)
            if proc.returncode != 0:
                return None
            return json.loads(out.decode("utf-8", errors="replace"))
        except (OSError, asyncio.TimeoutError, json.JSONDecodeError):
            return None

    async def _action(self, verb: str, ref: str, text: str | None = None) -> tuple[bool, str]:
        if not self.command or not ref:
            return False, "semantic desktop bridge unavailable"
        args = [self.command, verb, ref]
        if text is not None:
            args.append(text)
        try:
            proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, env={**os.environ, "NO_COLOR": "1"})
            out, err = await asyncio.wait_for(proc.communicate(), timeout=12.0)
            if proc.returncode == 0:
                return True, out.decode("utf-8", errors="replace")[:500]
            return False, (err or out).decode("utf-8", errors="replace")[:500] or f"{verb} failed"
        except (OSError, asyncio.TimeoutError) as exc:
            return False, str(exc)

    async def click(self, ref: str) -> tuple[bool, str]:
        return await self._action("click", ref)

    async def focus(self, ref: str) -> tuple[bool, str]:
        return await self._action("focus", ref)

    async def type(self, ref: str, text: str) -> tuple[bool, str]:
        return await self._action("type", ref, text)

    @staticmethod
    def compact_context(envelope: dict[str, Any] | None, limit: int = 6000) -> str:
        if not envelope or envelope.get("ok") is not True:
            return ""
        data = envelope.get("data") or {}
        tree = data.get("tree")
        if tree is None:
            return ""
        # Keep labels and roles, while avoiding dumping arbitrary app values or
        # a huge accessibility tree into every planner turn.
        lines: list[str] = []

        def walk(node: Any, depth: int = 0) -> None:
            if not isinstance(node, dict) or len("\n".join(lines)) >= limit:
                return
            role = str(node.get("role") or "element")
            name = str(node.get("name") or node.get("title") or node.get("label") or "").strip()
            ref = str(node.get("ref_id") or node.get("ref") or "").strip()
            actions = node.get("available_actions") or []
            if name or ref:
                suffix = f" [{ref}]" if ref else ""
                if actions:
                    suffix += " actions=" + ",".join(str(a) for a in actions[:4])
                lines.append(f"{'  ' * min(depth, 5)}{role} {name[:100]}{suffix}")
            for child in node.get("children") or []:
                walk(child, depth + 1)

        walk(tree)
        return "\n".join(lines)[:limit]
