"""Read-only, bounded recording review engine with sparse seeking, per-source J1939 keys,
exact cursor lookup, peak-preserving downsampling, and request cancellation.

This module never transmits, never starts replay or measurement, and never mutates live
coordinator state. It reads validated recording files directly with
fixed memory and response limits.
"""

from __future__ import annotations

from collections import OrderedDict
import csv
from dataclasses import dataclass, field
import io
import math
from pathlib import Path
import struct
from threading import Event, Lock
from typing import Any, Iterator
import zlib

import can
import can.io.blf as can_blf

from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from ..models import CanFrameRecord, DecodedSignalValue, J1939FrameInfo
from .recorder import BusSessionLogger
from .recording_reader import ReadReport
from .text_formats import is_text_recording, iter_text_rows

MAX_REVIEW_SCAN_FRAMES = 5_000_000
DEFAULT_TRACE_WINDOW_FRAMES = 250
MAX_TRACE_WINDOW_FRAMES = 1_000
DEFAULT_SIGNAL_BUCKETS = 400
MAX_SIGNAL_BUCKETS = 1_000
MAX_SIGNALS_SELECTED = 12
MAX_SIGNAL_CATALOG = 500
INDEX_CHECKPOINT_STRIDE = 4_096
MAX_CURSOR_BACKSCAN_FRAMES = 50_000
_MAX_CACHED_INDEXES = 4
_CANCEL_CHECK_INTERVAL = 256

_FrameKey = tuple[str, int, bool]
_RawRow = tuple[int, float, str, str, int, bytes, bool, bool, bool, bool]


@dataclass(frozen=True)
class _Checkpoint:
    byte_offset: int
    frame_index: int
    min_ts: float
    max_ts: float
    # For BLF containers, tracks whether the previous container had a split-object tail.
    blf_prev_offset: int = 0
    blf_tail_offset: int = 0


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
    asc_header: str = ""
    asc_base: str = "hex"
    asc_relative: bool = True
    blf_file_header: bytes = b""
    blf_start_timestamp: float = 0.0
    reading: dict[str, Any] | None = None
    build_lock: Lock = field(default_factory=Lock, repr=False, compare=False)


_INDEX_CACHE: OrderedDict[tuple[str, int, int], _RecordingIndex] = OrderedDict()
_INDEX_CACHE_LOCK = Lock()

_ACTIVE_REQUESTS_LOCK = Lock()
_ACTIVE_REQUESTS: dict[tuple[str, str, str], Event] = {}


def _begin_request(kind: str, resolved_path: str, client_id: str | None = None) -> Event:
    """Cancel any earlier in-flight request of the same kind for this client and recording."""
    key = (kind, resolved_path, client_id or "default")
    ev = Event()
    with _ACTIVE_REQUESTS_LOCK:
        prev = _ACTIVE_REQUESTS.get(key)
        if prev is not None:
            prev.set()
        _ACTIVE_REQUESTS[key] = ev
    return ev


def _finish_request(kind: str, resolved_path: str, ev: Event, client_id: str | None = None) -> None:
    key = (kind, resolved_path, client_id or "default")
    with _ACTIVE_REQUESTS_LOCK:
        if _ACTIVE_REQUESTS.get(key) is ev:
            _ACTIVE_REQUESTS.pop(key, None)


def _rel_time_rounded(ts: float, start_time: float) -> float:
    return round(ts - start_time, 6)


def _format_id_hex(arb_id: int, is_extended: bool) -> str:
    width = 8 if is_extended else 3
    return f"0x{arb_id:0{width}X}"


def _format_source_label(arb_id: int, is_extended: bool) -> str:
    id_hex = _format_id_hex(arb_id, is_extended)
    if is_extended:
        sa = arb_id & 0xFF
        return f"SA 0x{sa:02X} ({id_hex})"
    return id_hex


def make_signal_key(channel: str, arb_id: int, is_extended: bool, message_name: str, signal_name: str) -> str:
    """Build a CAN-identity-safe signal key that keeps distinct J1939 source addresses separate."""
    return f"{channel}.{_format_id_hex(arb_id, is_extended)}.{message_name}.{signal_name}"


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
    cancel_event: Event | None = None,
) -> Iterator[_RawRow]:
    idx = start_frame_index
    with path.open("rb") as fh:
        fh.seek(byte_offset)
        while raw := fh.readline():
            if cancel_event is not None and (idx & 0xFF) == 0 and cancel_event.is_set():
                return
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
                path=path, size_bytes=size_bytes, mtime_ns=mtime_ns, fmt="csv",
                frame_count=0, start_time=None, end_time=None, duration_s=0.0,
                channels=[], has_out_of_order=False, truncated=False,
                unique_frame_keys=set(), checkpoints=[],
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
                ch = (
                    parts[ch_idx].strip()
                    if ch_idx is not None and ch_idx < len(parts) and parts[ch_idx].strip()
                    else "CAN1"
                )
                ext = (
                    _parse_bool_cell(parts[ext_idx])
                    if ext_idx is not None and ext_idx < len(parts)
                    else False
                )
            except Exception as exc:
                raise ValueError(
                    f"Recording '{path.name}' is corrupt at row {frame_count + 2}: {exc}"
                ) from exc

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

    duration_s = (
        max(0.0, (end_time - start_time))
        if (start_time is not None and end_time is not None)
        else 0.0
    )
    return _RecordingIndex(
        path=path, size_bytes=size_bytes, mtime_ns=mtime_ns, fmt="csv",
        frame_count=frame_count, start_time=start_time, end_time=end_time,
        duration_s=duration_s, channels=sorted(channels_set),
        has_out_of_order=has_out_of_order, truncated=truncated,
        unique_frame_keys=unique_keys, checkpoints=checkpoints,
        csv_col_map=col_map, csv_data_offset=data_offset,
    )


