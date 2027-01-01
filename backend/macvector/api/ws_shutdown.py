"""WebSocket protocol that lets the engine quit while a client is closing its connection."""

from __future__ import annotations

import asyncio
from typing import Any, Callable

from uvicorn.protocols.websockets.auto import AutoWebSocketsProtocol
from websockets.exceptions import InvalidState
from websockets.protocol import State


def quit_safe_ws_protocol(base: Any = AutoWebSocketsProtocol) -> Callable[..., asyncio.Protocol] | str:
    """Return uvicorn's own WebSocket protocol with a shutdown that accepts a closing client.

    uvicorn 0.58 sends a close frame to every client when it stops. If a client's close frame was
    handled just before, websockets refuses the second one with InvalidState. That error ended the
    server's shutdown: other clients stayed open and the wait for running requests was skipped.

    Only that error, on a connection that is already closing, is handled. A uvicorn version that
    handles it itself never gets here, and one without this class keeps its own default.
    """
    if not isinstance(base, type) or not callable(getattr(base, "shutdown", None)):
        return "auto"

    class QuitSafeWebSocketProtocol(base):
        def shutdown(self) -> None:
            try:
                super().shutdown()
            except InvalidState:
                transport = getattr(self, "transport", None)
                state = getattr(getattr(self, "conn", None), "state", None)
                if transport is None or state not in (State.CLOSING, State.CLOSED):
                    raise
                # The client ended the connection. Do not wait for one that stopped reading: on
                # macOS the server would wait for it without a time limit.
                transport.abort()

    return QuitSafeWebSocketProtocol
