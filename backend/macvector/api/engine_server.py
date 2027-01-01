"""Runs the engine's web server and prepares the app before uvicorn waits for open requests."""

from __future__ import annotations

import logging
import sys
from typing import Any, Callable

import uvicorn
from uvicorn.main import STARTUP_FAILURE


def run_engine(app: Any, before_shutdown: Callable[[], None], **options: Any) -> None:
    """Like uvicorn.run for one process, with a call when the server starts to shut down.

    The app's own shutdown runs only after the open requests. A request that waits for a hanging
    driver would hold up quitting, so it has to be released earlier.
    """

    class EngineServer(uvicorn.Server):
        async def shutdown(self, *args: Any, **kwargs: Any) -> None:
            try:
                before_shutdown()
            except Exception:
                logging.getLogger("uvicorn.error").exception("Preparing the shutdown failed")
            await super().shutdown(*args, **kwargs)

    server = EngineServer(uvicorn.Config(app, **options))
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    if not server.started:
        sys.exit(STARTUP_FAILURE)