def _is_asc_header_line(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return True
    first = stripped.split(None, 1)[0].lower()
    if first in ("date", "base", "internal", "begin", "end", "version", "//", "no"):
        return True
    try:
        float(first)
        return False
    except ValueError:
        return True


def _parse_asc_line_fast(
    line: str, base_radix: int,
) -> tuple[float, str, str, int, bytes, bool, bool, bool, bool] | None:
    """Fast ASC CAN frame parser for standard/extended classic & simple CAN lines.

    Falls back to None for comments, events, or complex FD lines so callers can use ASCReader.
    """
    parts = line.split()
    if len(parts) < 6:
        return None
    try:
        ts = float(parts[0])
    except ValueError:
        return None
    if not parts[1].isdigit():
        return None
    if parts[2].upper() in ("ERRORFRAME", "CANFD"):
        return None
    try:
        ch_num = int(parts[1])
    except ValueError:
        return None
    ch = f"CAN{ch_num}" if ch_num >= 1 else "CAN1"
    id_token = parts[2]
    is_ext = id_token.endswith(("x", "X"))
    id_clean = id_token[:-1] if is_ext else id_token
    try:
        arb = int(id_clean, base_radix)
    except ValueError:
        return None
    dir_token = parts[3]
    direction = "Tx" if dir_token.lower() == "tx" else "Rx"
    frame_kind = parts[4].lower()
    if frame_kind == "r":
        return ts, ch, direction, arb, b"", is_ext, False, True, False
    if frame_kind != "d":
        return None
    try:
        dlc = int(parts[5], base_radix) if base_radix == 10 else int(parts[5])
    except ValueError:
        return None
    if dlc < 0 or dlc > 8 or len(parts) < 6 + dlc:
        return None
    try:
        data = bytes(int(tok, base_radix) for tok in parts[6 : 6 + dlc])
    except ValueError:
        return None
    if not math.isfinite(ts) or abs(ts) > 1e12 or not (0 <= arb <= 0x1FFFFFFF):
        return None
    return ts, ch, direction, arb, data, is_ext, False, False, False


def _iter_asc_from_offset(
    path: Path,
    byte_offset: int,
    start_frame_index: int,
    asc_base: str,
    asc_relative: bool,
    cancel_event: Event | None = None,
) -> Iterator[_RawRow]:
    base_radix = 10 if asc_base == "dec" else 16
    idx = start_frame_index
    with path.open("rb") as fh:
        fh.seek(byte_offset)
        while raw := fh.readline():
            if cancel_event is not None and (idx & 0xFF) == 0 and cancel_event.is_set():
                return
            line = raw.decode("utf-8", errors="replace").strip()
            if not line or _is_asc_header_line(line):
                continue
            fast = _parse_asc_line_fast(line, base_radix)
            if fast is not None:
                yield (idx, *fast)
                idx += 1
                continue
            # Complex line (e.g. CAN FD): decode just this line via python-can's ASCReader.
            try:
                rdr = can.ASCReader(io.StringIO(line + "\n"), base=asc_base, relative_timestamp=asc_relative)
                try:
                    for m in rdr:
                        ch = f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1"
                        yield (
                            idx,
                            float(m.timestamp),
                            ch,
                            "Rx" if m.is_rx else "Tx",
                            int(m.arbitration_id),
                            bytes(m.data),
                            bool(m.is_extended_id),
                            bool(m.is_fd),
                            bool(m.is_remote_frame),
                            bool(m.is_error_frame),
                        )
                        idx += 1
                finally:
                    rdr.stop()
            except Exception as exc:
                raise ValueError(f"Recording '{path.name}' is corrupt or malformed: {exc}") from exc


def _build_asc_index(path: Path, size_bytes: int, mtime_ns: int) -> _RecordingIndex:
    if size_bytes == 0:
        return _RecordingIndex(
            path=path, size_bytes=0, mtime_ns=mtime_ns, fmt="asc",
            frame_count=0, start_time=None, end_time=None, duration_s=0.0,
            channels=[], has_out_of_order=False, truncated=False,
            unique_frame_keys=set(), checkpoints=[],
        )

    header_lines: list[str] = []
    asc_base = "hex"
    asc_relative = True
    channels_set: set[str] = set()
    unique_keys: set[_FrameKey] = set()
    checkpoints: list[_Checkpoint] = []
    frame_count = 0
    start_time: float | None = None
    end_time: float | None = None
    prev_ts: float | None = None
    has_out_of_order = False
    truncated = False

    chunk_offset = 0
    chunk_start_idx = 0
    chunk_min_ts: float | None = None
    chunk_max_ts: float | None = None
    chunk_count = 0
    in_header = True
    base_radix = 16

    with path.open("rb") as fh:
        while True:
            line_offset = fh.tell()
            raw = fh.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            if in_header and _is_asc_header_line(line):
                header_lines.append(line)
                low = line.lower()
                if low.startswith("base "):
                    if "dec" in low:
                        asc_base = "dec"
                        base_radix = 10
                    if "absolute" in low:
                        asc_relative = False
                continue
            in_header = False
            if _is_asc_header_line(line):
                continue
            if frame_count >= MAX_REVIEW_SCAN_FRAMES:
                truncated = True
                break

            fast = _parse_asc_line_fast(line, base_radix)
            if fast is not None:
                ts, ch, _dir, arb, _data, ext, _fd, _rem, is_error = fast
            else:
                try:
                    rdr = can.ASCReader(io.StringIO(line + "\n"), base=asc_base, relative_timestamp=asc_relative)
                    try:
                        parsed_any = False
                        for m in rdr:
                            parsed_any = True
                            ts = float(m.timestamp)
                            ch = f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1"
                            arb = int(m.arbitration_id)
                            ext = bool(m.is_extended_id)
                            is_error = bool(m.is_error_frame)
                            break
                        if not parsed_any:
                            continue
                    finally:
                        rdr.stop()
                except Exception as exc:
                    raise ValueError(f"Recording '{path.name}' is corrupt or malformed: {exc}") from exc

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
            if not is_error:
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

    duration_s = (
        max(0.0, (end_time - start_time))
        if (start_time is not None and end_time is not None)
        else 0.0
    )
    return _RecordingIndex(
        path=path, size_bytes=size_bytes, mtime_ns=mtime_ns, fmt="asc",
        frame_count=frame_count, start_time=start_time, end_time=end_time,
        duration_s=duration_s, channels=sorted(channels_set),
        has_out_of_order=has_out_of_order, truncated=truncated,
        unique_frame_keys=unique_keys, checkpoints=checkpoints,
        asc_header="\n".join(header_lines), asc_base=asc_base, asc_relative=asc_relative,
    )


def _read_blf_container_raw(fh: io.BufferedReader, offset: int) -> bytes | None:
    """Read and decompress one LOG_CONTAINER starting at ``offset``."""
    fh.seek(offset)
    hdr = fh.read(can_blf.OBJ_HEADER_BASE_STRUCT.size)
    if len(hdr) < can_blf.OBJ_HEADER_BASE_STRUCT.size:
        return None
    sig, _hdr_sz, _hdr_ver, obj_size, obj_type = can_blf.OBJ_HEADER_BASE_STRUCT.unpack(hdr)
    if sig != b"LOBJ" or obj_size < can_blf.OBJ_HEADER_BASE_STRUCT.size:
        raise ValueError("Invalid BLF object header")
    body = fh.read(obj_size - can_blf.OBJ_HEADER_BASE_STRUCT.size)
    if obj_type != can_blf.LOG_CONTAINER:
        return None
    method, _uncomp_sz = can_blf.LOG_CONTAINER_STRUCT.unpack_from(body)
    payload = body[can_blf.LOG_CONTAINER_STRUCT.size :]
    if method == 0:
        return payload
    if method == 2:
        return zlib.decompressobj().decompress(payload)
    raise ValueError(f"Unsupported BLF compression method: {method}")


def _build_blf_index(path: Path, size_bytes: int, mtime_ns: int) -> _RecordingIndex:
    if size_bytes == 0:
        return _RecordingIndex(
            path=path, size_bytes=0, mtime_ns=mtime_ns, fmt="blf",
            frame_count=0, start_time=None, end_time=None, duration_s=0.0,
            channels=[], has_out_of_order=False, truncated=False,
            unique_frame_keys=set(), checkpoints=[],
        )

    try:
        reader = can.BLFReader(str(path))
    except Exception as exc:
        raise ValueError(f"Recording '{path.name}' is corrupt or malformed: {exc}") from exc

    try:
        start_timestamp = float(reader.start_timestamp or 0.0)
        channels_set: set[str] = set()
        unique_keys: set[_FrameKey] = set()
        checkpoints: list[_Checkpoint] = []
        frame_count = 0
        start_time: float | None = None
        end_time: float | None = None
        prev_ts: float | None = None
        has_out_of_order = False
        truncated = False

        fh = reader.file
        fh.seek(0)
        file_header = fh.read(can_blf.FILE_HEADER_STRUCT.size)
        if len(file_header) < can_blf.FILE_HEADER_STRUCT.size:
            raise ValueError("Truncated BLF file header")
        sig = file_header[:4]
        if sig != b"LOGG":
            raise ValueError("Invalid BLF file signature")

        # Fast-forward past file header extension if header_size > FILE_HEADER_STRUCT.size.
        _sig, header_size = struct.unpack_from("<4sL", file_header, 0)
        if header_size > len(file_header):
            fh.seek(header_size)

        tail = b""
        prev_offset = 0
        prev_tail_len = 0

        while True:
            container_offset = fh.tell()
            hdr = fh.read(can_blf.OBJ_HEADER_BASE_STRUCT.size)
            if not hdr or len(hdr) < can_blf.OBJ_HEADER_BASE_STRUCT.size:
                break
            c_sig, _c_hdr_sz, _c_hdr_ver, obj_size, obj_type = can_blf.OBJ_HEADER_BASE_STRUCT.unpack(hdr)
            if c_sig != b"LOBJ":
                raise ValueError("Corrupt BLF container signature")
            body_len = obj_size - can_blf.OBJ_HEADER_BASE_STRUCT.size
            if body_len < 0:
                raise ValueError("Invalid BLF object size")
            body = fh.read(body_len)
            if len(body) < body_len:
                break
            # BLF objects are aligned to 4-byte boundaries.
            padding = obj_size % 4
            if padding:
                fh.read(padding)
            if obj_type != can_blf.LOG_CONTAINER:
                continue

            method, _uncomp_sz = can_blf.LOG_CONTAINER_STRUCT.unpack_from(body)
            payload = body[can_blf.LOG_CONTAINER_STRUCT.size :]
            if method == 0:
                raw_data = payload
            elif method == 2:
                raw_data = zlib.decompressobj().decompress(payload)
            else:
                raise ValueError(f"Unsupported BLF compression method: {method}")

            buf = tail + raw_data if tail else raw_data
            c_start_idx = frame_count
            c_min_ts: float | None = None
            c_max_ts: float | None = None

            reader._tail = b""
            for m in reader._parse_container(buf):
                if frame_count >= MAX_REVIEW_SCAN_FRAMES:
                    truncated = True
                    break
                ts = float(m.timestamp)
                ch = f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1"
                arb = int(m.arbitration_id)
                ext = bool(m.is_extended_id)
                if c_min_ts is None or ts < c_min_ts:
                    c_min_ts = ts
                if c_max_ts is None or ts > c_max_ts:
                    c_max_ts = ts
                if start_time is None or ts < start_time:
                    start_time = ts
                if end_time is None or ts > end_time:
                    end_time = ts
                if prev_ts is not None and ts < prev_ts:
                    has_out_of_order = True
                prev_ts = ts
                channels_set.add(ch)
                if not m.is_error_frame:
                    unique_keys.add((ch, arb, ext))
                frame_count += 1

            if c_min_ts is not None and c_max_ts is not None:
                checkpoints.append(
                    _Checkpoint(
                        byte_offset=container_offset,
                        frame_index=c_start_idx,
                        min_ts=c_min_ts,
                        max_ts=c_max_ts,
                        blf_prev_offset=prev_offset if tail else 0,
                        blf_tail_offset=len(tail),
                    )
                )

            next_pos = reader._pos
            new_tail = buf[next_pos:] if next_pos < len(buf) else b""
            prev_offset = container_offset
            prev_tail_len = len(new_tail)
            tail = new_tail
            _ = prev_tail_len
            if truncated:
                break
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"Recording '{path.name}' is corrupt or malformed: {exc}") from exc
    finally:
        reader.stop()

    duration_s = (
        max(0.0, (end_time - start_time))
        if (start_time is not None and end_time is not None)
        else 0.0
    )
    return _RecordingIndex(
        path=path, size_bytes=size_bytes, mtime_ns=mtime_ns, fmt="blf",
        frame_count=frame_count, start_time=start_time, end_time=end_time,
        duration_s=duration_s, channels=sorted(channels_set),
        has_out_of_order=has_out_of_order, truncated=truncated,
        unique_frame_keys=unique_keys, checkpoints=checkpoints,
        blf_file_header=file_header, blf_start_timestamp=start_timestamp,
    )


