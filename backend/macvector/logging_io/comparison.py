"""Bounded offline graph generation and native DBC snapshot conversion."""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from .recorder import BusSessionLogger

_Point = tuple[float, float]
_Bucket = tuple[int, _Point, int, _Point]


def _merge(a: _Bucket, b: _Bucket) -> _Bucket:
    # The earliest minimum and latest maximum retain both ends of a plateau.
    low = b if b[1][1] < a[1][1] else a
    high = b if b[3][1] >= a[3][1] else a
    return low[0], low[1], high[2], high[3]


class _Samples:
    """Keep endpoints separate. Each interior bucket stores ordered extrema."""

    def __init__(self, unit: str):
        self.unit = unit
        self.count = 0
        self.width = 1
        self.buckets: list[_Bucket] = []

    def push(self, point: _Point) -> None:
        if not self.count:
            self.first = point
        if self.count >= 2:
            i = self.count - 2
            if self.count == 2000 or (self.width > 1 and i // self.width >= 999):
                group = 4 if self.width == 1 else 2
                self.width *= group
                compact: list[_Bucket] = []
                for k, bucket in enumerate(self.buckets):
                    if k % group:
                        compact[-1] = _merge(compact[-1], bucket)
                    else:
                        compact.append(bucket)
                self.buckets = compact
            entry = (i, self.last, i, self.last)
            if i // self.width < len(self.buckets):
                self.buckets[-1] = _merge(self.buckets[-1], entry)
            else:
                self.buckets.append(entry)
        self.last = point
        self.count += 1

    def finish(self) -> list[_Point]:
        points = [self.first]
        for i, low, j, high in self.buckets:
            if i == j:
                points.append(low)
            else:
                points.extend((low, high) if i < j else (high, low))
        if self.count > 1:
            points.append(self.last)
        return sorted(points, key=lambda p: p[0])


def _bindings(engine: DbcEngine, channels: dict[str, list[str]]) -> dict[str, list[Any]]:
    result: dict[str, list[Any]] = {}
    for channel, ids in channels.items():
        databases = result[channel] = []
        for dbc_id in ids:
            db = engine.get_loaded(dbc_id)
            if db is None:
                continue
            messages = list(dict.fromkeys([*db.frame_index.values(), *db.pgn_index.values()]))
            index = {msg: i for i, msg in enumerate(messages)}
            databases.append((
                {key: index[msg] for key, msg in db.frame_index.items()},
                {key: index[msg] for key, msg in db.pgn_index.items()},
                [(db._rust_decoders.get(msg), [
                    (f"{channel}.{msg.name}.{sig.name}", sig.unit or "") for sig in msg.signals
                ]) for msg in messages],
            ))
    return result


def _python_scan(path: Path, engine: DbcEngine, channels: dict[str, list[str]]) -> tuple[bool, list]:
    tp = j1939.J1939TransportReassembler()
    graph: dict[str, _Samples] = {}
    truncated = False

    def collect(channel: str, ts: float, arb: int, data: bytes, extended: bool, pgn: int | None):
        nonlocal truncated
        ids = channels.get(channel)
        if not ids:
            return
        name, _, signals = engine.decode_frame(ids, arb, data, extended, pgn)
        if not name or not signals:
            return
        t = round(max(0.0, ts - start), 6)
        for signal, decoded in signals.items():
            v = decoded.value
            if type(v) not in (float, int) or not math.isfinite(v):
                continue
            key = f"{channel}.{name}.{signal}"
            if key not in graph:
                if len(graph) >= 200:
                    truncated = True
                    continue
                graph[key] = _Samples(decoded.unit or "")
            graph[key].push((t, float(v)))
            truncated |= graph[key].count > 2000

    for i, frame in enumerate(BusSessionLogger.iter_log_frames(path)):
        if i >= 20_000_000:
            raise ValueError("Comparison exceeds 20 million frames")
        ts = frame["timestamp"]
        if i == 0:
            start = ts
        channel, arb, data = frame["channel"], frame["arbitration_id"], frame["data"]
        extended = frame["is_extended"]
        completed = None
        if extended and not frame["is_error"]:
            info, completed = tp.feed(channel, ts, arb, data)
            pgn = info.pgn
            if tp.pending_count > 1024:
                raise ValueError("Too many concurrent TP sessions")
        else:
            pgn = j1939.extract_pgn_from_dbc_frame_id(arb) if extended else None
        collect(channel, ts, arb, data, extended, pgn)
        if completed:
            collect(channel, ts, completed.synthetic_can_id, completed.payload, True,
                    completed.j1939_info.pgn)
    return truncated, [(key, s.unit, s.finish()) for key, s in sorted(graph.items())]


def compare(paths: list[tuple[str, Path]], engine: DbcEngine,
            channels: dict[str, list[str]]) -> dict[str, Any]:
    native = getattr(j1939._rust_core, "compare_logs", None)
    results = (None, None)
    if native:
        results = native(tuple(str(path) for _, path in paths), _bindings(engine, channels))
    logs = []
    for (name, path), result in zip(paths, results, strict=True):
        # Only repeat a scan when it actually encountered an unsupported message.
        if result is None:
            try:
                result = _python_scan(path, engine, channels)
            except Exception as exc:
                raise ValueError(f"Failed to read recording '{name}': {exc}") from exc
        truncated, series = result
        logs.append({"filename": name, "truncated": truncated, "series": [
            {"key": key, "unit": unit, "points": [{"t": t, "v": v} for t, v in points]}
            for key, unit, points in series
        ]})
    return {"logs": logs}
