"""Live per-ID CAN bus statistics, bounded error history, and missing-frame monitor.

Observed RX interval statistics per ``(channel, arbitration_id, is_extended, direction)``:
- ``interval_variation_ms``: population standard deviation (ms) of all valid
  (strictly positive, finite) observed RX inter-frame intervals since measurement
  start, maintained incrementally via Welford's algorithm in O(1) time and space.
  Returns ``None`` until at least 2 valid intervals have been measured (distinguishing
  unavailable from ``0.0`` ms). Always ``None`` for TX records.
- ``max_gap_ms``: longest valid (strictly positive, finite) observed RX inter-frame
  interval (ms) since measurement start. Returns ``None`` until at least 1 valid
  interval has been measured. Always ``None`` for TX records.
"""

from __future__ import annotations

from collections import OrderedDict, deque
from dataclasses import dataclass, field
import math
from statistics import median
import time
from typing import Any, Callable, Literal

# Missing-frame monitor thresholds
LEARN_MIN_INTERVALS = 3
LEARN_WINDOW_SIZE = 8
LEARN_MIN_PERIOD_MS = 5.0
LEARN_MAX_REL_DEVIATION = 0.35

LATE_PERIOD_MULTIPLIER = 1.5
LATE_MIN_MARGIN_MS = 50.0
MISSING_PERIOD_MULTIPLIER = 3.0
MISSING_MIN_MARGIN_MS = 150.0

# Measured inter-frame interval threshold (uses median of recent window to ignore single-frame jitter)
INTERVAL_LATE_MULTIPLIER = 1.5
INTERVAL_LATE_MIN_MARGIN_MS = 5.0

MAX_ERROR_HISTORY = 200
MAX_MESSAGE_KEYS = 4096


@dataclass
class _MessageTracker:
    channel: str
    arbitration_id: int
    is_extended: bool
    direction: Literal["Rx", "Tx"]
    count: int = 0
    has_valid_timestamp: bool = False
    last_seen_mono: float = 0.0
    rate_samples: deque[float] = field(default_factory=deque)
    intervals_ms: deque[float] = field(default_factory=lambda: deque(maxlen=LEARN_WINDOW_SIZE))
    learned_period_ms: float | None = None
    interval_count: int = 0
    interval_mean_ms: float = 0.0
    interval_m2_ms2: float = 0.0
    max_gap_ms: float | None = None

    def record(self, now_mono: float) -> None:
        self.count += 1
        try:
            ts = float(now_mono)
        except (TypeError, ValueError):
            return
        if not math.isfinite(ts):
            return

        if not self.has_valid_timestamp:
            self.has_valid_timestamp = True
            self.last_seen_mono = ts
            self.rate_samples.append(ts)
            self._prune_rate(ts)
            return

        dt_ms = (ts - self.last_seen_mono) * 1000.0
        if not math.isfinite(dt_ms) or dt_ms < 0.0:
            # Ignore nonmonotonic / out-of-order timing without moving last_seen_mono backwards.
            return

        if dt_ms > 0.0:
            self.last_seen_mono = ts
            if self.direction == "Rx":
                self.intervals_ms.append(dt_ms)
                self._update_learned_period()
                self._record_rx_interval(dt_ms)

        self.rate_samples.append(ts)
        self._prune_rate(ts)

    def _record_rx_interval(self, dt_ms: float) -> None:
        # Welford's online algorithm: O(1) time and space, numerically stable.
        self.interval_count += 1
        delta = dt_ms - self.interval_mean_ms
        self.interval_mean_ms += delta / self.interval_count
        delta2 = dt_ms - self.interval_mean_ms
        self.interval_m2_ms2 += delta * delta2
        if self.max_gap_ms is None or dt_ms > self.max_gap_ms:
            self.max_gap_ms = dt_ms

    def _prune_rate(self, now_mono: float) -> float:
        cutoff = now_mono - 1.0
        while self.rate_samples and self.rate_samples[0] < cutoff:
            self.rate_samples.popleft()
        return float(len(self.rate_samples))

    def _update_learned_period(self) -> None:
        if len(self.intervals_ms) < LEARN_MIN_INTERVALS:
            self.learned_period_ms = None
            return
        med = float(median(self.intervals_ms))
        if med < LEARN_MIN_PERIOD_MS:
            self.learned_period_ms = None
            return
        max_dev = max(abs(x - med) for x in self.intervals_ms)
        if (max_dev / med) <= LEARN_MAX_REL_DEVIATION:
            self.learned_period_ms = round(med, 2)
        else:
            self.learned_period_ms = None

    def snapshot(
        self,
        now_mono: float,
        dbc_cycle_ms: float | None,
        evaluate_health: bool,
    ) -> dict[str, Any]:
        if self.has_valid_timestamp and math.isfinite(now_mono):
            hz = round(self._prune_rate(now_mono), 1)
            age_ms = round(max(0.0, (now_mono - self.last_seen_mono) * 1000.0), 1)
        else:
            hz = 0.0
            age_ms = 0.0

        record: dict[str, Any] = {
            "channel": self.channel,
            "arbitration_id": self.arbitration_id,
            "is_extended": self.is_extended,
            "direction": self.direction,
            "count": self.count,
            "hz": hz,
            "age_ms": age_ms,
        }
        if self.direction == "Rx":
            period_ms = (
                round(float(dbc_cycle_ms), 2)
                if (dbc_cycle_ms is not None and dbc_cycle_ms > 0)
                else self.learned_period_ms
            )
            record["period_ms"] = period_ms
            record["interval_variation_ms"] = (
                round(math.sqrt(max(0.0, self.interval_m2_ms2 / self.interval_count)), 2)
                if self.interval_count >= 2
                else None
            )
            record["max_gap_ms"] = (
                round(self.max_gap_ms, 2) if self.max_gap_ms is not None else None
            )
            if period_ms is None:
                record["state"] = "learning"
            elif not evaluate_health:
                record["state"] = "ok"
            else:
                late_ms = max(period_ms * LATE_PERIOD_MULTIPLIER, period_ms + LATE_MIN_MARGIN_MS)
                missing_ms = max(
                    period_ms * MISSING_PERIOD_MULTIPLIER,
                    period_ms + MISSING_MIN_MARGIN_MS,
                )
                interval_late_ms = max(
                    period_ms * INTERVAL_LATE_MULTIPLIER,
                    period_ms + INTERVAL_LATE_MIN_MARGIN_MS,
                )
                recent_interval_ms = (
                    float(median(self.intervals_ms))
                    if len(self.intervals_ms) >= LEARN_MIN_INTERVALS
                    else None
                )
                if age_ms >= missing_ms:
                    record["state"] = "missing"
                elif age_ms >= late_ms:
                    record["state"] = "late"
                elif recent_interval_ms is not None and recent_interval_ms >= interval_late_ms:
                    record["state"] = "late"
                else:
                    record["state"] = "ok"
        else:
            record["period_ms"] = None
            record["interval_variation_ms"] = None
            record["max_gap_ms"] = None
            record["state"] = None
        return record