def _iter_blf_from_checkpoint(
    index: _RecordingIndex,
    cp_idx: int,
    cancel_event: Event | None = None,
) -> Iterator[_RawRow]:
    if not index.checkpoints:
        return
    start_cp = index.checkpoints[cp_idx]
    reader = can.BLFReader(str(index.path))
    try:
        fh = reader.file
        tail = b""
        # If the starting container began with a split object from the previous container,
        # load the previous container's trailing bytes first.
        if start_cp.blf_prev_offset and start_cp.blf_tail_offset:
            prev_raw = _read_blf_container_raw(fh, start_cp.blf_prev_offset)
            if prev_raw and start_cp.blf_tail_offset <= len(prev_raw):
                tail = prev_raw[-start_cp.blf_tail_offset :]

        idx = start_cp.frame_index
        for ci in range(cp_idx, len(index.checkpoints)):
            if cancel_event is not None and cancel_event.is_set():
                return
            cp = index.checkpoints[ci]
            raw_data = _read_blf_container_raw(fh, cp.byte_offset)
            if raw_data is None:
                continue
            buf = tail + raw_data if tail else raw_data
            reader._tail = b""
            for m in reader._parse_container(buf):
                if cancel_event is not None and (idx & 0xFF) == 0 and cancel_event.is_set():
                    return
                ch = f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1"
                yield (
                    idx,
                    float(m.timestamp),
                    ch,
                    "Rx" if m.is_rx else "Tx",
                    int(m.arbitration_id),
                    bytes(m.data),
                    bool(m.is_extended_id),
                    bool(m.is_fd),
                    bool(m.is_remote_frame),
                    bool(m.is_error_frame),
                )
                idx += 1
            next_pos = reader._pos
            tail = buf[next_pos:] if next_pos < len(buf) else b""
    finally:
        reader.stop()


