"""Single-use confirmations for transmitting on a physical CAN bus.

A confirmation covers one exact frame and schedule on one live connection. Editing the message,
changing the channel or reconnecting makes it useless, whatever the interface shows.
"""

from __future__ import annotations

from dataclasses import dataclass
import secrets
import time
from typing import Any

CONFIRMATION_TTL_S = 120.0
MAX_PENDING_CONFIRMATIONS = 64
# Mirrors getBusTransportKind() in frontend/src/utils/hardwareDiagnostics.ts.
UNCONFIRMED_INTERFACES = frozenset({"virtual", "udp_multicast"})


class TxConfirmationError(RuntimeError):
    """A physical send without a confirmation that matches it."""


@dataclass(frozen=True, slots=True)
class _Confirmation:
    transport: Any
    action: tuple[Any, ...]
    expires_at: float


class TxConfirmations:
    def __init__(self) -> None:
        self._pending: dict[str, _Confirmation] = {}

    def issue(self, transport: Any, action: tuple[Any, ...]) -> str:
        now = time.monotonic()
        self._pending = {k: v for k, v in self._pending.items() if v.expires_at > now}
        while len(self._pending) >= MAX_PENDING_CONFIRMATIONS:
            self._pending.pop(next(iter(self._pending)))
        token = secrets.token_urlsafe(24)
        self._pending[token] = _Confirmation(transport, action, now + CONFIRMATION_TTL_S)
        return token

    def consume(self, token: str | None, transport: Any, action: tuple[Any, ...]) -> None:
        if not token:
            raise TxConfirmationError(
                "Physical bus transmission needs confirmation. Confirm this message and send again."
            )
        # Removed before it is checked: a wrong or late attempt also uses it up.
        confirmation = self._pending.pop(token, None)
        if (
            confirmation is None
            or confirmation.expires_at <= time.monotonic()
            or confirmation.transport is not transport
            or confirmation.action != action
        ):
            raise TxConfirmationError(
                "The physical transmission confirmation expired or no longer matches this message "
                "and connection. Confirm again before sending."
            )

    def clear(self) -> None:
        self._pending.clear()
