"""Read-only, bounded recording review engine with sparse seeking and peak-preserving downsampling.

This module never transmits, never starts replay or measurement, and never mutates live
coordinator state. It reads validated recording files (.asc, .blf, .csv) directly with
fixed memory and response limits.
"""

from __future__ import annotations

from collections import OrderedDict
import csv
from dataclasses import dataclass
import io
import math
from pathlib import Path
from threading import Lock
from typing import Any, Iterator

import can

from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from ..models import CanFrameRecord, DecodedSignalValue, J1939FrameInfo
from .recorder import BusSessionLogger

MAX_REVIEW_SCAN_FRAMES = 5_000_000
DEFAULT_TRACE_WINDOW_FRAMES = 250
MAX_TRACE_WINDOW_FRAMES = 1_000
DEFAULT_SIGNAL_BUCKETS = 400
MAX_SIGNAL_BUCKETS = 1_000
MAX_SIGNALS_SELECTED = 12
MAX_SIGNAL_CATALOG = 500
INDEX_CHECKPOINT_STRIDE = 4_096
_MAX_CACHED_INDEXES = 4
_MAX_TRACE_SCAN_FOR_SEEK = 200_000

_FrameKey = tuple[str, int, bool]


@dataclass(frozen=True)
class _Checkpoint:
    byte_offset: int
    frame_index: int
    min_ts: float
    max_ts: float


@dataclass
class _RecordingIndex:
    path: Path
    size_bytes: int
    mtime_ns: int
    fmt: str
    frame_count: int
    start_time: float | None
    end_time: float | None
    duration_s: float
    channels: list[str]
    has_out_of_order: bool
    truncated: bool
    unique_frame_keys: set[_FrameKey]
    checkpoints: list[_Checkpoint]
    csv_col_map: dict[str, int] | None = None
    csv_data_offset: int = 0
    asc_base_ts: float = 0.0
    asc_is_relative: bool = False


_INDEX_CACHE: OrderedDict[tuple[str, int, int], _RecordingIndex] = OrderedDict()
_INDEX_CACHE_LOCK = Lock()


def _format_id_hex(arb_id: int, is_extended: bool) -> str:
    width = 8 if is_extended else 3
    return f"0x{arb_id:0{width}X}"


def _format_frame_type(
    is_extended: bool, is_fd: bool, is_remote: bool, is_error: bool
) -> str:
    if is_error:
        return "ERR"
    if is_remote:
        return "RTR"
    if is_fd:
        return "FD Ext" if is_extended else "FD Std"
    return "Ext" if is_extended else "Std"


def _ascii_preview(data: bytes) -> str:
    return "".join(chr(b) if 32 <= b <= 126 else "." for b in data)


def _j1939_model(info: j1939.J1939Info | None) -> J1939FrameInfo | None:
    if info is None:
        return None
    return J1939FrameInfo(
        priority=info.priority,
        edp=info.edp,
        dp=info.dp,
        pf=info.pf,
        ps=info.ps,
        pdu_format=info.pdu_format,
        pgn=info.pgn,
        pgn_hex=f"0x{info.pgn:05X}",
        pgn_label=info.pgn_label,
        sa=info.sa,
        sa_hex=f"0x{info.sa:02X}",
        da=info.da,
        da_hex=f"0x{info.da:02X}",
        is_tp_control=info.is_tp_control,
        is_tp_data=info.is_tp_data,
        is_tp_reassembled=False,
        tp_protocol=None,
        tp_total_bytes=None,
        tp_packets=None,
    )


def _validate_frame_values(ts: float, arb_id: int, data: bytes) -> None:
    if not math.isfinite(ts) or abs(ts) > 1e12:
        raise ValueError(f"Invalid CAN frame timestamp: {ts!r}")
    if not (0 <= arb_id <= 0x1FFFFFFF):
        raise ValueError(f"Invalid CAN arbitration ID: {arb_id!r}")
    if len(data) > 64:
        raise ValueError(f"CAN payload exceeds 64 bytes (got {len(data)})")


def _parse_bool_cell(raw: str) -> bool:
    return raw.strip() in ("1", "True", "true")


