"""Puts the receive timestamps of every adapter on the wall clock.

The rest of the engine uses seconds since 1970. Some python-can drivers count from another moment:
PCAN on macOS from the computer's start (unless the optional ``uptime`` package is installed), and
CANalyst-II from the adapter's start. Without a conversion such frames lie before the measurement,
so their relative time is always 0.
"""

from __future__ import annotations

import math

# 2001-09-09. No adapter or computer has been running for that many seconds.
_EARLIEST_WALL_TIME_S = 1_000_000_000.0
# A frame cannot arrive before it was sent. Allow for jitter between the two clocks.
_MAX_AHEAD_S = 0.05
# More than a busy event loop explains: the driver's clock wrapped around or stood still.
_MAX_BEHIND_S = 5.0


class RxClock:
    """Converts the timestamps of one connection. Keeps the driver's own intervals."""

    def __init__(self) -> None:
        self._offset: float | None = None

    def to_wall_time(self, timestamp: float | None, now: float) -> float:
        """Return the receive time in seconds since 1970. ``now`` is the current wall time."""
        if not timestamp or not math.isfinite(timestamp):
            return now
        if timestamp >= _EARLIEST_WALL_TIME_S:
            return timestamp
        if self._offset is not None:
            wall_time = timestamp + self._offset
            if now - _MAX_BEHIND_S <= wall_time <= now + _MAX_AHEAD_S:
                return wall_time
        self._offset = now - timestamp
        return now
