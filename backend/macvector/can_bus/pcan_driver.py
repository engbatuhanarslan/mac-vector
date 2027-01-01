"""One thread for every PCAN call that can start or stop the PEAK driver.

libPCBUSB starts itself inside CAN_Initialize, CAN_InitializeFD, CAN_GetValue and CAN_SetValue, and
stops inside CAN_Uninitialize. None of this is thread-safe: two first calls at the same time abort
the whole process. Scanning, opening and closing therefore run here, one after another.

Reading, writing and CAN_GetStatus do not start the driver and stay on their own threads.

The callers only wait for a limited time, so a driver call that never returns cannot stop the event
loop. The thread is a daemon, so such a call cannot keep the process alive either.
"""

from __future__ import annotations

import asyncio
from concurrent.futures import Future
import queue
import threading
from typing import Any, Callable

import can

PCAN_OPEN_TIMEOUT_S = 10.0
PCAN_CLOSE_TIMEOUT_S = 2.0


class DriverBusyError(RuntimeError):
    """A driver call did not finish in time, or nobody waits for it any more."""


class PcanDriverThread:
    """Runs the submitted calls in order. Starts its thread with the first call."""

    def __init__(self) -> None:
        self._calls: queue.SimpleQueue[tuple[Future[Any], Callable[[], Any]]] = queue.SimpleQueue()
        self._start_lock = threading.Lock()
        self._thread: threading.Thread | None = None

    def submit(self, call: Callable[[], Any]) -> Future[Any]:
        future: Future[Any] = Future()
        self._calls.put((future, call))
        with self._start_lock:
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, name="MacVector PCAN driver", daemon=True
                )
                self._thread.start()
        return future

    def _run(self) -> None:
        while True:
            self._run_call(*self._calls.get())

    @staticmethod
    def _run_call(future: Future[Any], call: Callable[[], Any]) -> None:
        if not future.set_running_or_notify_cancel():
            return
        try:
            result = call()
        except BaseException as exc:
            future.set_exception(exc)
        else:
            future.set_result(result)


PCAN_DRIVER = PcanDriverThread()


class PendingWaits:
    """Waits of the event loop for other threads, which can all be ended early."""

    def __init__(self) -> None:
        self._stops: set[asyncio.Future[None]] = set()

    async def wait(self, future: Future[Any], timeout: float) -> Any:
        """Return the result. The call itself goes on if the wait ends first."""
        stop: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        done = asyncio.wrap_future(future)
        # A late error has no reader. Mark it as seen, so asyncio does not log it.
        done.add_done_callback(lambda f: f.cancelled() or f.exception())
        self._stops.add(stop)
        try:
            await asyncio.wait({done, stop}, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        finally:
            self._stops.discard(stop)
        if done.done() and not done.cancelled():
            return done.result()
        if stop.done() or done.cancelled():
            raise DriverBusyError("Stopped before the driver answered.")
        raise DriverBusyError(
            f"The driver did not answer within {timeout:g} s. Reconnect the adapter and try again. "
            "If this does not help, restart MacVector."
        )

    def release(self) -> None:
        for stop in self._stops:
            if not stop.done():
                stop.set_result(None)


class PcanOpen:
    """Opens one PCAN bus on the driver thread. A bus that nobody takes is closed there."""

    def __init__(self, open_bus: Callable[[], can.BusABC]) -> None:
        self._open_bus = open_bus
        self._lock = threading.Lock()
        self._abandoned = False
        self._bus: can.BusABC | None = None
        self._waits = PendingWaits()
        self._future = PCAN_DRIVER.submit(self._open)

    def _open(self) -> None:
        bus = self._open_bus()
        with self._lock:
            if not self._abandoned:
                self._bus = bus
                return
        # Close before any later call can open the same channel.
        bus.shutdown()

    async def wait(self, timeout: float) -> can.BusABC:
        try:
            await self._waits.wait(self._future, timeout)
        except BaseException:
            self.abandon()
            raise
        with self._lock:
            bus, self._bus = self._bus, None
        if bus is None:
            raise DriverBusyError("Stopped before the channel was open.")
        return bus

    def abandon(self) -> None:
        """Give up from the event loop. The wait ends now, and the channel does not stay open."""
        with self._lock:
            self._abandoned = True
            bus, self._bus = self._bus, None
        self._future.cancel()
        if bus is not None:
            PCAN_DRIVER.submit(bus.shutdown)
        self._waits.release()


async def close_pcan_bus(bus: can.BusABC, timeout: float) -> None:
    """Close on the driver thread. A close that takes too long still runs before the next open."""
    try:
        await PendingWaits().wait(PCAN_DRIVER.submit(bus.shutdown), timeout)
    except Exception:
        pass