def _parse_csv_header(header_line: str) -> dict[str, int]:
    cleaned = header_line.lstrip("\ufeff").strip()
    if not cleaned:
        raise ValueError("CSV file has an empty header row.")
    reader = csv.reader([cleaned])
    names = [col.strip() for col in next(reader, [])]
    col_map = {name: idx for idx, name in enumerate(names)}
    if not {"timestamp", "arbitration_id_hex"}.issubset(col_map):
        raise ValueError("CSV file is missing required 'timestamp' or 'arbitration_id_hex' column.")
    return col_map


def _parse_csv_line_fast(
    line: str, col_map: dict[str, int]
) -> tuple[float, str, str, int, bytes, bool, bool, bool, bool]:
    """Parse one CSV row into (ts, ch, direction, arb, data, ext, fd, remote, error)."""
    if '"' in line:
        parts = next(csv.reader([line]))
    else:
        parts = line.rstrip("\r\n").split(",")

    def cell(name: str, default: str = "") -> str:
        idx = col_map.get(name)
        if idx is None or idx >= len(parts):
            return default
        return parts[idx].strip()

    ts_raw = cell("timestamp")
    if not ts_raw:
        raise ValueError("CSV row is missing a timestamp value.")
    ts = float(ts_raw)
    ch = cell("channel") or "CAN1"
    direction = cell("direction") or "Rx"
    if direction not in ("Rx", "Tx"):
        direction = "Rx"
    arb_raw = cell("arbitration_id_hex") or "0"
    arb = int(arb_raw, 16 if arb_raw.lower().startswith("0x") else 10)
    data_raw = cell("data_hex").replace(" ", "")
    data = bytes.fromhex(data_raw) if data_raw else b""
    ext = _parse_bool_cell(cell("is_extended", "0"))
    fd = _parse_bool_cell(cell("is_fd", "0"))
    remote = _parse_bool_cell(cell("is_remote", "0"))
    error = _parse_bool_cell(cell("is_error", "0"))
    _validate_frame_values(ts, arb, data)
    return ts, ch, direction, arb, data, ext, fd, remote, error


def _iter_csv_from_offset(
    path: Path,
    col_map: dict[str, int],
    byte_offset: int,
    start_frame_index: int,
) -> Iterator[tuple[int, float, str, str, int, bytes, bool, bool, bool, bool]]:
    idx = start_frame_index
    with path.open("rb") as fh:
        fh.seek(byte_offset)
        while raw := fh.readline():
            text = raw.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            parsed = _parse_csv_line_fast(text, col_map)
            yield (idx, *parsed)
            idx += 1