def _build_text_index(path: Path, size_bytes: int, mtime_ns: int) -> _RecordingIndex:
    """Index a .trc or .log file. Its reader gives the byte offset of each frame."""
    report = ReadReport()
    channels: set[str] = set()
    unique_keys: set[_FrameKey] = set()
    checkpoints: list[_Checkpoint] = []
    count = 0
    offset = 0
    truncated = has_out_of_order = False
    low = high = previous = 0.0
    for position, row in iter_text_rows(path, report):
        if count >= MAX_REVIEW_SCAN_FRAMES:
            truncated = True
            break
        ts = row[0]
        in_chunk = count % INDEX_CHECKPOINT_STRIDE
        if in_chunk == 0:
            if count:
                checkpoints.append(_Checkpoint(offset, count - INDEX_CHECKPOINT_STRIDE, low, high))
            offset, low, high = position, ts, ts
        elif ts < low:
            low = ts
        elif ts > high:
            high = ts
        if count and ts < previous:
            has_out_of_order = True
        previous = ts
        channels.add(row[1])
        if not row[8]:
            unique_keys.add((row[1], row[3], row[5]))
        count += 1
    if count:
        checkpoints.append(_Checkpoint(offset, len(checkpoints) * INDEX_CHECKPOINT_STRIDE, low, high))
    start = min((cp.min_ts for cp in checkpoints), default=None)
    end = max((cp.max_ts for cp in checkpoints), default=None)
    return _RecordingIndex(
        path=path, size_bytes=size_bytes, mtime_ns=mtime_ns, fmt=path.suffix.lstrip(".").lower(),
        frame_count=count, start_time=start, end_time=end,
        duration_s=end - start if start is not None and end is not None else 0.0,
        channels=sorted(channels), has_out_of_order=has_out_of_order, truncated=truncated,
        unique_frame_keys=unique_keys, checkpoints=checkpoints, reading=report.as_dict(),
    )


