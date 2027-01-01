"""Strictly passive, bounded offline CAN log traffic profiler and anomaly inspector.

Reads previously recorded local .asc/.blf/.csv logs via recording_reader.iter_recording.
Zero side effects on live measurement, transmit scheduler, hardware, or DBC state.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import math
from pathlib import Path
from typing import Any

from ..dbc.engine import DbcEngine
from .cycle_checks import DEFAULT_CYCLE_TOLERANCE_PCT, CycleChecker, lookup_dbc_message
from .recorder import is_unidentified_error
from .recording_reader import ReadReport, iter_recording

MAX_TRAFFIC_LOG_FILE_BYTES = 512 * 1024 * 1024  # 512 MiB
DEFAULT_MAX_FRAMES = 500_000
HARD_MAX_FRAMES = 2_000_000
MAX_UNIQUE_ID_KEYS = 4_096
DEFAULT_BUCKET_COUNT = 60
MIN_BUCKET_COUNT = 10
MAX_BUCKET_COUNT = 240
DEFAULT_MAX_ANOMALIES = 200
HARD_MAX_ANOMALIES = 500
MAX_INTERVAL_SAMPLES_PER_ID = 4_096


def format_can_id_hex(arbitration_id: int, is_extended: bool) -> str:
    width = 8 if is_extended else 3
    return f"0x{arbitration_id:0{width}X}"


def _estimate_frame_bits(is_extended: bool, is_fd: bool, dlc: int) -> int:
    """Approximate wire bit count per CAN frame for estimated classic CAN bus load %."""
    clamped_dlc = max(0, min(64 if is_fd else 8, dlc))
    if is_fd:
        # Approximate nominal-rate bit overhead for mixed FD logs when bitrate is supplied
        return 64 + clamped_dlc * 8
    # Classic CAN nominal overhead (SOF + ID + ctrl + CRC + ACK + EOF + IFS)
    base = 67 if is_extended else 47
    return base + clamped_dlc * 8


def _lookup_dbc_message_name(
    dbc_engine: DbcEngine | None,
    channel_dbc_ids: dict[str, list[str]] | None,
    channel: str,
    arbitration_id: int,
    is_extended: bool,
) -> str | None:
    """Read-only lookup of DBC message name for (channel, arbitration_id, is_extended)."""
    found = lookup_dbc_message(dbc_engine, channel_dbc_ids, channel, arbitration_id, is_extended)
    return found[1].name if found is not None else None


@dataclass
class _IdAccumulator:
    channel: str
    arbitration_id: int
    is_extended: bool
    direction: str
    frame_count: int = 0
    min_dlc: int = 64
    max_dlc: int = 0
    first_dlc: int | None = None
    dlc_varied: bool = False
    first_bytes: list[int | None] = field(default_factory=lambda: [None] * 8)
    changed_bytes: list[bool] = field(default_factory=lambda: [False] * 8)
    has_ts: bool = False
    last_ts: float = 0.0
    interval_count: int = 0
    interval_mean_ms: float = 0.0
    interval_m2_ms2: float = 0.0
    min_interval_ms: float | None = None
    max_interval_ms: float | None = None
    interval_samples: list[float] = field(default_factory=list)
    anomaly_flags: set[str] = field(default_factory=set)

    def record(self, ts: float, data: bytes, is_fd: bool, is_remote: bool, is_error: bool) -> None:
        self.frame_count += 1
        dlc = len(data)
        if dlc < self.min_dlc:
            self.min_dlc = dlc
        if dlc > self.max_dlc:
            self.max_dlc = dlc
        if self.first_dlc is None:
            self.first_dlc = dlc
        elif dlc != self.first_dlc:
            self.dlc_varied = True
            self.anomaly_flags.add("dlc_change")

        # Track changing byte positions 0..7 across classic data frames
        if not is_error and not is_remote and not is_fd:
            limit = min(8, dlc)
            for idx in range(limit):
                val = data[idx]
                prev = self.first_bytes[idx]
                if prev is None:
                    self.first_bytes[idx] = val
                elif val != prev:
                    self.changed_bytes[idx] = True

        # Monotonic inter-frame interval tracking (Welford O(1) + bounded p95 samples)
        if math.isfinite(ts):
            if not self.has_ts:
                self.has_ts = True
                self.last_ts = ts
            else:
                dt_ms = (ts - self.last_ts) * 1000.0
                if math.isfinite(dt_ms) and dt_ms > 0.0:
                    self.last_ts = ts
                    self.interval_count += 1
                    delta = dt_ms - self.interval_mean_ms
                    self.interval_mean_ms += delta / self.interval_count
                    delta2 = dt_ms - self.interval_mean_ms
                    self.interval_m2_ms2 += delta * delta2
                    if self.min_interval_ms is None or dt_ms < self.min_interval_ms:
                        self.min_interval_ms = dt_ms
                    if self.max_interval_ms is None or dt_ms > self.max_interval_ms:
                        self.max_interval_ms = dt_ms
                    if len(self.interval_samples) < MAX_INTERVAL_SAMPLES_PER_ID:
                        self.interval_samples.append(dt_ms)
                    else:
                        # Deterministic stride replacement keeps sample bounded at O(1) memory
                        slot = (self.interval_count * 2654435761) % MAX_INTERVAL_SAMPLES_PER_ID
                        self.interval_samples[slot] = dt_ms

    @property
    def interval_variation_ms(self) -> float | None:
        if self.interval_count < 2:
            return None
        variance = max(0.0, self.interval_m2_ms2 / self.interval_count)
        return math.sqrt(variance)

    @property
    def p95_interval_ms(self) -> float | None:
        if not self.interval_samples:
            return None
        ordered = sorted(self.interval_samples)
        idx = min(len(ordered) - 1, max(0, math.ceil(0.95 * len(ordered)) - 1))
        return ordered[idx]


def analyze_traffic_log(
    path: Path,
    *,
    filename: str,
    channel: str | None = None,
    bitrate: int | None = None,
    bucket_count: int = DEFAULT_BUCKET_COUNT,
    max_frames: int = DEFAULT_MAX_FRAMES,
    max_anomalies: int = DEFAULT_MAX_ANOMALIES,
    channel_dbc_ids: dict[str, list[str]] | None = None,
    dbc_engine: DbcEngine | None = None,
    cycle_tolerance_pct: float = DEFAULT_CYCLE_TOLERANCE_PCT,
) -> dict[str, Any]:
    """Passively profile offline CAN log traffic and detect factual anomalies."""
    channel_filter = channel.strip() if isinstance(channel, str) and channel.strip() else None

    if bitrate is not None:
        if isinstance(bitrate, bool) or not isinstance(bitrate, int) or bitrate <= 0:
            raise ValueError("Bitrate must be a positive integer in bps (or omitted).")

    if bucket_count < MIN_BUCKET_COUNT or bucket_count > MAX_BUCKET_COUNT:
        raise ValueError(
            f"bucket_count must be between {MIN_BUCKET_COUNT} and {MAX_BUCKET_COUNT}."
        )

    bounded_frames = max(1, min(int(max_frames), HARD_MAX_FRAMES))
    bounded_anomalies = max(1, min(int(max_anomalies), HARD_MAX_ANOMALIES))

    if path.stat().st_size > MAX_TRAFFIC_LOG_FILE_BYTES:
        raise ValueError(
            f"Recording '{filename}' exceeds the 512 MiB traffic analysis limit."
        )

    cycles = CycleChecker(
        channel_dbc_ids=channel_dbc_ids,
        dbc_engine=dbc_engine,
        channel_filter=channel_filter,
        tolerance_pct=cycle_tolerance_pct,
    )

    truncation_reasons: list[str] = []
    truncated = False
    frame_limit_hit = False

    # Pass 1: Bounded scan for summary totals, time span, channels, and per-ID accumulators
    scanned_frames = 0
    total_frames = 0
    rx_frames = 0
    tx_frames = 0
    error_frames = 0
    remote_frames = 0
    fd_frames = 0
    total_bits = 0
    min_ts: float | None = None
    max_ts: float | None = None

    channel_counts: dict[str, int] = {}
    id_trackers: dict[tuple[str, int, bool, str], _IdAccumulator] = {}
    id_cap_hit = False

    report = ReadReport()
    rows = iter_recording(path, report)
    try:
        for frame in rows:
            if scanned_frames >= bounded_frames:
                truncated = frame_limit_hit = True
                truncation_reasons.append(f"Scan limited to {bounded_frames} CAN frames.")
                break
            scanned_frames += 1

            ch = str(frame["channel"])
            channel_counts[ch] = channel_counts.get(ch, 0) + 1
            if channel_filter is not None and ch != channel_filter:
                continue

            ts = float(frame["timestamp"])
            if not math.isfinite(ts):
                continue

            if min_ts is None or ts < min_ts:
                min_ts = ts
            if max_ts is None or ts > max_ts:
                max_ts = ts

            total_frames += 1
            cycles.feed(frame, report.recording_pause_count)
            direction = "Tx" if frame["direction"] == "Tx" else "Rx"
            if direction == "Tx":
                tx_frames += 1
            else:
                rx_frames += 1

            is_error = bool(frame["is_error"])
            is_remote = bool(frame["is_remote"])
            is_fd = bool(frame["is_fd"])
            is_extended = bool(frame["is_extended"])
            arb = int(frame["arbitration_id"])
            data: bytes = frame["data"]

            if is_error:
                error_frames += 1
            if is_remote:
                remote_frames += 1
            if is_fd:
                fd_frames += 1

            if bitrate is not None:
                total_bits += _estimate_frame_bits(is_extended, is_fd, len(data))

            if is_unidentified_error(frame):
                continue
            key = (ch, arb, is_extended, direction)
            tracker = id_trackers.get(key)
            if tracker is None:
                if len(id_trackers) >= MAX_UNIQUE_ID_KEYS:
                    if not id_cap_hit:
                        id_cap_hit = True
                        truncated = True
                        truncation_reasons.append(
                            f"Unique ID tracking capped at {MAX_UNIQUE_ID_KEYS} streams."
                        )
                else:
                    tracker = _IdAccumulator(
                        channel=ch,
                        arbitration_id=arb,
                        is_extended=is_extended,
                        direction=direction,
                    )
                    id_trackers[key] = tracker
            if tracker is not None:
                tracker.record(ts, data, is_fd, is_remote, is_error)
    finally:
        rows.close()

    if report.messages():
        truncated = True
        truncation_reasons.extend(report.messages())

    total_all_channels = sum(channel_counts.values())
    channels_seen = [
        {
            "channel": ch,
            "frame_count": cnt,
            "share_pct": round((cnt / total_all_channels) * 100.0, 2) if total_all_channels > 0 else 0.0,
        }
        for ch, cnt in sorted(channel_counts.items(), key=lambda item: (-item[1], item[0]))
    ]

    cycle_check = cycles.result(
        origin=min_ts,
        channels_seen=set(channel_counts),
        unread_reason=(
            "recording_not_fully_read" if frame_limit_hit
            else "recording_incomplete" if report.incomplete_reason is not None
            else "lines_skipped" if report.skipped_line_count
            else None
        ),
        lines_skipped=report.skipped_line_count > 0,
        relative_times=report.relative_times,
    )

    if total_frames == 0 or min_ts is None or max_ts is None:
        return {
            "summary": {
                "filename": filename,
                "channel_filter": channel_filter,
                "bitrate": bitrate,
                "duration_s": 0.0,
                "total_frames": 0,
                "rx_frames": 0,
                "tx_frames": 0,
                "error_frames": 0,
                "remote_frames": 0,
                "fd_frames": 0,
                "unique_ids": 0,
                "avg_fps": 0.0,
                "peak_1s_fps": 0.0,
                "estimated_bus_load_pct": None,
                "peak_bucket_bus_load_pct": None,
                "truncated": truncated,
                "frame_limit_reached": frame_limit_hit,
                "truncation_reason": " ".join(truncation_reasons) if truncation_reasons else None,
                "reading": report.as_dict(),
                "channels_seen": channels_seen,
            },
            "timeline": [],
            "id_stats": [],
            "anomalies": [],
            "cycle_check": cycle_check,
        }

    duration_s = max(0.0, max_ts - min_ts)
    avg_fps = (total_frames / duration_s) if duration_s > 0.0 else float(total_frames)
    estimated_bus_load_pct: float | None = None
    if bitrate is not None and duration_s > 0.0:
        estimated_bus_load_pct = round(min(100.0, (total_bits / (bitrate * duration_s)) * 100.0), 2)

    # Pass 2: Build exact timeline buckets, 1s peak FPS, and chronological factual anomalies
    actual_buckets = 1 if duration_s <= 0.0 else bucket_count
    bucket_width = duration_s / actual_buckets if duration_s > 0.0 else 0.0

    bucket_frames = [0] * actual_buckets
    bucket_errors = [0] * actual_buckets
    bucket_bits = [0] * actual_buckets
    bucket_ids: list[set[tuple[str, int, bool]]] = [set() for _ in range(actual_buckets)]

    # 1-second bins for peak_1s_fps (capped at 200k bins to bound memory on pathological logs)
    sec_bins: dict[int, int] = {}
    max_sec_bins = 200_000

    # Precompute interval gap thresholds for RX streams with >= 5 intervals
    rx_gap_thresholds: dict[tuple[str, int, bool, str], tuple[float, float]] = {}
    for key, tr in id_trackers.items():
        if tr.direction == "Rx" and tr.interval_count >= 5:
            thresh = max(3.0 * tr.interval_mean_ms, tr.interval_mean_ms + 100.0)
            rx_gap_thresholds[key] = (tr.interval_mean_ms, thresh)

    anomalies: list[dict[str, Any]] = []
    anomaly_cap_hit = False

    def add_anomaly(item: dict[str, Any]) -> None:
        nonlocal truncated, anomaly_cap_hit
        if len(anomalies) >= bounded_anomalies:
            if not anomaly_cap_hit:
                anomaly_cap_hit = True
                truncated = True
                truncation_reasons.append(f"Anomalies capped at {bounded_anomalies} events.")
            return
        anomalies.append(item)

    last_rx_ts: dict[tuple[str, int, bool, str], float] = {}
    last_dlc_seen: dict[tuple[str, int, bool, str], int] = {}

    rows2 = iter_recording(path, ReadReport())
    try:
        for idx, frame in enumerate(rows2):
            if idx >= scanned_frames:
                break
            ch = str(frame["channel"])
            if channel_filter is not None and ch != channel_filter:
                continue

            ts = float(frame["timestamp"])
            if not math.isfinite(ts):
                continue

            rel_s = max(0.0, ts - min_ts)
            if actual_buckets == 1 or bucket_width <= 0.0:
                b_idx = 0
            else:
                b_idx = min(actual_buckets - 1, int(rel_s / bucket_width))

            direction = "Tx" if frame["direction"] == "Tx" else "Rx"
            is_error = bool(frame["is_error"])
            is_fd = bool(frame["is_fd"])
            is_extended = bool(frame["is_extended"])
            arb = int(frame["arbitration_id"])
            dlc = len(frame["data"])

            bucket_frames[b_idx] += 1
            if is_error:
                bucket_errors[b_idx] += 1
            if bitrate is not None:
                bucket_bits[b_idx] += _estimate_frame_bits(is_extended, is_fd, dlc)
            unidentified = is_unidentified_error(frame)
            if not unidentified and len(bucket_ids[b_idx]) < MAX_UNIQUE_ID_KEYS:
                bucket_ids[b_idx].add((ch, arb, is_extended))

            sec_key = int(math.floor(rel_s))
            if sec_key in sec_bins or len(sec_bins) < max_sec_bins:
                sec_bins[sec_key] = sec_bins.get(sec_key, 0) + 1

            if unidentified:
                continue
            key = (ch, arb, is_extended, direction)
            id_hex = format_can_id_hex(arb, is_extended)

            # Factual RX interval_gap check
            if key in rx_gap_thresholds:
                prev_t = last_rx_ts.get(key)
                if prev_t is None:
                    last_rx_ts[key] = ts
                else:
                    dt_ms = (ts - prev_t) * 1000.0
                    if math.isfinite(dt_ms) and dt_ms > 0.0:
                        last_rx_ts[key] = ts
                        mean_ms, thresh_ms = rx_gap_thresholds[key]
                        if dt_ms >= thresh_ms:
                            tr = id_trackers.get(key)
                            if tr is not None:
                                tr.anomaly_flags.add("interval_gap")
                            add_anomaly({
                                "type": "interval_gap",
                                "timestamp": ts,
                                "relative_time": round(rel_s, 6),
                                "channel": ch,
                                "arbitration_id": arb,
                                "id_hex": id_hex,
                                "summary": f"Observed RX gap {dt_ms:.1f} ms on {id_hex} (mean {mean_ms:.1f} ms)",
                                "details": f"Gap {dt_ms:.2f} ms >= threshold {thresh_ms:.2f} ms (max(3×mean, mean+100 ms)).",
                            })

            # Factual dlc_change check
            if key in id_trackers:
                prev_dlc = last_dlc_seen.get(key)
                if prev_dlc is None:
                    last_dlc_seen[key] = dlc
                elif dlc != prev_dlc:
                    last_dlc_seen[key] = dlc
                    add_anomaly({
                        "type": "dlc_change",
                        "timestamp": ts,
                        "relative_time": round(rel_s, 6),
                        "channel": ch,
                        "arbitration_id": arb,
                        "id_hex": id_hex,
                        "summary": f"Observed DLC change on {id_hex}: {prev_dlc} -> {dlc} bytes",
                        "details": f"{ch} {direction} {id_hex} changed payload length from {prev_dlc} to {dlc} bytes.",
                    })
    finally:
        rows2.close()

    peak_1s_fps = float(max(sec_bins.values())) if sec_bins else float(total_frames)

    timeline: list[dict[str, Any]] = []
    peak_bucket_bus_load_pct: float | None = None
    for b_idx in range(actual_buckets):
        start_rel = round(b_idx * bucket_width, 6)
        end_rel = round((b_idx + 1) * bucket_width, 6) if bucket_width > 0.0 else 0.0
        f_cnt = bucket_frames[b_idx]
        e_cnt = bucket_errors[b_idx]
        b_fps = (f_cnt / bucket_width) if bucket_width > 0.0 else float(f_cnt)
        b_load: float | None = None
        if bitrate is not None and bucket_width > 0.0:
            b_load = round(min(100.0, (bucket_bits[b_idx] / (bitrate * bucket_width)) * 100.0), 2)
            if peak_bucket_bus_load_pct is None or b_load > peak_bucket_bus_load_pct:
                peak_bucket_bus_load_pct = b_load

        timeline.append({
            "start_rel_s": start_rel,
            "end_rel_s": end_rel,
            "frame_count": f_cnt,
            "fps": round(b_fps, 2),
            "error_count": e_cnt,
            "unique_ids": len(bucket_ids[b_idx]),
            "estimated_bus_load_pct": b_load,
        })

        # Factual burst_window anomaly
        if duration_s > 0.0 and avg_fps > 0.0 and f_cnt >= 20 and b_fps >= 2.5 * avg_fps:
            add_anomaly({
                "type": "burst_window",
                "timestamp": min_ts + start_rel,
                "relative_time": start_rel,
                "channel": channel_filter or "ALL",
                "arbitration_id": None,
                "id_hex": None,
                "summary": f"Traffic burst: {b_fps:.1f} fps ({f_cnt} frames) vs {avg_fps:.1f} avg fps",
                "details": f"Window +{start_rel:.3f}s..+{end_rel:.3f}s reached {b_fps / avg_fps:.2f}× average FPS.",
            })

        # Factual error_cluster anomaly
        if e_cnt > 0:
            add_anomaly({
                "type": "error_cluster",
                "timestamp": min_ts + start_rel,
                "relative_time": start_rel,
                "channel": channel_filter or "ALL",
                "arbitration_id": None,
                "id_hex": None,
                "summary": f"Error frames observed: {e_cnt} error frame(s) in window +{start_rel:.3f}s..+{end_rel:.3f}s",
                "details": f"Bucket contained {e_cnt} error frame(s) out of {f_cnt} total frames.",
            })

    # Keep anomalies strictly chronological
    anomalies.sort(key=lambda a: (a["timestamp"], a["type"]))

    # Build per-ID stats sorted by frame_count desc
    id_stats: list[dict[str, Any]] = []
    for tr in sorted(
        id_trackers.values(),
        key=lambda t: (-t.frame_count, t.channel, t.arbitration_id, t.direction),
    ):
        avg_hz = (tr.frame_count / duration_s) if duration_s > 0.0 else 0.0
        variation = tr.interval_variation_ms
        p95 = tr.p95_interval_ms
        id_stats.append({
            "channel": tr.channel,
            "arbitration_id": tr.arbitration_id,
            "id_hex": format_can_id_hex(tr.arbitration_id, tr.is_extended),
            "is_extended": tr.is_extended,
            "direction": tr.direction,
            "dbc_message_name": _lookup_dbc_message_name(
                dbc_engine, channel_dbc_ids, tr.channel, tr.arbitration_id, tr.is_extended
            ),
            "frame_count": tr.frame_count,
            "share_pct": round((tr.frame_count / total_frames) * 100.0, 2),
            "avg_hz": round(avg_hz, 2),
            "min_dlc": tr.min_dlc if tr.frame_count > 0 else 0,
            "max_dlc": tr.max_dlc if tr.frame_count > 0 else 0,
            "dlc_varied": tr.dlc_varied,
            "changing_byte_count": sum(1 for c in tr.changed_bytes if c),
            "min_interval_ms": round(tr.min_interval_ms, 3) if tr.min_interval_ms is not None else None,
            "mean_interval_ms": round(tr.interval_mean_ms, 3) if tr.interval_count >= 1 else None,
            "p95_interval_ms": round(p95, 3) if p95 is not None else None,
            "max_interval_ms": round(tr.max_interval_ms, 3) if tr.max_interval_ms is not None else None,
            "interval_variation_ms": round(variation, 3) if variation is not None else None,
            "anomaly_flags": sorted(tr.anomaly_flags),
        })

    return {
        "summary": {
            "filename": filename,
            "channel_filter": channel_filter,
            "bitrate": bitrate,
            "duration_s": round(duration_s, 6),
            "total_frames": total_frames,
            "rx_frames": rx_frames,
            "tx_frames": tx_frames,
            "error_frames": error_frames,
            "remote_frames": remote_frames,
            "fd_frames": fd_frames,
            "unique_ids": len(id_trackers),
            "avg_fps": round(avg_fps, 2),
            "peak_1s_fps": round(peak_1s_fps, 2),
            "estimated_bus_load_pct": estimated_bus_load_pct,
            "peak_bucket_bus_load_pct": peak_bucket_bus_load_pct,
            "truncated": truncated,
            "frame_limit_reached": frame_limit_hit,
            "truncation_reason": " ".join(truncation_reasons) if truncation_reasons else None,
            "reading": report.as_dict(),
            "channels_seen": channels_seen,
        },
        "timeline": timeline,
        "id_stats": id_stats,
        "anomalies": anomalies,
        "cycle_check": cycle_check,
    }
