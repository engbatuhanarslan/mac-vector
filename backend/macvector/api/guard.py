"""Keeps other websites and programs away from the local engine API.

The engine listens on loopback, but every page open in a browser can also reach loopback. The guard
accepts a request only when it names a loopback host, does not come from another site, and carries
the launch token if one is set. It covers WebSockets too, which CORS does not.
"""

from __future__ import annotations

from collections.abc import Iterable
import hmac
import os
from typing import Any
from urllib.parse import urlsplit

from starlette.responses import JSONResponse

TOKEN_ENV = "MACVECTOR_API_TOKEN"
TOKEN_HEADER = b"x-macvector-token"
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def is_loopback_host(host: str) -> bool:
    return host.strip("[]").lower() in LOOPBACK_HOSTS


def env_list(name: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in os.environ.get(name, "").split(",") if item.strip())


def _host_name(host: str) -> str | None:
    """The host part of a Host header, or None when it is not a plain host[:port]."""
    if not host or any(char in host for char in "/\\@?# \t"):
        return None
    try:
        parts = urlsplit(f"//{host}")
        parts.port  # Raises for a bad port.
    except ValueError:
        return None
    return parts.hostname


class LocalApiGuard:
    def __init__(
        self,
        app: Any,
        *,
        token: str | None = None,
        allowed_hosts: Iterable[str] = (),
        allowed_origins: Iterable[str] = (),
    ) -> None:
        self.app = app
        self._token = token.encode() if token else None
        self._hosts = LOOPBACK_HOSTS | {host.lower() for host in allowed_hosts}
        self._origins = frozenset(origin.lower().rstrip("/") for origin in allowed_origins)

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        refusal = self._refusal(scope)
        if refusal is None:
            await self.app(scope, receive, send)
        elif scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008, "reason": refusal[1]})
        else:
            status, detail = refusal
            await JSONResponse({"detail": detail}, status_code=status)(scope, receive, send)

    def _refusal(self, scope: Any) -> tuple[int, str] | None:
        headers: dict[bytes, list[bytes]] = {}
        for name, value in scope["headers"]:
            headers.setdefault(name.lower(), []).append(value)

        def single(name: bytes) -> str | None:
            """The header's value, "" when it is missing, None when it is repeated."""
            values = headers.get(name, [b""])
            return values[0].decode("latin-1").lower() if len(values) == 1 else None

        host = single(b"host")
        if host is None or _host_name(host) not in self._hosts:
            return 403, "This host name is not allowed."

        origin = single(b"origin")
        listed_origin = origin in self._origins
        if origin != "" and not listed_origin and origin not in {f"http://{host}", f"https://{host}"}:
            return 403, "Requests from other sites are not allowed."
        # Browsers send no Origin on some cross-site reads, but they do send this header.
        site = single(b"sec-fetch-site")
        if not listed_origin and (
            site not in {"", "none", "same-origin", "same-site"}
            or (site == "same-site" and not self._origins)
        ):
            return 403, "Requests from other sites are not allowed."

        if self._token is not None:
            # A CORS preflight cannot carry the token and does not reach a route.
            preflight = (
                scope["type"] == "http"
                and scope["method"] == "OPTIONS"
                and listed_origin
                and b"access-control-request-method" in headers
            )
            sent = headers.get(TOKEN_HEADER, [])
            if not preflight and not (len(sent) == 1 and hmac.compare_digest(sent[0], self._token)):
                return 401, "The MacVector engine token is missing or wrong."
        return None
