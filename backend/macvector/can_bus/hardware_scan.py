"""Hardware scan for the API: one at a time, and never on the event loop."""

from __future__ import annotations

from concurrent.futures import Future
import threading
from typing import Any, Callable

from .pcan_driver import PendingWaits

HARDWARE_SCAN_TIMEOUT_S = 10.0


class HardwareScanner:
    """Requests that arrive during a scan share its result. Use it from one event loop."""

    def __init__(self, scan: Callable[[], Any]) -> None:
        self._scan = scan
        self._current: Future[Any] | None = None
        self._waits = PendingWaits()

    async def scan(self) -> Any:
        """Return the scan result, or raise DriverBusyError if it takes too long."""
        if self._current is None or self._current.done():
            self._current = Future()
            # A daemon thread: a scan that hangs must not keep the process alive.
            threading.Thread(
                target=self._run, args=(self._current,), name="MacVector hardware scan", daemon=True
            ).start()
        return await self._waits.wait(self._current, HARDWARE_SCAN_TIMEOUT_S)

    def _run(self, future: Future[Any]) -> None:
        try:
            result = self._scan()
        except BaseException as exc:
            future.set_exception(exc)
        else:
            future.set_result(result)

    def release(self) -> None:
        """End the waiting requests, because the engine quits."""
        self._waits.release()
