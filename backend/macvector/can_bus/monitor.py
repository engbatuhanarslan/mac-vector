"""Live per-ID CAN bus statistics, bounded error history, and missing-frame monitor."""

from __future__ import annotations

from collections import OrderedDict, deque
from dataclasses import dataclass, field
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

MAX_ERROR_HISTORY = 200
MAX_MESSAGE_KEYS = 4096


@dataclass
class _MessageTracker:
    channel: str
    arbitration_id: int
    is_extended: bool
    direction: Literal["Rx", "Tx"]
    count: int = 0
    last_seen_mono: float = 0.0
    rate_samples: deque[float] = field(default_factory=deque)
    intervals_ms: deque[float] = field(default_factory=lambda: deque(maxlen=LEARN_WINDOW_SIZE))
    learned_period_ms: float | None = None

    def record(self, now_mono: float) -> None:
        if self.count > 0:
            dt_ms = (now_mono - self.last_seen_mono) * 1000.0
            if dt_ms > 0.0:
                self.intervals_ms.append(dt_ms)
                self._update_learned_period()
        self.count += 1
        self.last_seen_mono = now_mono
        self.rate_samples.append(now_mono)
        self._prune_rate(now_mono)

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
        hz = round(self._prune_rate(now_mono), 1)
        age_ms = round(max(0.0, (now_mono - self.last_seen_mono) * 1000.0), 1)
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
                if age_ms >= missing_ms:
                    record["state"] = "missing"
                elif age_ms >= late_ms:
                    record["state"] = "late"
                else:
                    record["state"] = "ok"
        else:
            record["period_ms"] = None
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
