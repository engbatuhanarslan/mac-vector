"""Send on a mocked physical bus the way the interface does: confirm first, then send."""

from __future__ import annotations

from typing import Any


def confirm(client: Any, payload: dict[str, Any]) -> str:
    response = client.post("/api/transmit/confirm", json=payload)
    response.raise_for_status()
    return response.json()["confirmation_token"]


def send_confirmed(client: Any, payload: dict[str, Any]) -> Any:
    token = confirm(client, payload)
    return client.post("/api/transmit/send", json={**payload, "confirmation_token": token})