def _iter_text_from_checkpoint(
    path: Path, cp: _Checkpoint, cancel_event: Event | None,
) -> Iterator[_RawRow]:
    for idx, (_, row) in enumerate(iter_text_rows(path, offset=cp.byte_offset), cp.frame_index):
        if cancel_event is not None and (idx & 0xFF) == 0 and cancel_event.is_set():
            return
        yield (idx, *row[:9])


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
    elif fmt == "asc":
        index = _build_asc_index(path, stat.st_size, stat.st_mtime_ns)
    elif fmt == "blf":
        index = _build_blf_index(path, stat.st_size, stat.st_mtime_ns)
    elif is_text_recording(path):
        index = _build_text_index(path, stat.st_size, stat.st_mtime_ns)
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

    # Keep every distinct (channel, arbitration_id, is_extended) source separately selectable.
    for ch, arb, is_ext in sorted(index.unique_frame_keys):
        dbc_ids = channel_dbc_ids.get(ch)
        if not dbc_ids:
            continue
        pgn = j1939.extract_pgn_from_dbc_frame_id(arb) if is_ext else None
        id_hex = _format_id_hex(arb, is_ext)
        source_label = _format_source_label(arb, is_ext)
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
                sig_key = make_signal_key(ch, arb, is_ext, msg.name, sig.name)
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
                        "id_hex": id_hex,
                        "source_label": source_label,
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
    result = {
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
            "max_cursor_backscan": MAX_CURSOR_BACKSCAN_FRAMES,
        },
    }
    if index.reading is not None:
        result["reading"] = index.reading
    return result


def _find_seek_checkpoint_index(
    checkpoints: list[_Checkpoint], target_ts: float, has_out_of_order: bool
) -> int:
    """Return a checkpoint index guaranteed to precede the first row with ``ts > target_ts``.

    Works for both monotonic and out-of-order logs: any checkpoint whose ``max_ts <= target_ts``
    cannot contain the first row exceeding ``target_ts``, so we start one checkpoint before the
    first checkpoint with ``max_ts > target_ts - 1e-6``.
    """
    if not checkpoints:
        return 0
    if not has_out_of_order:
        lo, hi = 0, len(checkpoints) - 1
        best = 0
        while lo <= hi:
            mid = (lo + hi) // 2
            if checkpoints[mid].min_ts <= target_ts:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        return max(0, best - 1)

    # Out-of-order: linear scan over small checkpoint list (<= ~1,200 entries for 5M frames).
    threshold = target_ts - 1e-6
    first_possible = len(checkpoints) - 1
    for i, cp in enumerate(checkpoints):
        if cp.max_ts >= threshold:
            first_possible = i
            break
    return max(0, first_possible - 1)


def _iter_rows_from_checkpoint(
    index: _RecordingIndex,
    cp_idx: int,
    cancel_event: Event | None = None,
) -> Iterator[_RawRow]:
    if index.fmt == "csv" and index.csv_col_map is not None and index.checkpoints:
        cp = index.checkpoints[cp_idx]
        yield from _iter_csv_from_offset(
            index.path, index.csv_col_map, cp.byte_offset, cp.frame_index, cancel_event
        )
    elif index.fmt == "asc" and index.checkpoints:
        cp = index.checkpoints[cp_idx]
        yield from _iter_asc_from_offset(
            index.path, cp.byte_offset, cp.frame_index, index.asc_base, index.asc_relative, cancel_event
        )
    elif index.fmt == "blf" and index.checkpoints:
        yield from _iter_blf_from_checkpoint(index, cp_idx, cancel_event)
    elif is_text_recording(index.path):
        if index.checkpoints:
            yield from _iter_text_from_checkpoint(index.path, index.checkpoints[cp_idx], cancel_event)
    else:
        for idx, frame in enumerate(BusSessionLogger.iter_log_frames(index.path)):
            if cancel_event is not None and (idx & 0xFF) == 0 and cancel_event.is_set():
                return
            if idx >= MAX_REVIEW_SCAN_FRAMES:
                return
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


def _iter_single_checkpoint(
    index: _RecordingIndex,
    cp_idx: int,
    cancel_event: Event | None = None,
) -> list[_RawRow]:
    """Read raw rows belonging to exactly one checkpoint chunk."""
    end_frame = (
        index.checkpoints[cp_idx + 1].frame_index
        if cp_idx + 1 < len(index.checkpoints)
        else index.frame_count
    )
    rows: list[_RawRow] = []
    for row in _iter_rows_from_checkpoint(index, cp_idx, cancel_event):
        if row[0] >= end_frame:
            break
        rows.append(row)
    return rows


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
    j1939_info: J1939FrameInfo | None = None
    if is_ext and not is_error:
        j1939_info = j1939.decode_j1939_id(arb)
        pgn = j1939_info.pgn

    msg_name: str | None = None
    sender: str | None = None
    decoded_signals: dict[str, DecodedSignalValue] = {}
    dbc_ids = channel_dbc_ids.get(ch)
    if dbc_ids and not is_error and not is_remote:
        msg_name, sender, decoded_signals = dbc_engine.decode_frame(
            dbc_ids, arb, data, is_ext, pgn
        )

    rel_time = _rel_time_rounded(ts, start_time)
    dt = (ts - prev_ts) if prev_ts is not None else 0.0
    if not math.isfinite(dt):
        dt = 0.0

    return CanFrameRecord(
        seq=seq,
        timestamp=ts,
        rel_time=rel_time,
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
        j1939=j1939_info,
    )


