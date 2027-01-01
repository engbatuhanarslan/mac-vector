"""High-precision, non-early-waking async waits for CAN TX and log replay.

On Windows, asyncio's BaseEventLoop uses time.monotonic() (GetTickCount64),
whose resolution is ~15.625 ms. BaseEventLoop._run_once() fires every timer
scheduled before ``loop.time() + loop._clock_resolution``, so asyncio.sleep()
shorter than ~15.6 ms can return on the next loop pass and longer sleeps can
wake up to one clock tick early.

This module uses time.perf_counter() (monotonic, sub-microsecond on macOS,
Linux, and Windows) as the deadline clock:
- On fine-clock event loops (macOS, Linux), it loops on asyncio.sleep() until
  perf_counter() reaches the deadline.
- On coarse-clock event loops (Windows, or tests simulating a coarse clock),
  it sleeps any long prefix via asyncio.sleep() (keeping cancellation instant
  and thread usage zero) and finishes the short tail with time.sleep() in a
  dedicated worker pool (Python 3.11+ uses Windows high-resolution waitable
  timers for time.sleep(), avoiding both early wakeups and CPU spin).
"""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import threading
import time

_COARSE_CLOCK_THRESHOLD_S = 0.001
_MAX_TIMER_WORKERS = 16

_executor_lock = threading.Lock()
_timer_executor: ThreadPoolExecutor | None = None


def _get_timer_executor() -> ThreadPoolExecutor:
    global _timer_executor
    if _timer_executor is None:
        with _executor_lock:
            if _timer_executor is None:
                _timer_executor = ThreadPoolExecutor(
                    max_workers=_MAX_TIMER_WORKERS,
                    thread_name_prefix="macvector-timer",
                )
    return _timer_executor


def loop_clock_resolution(loop: asyncio.AbstractEventLoop | None = None) -> float:
    """Return the event loop's timer clock resolution in seconds."""
    if loop is None:
        loop = asyncio.get_running_loop()
    res = getattr(loop, "_clock_resolution", None)
    if isinstance(res, (int, float)) and res > 0.0:
        return float(res)
    return float(time.get_clock_info("monotonic").resolution)


def _sleep_until_blocking(deadline: float, cancel_event: threading.Event) -> None:
    clock = time.perf_counter
    while not cancel_event.is_set():
        remaining = deadline - clock()
        if remaining <= 0.0:
            return
        time.sleep(remaining)


async def sleep_until(deadline: float) -> None:
    """Sleep until time.perf_counter() >= deadline without early wakeup or spin."""
    clock = time.perf_counter
    remaining = deadline - clock()
    if remaining <= 0.0:
        # Yield once so a tight loop cannot starve cancellation or other tasks.
        await asyncio.sleep(0)
        return

    loop = asyncio.get_running_loop()
    resolution = loop_clock_resolution(loop)

    if resolution <= _COARSE_CLOCK_THRESHOLD_S:
        while remaining > 0.0:
            await asyncio.sleep(remaining)
            remaining = deadline - clock()
        return

    # Coarse clock: sleep the long prefix via asyncio.sleep() so long periods
    # (e.g. 10 s) cancel instantaneously without occupying a worker thread.
    # Require >= 4x resolution so the coarse sleep is >= 2x resolution and
    # cannot fire immediately in BaseEventLoop._run_once().
    tail = resolution * 2.0
    coarse_threshold = resolution * 4.0
    while remaining >= coarse_threshold:
        before = clock()
        await asyncio.sleep(remaining - tail)
        after = clock()
        remaining = deadline - after
        if after - before < resolution * 0.25:
            # Event loop did not actually sleep; hand off to blocking wait.
            break

    if remaining <= 0.0:
        return

    cancel_event = threading.Event()
    executor = _get_timer_executor()
    try:
        await loop.run_in_executor(
            executor,
            _sleep_until_blocking,
            deadline,
            cancel_event,
        )
    except asyncio.CancelledError:
        cancel_event.set()
        raise


async def sleep_for(delay_s: float) -> None:
    """Sleep for at least delay_s seconds measured by time.perf_counter()."""
    if delay_s <= 0.0:
        await asyncio.sleep(0)
        return
    await sleep_until(time.perf_counter() + delay_s)