def _build_csv_index(path: Path, size_bytes: int, mtime_ns: int) -> _RecordingIndex:
    channels_set: set[str] = set()
    unique_keys: set[_FrameKey] = set()
    checkpoints: list[_Checkpoint] = []
    frame_count = 0
    start_time: float | None = None
    end_time: float | None = None
    prev_ts: float | None = None
    has_out_of_order = False
    truncated = False

    with path.open("rb") as fh:
        first_raw = fh.readline()
        if not first_raw:
            return _RecordingIndex(
                path=path,
                size_bytes=size_bytes,
                mtime_ns=mtime_ns,
                fmt="csv",
                frame_count=0,
                start_time=None,
                end_time=None,
                duration_s=0.0,
                channels=[],
                has_out_of_order=False,
                truncated=False,
                unique_frame_keys=set(),
                checkpoints=[],
            )
        header_text = first_raw.decode("utf-8-sig", errors="replace")
        col_map = _parse_csv_header(header_text)
        data_offset = fh.tell()

        ts_idx = col_map["timestamp"]
        ch_idx = col_map.get("channel")
        arb_idx = col_map["arbitration_id_hex"]
        ext_idx = col_map.get("is_extended")

        chunk_offset = data_offset
        chunk_start_idx = 0
        chunk_min_ts: float | None = None
        chunk_max_ts: float | None = None
        chunk_count = 0

        while True:
            line_offset = fh.tell()
            raw = fh.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            if frame_count >= MAX_REVIEW_SCAN_FRAMES:
                truncated = True
                break
            try:
                if '"' in line:
                    parts = next(csv.reader([line]))
                else:
                    parts = line.split(",")
                ts = float(parts[ts_idx].strip())
                if not math.isfinite(ts) or abs(ts) > 1e12:
                    raise ValueError(f"Invalid timestamp: {ts!r}")
                arb_raw = parts[arb_idx].strip()
                arb = int(arb_raw, 16 if arb_raw.lower().startswith("0x") else 10)
                if not (0 <= arb <= 0x1FFFFFFF):
                    raise ValueError(f"Invalid arbitration ID: {arb_raw!r}")
                ch = parts[ch_idx].strip() if ch_idx is not None and ch_idx < len(parts) and parts[ch_idx].strip() else "CAN1"
                ext = _parse_bool_cell(parts[ext_idx]) if ext_idx is not None and ext_idx < len(parts) else False
            except Exception as exc:
                raise ValueError(f"Recording '{path.name}' is corrupt at row {frame_count + 2}: {exc}") from exc

            if chunk_count == 0:
                chunk_offset = line_offset
                chunk_start_idx = frame_count
                chunk_min_ts = ts
                chunk_max_ts = ts
            else:
                if chunk_min_ts is None or ts < chunk_min_ts:
                    chunk_min_ts = ts
                if chunk_max_ts is None or ts > chunk_max_ts:
                    chunk_max_ts = ts

            if start_time is None or ts < start_time:
                start_time = ts
            if end_time is None or ts > end_time:
                end_time = ts
            if prev_ts is not None and ts < prev_ts:
                has_out_of_order = True
            prev_ts = ts

            channels_set.add(ch)
            unique_keys.add((ch, arb, ext))
            frame_count += 1
            chunk_count += 1

            if chunk_count >= INDEX_CHECKPOINT_STRIDE:
                checkpoints.append(
                    _Checkpoint(
                        byte_offset=chunk_offset,
                        frame_index=chunk_start_idx,
                        min_ts=chunk_min_ts if chunk_min_ts is not None else ts,
                        max_ts=chunk_max_ts if chunk_max_ts is not None else ts,
                    )
                )
                chunk_count = 0

        if chunk_count > 0 and chunk_min_ts is not None and chunk_max_ts is not None:
            checkpoints.append(
                _Checkpoint(
                    byte_offset=chunk_offset,
                    frame_index=chunk_start_idx,
                    min_ts=chunk_min_ts,
                    max_ts=chunk_max_ts,
                )
            )

    duration_s = max(0.0, (end_time - start_time)) if (start_time is not None and end_time is not None) else 0.0
    return _RecordingIndex(
        path=path,
        size_bytes=size_bytes,
        mtime_ns=mtime_ns,
        fmt="csv",
        frame_count=frame_count,
        start_time=start_time,
        end_time=end_time,
        duration_s=duration_s,
        channels=sorted(channels_set),
        has_out_of_order=has_out_of_order,
        truncated=truncated,
        unique_frame_keys=unique_keys,
        checkpoints=checkpoints,
        csv_col_map=col_map,
        csv_data_offset=data_offset,
    )


def _build_generic_index(path: Path, fmt: str, size_bytes: int, mtime_ns: int) -> _RecordingIndex:
    if size_bytes == 0:
        return _RecordingIndex(
            path=path,
            size_bytes=0,
            mtime_ns=mtime_ns,
            fmt=fmt,
            frame_count=0,
            start_time=None,
            end_time=None,
            duration_s=0.0,
            channels=[],
            has_out_of_order=False,
            truncated=False,
            unique_frame_keys=set(),
            checkpoints=[],
        )

    channels_set: set[str] = set()
    unique_keys: set[_FrameKey] = set()
    frame_count = 0
    start_time: float | None = None
    end_time: float | None = None
    prev_ts: float | None = None
    has_out_of_order = False
    truncated = False

    try:
        for frame in BusSessionLogger.iter_log_frames(path):
            if frame_count >= MAX_REVIEW_SCAN_FRAMES:
                truncated = True
                break
            ts = float(frame["timestamp"])
            if not math.isfinite(ts):
                raise ValueError(f"Non-finite timestamp: {ts!r}")
            ch = str(frame["channel"])
            arb = int(frame["arbitration_id"])
            ext = bool(frame["is_extended"])
            if start_time is None or ts < start_time:
                start_time = ts
            if end_time is None or ts > end_time:
                end_time = ts
            if prev_ts is not None and ts < prev_ts:
                has_out_of_order = True
            prev_ts = ts
            channels_set.add(ch)
            unique_keys.add((ch, arb, ext))
            frame_count += 1
    except ValueError as exc:
        raise ValueError(f"Recording '{path.name}' is corrupt or malformed: {exc}") from exc
    except Exception as exc:
        raise ValueError(f"Could not read recording '{path.name}': {exc}") from exc

    duration_s = max(0.0, (end_time - start_time)) if (start_time is not None and end_time is not None) else 0.0
    return _RecordingIndex(
        path=path,
        size_bytes=size_bytes,
        mtime_ns=mtime_ns,
        fmt=fmt,
        frame_count=frame_count,
        start_time=start_time,
        end_time=end_time,
        duration_s=duration_s,
        channels=sorted(channels_set),
        has_out_of_order=has_out_of_order,
        truncated=truncated,
        unique_frame_keys=unique_keys,
        checkpoints=[],
    )