def _find_checkpoint_containing_index(checkpoints: list[_Checkpoint], frame_index: int) -> int:
    """Return index of the last checkpoint whose ``frame_index <= target``."""
    if not checkpoints:
        return -1
    lo, hi = 0, len(checkpoints) - 1
    best = 0
    while lo <= hi:
        mid = (lo + hi) // 2
        if checkpoints[mid].frame_index <= frame_index:
            best = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def _resolve_cursor_values(
    index: _RecordingIndex,
    signal_keys: list[str],
    target_rel_t: float,
    start_time: float,
    already_seen_rows: list[_RawRow],
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
    cancel_event: Event | None,
) -> dict[str, dict[str, Any]]:
    """Find the exact last decoded sample with ``round(ts - start_time, 6) <= target_rel_t``.

    For monotonic logs, scans backwards from the checkpoint containing the earliest seen row
    (never from a stale ``best - 1`` checkpoint). For out-of-order logs, scans overlapping
    checkpoints and selects the latest matching sample by ``(rel_time, seq)``.
    """
    if not signal_keys:
        return {}
    selected = list(dict.fromkeys(k.strip() for k in signal_keys if k and k.strip()))[:MAX_SIGNALS_SELECTED]
    catalog, _ = _build_signal_catalog(index, channel_dbc_ids, dbc_engine)
    by_key = {item["key"]: item for item in catalog}

    result: dict[str, dict[str, Any]] = {}
    targets_by_fkey: dict[_FrameKey, list[tuple[str, str]]] = {}
    remaining: set[str] = set()

    for key in selected:
        info = by_key.get(key)
        if info is None:
            result[key] = {
                "value": None, "unit": "", "timestamp": None, "rel_time": None,
                "seq": None, "status": "unknown_signal",
            }
            continue
        fkey = (info["channel"], info["arbitration_id"], info["is_extended"])
        targets_by_fkey.setdefault(fkey, []).append((key, info["signal_name"]))
        remaining.add(key)

    def _decode_row(row: _RawRow) -> tuple[float, int, float, dict[str, DecodedSignalValue]] | None:
        idx, ts, ch, _dir, arb, data, is_ext, _is_fd, is_remote, is_error = row
        if is_error or is_remote:
            return None
        row_rel = _rel_time_rounded(ts, start_time)
        if row_rel > target_rel_t:
            return None
        targets = targets_by_fkey.get((ch, arb, is_ext))
        if not targets:
            return None
        dbc_ids = channel_dbc_ids.get(ch)
        if not dbc_ids:
            return None
        pgn = j1939.extract_pgn_from_dbc_frame_id(arb) if is_ext else None
        _msg_name, _sender, decoded = dbc_engine.decode_frame(dbc_ids, arb, data, is_ext, pgn)
        if not decoded:
            return None
        return row_rel, idx + 1, ts, decoded

    if index.has_out_of_order:
        # Out-of-order: scan candidate checkpoints (min_ts <= target_abs) ordered by highest
        # max_ts first so we find the latest possible sample immediately and can PROVE optimality.
        # Never return status="ok" unless no remaining unchecked checkpoint can beat our best sample.
        target_abs = start_time + target_rel_t
        best_for_key: dict[str, tuple[float, int, dict[str, Any]]] = {}
        scanned = 0
        hit_limit = False

        if index.checkpoints:
            candidates: list[tuple[float, int, _Checkpoint]] = [
                (cp.max_ts, ci, cp)
                for ci, cp in enumerate(index.checkpoints)
                if cp.min_ts <= target_abs + 1e-6
            ]
            # Sort descending by (min(cp.max_ts, target_abs), cp_index) — checkpoints closer to
            # target_abs first, breaking ties by later file index.
            candidates.sort(key=lambda item: (min(item[0], target_abs), item[1]), reverse=True)

            # Precompute suffix maximum of effective cp.max_ts so we know in O(1) whether ANY
            # remaining candidate checkpoint could contain a sample newer than best_for_key[k].
            for pos, (cp_max_ts, ci, _cp) in enumerate(candidates):
                if cancel_event is not None and cancel_event.is_set():
                    hit_limit = True
                    break
                # Stop early ONLY when every requested signal has a proven optimal sample:
                # its rel_time is strictly greater than EVERY remaining candidate's effective max_ts.
                max_remaining_rel = _rel_time_rounded(
                    max(min(c[0], target_abs) for c in candidates[pos:]), start_time
                )
                if (
                    len(best_for_key) == len(remaining)
                    and all(best_for_key[k][0] > max_remaining_rel for k in remaining)
                ):
                    break
                if scanned >= MAX_CURSOR_BACKSCAN_FRAMES:
                    hit_limit = True
                    break
                chunk = _iter_single_checkpoint(index, ci, cancel_event)
                for row in reversed(chunk):
                    if scanned >= MAX_CURSOR_BACKSCAN_FRAMES:
                        hit_limit = True
                        break
                    scanned += 1
                    parsed = _decode_row(row)
                    if parsed is None:
                        continue
                    row_rel, seq, ts, decoded = parsed
                    targets = targets_by_fkey[(row[2], row[4], row[6])]
                    for full_key, sig_name in targets:
                        entry = decoded.get(sig_name)
                        if (
                            entry is None
                            or entry.value is None
                            or (isinstance(entry.value, float) and not math.isfinite(entry.value))
                        ):
                            continue
                        prev = best_for_key.get(full_key)
                        if prev is None or (row_rel, seq) > (prev[0], prev[1]):
                            best_for_key[full_key] = (
                                row_rel,
                                seq,
                                {
                                    "value": entry.value,
                                    "unit": entry.unit or "",
                                    "timestamp": ts,
                                    "rel_time": row_rel,
                                    "seq": seq,
                                    "status": "ok",
                                },
                            )
                if pos + 1 < len(candidates):
                    next_max_rel = _rel_time_rounded(
                        max(min(c[0], target_abs) for c in candidates[pos + 1 :]), start_time
                    )
                else:
                    next_max_rel = -math.inf
                if (
                    len(best_for_key) == len(remaining)
                    and all(best_for_key[k][0] > next_max_rel for k in remaining)
                ):
                    break

            if hit_limit:
                unproven_max_rel = _rel_time_rounded(
                    max(min(c[0], target_abs) for c in candidates[pos:]) if pos < len(candidates) else -math.inf,
                    start_time,
                )
            else:
                unproven_max_rel = -math.inf
        else:
            for row in already_seen_rows:
                scanned += 1
                parsed = _decode_row(row)
                if parsed is None:
                    continue
                row_rel, seq, ts, decoded = parsed
                targets = targets_by_fkey[(row[2], row[4], row[6])]
                for full_key, sig_name in targets:
                    entry = decoded.get(sig_name)
                    if (
                        entry is None
                        or entry.value is None
                        or (isinstance(entry.value, float) and not math.isfinite(entry.value))
                    ):
                        continue
                    prev = best_for_key.get(full_key)
                    if prev is None or (row_rel, seq) > (prev[0], prev[1]):
                        best_for_key[full_key] = (
                            row_rel,
                            seq,
                            {
                                "value": entry.value,
                                "unit": entry.unit or "",
                                "timestamp": ts,
                                "rel_time": row_rel,
                                "seq": seq,
                                "status": "ok",
                            },
                        )
            unproven_max_rel = -math.inf

        for key in remaining:
            found = best_for_key.get(key)
            if found is not None and (not hit_limit or found[0] > unproven_max_rel):
                result[key] = found[2]
            else:
                result[key] = {
                    "value": None,
                    "unit": by_key[key]["unit"],
                    "timestamp": None,
                    "rel_time": None,
                    "seq": None,
                    "status": "not_in_scan_limit" if hit_limit else "not_found",
                }
        return result

    # Monotonic (ordered) path: reverse scan from window, then backwards from the checkpoint
    # that ACTUALLY contains earliest_seen_idx down to checkpoint 0.
    def inspect_row(row: _RawRow) -> None:
        if not remaining:
            return
        parsed = _decode_row(row)
        if parsed is None:
            return
        row_rel, seq, ts, decoded = parsed
        targets = targets_by_fkey[(row[2], row[4], row[6])]
        for full_key, sig_name in targets:
            if full_key not in remaining:
                continue
            entry = decoded.get(sig_name)
            if entry is None:
                continue
            val = entry.value
            if val is None or (isinstance(val, float) and not math.isfinite(val)):
                continue
            result[full_key] = {
                "value": val,
                "unit": entry.unit or "",
                "timestamp": ts,
                "rel_time": row_rel,
                "seq": seq,
                "status": "ok",
            }
            remaining.discard(full_key)

    scanned = 0
    for row in reversed(already_seen_rows):
        if not remaining:
            break
        scanned += 1
        inspect_row(row)

    if remaining and index.checkpoints:
        earliest_seen_idx = already_seen_rows[0][0] if already_seen_rows else index.frame_count
        start_ci = _find_checkpoint_containing_index(index.checkpoints, max(0, earliest_seen_idx - 1))
        for ci in range(start_ci, -1, -1):
            if not remaining or scanned >= MAX_CURSOR_BACKSCAN_FRAMES:
                break
            if cancel_event is not None and cancel_event.is_set():
                break
            chunk = _iter_single_checkpoint(index, ci, cancel_event)
            for row in reversed(chunk):
                if row[0] >= earliest_seen_idx:
                    continue
                if not remaining or scanned >= MAX_CURSOR_BACKSCAN_FRAMES:
                    break
                scanned += 1
                inspect_row(row)

    hit_limit = scanned >= MAX_CURSOR_BACKSCAN_FRAMES
    for key in remaining:
        info = by_key[key]
        result[key] = {
            "value": None,
            "unit": info["unit"],
            "timestamp": None,
            "rel_time": None,
            "seq": None,
            "status": "not_in_scan_limit" if hit_limit else "not_found",
        }
    return result