class LiveBusMonitor:
    """Tracks live per-ID message rates, missing-frame health, and bounded error history."""

    def __init__(self, max_errors: int = MAX_ERROR_HISTORY) -> None:
        self._messages: OrderedDict[tuple[str, int, bool, str], _MessageTracker] = OrderedDict()
        self._errors: deque[dict[str, Any]] = deque(maxlen=max_errors)

    def reset(self) -> None:
        self._messages.clear()
        self._errors.clear()

    def record_frame(
        self,
        channel: str,
        arbitration_id: int,
        is_extended: bool,
        direction: Literal["Rx", "Tx"],
        now_mono: float | None = None,
    ) -> None:
        ts = time.monotonic() if now_mono is None else now_mono
        key = (channel, arbitration_id, is_extended, direction)
        tracker = self._messages.get(key)
        if tracker is None:
            tracker = _MessageTracker(
                channel=channel,
                arbitration_id=arbitration_id,
                is_extended=is_extended,
                direction=direction,
            )
            self._messages[key] = tracker
            if len(self._messages) > MAX_MESSAGE_KEYS:
                self._messages.popitem(last=False)
        else:
            self._messages.move_to_end(key)
        tracker.record(ts)

    def record_error(self, channel: str, message: str, timestamp: float | None = None) -> None:
        self._errors.append(
            {
                "timestamp": round(time.time() if timestamp is None else timestamp, 6),
                "channel": channel,
                "message": message,
            }
        )

    def snapshot(
        self,
        *,
        running: bool,
        channel_active_fn: Callable[[str], bool],
        dbc_cycle_fn: Callable[[str, int, bool], float | None],
        now_mono: float | None = None,
    ) -> dict[str, Any]:
        ts = time.monotonic() if now_mono is None else now_mono
        messages_out = [
            tracker.snapshot(
                now_mono=ts,
                dbc_cycle_ms=(
                    dbc_cycle_fn(tracker.channel, tracker.arbitration_id, tracker.is_extended)
                    if tracker.direction == "Rx"
                    else None
                ),
                evaluate_health=running and channel_active_fn(tracker.channel),
            )
            for tracker in self._messages.values()
        ]
        messages_out.sort(key=lambda m: (m["channel"], m["arbitration_id"], m["is_extended"], m["direction"]))
        return {
            "messages": messages_out,
            "errors": list(self._errors),
        }