def _get_or_build_index(path: Path) -> _RecordingIndex:
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns)
    with _INDEX_CACHE_LOCK:
        cached = _INDEX_CACHE.get(key)
        if cached is not None:
            _INDEX_CACHE.move_to_end(key)
            return cached

    fmt = path.suffix.lstrip(".").lower()
    if fmt == "csv":
        index = _build_csv_index(path, stat.st_size, stat.st_mtime_ns)
    elif fmt in ("asc", "blf"):
        index = _build_generic_index(path, fmt, stat.st_size, stat.st_mtime_ns)
    else:
        raise ValueError(f"Unsupported log format: .{fmt}")

    with _INDEX_CACHE_LOCK:
        _INDEX_CACHE[key] = index
        _INDEX_CACHE.move_to_end(key)
        while len(_INDEX_CACHE) > _MAX_CACHED_INDEXES:
            _INDEX_CACHE.popitem(last=False)
    return index


def _build_signal_catalog(
    index: _RecordingIndex,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> tuple[list[dict[str, Any]], bool]:
    catalog: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    truncated = False

    # Sort frame keys for deterministic catalog order.
    for ch, arb, is_ext in sorted(index.unique_frame_keys):
        dbc_ids = channel_dbc_ids.get(ch)
        if not dbc_ids:
            continue
        pgn = j1939.extract_pgn_from_dbc_frame_id(arb) if is_ext else None
        for dbc_id in dbc_ids:
            loaded = dbc_engine.get_loaded(dbc_id)
            if loaded is None:
                continue
            msg = loaded.frame_index.get(arb)
            if msg is not None and bool(getattr(msg, "is_extended_frame", False)) != is_ext:
                msg = None
            if msg is None and is_ext and pgn is not None:
                msg = loaded.pgn_index.get(pgn)
            if msg is None:
                continue
            for sig in msg.signals:
                sig_key = f"{ch}.{msg.name}.{sig.name}"
                if sig_key in seen_keys:
                    continue
                if len(catalog) >= MAX_SIGNAL_CATALOG:
                    truncated = True
                    return catalog, truncated
                seen_keys.add(sig_key)
                spn = getattr(sig, "spn", None)
                catalog.append(
                    {
                        "key": sig_key,
                        "channel": ch,
                        "message_name": msg.name,
                        "signal_name": sig.name,
                        "unit": sig.unit or "",
                        "arbitration_id": arb,
                        "id_hex": _format_id_hex(arb, is_ext),
                        "is_extended": is_ext,
                        "spn": spn if isinstance(spn, int) and not isinstance(spn, bool) else None,
                    }
                )
            break

    return catalog, truncated


def open_recording_review(
    path: Path,
    *,
    filename: str,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> dict[str, Any]:
    """Open and index a validated recording for read-only timeline review."""
    index = _get_or_build_index(path)
    signals, signals_truncated = _build_signal_catalog(index, channel_dbc_ids, dbc_engine)
    return {
        "filename": filename,
        "format": index.fmt,
        "size_bytes": index.size_bytes,
        "frame_count": index.frame_count,
        "start_time": index.start_time,
        "end_time": index.end_time,
        "duration_s": index.duration_s,
        "channels": index.channels,
        "has_out_of_order": index.has_out_of_order,
        "has_dbc_match": len(signals) > 0,
        "signals": signals,
        "signals_truncated": signals_truncated,
        "truncated": index.truncated,
        "empty": index.frame_count == 0,
        "limits": {
            "max_trace_window": MAX_TRACE_WINDOW_FRAMES,
            "max_signal_buckets": MAX_SIGNAL_BUCKETS,
            "max_signals_selected": MAX_SIGNALS_SELECTED,
            "max_signal_catalog": MAX_SIGNAL_CATALOG,
            "max_scan_frames": MAX_REVIEW_SCAN_FRAMES,
        },
    }


def _find_csv_seek_checkpoint(
    checkpoints: list[_Checkpoint], target_ts: float, has_out_of_order: bool
) -> _Checkpoint:
    if has_out_of_order:
        return checkpoints[0]
    # Binary search for the last checkpoint whose min_ts <= target_ts.
    lo, hi = 0, len(checkpoints) - 1
    best = 0
    while lo <= hi:
        mid = (lo + hi) // 2
        if checkpoints[mid].min_ts <= target_ts:
            best = mid
            lo = mid + 1
        else:
            hi = mid - 1
    # Step back one checkpoint so `before` frames are guaranteed to be available.
    return checkpoints[max(0, best - 1)]


def _to_frame_record(
    seq: int,
    ts: float,
    start_time: float,
    prev_ts: float | None,
    ch: str,
    direction: str,
    arb: int,
    data: bytes,
    is_ext: bool,
    is_fd: bool,
    is_remote: bool,
    is_error: bool,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> CanFrameRecord:
    pgn: int | None = None
    j1939_info: j1939.J1939Info | None = None
    if is_ext and not is_error:
        j1939_info = j1939.parse_j1939_id(arb)
        pgn = j1939_info.pgn

    msg_name: str | None = None
    sender: str | None = None
    decoded_signals: dict[str, DecodedSignalValue] = {}
    dbc_ids = channel_dbc_ids.get(ch)
    if dbc_ids and not is_error and not is_remote:
        msg_name, sender, decoded_signals = dbc_engine.decode_frame(
            dbc_ids, arb, data, is_ext, pgn
        )

    rel_time = ts - start_time
    dt = (ts - prev_ts) if prev_ts is not None else 0.0
    if not math.isfinite(dt):
        dt = 0.0

    return CanFrameRecord(
        seq=seq,
        timestamp=ts,
        rel_time=round(rel_time, 6),
        dt=round(dt, 6),
        channel=ch,
        direction="Tx" if direction == "Tx" else "Rx",
        arbitration_id=arb,
        id_hex=_format_id_hex(arb, is_ext),
        frame_type=_format_frame_type(is_ext, is_fd, is_remote, is_error),  # type: ignore[arg-type]
        is_extended=is_ext,
        is_fd=is_fd,
        is_remote=is_remote,
        is_error=is_error,
        dlc=len(data),
        data_hex=data.hex(" ").upper(),
        data_ascii=_ascii_preview(data),
        message_name=msg_name,
        sender=sender,
        signals=decoded_signals,
        j1939=_j1939_model(j1939_info),
    )


def get_review_frame_window(
    path: Path,
    *,
    filename: str,
    time_s: float = 0.0,
    limit: int = DEFAULT_TRACE_WINDOW_FRAMES,
    before: int | None = None,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> dict[str, Any]:
    """Return a bounded window of decoded CAN frames centered around relative time ``time_s``."""
    if not math.isfinite(time_s):
        raise ValueError("time_s must be a finite number.")
    bounded_limit = max(1, min(int(limit), MAX_TRACE_WINDOW_FRAMES))
    before_count = bounded_limit // 2 if before is None else max(0, min(int(before), bounded_limit - 1))

    index = _get_or_build_index(path)
    if index.frame_count == 0 or index.start_time is None or index.end_time is None:
        return {
            "filename": filename,
            "time_s": 0.0,
            "total_frames": 0,
            "window_start_index": 0,
            "window_end_index": 0,
            "window_start_time_s": 0.0,
            "window_end_time_s": 0.0,
            "frames": [],
            "limit": bounded_limit,
            "truncated": False,
        }

    clamped_time = max(0.0, min(time_s, index.duration_s))
    target_ts = index.start_time + clamped_time

    # Collect raw rows around target_ts without decoding DBC until the final window is selected.
    RawRow = tuple[int, float, str, str, int, bytes, bool, bool, bool, bool]
    before_buf: list[RawRow] = []
    window_rows: list[RawRow] = []
    found_target = False

    if index.fmt == "csv" and index.csv_col_map is not None and index.checkpoints:
        cp = _find_csv_seek_checkpoint(index.checkpoints, target_ts, index.has_out_of_order)
        rows_iter = _iter_csv_from_offset(path, index.csv_col_map, cp.byte_offset, cp.frame_index)
    else:
        def _generic_rows() -> Iterator[RawRow]:
            for idx, frame in enumerate(BusSessionLogger.iter_log_frames(path)):
                if idx >= MAX_REVIEW_SCAN_FRAMES:
                    break
                yield (
                    idx,
                    float(frame["timestamp"]),
                    str(frame["channel"]),
                    str(frame["direction"]),
                    int(frame["arbitration_id"]),
                    bytes(frame["data"]),
                    bool(frame["is_extended"]),
                    bool(frame["is_fd"]),
                    bool(frame["is_remote"]),
                    bool(frame["is_error"]),
                )
        rows_iter = _generic_rows()

    for row in rows_iter:
        ts = row[1]
        if not found_target:
            if ts < target_ts:
                if before_count > 0:
                    before_buf.append(row)
                    if len(before_buf) > before_count:
                        before_buf.pop(0)
                continue
            found_target = True
            window_rows.extend(before_buf)
            before_buf.clear()
        window_rows.append(row)
        if len(window_rows) >= bounded_limit:
            break

    if not found_target:
        # Target is past the last frame (e.g. exact end with rounding); return tail window.
        window_rows = before_buf[-bounded_limit:]

    prev_ts: float | None = None
    records: list[dict[str, Any]] = []
    for row in window_rows[:bounded_limit]:
        idx, ts, ch, direction, arb, data, is_ext, is_fd, is_remote, is_error = row
        rec = _to_frame_record(
            seq=idx + 1,
            ts=ts,
            start_time=index.start_time,
            prev_ts=prev_ts,
            ch=ch,
            direction=direction,
            arb=arb,
            data=data,
            is_ext=is_ext,
            is_fd=is_fd,
            is_remote=is_remote,
            is_error=is_error,
            channel_dbc_ids=channel_dbc_ids,
            dbc_engine=dbc_engine,
        )
        prev_ts = ts
        records.append(rec.model_dump())

    win_start_idx = window_rows[0][0] if window_rows else 0
    win_end_idx = window_rows[-1][0] if window_rows else 0
    win_start_s = max(0.0, window_rows[0][1] - index.start_time) if window_rows else 0.0
    win_end_s = max(0.0, window_rows[-1][1] - index.start_time) if window_rows else 0.0

    return {
        "filename": filename,
        "time_s": round(clamped_time, 6),
        "total_frames": index.frame_count,
        "window_start_index": win_start_idx,
        "window_end_index": win_end_idx,
        "window_start_time_s": round(win_start_s, 6),
        "window_end_time_s": round(win_end_s, 6),
        "frames": records,
        "limit": bounded_limit,
        "truncated": index.truncated or index.frame_count > len(records),
    }


@dataclass
class _PeakBucket:
    min_seq: int
    min_t: float
    min_v: float
    max_seq: int
    max_t: float
    max_v: float


class _PeakBucketAccumulator:
    """Streaming O(buckets) peak-preserving min/max downsampler."""

    def __init__(self, start_s: float, end_s: float, bucket_count: int) -> None:
        self.start_s = start_s
        self.end_s = end_s
        self.span = max(end_s - start_s, 1e-12)
        self.bucket_count = max(1, bucket_count)
        self.raw_count = 0
        self.min_value: float | None = None
        self.max_value: float | None = None
        self.first: tuple[float, float] | None = None
        self.last: tuple[float, float] | None = None
        self._buckets: dict[int, _PeakBucket] = {}

    def push(self, t: float, v: float) -> None:
        if not (math.isfinite(t) and math.isfinite(v)):
            return
        seq = self.raw_count
        self.raw_count += 1
        if self.first is None or t < self.first[0]:
            self.first = (t, v)
        if self.last is None or t >= self.last[0]:
            self.last = (t, v)
        if self.min_value is None or v < self.min_value:
            self.min_value = v
        if self.max_value is None or v > self.max_value:
            self.max_value = v

        norm = (t - self.start_s) / self.span
        bi = int(norm * self.bucket_count)
        if bi < 0:
            bi = 0
        elif bi >= self.bucket_count:
            bi = self.bucket_count - 1

        bucket = self._buckets.get(bi)
        if bucket is None:
            self._buckets[bi] = _PeakBucket(seq, t, v, seq, t, v)
        else:
            if v < bucket.min_v:
                bucket.min_seq = seq
                bucket.min_t = t
                bucket.min_v = v
            if v > bucket.max_v:
                bucket.max_seq = seq
                bucket.max_t = t
                bucket.max_v = v

    def finish(self) -> tuple[list[dict[str, float]], bool]:
        if self.raw_count == 0:
            return [], False
        pts: list[tuple[float, float]] = []
        for bi in sorted(self._buckets):
            b = self._buckets[bi]
            if b.min_seq == b.max_seq:
                pts.append((b.min_t, b.min_v))
            elif b.min_t < b.max_t or (b.min_t == b.max_t and b.min_seq < b.max_seq):
                pts.append((b.min_t, b.min_v))
                pts.append((b.max_t, b.max_v))
            else:
                pts.append((b.max_t, b.max_v))
                pts.append((b.min_t, b.min_v))
        pts.sort(key=lambda item: item[0])
        downsampled = self.raw_count > len(pts)
        return [{"t": round(t, 6), "v": v} for t, v in pts], downsampled


def downsample_peak_preserving(
    points: list[tuple[float, float]],
    *,
    buckets: int = DEFAULT_SIGNAL_BUCKETS,
    start_s: float | None = None,
    end_s: float | None = None,
) -> tuple[list[dict[str, float]], bool]:
    """Pure peak-preserving min/max downsampler for numeric ``(t, v)`` series."""
    valid = [(t, v) for t, v in points if math.isfinite(t) and math.isfinite(v)]
    if not valid:
        return [], False
    if len(valid) <= buckets:
        valid_sorted = sorted(valid, key=lambda p: p[0])
        return [{"t": round(t, 6), "v": v} for t, v in valid_sorted], False
    lo = min(p[0] for p in valid) if start_s is None else start_s
    hi = max(p[0] for p in valid) if end_s is None else end_s
    acc = _PeakBucketAccumulator(lo, hi, buckets)
    for t, v in valid:
        acc.push(t, v)
    return acc.finish()


def get_review_signal_series(
    path: Path,
    *,
    filename: str,
    signal_keys: list[str],
    start_s: float | None = None,
    end_s: float | None = None,
    buckets: int = DEFAULT_SIGNAL_BUCKETS,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> dict[str, Any]:
    """Extract peak-preserving downsampled time series for selected DBC signals."""
    if not signal_keys:
        return {
            "filename": filename,
            "start_s": 0.0,
            "end_s": 0.0,
            "buckets": max(1, min(int(buckets), MAX_SIGNAL_BUCKETS)),
            "series": [],
            "truncated": False,
            "scan_truncated": False,
            "missing_signals": [],
        }

    bounded_buckets = max(10, min(int(buckets), MAX_SIGNAL_BUCKETS))
    unique_requested = list(dict.fromkeys(k.strip() for k in signal_keys if k and k.strip()))
    signals_truncated = len(unique_requested) > MAX_SIGNALS_SELECTED
    selected_keys = unique_requested[:MAX_SIGNALS_SELECTED]

    index = _get_or_build_index(path)
    if index.frame_count == 0 or index.start_time is None or index.end_time is None:
        return {
            "filename": filename,
            "start_s": 0.0,
            "end_s": 0.0,
            "buckets": bounded_buckets,
            "series": [],
            "truncated": signals_truncated,
            "scan_truncated": index.truncated,
            "missing_signals": selected_keys,
        }

    win_start_s = 0.0 if start_s is None else max(0.0, min(float(start_s), index.duration_s))
    win_end_s = index.duration_s if end_s is None else max(win_start_s, min(float(end_s), index.duration_s))
    if not (math.isfinite(win_start_s) and math.isfinite(win_end_s)):
        raise ValueError("start_s and end_s must be finite numbers.")
    abs_start = index.start_time + win_start_s
    abs_end = index.start_time + win_end_s

    # Map requested signal keys to metadata and frame keys so non-matching frames are skipped fast.
    catalog, _ = _build_signal_catalog(index, channel_dbc_ids, dbc_engine)
    catalog_by_key = {item["key"]: item for item in catalog}
    missing_signals: list[str] = []
    frame_key_targets: dict[_FrameKey, list[tuple[str, str]]] = {}
    accumulators: dict[str, _PeakBucketAccumulator] = {}
    meta_by_key: dict[str, dict[str, Any]] = {}

    for key in selected_keys:
        info = catalog_by_key.get(key)
        if info is None:
            missing_signals.append(key)
            continue
        meta_by_key[key] = info
        accumulators[key] = _PeakBucketAccumulator(win_start_s, win_end_s, bounded_buckets)
        fkey = (info["channel"], info["arbitration_id"], info["is_extended"])
        frame_key_targets.setdefault(fkey, []).append((key, info["signal_name"]))

    if not frame_key_targets:
        return {
            "filename": filename,
            "start_s": round(win_start_s, 6),
            "end_s": round(win_end_s, 6),
            "buckets": bounded_buckets,
            "series": [],
            "truncated": signals_truncated,
            "scan_truncated": index.truncated,
            "missing_signals": missing_signals,
        }

    # Iterate only checkpoints that can overlap [abs_start, abs_end].
    if index.fmt == "csv" and index.csv_col_map is not None and index.checkpoints:
        if not index.has_out_of_order:
            start_cp = _find_csv_seek_checkpoint(index.checkpoints, abs_start, False)
            row_iter = _iter_csv_from_offset(path, index.csv_col_map, start_cp.byte_offset, start_cp.frame_index)
            stop_on_past_end = True
        else:
            row_iter = _iter_csv_from_offset(path, index.csv_col_map, index.csv_data_offset, 0)
            stop_on_past_end = False
    else:
        stop_on_past_end = not index.has_out_of_order
        def _generic_iter():
            for idx, frame in enumerate(BusSessionLogger.iter_log_frames(path)):
                if idx >= MAX_REVIEW_SCAN_FRAMES:
                    break
                yield (
                    idx,
                    float(frame["timestamp"]),
                    str(frame["channel"]),
                    str(frame["direction"]),
                    int(frame["arbitration_id"]),
                    bytes(frame["data"]),
                    bool(frame["is_extended"]),
                    bool(frame["is_fd"]),
                    bool(frame["is_remote"]),
                    bool(frame["is_error"]),
                )
        row_iter = _generic_iter()

    for _idx, ts, ch, _direction, arb, data, is_ext, _is_fd, is_remote, is_error in row_iter:
        if ts < abs_start:
            continue
        if ts > abs_end:
            if stop_on_past_end:
                break
            continue
        if is_error or is_remote:
            continue
        targets = frame_key_targets.get((ch, arb, is_ext))
        if not targets:
            continue
        dbc_ids = channel_dbc_ids.get(ch)
        if not dbc_ids:
            continue
        pgn = j1939.extract_pgn_from_dbc_frame_id(arb) if is_ext else None
        _msg_name, _sender, decoded = dbc_engine.decode_frame(dbc_ids, arb, data, is_ext, pgn)
        if not decoded:
            continue
        rel_t = ts - index.start_time
        for full_key, sig_name in targets:
            entry = decoded.get(sig_name)
            if entry is None:
                continue
            val = entry.value
            if type(val) in (int, float) and math.isfinite(val):
                accumulators[full_key].push(rel_t, float(val))

    series_out: list[dict[str, Any]] = []
    any_downsampled = False
    for key in selected_keys:
        if key not in accumulators:
            continue
        acc = accumulators[key]
        info = meta_by_key[key]
        pts, downsampled = acc.finish()
        any_downsampled |= downsampled
        series_out.append(
            {
                "key": key,
                "channel": info["channel"],
                "message_name": info["message_name"],
                "signal_name": info["signal_name"],
                "unit": info["unit"],
                "raw_point_count": acc.raw_count,
                "returned_point_count": len(pts),
                "downsampled": downsampled,
                "min_value": acc.min_value,
                "max_value": acc.max_value,
                "points": pts,
            }
        )

    return {
        "filename": filename,
        "start_s": round(win_start_s, 6),
        "end_s": round(win_end_s, 6),
        "buckets": bounded_buckets,
        "series": series_out,
        "truncated": signals_truncated or any_downsampled or index.truncated,
        "scan_truncated": index.truncated,
        "missing_signals": missing_signals,
    }
