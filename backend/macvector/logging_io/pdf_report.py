"""Zero-dependency passive offline PDF 1.4 analysis report generator for CAN logs.

Strictly read-only: parses local recordings with bounded
scanning and produces multi-page PDF 1.4 bytes using only the Python standard
library and built-in Type1 PDF fonts (Helvetica, Helvetica-Bold, Courier).
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import math
from pathlib import Path
import re
from typing import Any

from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from .recorder import is_unidentified_error
from .recording_reader import iter_frames

MAX_PDF_REPORT_FILE_BYTES = 512 * 1024 * 1024  # 512 MiB
DEFAULT_MAX_FRAMES = 500_000
HARD_MAX_FRAMES = 2_000_000
MAX_UNIQUE_IDS = 4096
MAX_TITLE_LENGTH = 120
MAX_NOTES_LENGTH = 500
MAX_CHANNEL_LENGTH = 64
TOP_IDS_LIMIT = 25
MAX_ANOMALIES_TOTAL = 40
MAX_ANOMALIES_PER_ID = 5
_HISTOGRAM_SLOTS = 64
_TIMELINE_MAX_BARS = 24
_MAX_SECOND_BUCKETS = 65_536

# Page geometry (US Letter portrait, points)
_PAGE_W = 612.0
_PAGE_H = 792.0
_MARGIN_L = 40.0
_MARGIN_R = 40.0
_MARGIN_T = 40.0
_MARGIN_B = 50.0
_CONTENT_W = _PAGE_W - _MARGIN_L - _MARGIN_R  # 532.0 pt

# Unicode -> ASCII/WinAnsi transliteration for Type1 PDF fonts
_UNICODE_REPLACEMENTS: dict[str, str] = {
    "\u2014": "--",  # em dash
    "\u2013": "-",   # en dash
    "\u2212": "-",   # minus sign
    "\u2018": "'",   # left single quote
    "\u2019": "'",   # right single quote
    "\u201c": '"',   # left double quote
    "\u201d": '"',   # right double quote
    "\u2026": "...", # ellipsis
    "\u2022": "*",   # bullet
    "\u00b7": "*",   # middle dot
    "\u2192": "->",  # right arrow
    "\u2190": "<-",  # left arrow
    "\u2264": "<=",  # <=
    "\u2265": ">=",  # >=
    "\u03c3": "sigma",
    "\u03a3": "Sigma",
    "\u03bc": "u",
    "\u00b5": "u",
    "\u00d7": "x",
    "\u0130": "I",   # Turkish dotted I
    "\u0131": "i",   # Turkish dotless i
    "\u011e": "G",   # Turkish G breve
    "\u011f": "g",
    "\u015e": "S",   # Turkish S cedilla
    "\u015f": "s",
    "\u00c7": "C",
    "\u00e7": "c",
    "\u00d6": "O",
    "\u00f6": "o",
    "\u00dc": "U",
    "\u00fc": "u",
    "\u00a0": " ",   # non-breaking space
}


def sanitize_pdf_text(text: str) -> str:
    """Convert arbitrary text into safe printable WinAnsi/ASCII text for PDF Type1 fonts."""
    if not text:
        return ""
    out_chars: list[str] = []
    for ch in text:
        if ch in _UNICODE_REPLACEMENTS:
            out_chars.append(_UNICODE_REPLACEMENTS[ch])
            continue
        code = ord(ch)
        if ch in ("\r", "\n", "\t"):
            out_chars.append(" ")
        elif 32 <= code <= 126:
            out_chars.append(ch)
        elif 160 <= code <= 255 and code != 173:
            out_chars.append(ch)
        elif code < 32 or code == 127:
            continue
        else:
            out_chars.append("?")
    return "".join(out_chars)


def _pdf_literal(text: str) -> bytes:
    """Sanitize and escape a string into a PDF literal string byte sequence."""
    clean = sanitize_pdf_text(text)
    escaped = clean.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    return b"(" + escaped.encode("latin-1", errors="replace") + b")"


def build_pdf_attachment_filename(source_filename: str) -> str:
    """Produce a safe ASCII Content-Disposition PDF filename from a recording name."""
    stem = Path(source_filename).stem
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")
    if not safe:
        safe = "macvector_log"
    safe = safe[:80].rstrip("._-") or "macvector_log"
    return f"{safe}_report.pdf"


def _truncate_text(text: str, max_chars: int) -> str:
    clean = sanitize_pdf_text(text)
    if len(clean) <= max_chars:
        return clean
    if max_chars <= 3:
        return clean[:max_chars]
    return clean[: max_chars - 3] + "..."


def _wrap_text(text: str, max_chars: int) -> list[str]:
    """Word-wrap text into lines of at most ``max_chars`` printable characters."""
    if max_chars <= 4:
        return [sanitize_pdf_text(text)]
    lines: list[str] = []
    for raw_para in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        para = sanitize_pdf_text(raw_para).strip()
        if not para:
            if lines:
                lines.append("")
            continue
        words = para.split()
        curr = ""
        for word in words:
            if len(word) > max_chars:
                if curr:
                    lines.append(curr)
                    curr = ""
                for idx in range(0, len(word), max_chars):
                    chunk = word[idx : idx + max_chars]
                    if len(chunk) == max_chars:
                        lines.append(chunk)
                    else:
                        curr = chunk
            elif not curr:
                curr = word
            elif len(curr) + 1 + len(word) <= max_chars:
                curr = f"{curr} {word}"
            else:
                lines.append(curr)
                curr = word
        if curr:
            lines.append(curr)
    return lines or [""]


def _format_id_hex(arbitration_id: int, is_extended: bool) -> str:
    width = 8 if is_extended else 3
    return f"0x{arbitration_id:0{width}X}"


def _format_opt_ms(value: float | None) -> str:
    if value is None or not math.isfinite(value):
        return "-"
    if value >= 1000.0:
        return f"{value:.0f}"
    if value >= 100.0:
        return f"{value:.1f}"
    return f"{value:.2f}"


def _estimate_classic_can_bits(dlc: int, is_extended: bool) -> int:
    """Estimate wire bits for a classic CAN frame (~15% bit stuffing, matching manager.py)."""
    overhead = 67 if is_extended else 47
    return int((overhead + 8 * max(0, dlc)) * 1.15)


@dataclass
class _IdAccumulator:
    channel: str
    arbitration_id: int
    is_extended: bool
    direction: str
    count: int = 0
    min_dlc: int = 64
    max_dlc: int = 0
    last_dlc: int | None = None
    last_ts: float | None = None
    interval_count: int = 0
    interval_mean_ms: float = 0.0
    interval_m2_ms2: float = 0.0
    min_interval_ms: float | None = None
    max_interval_ms: float | None = None
    gap_anomalies_recorded: int = 0
    dlc_anomalies_recorded: int = 0

    @property
    def std_interval_ms(self) -> float | None:
        if self.interval_count < 2:
            return None
        return math.sqrt(max(0.0, self.interval_m2_ms2 / self.interval_count))

    @property
    def mean_interval_ms_or_none(self) -> float | None:
        if self.interval_count < 1:
            return None
        return self.interval_mean_ms


@dataclass
class _ChannelAccumulator:
    channel: str
    total: int = 0
    rx: int = 0
    tx: int = 0
    error: int = 0
    remote: int = 0
    fd: int = 0
    unique_ids: set[tuple[int, bool, str]] = field(default_factory=set)
    unique_ids_capped: bool = False


@dataclass
class _AnomalyEvent:
    rel_t: float
    category: str
    detail: str


class _AdaptiveHistogram:
    """Fixed-memory doubling-width histogram for single-pass timeline bucketing."""

    def __init__(self, initial_width_s: float = 0.05) -> None:
        self.width_s = initial_width_s
        self.frames = [0] * _HISTOGRAM_SLOTS
        self.errors = [0] * _HISTOGRAM_SLOTS
        self.max_slot_used = -1

    def add(self, rel_t: float, is_error: bool) -> None:
        t = max(0.0, rel_t)
        while t >= _HISTOGRAM_SLOTS * self.width_s:
            self._double()
        slot = min(_HISTOGRAM_SLOTS - 1, int(t / self.width_s))
        self.frames[slot] += 1
        if is_error:
            self.errors[slot] += 1
        if slot > self.max_slot_used:
            self.max_slot_used = slot

    def _double(self) -> None:
        half = _HISTOGRAM_SLOTS // 2
        new_frames = [0] * _HISTOGRAM_SLOTS
        new_errors = [0] * _HISTOGRAM_SLOTS
        for i in range(half):
            new_frames[i] = self.frames[2 * i] + self.frames[2 * i + 1]
            new_errors[i] = self.errors[2 * i] + self.errors[2 * i + 1]
        self.frames = new_frames
        self.errors = new_errors
        self.width_s *= 2.0
        if self.max_slot_used >= 0:
            self.max_slot_used //= 2

    def to_bars(self, max_bars: int = _TIMELINE_MAX_BARS) -> list[tuple[float, float, int, int]]:
        """Return ``(start_s, end_s, frame_count, error_count)`` bars."""
        if self.max_slot_used < 0:
            return []
        active_slots = self.max_slot_used + 1
        group = max(1, math.ceil(active_slots / max_bars))
        bars: list[tuple[float, float, int, int]] = []
        for idx in range(0, active_slots, group):
            end_idx = min(active_slots, idx + group)
            f_sum = sum(self.frames[idx:end_idx])
            e_sum = sum(self.errors[idx:end_idx])
            bars.append((idx * self.width_s, end_idx * self.width_s, f_sum, e_sum))
        return bars


@dataclass
class LogAnalysisSummary:
    filename: str
    title: str
    notes: str | None
    channel_filter: str | None
    bitrate: int | None
    generated_utc: str
    scanned_frames: int
    total_frames: int
    rx_frames: int
    tx_frames: int
    error_frames: int
    remote_frames: int
    fd_frames: int
    unique_id_count: int
    unique_ids_truncated: bool
    unique_ids_overflow_frames: int
    frames_truncated: bool
    max_frames_limit: int
    duration_s: float
    avg_fps: float
    peak_1s_fps: float
    estimated_bus_load_pct: float | None
    bus_load_note: str
    channels: list[dict[str, Any]]
    timeline_bars: list[tuple[float, float, int, int]]
    top_ids: list[dict[str, Any]]
    anomalies: list[_AnomalyEvent]
    anomalies_truncated: bool
    reading_notes: list[str] = field(default_factory=list)


def _lookup_dbc_message_name(
    dbc_engine: DbcEngine | None,
    channel_dbc_ids: dict[str, list[str]] | None,
    channel: str,
    arbitration_id: int,
    is_extended: bool,
) -> str | None:
    """Strictly read-only DBC message name lookup bound to ``channel``."""
    if dbc_engine is None or not channel_dbc_ids:
        return None
    dbc_ids = channel_dbc_ids.get(channel)
    if not dbc_ids:
        return None
    pgn = j1939.extract_pgn_from_dbc_frame_id(arbitration_id) if is_extended else None
    for dbc_id in dbc_ids:
        loaded = dbc_engine.get_loaded(dbc_id)
        if loaded is None:
            continue
        msg = loaded.frame_index.get(arbitration_id)
        if msg is None and is_extended and pgn is not None:
            msg = loaded.pgn_index.get(pgn)
        if msg is not None:
            return msg.name
    return None


def analyze_log_for_report(
    path: Path,
    *,
    filename: str,
    title: str | None = None,
    notes: str | None = None,
    channel: str | None = None,
    bitrate: int | None = None,
    max_frames: int = DEFAULT_MAX_FRAMES,
    channel_dbc_ids: dict[str, list[str]] | None = None,
    dbc_engine: DbcEngine | None = None,
) -> LogAnalysisSummary:
    """Perform a single-pass bounded read-only analysis of a local CAN recording."""
    if not isinstance(max_frames, int) or isinstance(max_frames, bool) or max_frames < 1 or max_frames > HARD_MAX_FRAMES:
        raise ValueError(f"max_frames must be an integer between 1 and {HARD_MAX_FRAMES:,}.")

    if bitrate is not None:
        if not isinstance(bitrate, int) or isinstance(bitrate, bool) or bitrate <= 0:
            raise ValueError("bitrate must be a positive integer (bps).")

    clean_title = (title or "").strip()
    if len(clean_title) > MAX_TITLE_LENGTH:
        raise ValueError(f"Report title exceeds {MAX_TITLE_LENGTH} characters.")
    resolved_title = clean_title or f"CAN Log Analysis: {Path(filename).name}"

    clean_notes = (notes or "").strip()
    if len(clean_notes) > MAX_NOTES_LENGTH:
        raise ValueError(f"Report notes exceed {MAX_NOTES_LENGTH} characters.")
    resolved_notes = clean_notes or None

    clean_channel = (channel or "").strip()
    if len(clean_channel) > MAX_CHANNEL_LENGTH:
        raise ValueError(f"Channel filter exceeds {MAX_CHANNEL_LENGTH} characters.")
    resolved_channel = clean_channel or None

    stat = path.stat()
    if stat.st_size > MAX_PDF_REPORT_FILE_BYTES:
        raise ValueError(
            f"Recording '{filename}' exceeds the {MAX_PDF_REPORT_FILE_BYTES // (1024 * 1024)} MiB PDF report limit."
        )

    scanned_frames = 0
    frames_truncated = False
    total_frames = 0
    rx_frames = 0
    tx_frames = 0
    error_frames = 0
    remote_frames = 0
    fd_frames = 0
    total_wire_bits = 0

    first_ts: float | None = None
    min_ts: float | None = None
    max_ts: float | None = None

    sliding_1s: deque[float] = deque()
    monotonic_ts = True
    prev_global_ts: float | None = None
    peak_sliding_1s = 0
    sec_buckets: dict[int, int] = {}

    histogram = _AdaptiveHistogram()
    channels_map: dict[str, _ChannelAccumulator] = {}
    id_map: dict[tuple[str, int, bool, str], _IdAccumulator] = {}
    unique_ids_truncated = False
    unique_ids_overflow_frames = 0

    raw_anomalies: list[_AnomalyEvent] = []
    error_bucket_channels: dict[int, set[str]] = {}
    error_bucket_counts: dict[int, int] = {}

    rows, report = iter_frames(path)
    try:
        for frame in rows:
            if scanned_frames >= max_frames:
                frames_truncated = True
                break
            scanned_frames += 1

            ch = str(frame["channel"] or "CAN1")
            if resolved_channel is not None and ch != resolved_channel:
                continue

            ts = float(frame["timestamp"])
            if not math.isfinite(ts):
                continue

            direction = "Tx" if frame["direction"] == "Tx" else "Rx"
            arb_id = int(frame["arbitration_id"])
            data = frame["data"]
            dlc = len(data)
            is_ext = bool(frame["is_extended"])
            is_fd = bool(frame["is_fd"])
            is_remote = bool(frame["is_remote"])
            is_error = bool(frame["is_error"])

            if first_ts is None:
                first_ts = ts
                min_ts = ts
                max_ts = ts
            else:
                if min_ts is None or ts < min_ts:
                    min_ts = ts
                if max_ts is None or ts > max_ts:
                    max_ts = ts

            rel_t = max(0.0, ts - first_ts)

            total_frames += 1
            if is_error:
                error_frames += 1
            elif direction == "Tx":
                tx_frames += 1
            else:
                rx_frames += 1
            if is_remote:
                remote_frames += 1
            if is_fd:
                fd_frames += 1

            total_wire_bits += _estimate_classic_can_bits(dlc, is_ext)

            if prev_global_ts is not None and ts < prev_global_ts:
                monotonic_ts = False
            prev_global_ts = ts

            if monotonic_ts:
                sliding_1s.append(ts)
                cutoff = ts - 1.0
                while sliding_1s and sliding_1s[0] < cutoff:
                    sliding_1s.popleft()
                if len(sliding_1s) > peak_sliding_1s:
                    peak_sliding_1s = len(sliding_1s)

            sec_idx = int(math.floor(rel_t))
            if sec_idx in sec_buckets:
                sec_buckets[sec_idx] += 1
            elif len(sec_buckets) < _MAX_SECOND_BUCKETS:
                sec_buckets[sec_idx] = 1

            histogram.add(rel_t, is_error=is_error)

            if is_error:
                if sec_idx in error_bucket_counts or len(error_bucket_counts) < 256:
                    error_bucket_counts[sec_idx] = error_bucket_counts.get(sec_idx, 0) + 1
                    error_bucket_channels.setdefault(sec_idx, set()).add(ch)

            ch_acc = channels_map.get(ch)
            if ch_acc is None:
                ch_acc = _ChannelAccumulator(channel=ch)
                channels_map[ch] = ch_acc
            ch_acc.total += 1
            if is_error:
                ch_acc.error += 1
            elif direction == "Tx":
                ch_acc.tx += 1
            else:
                ch_acc.rx += 1
            if is_remote:
                ch_acc.remote += 1
            if is_fd:
                ch_acc.fd += 1

            if is_unidentified_error(frame):
                continue
            key = (ch, arb_id, is_ext, direction)
            acc = id_map.get(key)
            if acc is None:
                if len(id_map) < MAX_UNIQUE_IDS:
                    acc = _IdAccumulator(
                        channel=ch,
                        arbitration_id=arb_id,
                        is_extended=is_ext,
                        direction=direction,
                    )
                    id_map[key] = acc
                    if len(ch_acc.unique_ids) < MAX_UNIQUE_IDS:
                        ch_acc.unique_ids.add((arb_id, is_ext, direction))
                    else:
                        ch_acc.unique_ids_capped = True
                else:
                    unique_ids_truncated = True
                    unique_ids_overflow_frames += 1
                    continue

            acc.count += 1
            if dlc < acc.min_dlc:
                acc.min_dlc = dlc
            if dlc > acc.max_dlc:
                acc.max_dlc = dlc

            if not is_error:
                if acc.last_dlc is not None and dlc != acc.last_dlc:
                    if acc.dlc_anomalies_recorded < MAX_ANOMALIES_PER_ID:
                        acc.dlc_anomalies_recorded += 1
                        raw_anomalies.append(
                            _AnomalyEvent(
                                rel_t=rel_t,
                                category="DLC_CHG",
                                detail=(
                                    f"{ch} {_format_id_hex(arb_id, is_ext)} ({direction}) "
                                    f"DLC changed from {acc.last_dlc} to {dlc} bytes"
                                ),
                            )
                        )
                acc.last_dlc = dlc

                if acc.last_ts is not None:
                    dt_ms = (ts - acc.last_ts) * 1000.0
                    if math.isfinite(dt_ms) and dt_ms > 0.0:
                        if (
                            direction == "Rx"
                            and acc.interval_count >= 5
                            and acc.interval_mean_ms >= 2.0
                            and dt_ms > max(3.0 * acc.interval_mean_ms, acc.interval_mean_ms + 50.0)
                            and acc.gap_anomalies_recorded < MAX_ANOMALIES_PER_ID
                        ):
                            acc.gap_anomalies_recorded += 1
                            raw_anomalies.append(
                                _AnomalyEvent(
                                    rel_t=rel_t,
                                    category="RX_GAP",
                                    detail=(
                                        f"{ch} {_format_id_hex(arb_id, is_ext)} RX interval gap "
                                        f"{dt_ms:.1f} ms (prior mean {acc.interval_mean_ms:.1f} ms)"
                                    ),
                                )
                            )

                        acc.interval_count += 1
                        delta = dt_ms - acc.interval_mean_ms
                        acc.interval_mean_ms += delta / acc.interval_count
                        delta2 = dt_ms - acc.interval_mean_ms
                        acc.interval_m2_ms2 += delta * delta2
                        if acc.min_interval_ms is None or dt_ms < acc.min_interval_ms:
                            acc.min_interval_ms = dt_ms
                        if acc.max_interval_ms is None or dt_ms > acc.max_interval_ms:
                            acc.max_interval_ms = dt_ms
                        acc.last_ts = ts
                    elif dt_ms == 0.0:
                        acc.last_ts = ts
                else:
                    acc.last_ts = ts
    finally:
        rows.close()

    duration_s = (
        max(0.0, max_ts - min_ts)
        if (min_ts is not None and max_ts is not None)
        else 0.0
    )
    avg_fps = (total_frames / duration_s) if duration_s > 0.0 else (float(total_frames) if total_frames > 0 else 0.0)
    bucket_peak_1s = max(sec_buckets.values(), default=0)
    peak_1s_fps = float(max(peak_sliding_1s, bucket_peak_1s)) if monotonic_ts else float(bucket_peak_1s)

    if bitrate is None:
        estimated_bus_load_pct = None
        bus_load_note = "N/A (bitrate omitted)"
    elif total_frames == 0 or duration_s <= 0.0:
        estimated_bus_load_pct = None
        bus_load_note = f"N/A (insufficient duration @ {bitrate // 1000} kbps)" if bitrate >= 1000 else f"N/A (insufficient duration @ {bitrate} bps)"
    else:
        raw_pct = (total_wire_bits / (duration_s * float(bitrate))) * 100.0
        estimated_bus_load_pct = min(100.0, round(raw_pct, 2))
        rate_label = f"{bitrate // 1000} kbps" if bitrate % 1000 == 0 else f"{bitrate} bps"
        fd_suffix = " (classic est.; FD present)" if fd_frames > 0 else " (classic est.)"
        bus_load_note = f"@ {rate_label}{fd_suffix}"

    timeline_bars = histogram.to_bars(_TIMELINE_MAX_BARS)

    # Error bucket anomalies
    for sec_idx in sorted(error_bucket_counts.keys()):
        cnt = error_bucket_counts[sec_idx]
        chs = ", ".join(sorted(error_bucket_channels.get(sec_idx, set())))
        raw_anomalies.append(
            _AnomalyEvent(
                rel_t=float(sec_idx),
                category="ERROR",
                detail=f"Window {sec_idx:.0f}s..{sec_idx + 1:.0f}s: {cnt} CAN error frame(s) on {chs}",
            )
        )

    # Traffic burst window anomalies (strictly statistical deviation from mean bucket count)
    if len(timeline_bars) >= 3 and total_frames >= 20:
        mean_bar = sum(b[2] for b in timeline_bars) / len(timeline_bars)
        burst_threshold = max(2.5 * mean_bar, mean_bar + 10.0)
        for start_s, end_s, f_cnt, _e_cnt in timeline_bars:
            if f_cnt >= 10 and f_cnt > burst_threshold:
                ratio = f_cnt / mean_bar if mean_bar > 0 else 0.0
                raw_anomalies.append(
                    _AnomalyEvent(
                        rel_t=start_s,
                        category="BURST",
                        detail=(
                            f"Window {start_s:.2f}s..{end_s:.2f}s: {f_cnt} frames "
                            f"({ratio:.1f}x bucket mean of {mean_bar:.1f})"
                        ),
                    )
                )

    raw_anomalies.sort(key=lambda e: (e.rel_t, e.category, e.detail))
    anomalies_truncated = len(raw_anomalies) > MAX_ANOMALIES_TOTAL
    anomalies = raw_anomalies[:MAX_ANOMALIES_TOTAL]

    # Top CAN IDs sorted by frame count descending
    sorted_ids = sorted(
        id_map.values(),
        key=lambda item: (-item.count, item.channel, item.arbitration_id, item.direction),
    )[:TOP_IDS_LIMIT]

    top_ids: list[dict[str, Any]] = []
    for item in sorted_ids:
        dbc_name = _lookup_dbc_message_name(
            dbc_engine,
            channel_dbc_ids,
            item.channel,
            item.arbitration_id,
            item.is_extended,
        )
        share_pct = (item.count / total_frames * 100.0) if total_frames > 0 else 0.0
        id_hz = (item.count / duration_s) if duration_s > 0.0 else 0.0
        dlc_str = (
            str(item.min_dlc)
            if item.min_dlc == item.max_dlc
            else f"{item.min_dlc}-{item.max_dlc}"
        )
        top_ids.append(
            {
                "channel": item.channel,
                "id_hex": _format_id_hex(item.arbitration_id, item.is_extended),
                "direction": item.direction,
                "dbc_name": dbc_name or "-",
                "count": item.count,
                "share_pct": share_pct,
                "avg_hz": id_hz,
                "min_ms": item.min_interval_ms,
                "mean_ms": item.mean_interval_ms_or_none,
                "max_ms": item.max_interval_ms,
                "std_ms": item.std_interval_ms,
                "dlc": dlc_str,
            }
        )

    channel_rows: list[dict[str, Any]] = []
    for ch_name in sorted(channels_map.keys()):
        c = channels_map[ch_name]
        channel_rows.append(
            {
                "channel": c.channel,
                "total": c.total,
                "share_pct": (c.total / total_frames * 100.0) if total_frames > 0 else 0.0,
                "rx": c.rx,
                "tx": c.tx,
                "error": c.error,
                "remote": c.remote,
                "fd": c.fd,
                "unique_ids": len(c.unique_ids),
            }
        )

    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

    return LogAnalysisSummary(
        filename=Path(filename).name,
        title=resolved_title,
        notes=resolved_notes,
        channel_filter=resolved_channel,
        bitrate=bitrate,
        generated_utc=now_utc,
        scanned_frames=scanned_frames,
        total_frames=total_frames,
        rx_frames=rx_frames,
        tx_frames=tx_frames,
        error_frames=error_frames,
        remote_frames=remote_frames,
        fd_frames=fd_frames,
        unique_id_count=len(id_map),
        unique_ids_truncated=unique_ids_truncated,
        unique_ids_overflow_frames=unique_ids_overflow_frames,
        frames_truncated=frames_truncated,
        max_frames_limit=max_frames,
        duration_s=duration_s,
        avg_fps=avg_fps,
        peak_1s_fps=peak_1s_fps,
        estimated_bus_load_pct=estimated_bus_load_pct,
        bus_load_note=bus_load_note,
        channels=channel_rows,
        timeline_bars=timeline_bars,
        top_ids=top_ids,
        anomalies=anomalies,
        anomalies_truncated=anomalies_truncated,
        reading_notes=[*report.messages(), *report.source_notes()] if report is not None else [],
    )


class _PdfBuilder:
    """Minimal, standards-compliant PDF 1.4 multi-page document builder."""

    def __init__(self, doc_title: str, footer_label: str) -> None:
        self.doc_title = doc_title
        self.footer_label = footer_label
        self._pages: list[list[bytes]] = []
        self._y: float = _PAGE_H - _MARGIN_T
        self.new_page()

    @property
    def page_count(self) -> int:
        return len(self._pages)

    @property
    def current_y(self) -> float:
        return self._y

    @property
    def remaining_height(self) -> float:
        return self._y - _MARGIN_B

    def new_page(self) -> None:
        self._pages.append([])
        self._y = _PAGE_H - _MARGIN_T

    def ensure_space(self, needed_pt: float) -> bool:
        """Start a new page if remaining vertical height is less than ``needed_pt``."""
        if self._y - needed_pt < _MARGIN_B:
            self.new_page()
            return True
        return False

    def move_down(self, dy: float) -> None:
        self._y -= dy

    def _emit(self, cmd: bytes) -> None:
        self._pages[-1].append(cmd)

    def rect(
        self,
        x: float,
        y: float,
        w: float,
        h: float,
        *,
        fill_rgb: tuple[float, float, float] | None = None,
        stroke_rgb: tuple[float, float, float] | None = None,
        line_width: float = 0.6,
    ) -> None:
        parts: list[bytes] = [b"q"]
        if fill_rgb is not None:
            parts.append(f"{fill_rgb[0]:.3f} {fill_rgb[1]:.3f} {fill_rgb[2]:.3f} rg".encode("ascii"))
        if stroke_rgb is not None:
            parts.append(f"{stroke_rgb[0]:.3f} {stroke_rgb[1]:.3f} {stroke_rgb[2]:.3f} RG".encode("ascii"))
            parts.append(f"{line_width:.2f} w".encode("ascii"))
        parts.append(f"{x:.2f} {y:.2f} {w:.2f} {h:.2f} re".encode("ascii"))
        if fill_rgb is not None and stroke_rgb is not None:
            parts.append(b"B")
        elif fill_rgb is not None:
            parts.append(b"f")
        elif stroke_rgb is not None:
            parts.append(b"S")
        else:
            parts.append(b"n")
        parts.append(b"Q")
        self._emit(b" ".join(parts))

    def line(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        *,
        stroke_rgb: tuple[float, float, float] = (0.80, 0.84, 0.89),
        line_width: float = 0.6,
    ) -> None:
        cmd = (
            f"q {stroke_rgb[0]:.3f} {stroke_rgb[1]:.3f} {stroke_rgb[2]:.3f} RG "
            f"{line_width:.2f} w {x1:.2f} {y1:.2f} m {x2:.2f} {y2:.2f} l S Q"
        ).encode("ascii")
        self._emit(cmd)

    def text(
        self,
        x: float,
        y: float,
        value: str,
        *,
        font: str = "F1",
        size: float = 9.0,
        rgb: tuple[float, float, float] = (0.10, 0.14, 0.20),
    ) -> None:
        lit = _pdf_literal(value)
        cmd = (
            b"q "
            + f"{rgb[0]:.3f} {rgb[1]:.3f} {rgb[2]:.3f} rg BT /{font} {size:.2f} Tf {x:.2f} {y:.2f} Td ".encode("ascii")
            + lit
            + b" Tj ET Q"
        )
        self._emit(cmd)

    def text_right(
        self,
        right_x: float,
        y: float,
        value: str,
        *,
        font: str = "F1",
        size: float = 9.0,
        rgb: tuple[float, float, float] = (0.10, 0.14, 0.20),
    ) -> None:
        # Approximate character advance for Helvetica/Courier right alignment
        clean = sanitize_pdf_text(value)
        char_factor = 0.60 if font in ("F3", "F4") else (0.58 if font == "F2" else 0.52)
        est_width = len(clean) * size * char_factor
        self.text(max(_MARGIN_L, right_x - est_width), y, clean, font=font, size=size, rgb=rgb)

    def finalize(self) -> bytes:
        """Assemble the complete PDF 1.4 byte stream with exact xref byte offsets."""
        total_pages = len(self._pages)
        # Stamp Page X of Y footer onto every page
        for idx, page_ops in enumerate(self._pages, start=1):
            footer_line = (
                f"q 0.820 0.850 0.890 RG 0.60 w {_MARGIN_L:.2f} 36.00 m "
                f"{_PAGE_W - _MARGIN_R:.2f} 36.00 l S Q"
            ).encode("ascii")
            left_lit = _pdf_literal(self.footer_label)
            left_cmd = (
                b"q 0.420 0.470 0.540 rg BT /F1 8.00 Tf "
                + f"{_MARGIN_L:.2f} 24.00 Td ".encode("ascii")
                + left_lit
                + b" Tj ET Q"
            )
            page_str = f"Page {idx} of {total_pages}"
            right_lit = _pdf_literal(page_str)
            est_w = len(page_str) * 8.0 * 0.52
            right_x = _PAGE_W - _MARGIN_R - est_w
            right_cmd = (
                b"q 0.420 0.470 0.540 rg BT /F1 8.00 Tf "
                + f"{right_x:.2f} 24.00 Td ".encode("ascii")
                + right_lit
                + b" Tj ET Q"
            )
            page_ops.extend([footer_line, left_cmd, right_cmd])

        # Reserve object IDs:
        # 1: Catalog, 2: Pages, 3: F1 Helvetica, 4: F2 Helvetica-Bold,
        # 5: F3 Courier, 6: F4 Courier-Bold, 7: Info
        # Pages start at 8: for page i -> content = 8 + 2*i, page = 9 + 2*i
        objects: dict[int, bytes] = {}
        page_obj_ids: list[int] = []

        for i, ops in enumerate(self._pages):
            content_id = 8 + 2 * i
            page_id = 9 + 2 * i
            page_obj_ids.append(page_id)
            stream_data = b"\n".join(ops) + b"\n"
            objects[content_id] = (
                f"<< /Length {len(stream_data)} >>\nstream\n".encode("ascii")
                + stream_data
                + b"endstream"
            )
            objects[page_id] = (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {_PAGE_W:.0f} {_PAGE_H:.0f}] "
                f"/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> "
                f"/Contents {content_id} 0 R >>"
            ).encode("ascii")

        kids_str = " ".join(f"{pid} 0 R" for pid in page_obj_ids)
        objects[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
        objects[2] = f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_obj_ids)} >>".encode("ascii")
        objects[3] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
        objects[4] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"
        objects[5] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>"
        objects[6] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>"

        creation_stamp = datetime.now(timezone.utc).strftime("D:%Y%m%d%H%M%SZ")
        objects[7] = (
            b"<< /Title "
            + _pdf_literal(self.doc_title)
            + b" /Creator (MacVector)"
            + b" /Producer (MacVector Zero-Dependency PDF 1.4 Engine)"
            + f" /CreationDate ({creation_stamp}) >>".encode("ascii")
        )

        total_objs = max(objects.keys())
        buf = bytearray()
        buf.extend(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")

        offsets: list[int] = [0] * (total_objs + 1)
        for obj_id in range(1, total_objs + 1):
            offsets[obj_id] = len(buf)
            buf.extend(f"{obj_id} 0 obj\n".encode("ascii"))
            buf.extend(objects[obj_id])
            buf.extend(b"\nendobj\n")

        xref_offset = len(buf)
        buf.extend(f"xref\n0 {total_objs + 1}\n".encode("ascii"))
        buf.extend(b"0000000000 65535 f \n")
        for obj_id in range(1, total_objs + 1):
            buf.extend(f"{offsets[obj_id]:010d} 00000 n \n".encode("ascii"))

        buf.extend(
            (
                f"trailer\n<< /Size {total_objs + 1} /Root 1 0 R /Info 7 0 R >>\n"
                f"startxref\n{xref_offset}\n%%EOF\n"
            ).encode("ascii")
        )
        return bytes(buf)


def _draw_section_heading(pdf: _PdfBuilder, title: str, subtitle: str | None = None) -> None:
    needed = 30.0 if subtitle else 22.0
    pdf.ensure_space(needed + 20.0)
    pdf.move_down(6.0)
    y = pdf.current_y
    pdf.rect(_MARGIN_L, y - 12.0, 3.5, 13.0, fill_rgb=(0.043, 0.455, 0.871))
    pdf.text(_MARGIN_L + 9.0, y - 9.0, title, font="F2", size=11.5, rgb=(0.07, 0.11, 0.18))
    pdf.move_down(16.0)
    if subtitle:
        pdf.text(_MARGIN_L + 9.0, pdf.current_y - 6.0, subtitle, font="F1", size=8.0, rgb=(0.40, 0.46, 0.54))
        pdf.move_down(12.0)
    pdf.line(_MARGIN_L, pdf.current_y, _PAGE_W - _MARGIN_R, pdf.current_y, stroke_rgb=(0.85, 0.88, 0.92), line_width=0.6)
    pdf.move_down(8.0)


def _draw_header_banner(pdf: _PdfBuilder, summary: LogAnalysisSummary) -> None:
    title_lines = _wrap_text(summary.title, 62)[:2]
    banner_h = 66.0 + (len(title_lines) - 1) * 16.0
    top_y = pdf.current_y
    box_y = top_y - banner_h

    pdf.rect(_MARGIN_L, box_y, _CONTENT_W, banner_h, fill_rgb=(0.067, 0.102, 0.165))
    pdf.rect(_MARGIN_L, box_y, 5.0, banner_h, fill_rgb=(0.043, 0.455, 0.871))

    pdf.text(_MARGIN_L + 16.0, top_y - 16.0, "MACVECTOR  |  OFFLINE CAN LOG ANALYSIS REPORT", font="F2", size=7.5, rgb=(0.42, 0.72, 0.98))
    pdf.text_right(_PAGE_W - _MARGIN_R - 12.0, top_y - 16.0, summary.generated_utc, font="F3", size=7.5, rgb=(0.74, 0.80, 0.88))

    cur_y = top_y - 34.0
    for line in title_lines:
        pdf.text(_MARGIN_L + 16.0, cur_y, line, font="F2", size=14.0, rgb=(0.97, 0.98, 1.0))
        cur_y -= 16.0

    ch_label = f"Channel: {summary.channel_filter}" if summary.channel_filter else "Channel: All"
    meta_line = (
        f"Source: {_truncate_text(summary.filename, 46)}   |   {ch_label}   |   "
        f"Duration: {summary.duration_s:.3f} s"
    )
    pdf.text(_MARGIN_L + 16.0, box_y + 11.0, meta_line, font="F3", size=8.0, rgb=(0.82, 0.87, 0.93))

    pdf.move_down(banner_h + 10.0)

    # Explicit truncation banner when frame or unique-ID bounds were hit
    if summary.frames_truncated or summary.unique_ids_truncated:
        notices: list[str] = []
        if summary.frames_truncated:
            notices.append(
                f"Frame scan capped at {summary.max_frames_limit:,} frames; remaining frames in file were not scanned."
            )
        if summary.unique_ids_truncated:
            notices.append(
                f"Unique CAN ID table capped at {MAX_UNIQUE_IDS:,} entries "
                f"({summary.unique_ids_overflow_frames:,} frame(s) from additional IDs omitted from per-ID table)."
            )
        notice_lines: list[str] = []
        for n in notices:
            notice_lines.extend(_wrap_text(n, 92))
        warn_h = 18.0 + len(notice_lines) * 11.0
        wy = pdf.current_y - warn_h
        pdf.rect(
            _MARGIN_L,
            wy,
            _CONTENT_W,
            warn_h,
            fill_rgb=(0.996, 0.953, 0.847),
            stroke_rgb=(0.851, 0.467, 0.024),
            line_width=0.8,
        )
        pdf.text(_MARGIN_L + 10.0, pdf.current_y - 12.0, "BOUNDED SCAN NOTICE (TRUNCATED)", font="F2", size=8.0, rgb=(0.57, 0.25, 0.05))
        ny = pdf.current_y - 24.0
        for line in notice_lines:
            pdf.text(_MARGIN_L + 10.0, ny, line, font="F1", size=8.0, rgb=(0.45, 0.22, 0.06))
            ny -= 11.0
        pdf.move_down(warn_h + 8.0)

    if summary.reading_notes:
        reading_lines = [line for note in summary.reading_notes for line in _wrap_text(note, 94)]
        pdf.ensure_space(20.0 + len(reading_lines) * 11.0)
        pdf.text(_MARGIN_L, pdf.current_y - 9.0, "ABOUT THE IMPORTED FILE", font="F2", size=8.0, rgb=(0.57, 0.25, 0.05))
        pdf.move_down(20.0)
        for line in reading_lines:
            pdf.text(_MARGIN_L, pdf.current_y, line, font="F1", size=8.0, rgb=(0.2, 0.25, 0.32))
            pdf.move_down(11.0)
        pdf.move_down(4.0)

    if summary.notes:
        note_lines = _wrap_text(summary.notes, 94)
        box_h = 18.0 + len(note_lines) * 11.0
        pdf.ensure_space(box_h + 8.0)
        ny_bot = pdf.current_y - box_h
        pdf.rect(
            _MARGIN_L,
            ny_bot,
            _CONTENT_W,
            box_h,
            fill_rgb=(0.965, 0.975, 0.988),
            stroke_rgb=(0.82, 0.86, 0.91),
            line_width=0.6,
        )
        pdf.text(_MARGIN_L + 10.0, pdf.current_y - 12.0, "OPERATOR NOTES", font="F2", size=7.5, rgb=(0.28, 0.35, 0.45))
        cy = pdf.current_y - 24.0
        for line in note_lines:
            pdf.text(_MARGIN_L + 10.0, cy, line, font="F1", size=8.2, rgb=(0.16, 0.21, 0.28))
            cy -= 11.0
        pdf.move_down(box_h + 8.0)


def _draw_executive_summary(pdf: _PdfBuilder, summary: LogAnalysisSummary) -> None:
    _draw_section_heading(pdf, "Executive Summary", "Observed frame totals, throughput, estimated bus load, and channel breakdown")

    cards = [
        ("TOTAL FRAMES", f"{summary.total_frames:,}", f"Scanned: {summary.scanned_frames:,}"),
        ("RX / TX FRAMES", f"{summary.rx_frames:,} / {summary.tx_frames:,}", f"RTR: {summary.remote_frames:,}  |  FD: {summary.fd_frames:,}"),
        ("ERROR FRAMES", f"{summary.error_frames:,}", "Observed error flag frames"),
        ("UNIQUE CAN IDS", f"{summary.unique_id_count:,}", "Capped at 4,096" if summary.unique_ids_truncated else "Channel + ID + Dir keys"),
        ("AVG / PEAK 1S FPS", f"{summary.avg_fps:.1f} / {summary.peak_1s_fps:.0f}", f"Duration: {summary.duration_s:.3f} s"),
        ("EST. BUS LOAD", f"{summary.estimated_bus_load_pct:.2f}%" if summary.estimated_bus_load_pct is not None else "N/A", summary.bus_load_note),
    ]

    cols = 3
    gap = 8.0
    card_w = (_CONTENT_W - gap * (cols - 1)) / cols
    card_h = 46.0
    rows = 2
    grid_h = rows * card_h + gap
    pdf.ensure_space(grid_h + 12.0)

    top_y = pdf.current_y
    for idx, (label, value, sub) in enumerate(cards):
        r = idx // cols
        c = idx % cols
        x = _MARGIN_L + c * (card_w + gap)
        y = top_y - (r + 1) * card_h - r * gap
        is_err_card = idx == 2 and summary.error_frames > 0
        fill = (0.996, 0.945, 0.945) if is_err_card else (0.973, 0.980, 0.988)
        stroke = (0.91, 0.45, 0.45) if is_err_card else (0.83, 0.87, 0.92)
        val_rgb = (0.72, 0.11, 0.11) if is_err_card else (0.07, 0.11, 0.18)

        pdf.rect(x, y, card_w, card_h, fill_rgb=fill, stroke_rgb=stroke, line_width=0.6)
        pdf.text(x + 8.0, y + card_h - 12.0, label, font="F2", size=6.8, rgb=(0.40, 0.47, 0.56))
        pdf.text(x + 8.0, y + card_h - 27.0, _truncate_text(value, 22), font="F4", size=11.0, rgb=val_rgb)
        pdf.text(x + 8.0, y + 7.0, _truncate_text(sub, 34), font="F1", size=6.8, rgb=(0.38, 0.44, 0.52))

    pdf.move_down(grid_h + 10.0)

    # Channel breakdown sub-table
    if not summary.channels:
        pdf.ensure_space(24.0)
        pdf.text(
            _MARGIN_L,
            pdf.current_y - 10.0,
            "No frames matched the selected recording and channel filter.",
            font="F1",
            size=8.5,
            rgb=(0.42, 0.47, 0.55),
        )
        pdf.move_down(22.0)
        return

    ch_cols = [
        ("Channel", 80.0, False),
        ("Frames", 70.0, True),
        ("Share %", 60.0, True),
        ("RX", 66.0, True),
        ("TX", 66.0, True),
        ("Errors", 60.0, True),
        ("RTR / FD", 70.0, True),
        ("Unique IDs", 60.0, True),
    ]
    header_h = 16.0
    row_h = 14.0
    pdf.ensure_space(header_h + row_h * min(len(summary.channels), 4) + 12.0)

    def draw_ch_header() -> None:
        hy = pdf.current_y - header_h
        pdf.rect(_MARGIN_L, hy, _CONTENT_W, header_h, fill_rgb=(0.91, 0.93, 0.96), stroke_rgb=(0.80, 0.84, 0.90), line_width=0.5)
        cx = _MARGIN_L
        for title, width, right in ch_cols:
            if right:
                pdf.text_right(cx + width - 5.0, hy + 5.0, title, font="F2", size=7.5, rgb=(0.18, 0.24, 0.33))
            else:
                pdf.text(cx + 5.0, hy + 5.0, title, font="F2", size=7.5, rgb=(0.18, 0.24, 0.33))
            cx += width
        pdf.move_down(header_h)

    draw_ch_header()
    for idx, ch_row in enumerate(summary.channels):
        if pdf.ensure_space(row_h + 4.0):
            draw_ch_header()
        ry = pdf.current_y - row_h
        bg = (0.985, 0.988, 0.994) if idx % 2 == 1 else (1.0, 1.0, 1.0)
        pdf.rect(_MARGIN_L, ry, _CONTENT_W, row_h, fill_rgb=bg, stroke_rgb=(0.90, 0.92, 0.95), line_width=0.4)
        vals = [
            _truncate_text(str(ch_row["channel"]), 14),
            f"{ch_row['total']:,}",
            f"{ch_row['share_pct']:.1f}%",
            f"{ch_row['rx']:,}",
            f"{ch_row['tx']:,}",
            f"{ch_row['error']:,}",
            f"{ch_row['remote']:,} / {ch_row['fd']:,}",
            f"{ch_row['unique_ids']:,}",
        ]
        cx = _MARGIN_L
        for (_t, width, right), val in zip(ch_cols, vals):
            if right:
                pdf.text_right(cx + width - 5.0, ry + 4.0, val, font="F3", size=7.5, rgb=(0.12, 0.16, 0.22))
            else:
                pdf.text(cx + 5.0, ry + 4.0, val, font="F4", size=7.5, rgb=(0.08, 0.12, 0.18))
            cx += width
        pdf.move_down(row_h)

    pdf.move_down(10.0)


def _draw_timeline_chart(pdf: _PdfBuilder, summary: LogAnalysisSummary) -> None:
    _draw_section_heading(
        pdf,
        "Traffic Throughput & Error Timeline",
        "Vector bar chart of frame counts and error frames bucketed across observed log duration",
    )

    chart_box_h = 154.0
    pdf.ensure_space(chart_box_h + 14.0)
    box_top = pdf.current_y
    box_bottom = box_top - chart_box_h

    pdf.rect(_MARGIN_L, box_bottom, _CONTENT_W, chart_box_h, fill_rgb=(0.985, 0.990, 0.996), stroke_rgb=(0.82, 0.86, 0.91), line_width=0.6)

    # Legend in top-right of chart box
    leg_y = box_top - 13.0
    pdf.rect(_PAGE_W - _MARGIN_R - 172.0, leg_y, 8.0, 7.0, fill_rgb=(0.043, 0.455, 0.871))
    pdf.text(_PAGE_W - _MARGIN_R - 160.0, leg_y + 0.5, "Frames / bucket", font="F1", size=7.2, rgb=(0.25, 0.31, 0.40))
    pdf.rect(_PAGE_W - _MARGIN_R - 84.0, leg_y, 8.0, 7.0, fill_rgb=(0.863, 0.149, 0.149))
    pdf.text(_PAGE_W - _MARGIN_R - 72.0, leg_y + 0.5, "Error frames", font="F1", size=7.2, rgb=(0.25, 0.31, 0.40))

    bars = summary.timeline_bars
    if not bars or summary.total_frames == 0:
        pdf.text(
            _MARGIN_L + 165.0,
            box_bottom + chart_box_h / 2.0 - 4.0,
            "No frames available to plot traffic timeline.",
            font="F1",
            size=8.5,
            rgb=(0.45, 0.51, 0.59),
        )
        pdf.move_down(chart_box_h + 10.0)
        return

    plot_l = _MARGIN_L + 46.0
    plot_r = _PAGE_W - _MARGIN_R - 14.0
    plot_b = box_bottom + 26.0
    plot_t = box_top - 22.0
    plot_w = plot_r - plot_l
    plot_h = plot_t - plot_b

    max_val = max(b[2] for b in bars)
    y_max = max(1, max_val)

    # Horizontal gridlines and Y ticks (4 steps)
    for step in range(5):
        frac = step / 4.0
        gy = plot_b + frac * plot_h
        tick_val = int(round(y_max * frac))
        pdf.line(plot_l, gy, plot_r, gy, stroke_rgb=(0.87, 0.90, 0.94), line_width=0.45)
        pdf.text_right(plot_l - 6.0, gy - 2.5, f"{tick_val:,}", font="F3", size=7.0, rgb=(0.40, 0.46, 0.55))

    # Axes
    pdf.line(plot_l, plot_b, plot_l, plot_t, stroke_rgb=(0.48, 0.55, 0.64), line_width=0.7)
    pdf.line(plot_l, plot_b, plot_r, plot_b, stroke_rgb=(0.48, 0.55, 0.64), line_width=0.7)

    # Bars
    n_bars = len(bars)
    slot_w = plot_w / n_bars
    bar_w = max(2.0, min(28.0, slot_w * 0.72))
    bar_pad = (slot_w - bar_w) / 2.0

    for i, (_start_s, _end_s, f_cnt, e_cnt) in enumerate(bars):
        bx = plot_l + i * slot_w + bar_pad
        if f_cnt > 0:
            fh = max(1.0, (f_cnt / y_max) * plot_h)
            pdf.rect(bx, plot_b, bar_w, fh, fill_rgb=(0.043, 0.455, 0.871))
        if e_cnt > 0:
            eh = max(2.0, (e_cnt / y_max) * plot_h)
            pdf.rect(bx, plot_b, bar_w, min(eh, plot_h), fill_rgb=(0.863, 0.149, 0.149))

    # X-axis labels (start, mid, end)
    start_lbl = f"{bars[0][0]:.2f}s"
    end_t = max(summary.duration_s, bars[-1][1])
    mid_lbl = f"{end_t / 2.0:.2f}s"
    end_lbl = f"{end_t:.2f}s"
    pdf.text(plot_l, plot_b - 13.0, start_lbl, font="F3", size=7.0, rgb=(0.35, 0.42, 0.50))
    pdf.text(plot_l + plot_w / 2.0 - 14.0, plot_b - 13.0, mid_lbl, font="F3", size=7.0, rgb=(0.35, 0.42, 0.50))
    pdf.text_right(plot_r, plot_b - 13.0, end_lbl, font="F3", size=7.0, rgb=(0.35, 0.42, 0.50))

    bucket_span = bars[0][1] - bars[0][0]
    pdf.text(
        _MARGIN_L + 10.0,
        box_top - 13.0,
        f"{n_bars} bucket(s)  |  ~{bucket_span:.2f}s / bucket  |  Peak bucket: {max_val:,} frames",
        font="F1",
        size=7.2,
        rgb=(0.36, 0.43, 0.52),
    )

    pdf.move_down(chart_box_h + 10.0)


def _draw_top_ids_table(pdf: _PdfBuilder, summary: LogAnalysisSummary) -> None:
    _draw_section_heading(
        pdf,
        f"Top CAN IDs & Interval Timing (Top {min(len(summary.top_ids), TOP_IDS_LIMIT)} of {summary.unique_id_count:,})",
        "Sorted by frame count; interval metrics computed from strictly positive observed inter-frame deltas (ms)",
    )

    if not summary.top_ids:
        pdf.ensure_space(22.0)
        pdf.text(_MARGIN_L, pdf.current_y - 10.0, "No CAN IDs observed in the scanned log.", font="F1", size=8.5, rgb=(0.42, 0.47, 0.55))
        pdf.move_down(20.0)
        return

    # Column widths sum exactly to 532.0 pt
    cols = [
        ("Ch", 36.0, False),
        ("ID Hex", 64.0, False),
        ("Dir", 24.0, False),
        ("DBC Message", 104.0, False),
        ("Count", 42.0, True),
        ("Share%", 36.0, True),
        ("Avg Hz", 38.0, True),
        ("Min ms", 38.0, True),
        ("Mean ms", 40.0, True),
        ("Max ms", 40.0, True),
        ("Sigma", 38.0, True),
        ("DLC", 32.0, True),
    ]
    header_h = 16.0
    row_h = 13.5

    def draw_header() -> None:
        hy = pdf.current_y - header_h
        pdf.rect(_MARGIN_L, hy, _CONTENT_W, header_h, fill_rgb=(0.086, 0.125, 0.196))
        cx = _MARGIN_L
        for title, width, right in cols:
            if right:
                pdf.text_right(cx + width - 4.0, hy + 5.0, title, font="F2", size=6.8, rgb=(0.94, 0.96, 0.99))
            else:
                pdf.text(cx + 3.0, hy + 5.0, title, font="F2", size=6.8, rgb=(0.94, 0.96, 0.99))
            cx += width
        pdf.move_down(header_h)

    pdf.ensure_space(header_h + row_h * 2.0)
    draw_header()

    for idx, row in enumerate(summary.top_ids):
        if pdf.ensure_space(row_h + 4.0):
            draw_header()
        ry = pdf.current_y - row_h
        bg = (0.968, 0.976, 0.986) if idx % 2 == 1 else (1.0, 1.0, 1.0)
        pdf.rect(_MARGIN_L, ry, _CONTENT_W, row_h, fill_rgb=bg, stroke_rgb=(0.90, 0.92, 0.95), line_width=0.35)

        values = [
            _truncate_text(str(row["channel"]), 6),
            str(row["id_hex"]),
            str(row["direction"]),
            _truncate_text(str(row["dbc_name"]), 20),
            f"{row['count']:,}",
            f"{row['share_pct']:.1f}",
            f"{row['avg_hz']:.1f}",
            _format_opt_ms(row["min_ms"]),
            _format_opt_ms(row["mean_ms"]),
            _format_opt_ms(row["max_ms"]),
            _format_opt_ms(row["std_ms"]),
            str(row["dlc"]),
        ]
        cx = _MARGIN_L
        for col_idx, ((_t, width, right), val) in enumerate(zip(cols, values)):
            font = "F3" if col_idx != 3 else "F1"
            if right:
                pdf.text_right(cx + width - 3.0, ry + 4.0, val, font=font, size=6.8, rgb=(0.12, 0.16, 0.22))
            else:
                pdf.text(cx + 3.0, ry + 4.0, val, font=font, size=6.8, rgb=(0.10, 0.14, 0.20))
            cx += width
        pdf.move_down(row_h)

    pdf.move_down(10.0)


def _draw_anomalies_section(pdf: _PdfBuilder, summary: LogAnalysisSummary) -> None:
    _draw_section_heading(
        pdf,
        f"Chronological Factual Anomalies ({len(summary.anomalies)}{'+' if summary.anomalies_truncated else ''})",
        "Observed error buckets, statistical traffic bursts, RX interval gaps, and DLC changes only (no inferred root causes)",
    )

    if not summary.anomalies:
        pdf.ensure_space(24.0)
        pdf.rect(_MARGIN_L, pdf.current_y - 22.0, _CONTENT_W, 22.0, fill_rgb=(0.945, 0.985, 0.957), stroke_rgb=(0.72, 0.89, 0.77), line_width=0.5)
        pdf.text(
            _MARGIN_L + 10.0,
            pdf.current_y - 14.0,
            "No error frames, traffic bursts, RX interval gaps, or DLC changes were observed in the scanned frames.",
            font="F1",
            size=8.2,
            rgb=(0.10, 0.36, 0.18),
        )
        pdf.move_down(30.0)
        return

    badge_colors: dict[str, tuple[tuple[float, float, float], tuple[float, float, float]]] = {
        "ERROR": ((0.992, 0.914, 0.914), (0.72, 0.11, 0.11)),
        "BURST": ((0.996, 0.949, 0.839), (0.62, 0.30, 0.04)),
        "RX_GAP": ((0.910, 0.953, 0.996), (0.06, 0.33, 0.65)),
        "DLC_CHG": ((0.935, 0.945, 0.960), (0.20, 0.27, 0.37)),
    }

    for ev in summary.anomalies:
        wrapped = _wrap_text(ev.detail, 76)
        row_h = max(16.0, 6.0 + len(wrapped) * 10.5)
        pdf.ensure_space(row_h + 4.0)
        ry = pdf.current_y - row_h

        pdf.line(_MARGIN_L, ry, _PAGE_W - _MARGIN_R, ry, stroke_rgb=(0.91, 0.93, 0.96), line_width=0.4)
        pdf.text(_MARGIN_L + 2.0, pdf.current_y - 11.5, f"t={ev.rel_t:7.3f}s", font="F3", size=7.5, rgb=(0.30, 0.36, 0.45))

        fill_rgb, text_rgb = badge_colors.get(ev.category, ((0.93, 0.95, 0.97), (0.20, 0.25, 0.32)))
        pdf.rect(_MARGIN_L + 66.0, pdf.current_y - 14.0, 48.0, 11.5, fill_rgb=fill_rgb)
        pdf.text(_MARGIN_L + 70.0, pdf.current_y - 11.0, ev.category, font="F2", size=6.8, rgb=text_rgb)

        dy = pdf.current_y - 11.5
        for line in wrapped:
            pdf.text(_MARGIN_L + 122.0, dy, line, font="F1", size=7.8, rgb=(0.12, 0.16, 0.22))
            dy -= 10.5

        pdf.move_down(row_h + 2.0)

    if summary.anomalies_truncated:
        pdf.ensure_space(18.0)
        pdf.text(
            _MARGIN_L,
            pdf.current_y - 10.0,
            f"Display capped at first {MAX_ANOMALIES_TOTAL} chronological anomalies.",
            font="F1",
            size=7.8,
            rgb=(0.45, 0.50, 0.58),
        )
        pdf.move_down(16.0)


def render_pdf_report(
    summary: LogAnalysisSummary,
    *,
    include_timeline: bool = True,
    include_top_ids: bool = True,
    include_anomalies: bool = True,
) -> bytes:
    """Render a ``LogAnalysisSummary`` into multi-page PDF 1.4 bytes."""
    footer_label = f"MacVector CAN Log Analysis  |  {_truncate_text(summary.filename, 48)}"
    pdf = _PdfBuilder(doc_title=summary.title, footer_label=footer_label)

    _draw_header_banner(pdf, summary)
    _draw_executive_summary(pdf, summary)

    if include_timeline:
        _draw_timeline_chart(pdf, summary)
    if include_top_ids:
        _draw_top_ids_table(pdf, summary)
    if include_anomalies:
        _draw_anomalies_section(pdf, summary)

    return pdf.finalize()


def generate_pdf_report_from_log(
    path: Path,
    *,
    filename: str,
    title: str | None = None,
    notes: str | None = None,
    channel: str | None = None,
    bitrate: int | None = None,
    include_timeline: bool = True,
    include_top_ids: bool = True,
    include_anomalies: bool = True,
    max_frames: int = DEFAULT_MAX_FRAMES,
    channel_dbc_ids: dict[str, list[str]] | None = None,
    dbc_engine: DbcEngine | None = None,
) -> tuple[bytes, str]:
    """Analyze a local recording read-only and return ``(pdf_bytes, attachment_filename)``."""
    summary = analyze_log_for_report(
        path,
        filename=filename,
        title=title,
        notes=notes,
        channel=channel,
        bitrate=bitrate,
        max_frames=max_frames,
        channel_dbc_ids=channel_dbc_ids,
        dbc_engine=dbc_engine,
    )
    pdf_bytes = render_pdf_report(
        summary,
        include_timeline=include_timeline,
        include_top_ids=include_top_ids,
        include_anomalies=include_anomalies,
    )
    return pdf_bytes, build_pdf_attachment_filename(filename)