def get_review_frame_window(
    path: Path,
    *,
    filename: str,
    time_s: float = 0.0,
    limit: int = DEFAULT_TRACE_WINDOW_FRAMES,
    before: int | None = None,
    signal_keys: list[str] | None = None,
    client_id: str | None = None,
    channel_dbc_ids: dict[str, list[str]],
    dbc_engine: DbcEngine,
) -> dict[str, Any]:
    """Return a bounded window of decoded CAN frames and exact cursor values at ``time_s``."""
    if not math.isfinite(time_s):
        raise ValueError("time_s must be a finite number.")
    bounded_limit = max(1, min(int(limit), MAX_TRACE_WINDOW_FRAMES))
    before_count = (
        bounded_limit // 2
        if before is None
        else max(0, min(int(before), bounded_limit - 1))
    )

    resolved_key = str(path.resolve())
    cancel_event = _begin_request("frames", resolved_key, client_id)
    try:
        index = _get_or_build_index(path)
        if cancel_event.is_set():
            return {
                "filename": filename, "time_s": time_s, "total_frames": index.frame_count,
                "window_start_index": 0, "window_end_index": 0,
                "window_start_time_s": 0.0, "window_end_time_s": 0.0,
                "frames": [], "limit": bounded_limit, "truncated": False,
                "cursor_values": {}, "cancelled": True,
            }
        if index.frame_count == 0 or index.start_time is None or index.end_time is None:
            return {
                "filename": filename, "time_s": 0.0, "total_frames": 0,
                "window_start_index": 0, "window_end_index": 0,
                "window_start_time_s": 0.0, "window_end_time_s": 0.0,
                "frames": [], "limit": bounded_limit, "truncated": False,
                "cursor_values": {}, "cancelled": False,
            }

        clamped_time = max(0.0, min(time_s, index.duration_s))
        target_rel_t = round(clamped_time, 6)
        target_ts = index.start_time + target_rel_t

        cp_idx = _find_seek_checkpoint_index(index.checkpoints, target_ts, index.has_out_of_order)
        rows_iter = _iter_rows_from_checkpoint(index, cp_idx, cancel_event)

        before_buf: list[_RawRow] = []
        window_rows: list[_RawRow] = []
        found_target = False
        for row in rows_iter:
            if cancel_event.is_set():
                return {
                    "filename": filename, "time_s": target_rel_t,
                    "total_frames": index.frame_count,
                    "window_start_index": 0, "window_end_index": 0,
                    "window_start_time_s": 0.0, "window_end_time_s": 0.0,
                    "frames": [], "limit": bounded_limit, "truncated": False,
                    "cursor_values": {}, "cancelled": True,
                }
            row_rel = _rel_time_rounded(row[1], index.start_time)
            if not found_target:
                if row_rel <= target_rel_t:
                    if before_count > 0:
                        before_buf.append(row)
                        if len(before_buf) > before_count:
                            before_buf.pop(0)
                    else:
                        before_buf = [row]
                    continue
                found_target = True
                window_rows.extend(before_buf)
            window_rows.append(row)
            if len(window_rows) >= bounded_limit:
                break

        if not found_target:
            window_rows = before_buf[-bounded_limit:]

        cursor_values = _resolve_cursor_values(
            index=index,
            signal_keys=signal_keys or [],
            target_rel_t=target_rel_t,
            start_time=index.start_time,
            already_seen_rows=window_rows,
            channel_dbc_ids=channel_dbc_ids,
            dbc_engine=dbc_engine,
            cancel_event=cancel_event,
        )

        if cancel_event.is_set():
            return {
                "filename": filename, "time_s": target_rel_t,
                "total_frames": index.frame_count,
                "window_start_index": 0, "window_end_index": 0,
                "window_start_time_s": 0.0, "window_end_time_s": 0.0,
                "frames": [], "limit": bounded_limit, "truncated": False,
                "cursor_values": {}, "cancelled": True,
            }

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
        win_start_s = max(0.0, _rel_time_rounded(window_rows[0][1], index.start_time)) if window_rows else 0.0
        win_end_s = max(0.0, _rel_time_rounded(window_rows[-1][1], index.start_time)) if window_rows else 0.0

        return {
            "filename": filename,
            "time_s": target_rel_t,
            "total_frames": index.frame_count,
            "window_start_index": win_start_idx,
            "window_end_index": win_end_idx,
            "window_start_time_s": win_start_s,
            "window_end_time_s": win_end_s,
            "frames": records,
            "limit": bounded_limit,
            "truncated": index.truncated or index.frame_count > len(records),
            "cursor_values": cursor_values,
            "cancelled": False,
        }
    finally:
        _finish_request("frames", resolved_key, cancel_event, client_id)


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
        self._buckets: dict[int, _PeakBucket] = {}

    def push(self, t: float, v: float) -> None:
        if not (math.isfinite(t) and math.isfinite(v)):
            return
        seq = self.raw_count
        self.raw_count += 1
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
    client_id: str | None = None,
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
            "cancelled": False,
        }

    bounded_buckets = max(10, min(int(buckets), MAX_SIGNAL_BUCKETS))
    unique_requested = list(dict.fromkeys(k.strip() for k in signal_keys if k and k.strip()))
    signals_truncated = len(unique_requested) > MAX_SIGNALS_SELECTED
    selected_keys = unique_requested[:MAX_SIGNALS_SELECTED]

    resolved_key = str(path.resolve())
    cancel_event = _begin_request("signals", resolved_key, client_id)
    try:
        index = _get_or_build_index(path)
        if cancel_event.is_set():
            return {
                "filename": filename, "start_s": 0.0, "end_s": 0.0,
                "buckets": bounded_buckets, "series": [], "truncated": False,
                "scan_truncated": index.truncated, "missing_signals": [], "cancelled": True,
            }
        if index.frame_count == 0 or index.start_time is None or index.end_time is None:
            return {
                "filename": filename, "start_s": 0.0, "end_s": 0.0,
                "buckets": bounded_buckets, "series": [], "truncated": signals_truncated,
                "scan_truncated": index.truncated, "missing_signals": selected_keys,
                "cancelled": False,
            }

        win_start_s = 0.0 if start_s is None else max(0.0, min(float(start_s), index.duration_s))
        win_end_s = (
            index.duration_s
            if end_s is None
            else max(win_start_s, min(float(end_s), index.duration_s))
        )
        if not (math.isfinite(win_start_s) and math.isfinite(win_end_s)):
            raise ValueError("start_s and end_s must be finite numbers.")
        abs_start = index.start_time + win_start_s
        abs_end = index.start_time + win_end_s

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
                "filename": filename, "start_s": round(win_start_s, 6),
                "end_s": round(win_end_s, 6), "buckets": bounded_buckets,
                "series": [], "truncated": signals_truncated,
                "scan_truncated": index.truncated, "missing_signals": missing_signals,
                "cancelled": False,
            }

        cp_idx = _find_seek_checkpoint_index(index.checkpoints, abs_start, index.has_out_of_order)
        stop_on_past_end = not index.has_out_of_order
        row_iter = _iter_rows_from_checkpoint(index, cp_idx, cancel_event)

        for _idx, ts, ch, _direction, arb, data, is_ext, _is_fd, is_remote, is_error in row_iter:
            if cancel_event.is_set():
                return {
                    "filename": filename, "start_s": round(win_start_s, 6),
                    "end_s": round(win_end_s, 6), "buckets": bounded_buckets,
                    "series": [], "truncated": False, "scan_truncated": index.truncated,
                    "missing_signals": [], "cancelled": True,
                }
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
                    "id_hex": info["id_hex"],
                    "source_label": info["source_label"],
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
            "cancelled": False,
        }
    finally:
        _finish_request("signals", resolved_key, cancel_event, client_id)
