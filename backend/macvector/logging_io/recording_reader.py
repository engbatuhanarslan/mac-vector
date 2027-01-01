"""Read a recording that can be damaged or cut off, and say what could not be read.

The other log readers raise an error or skip silently. The offline analyses need to know whether
the data is complete, for example before they call a message missing.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
import os
from pathlib import Path
import re
import struct
from typing import Any
import zlib

import can
from can.io.blf import BLFParseError

from ..j1939 import decoder as j1939
from .recorder import BusSessionLogger
from .text_formats import TextReport, is_text_recording, iter_text_rows

_BATCH = 1024
_KEYS = ("timestamp", "channel", "direction", "arbitration_id", "data", "is_extended", "is_fd",
         "is_remote", "is_error", "bitrate_switch", "error_state_indicator")
_MAX_LINE = 65_536
_KEPT_CHARS = 512
_BLF_HEADER = 72
_BLF_MAX_OBJECT = 16 << 20
_BLF_MAX_EXPANDED = 8 << 30

_ASC_HEADER = re.compile(
    r"date\b|base\s+(hex|dec)\b|(no\s*)?internal\s+events\s+logged|(begin|end)\s+triggerblock|previous\s+log\s+file",
    re.IGNORECASE,
)
_ASC_RELATIVE = re.compile(r"base\s+(hex|dec)\s+timestamps\s+relative\b", re.IGNORECASE)
_ASC_TIME = re.compile(r"-?\d+\.\d+(?=\s|$)", re.ASCII)
_ASC_ID = re.compile(r"[0-9a-f]{1,8}x?", re.IGNORECASE | re.ASCII)
# Strict check of the fixed fields, so that a damaged line does not become a frame.
# has_frame_layout in rust_core/src/logs/text.rs is the same rule.
_ASC_FRAME = re.compile(
    r"""\s*\d+\.\d+\s+(?:
        \d{1,4}\s+(?:(?i:ErrorFrame)|[0-9a-fA-F]+[xX]?\s+(?:Rx|Tx|TxRq)\s+[dDrR](?!\S))
        |CANFD\s+\d{1,4}\s+(?:
            (?:Rx|Tx|TxRq)\s+(?:(?i:ErrorFrame)|
                [0-9a-fA-F]+[xX]?\s+(?:(?!\d+\s)\S+\s+)?[01]\s+[01]\s+[0-9a-fA-F]+\s+\d+\s+\S)
            |[0-9a-fA-F]+[xX]?\s+(?:Rx|Tx|TxRq)\s+[01]\s+[01]\s+[dDrR]\s+[0-9a-fA-F]+(?!\S)
        )
    )""",
    re.ASCII | re.VERBOSE,
)


@dataclass
class ReadReport(TextReport):
    """Filled while the recording is read."""

    # Each time is the time since the previous event. The readers return it as it is, because one
    # damaged line would make every converted time after it wrong.
    relative_times: bool = False
    # Trigger block changes between two frames. While reading, it is also the block of the last frame.
    recording_pause_count: int = 0

    def as_dict(self) -> dict[str, Any]:
        out = {
            "incomplete": self.incomplete_reason is not None,
            "incomplete_reason": self.incomplete_reason,
            "skipped_line_count": self.skipped_line_count,
            "first_skipped_line": self.first_skipped_line,
            "relative_times": self.relative_times,
            "recording_pause_count": self.recording_pause_count,
        }
        if self.source is not None:  # Only .trc and .log files.
            out["source"] = self.source.as_dict()
        return out

    def source_notes(self) -> list[str]:
        return self.source.notes() if self.source is not None else []

    def messages(self) -> list[str]:
        out = super().messages()
        if self.relative_times:
            out.insert(
                self.incomplete_reason is not None,
                "The times in this file are relative to the previous event. They are not converted, "
                "so times, intervals and rates in this result are wrong.",
            )
        return out


def iter_recording(path: Path, report: ReadReport) -> Iterator[dict[str, Any]]:
    """Yield the readable frames of a recording and fill ``report``.

    Raises ValueError with a message for the user when nothing in the file can be trusted.
    The result does not depend on the optional Rust module.
    """
    kind = path.suffix.lower()
    if kind in (".asc", ".blf", ".csv") and path.stat().st_size == 0:
        raise ValueError("The recording is empty.")
    if kind == ".asc":
        yield from _iter_asc(path, report)
    elif kind == ".blf":
        yield from _iter_blf(path, report)
    elif is_text_recording(path):
        for _, row in iter_text_rows(path, report):
            yield dict(zip(_KEYS, row))
    else:
        yield from BusSessionLogger.iter_log_frames(path)


def iter_frames(path: Path) -> tuple[Iterator[dict[str, Any]], ReadReport | None]:
    """Give the frames for a reader that has no read report for ASC, BLF and CSV.

    The report is only there for .trc and .log files. It is complete after the last frame.
    """
    if not is_text_recording(path):
        return BusSessionLogger.iter_log_frames(path), None
    report = ReadReport()
    return iter_recording(path, report), report


def _valid(frame: dict[str, Any]) -> bool:
    return (
        abs(frame["timestamp"]) <= 1e12 and 0 <= frame["arbitration_id"] <= 0x1FFFFFFF and len(frame["data"]) <= 64
    )


def _from_message(m: can.Message) -> dict[str, Any]:
    return {
        "timestamp": float(m.timestamp),
        "channel": f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1",
        "direction": "Rx" if m.is_rx else "Tx",
        "arbitration_id": m.arbitration_id,
        "data": bytes(m.data),
        "is_extended": m.is_extended_id,
        "is_fd": m.is_fd,
        "is_remote": m.is_remote_frame,
        "is_error": m.is_error_frame,
        "bitrate_switch": m.bitrate_switch,
        "error_state_indicator": m.error_state_indicator,
    }


# --- ASC -----------------------------------------------------------------------------------------


def classify_asc_line(line: str) -> str:
    """Say what a line without a readable frame is: blank, comment, header, event or damaged.

    The format has many event types, so a line with a valid time counts as an event unless it
    looks like a CAN frame.
    """
    text = line.strip()
    if "\0" in text:
        return "damaged"
    if not text:
        return "blank"
    if text.startswith("//"):
        return "comment"
    if _ASC_HEADER.match(text):
        return "header"
    time = _ASC_TIME.match(text)
    if time is None:
        return "damaged"
    fields = text[time.end():].split(None, 4)
    if not fields or fields[0].upper() == "CANFD":
        return "damaged"
    directed = len(fields) > 2 and fields[2].lower() in ("rx", "tx", "txrq")
    marked = len(fields) > 3 and fields[3].lower() in ("d", "r")
    if directed and marked:
        return "damaged"
    if fields[0].isdecimal() and (len(fields) == 1 or directed or marked or _ASC_ID.fullmatch(fields[1])):
        return "damaged"
    return "event"


class _AscNotes:
    """Collects the lines that gave no frame."""

    def __init__(self, report: ReadReport) -> None:
        self.report = report
        self.recognised = False
        self.in_block = False
        self._marker_seen = False
        self._frame_since_marker = False
        self._pause_pending = False

    def frame(self) -> None:
        """Note a frame, before it is given to the caller."""
        self.recognised = True
        if self._pause_pending:
            self.report.recording_pause_count += 1
            self._pause_pending = False
        self._frame_since_marker = True

    def skipped(self, number: int, line: str) -> None:
        kind = classify_asc_line(line)
        if kind == "damaged":
            self.report.skipped_line_count += 1
            if self.report.first_skipped_line is None:
                self.report.first_skipped_line = number
        elif kind in ("header", "event"):
            self.recognised = True
            words = line.lower().split(None, 2)
            if kind == "header" and words[1:2] and words[1].startswith("triggerblock"):
                self._block_marker(words[0] == "begin")
            elif kind == "header" and _ASC_RELATIVE.match(line.strip()):
                self.report.relative_times = True

    def _block_marker(self, begin: bool) -> None:
        # Frames in front of the first "Begin" belong to the first block.
        if self._frame_since_marker and (self._marker_seen or not begin):
            self._pause_pending = True
            self._frame_since_marker = False
        self._marker_seen = True
        self.in_block = begin

    def finish(self) -> None:
        if not self.recognised:
            raise ValueError("The file is not a readable ASC recording. No line in it is a CAN log entry.")
        if self.in_block:
            self.report.incomplete_reason = (
                "the end marker is missing, so the recording was cut off or is still running."
            )


class _AscLines:
    """Gives lines to python-can and remembers each line that gave no frame."""

    def __init__(self, file: Any, notes: _AscNotes) -> None:
        self._file, self._notes = file, notes
        self._number, self._line = 0, ""
        self.used = True

    def __iter__(self) -> _AscLines:
        return self

    def __next__(self) -> str:
        self.flush()
        raw = self._file.readline(_MAX_LINE + 1)
        if not raw:
            raise StopIteration
        self._number += 1
        self.used = False
        if len(raw) > _MAX_LINE:
            while raw and not raw.endswith(b"\n"):
                raw = self._file.readline(_MAX_LINE + 1)
            self._line = "\0"
        else:
            self._line = raw.decode("utf-8", "replace")
            if self._line.lstrip()[:4].lower() == "base":
                self._line = self._line.lower()  # python-can rejects "base HEX".
        return self._line

    def has_frame_layout(self) -> bool:
        # Python reads "-0" as a number and Rust does not.
        return _ASC_FRAME.match(self._line) is not None and re.search(r"\s-0", self._line) is None

    def flush(self) -> None:
        if not self.used:
            self._notes.skipped(self._number, self._line[:_KEPT_CHARS])
            self.used = True

    def close(self) -> None:
        self._file.close()


def _iter_asc(path: Path, report: ReadReport) -> Iterator[dict[str, Any]]:
    notes = _AscNotes(report)
    native = getattr(j1939._rust_core, "LogReader", None)
    if hasattr(native, "take_skipped"):
        reader = native(str(path), True)
        while True:
            rows = reader.read_batch(_BATCH)
            skipped = reader.take_skipped()
            if not rows and not skipped:
                break
            done = 0
            for number, line, before in [*skipped, (0, "", len(rows))]:
                for row in rows[done:before]:
                    notes.frame()
                    yield dict(zip(_KEYS, row))
                done = before
                notes.skipped(number, line)
    else:
        with path.open("rb") as file:
            lines = _AscLines(file, notes)
            for message in can.ASCReader(lines):
                frame = _from_message(message)
                if lines.has_frame_layout() and _valid(frame):
                    lines.used = True
                    notes.frame()
                    yield frame
            lines.flush()
    notes.finish()


# --- BLF -----------------------------------------------------------------------------------------


@dataclass
class _BlfLayout:
    cut: bool
    clean: bool


def _scan_blf(path: Path) -> _BlfLayout:
    """Walk the container headers only. Damage inside is found later, by the reader that reaches it."""
    size = path.stat().st_size
    with path.open("rb") as file:
        header = file.read(_BLF_HEADER)
        if len(header) >= 4 and not any(header):
            raise ValueError("The BLF recording has no header. It was not closed or is still running.")
        if header[:4] != b"LOGG"[:len(header)] or len(header) < 4:
            raise ValueError("The file is not a BLF recording.")
        if len(header) < _BLF_HEADER:
            raise ValueError("The BLF recording is cut off inside its header. Nothing in it can be read.")
        header_size = struct.unpack_from("<L", header, 4)[0]
        if not _BLF_HEADER <= header_size <= 65_536:
            raise ValueError("The BLF recording has a damaged header.")
        if size < header_size:
            raise ValueError("The BLF recording is cut off inside its header. Nothing in it can be read.")
        # Up to three bytes of padding can be absent at the end of a complete file.
        cut = struct.unpack_from("<Q", header, 16)[0] > size + 3
        # The Rust reader accepts start times that Python cannot show as a date.
        year, millisecond = struct.unpack_from("<H12xH", header, 40)
        plain_time = year <= 9999 and millisecond <= 999
        position = header_size
        while position < size:
            file.seek(position)
            head = file.read(16)
            if len(head) < 16:
                return _BlfLayout(cut=True, clean=False)
            length = struct.unpack_from("<L", head, 8)[0]
            if head[:4] != b"LOBJ" or not 16 <= length <= _BLF_MAX_OBJECT:
                break
            if position + length > size:
                return _BlfLayout(cut=True, clean=False)
            position += length + length % 4
        return _BlfLayout(cut=cut, clean=not cut and plain_time and position <= size)


def _iter_blf(path: Path, report: ReadReport) -> Iterator[dict[str, Any]]:
    layout = _scan_blf(path)
    if layout.cut:
        report.incomplete_reason = "the file ends too early. Only the part before the end was read."
    native = getattr(j1939._rust_core, "LogReader", None)
    try:
        if native is not None and layout.clean:
            yield from BusSessionLogger.iter_log_frames(path)
        else:
            yield from _iter_blf_containers(path, layout.cut)
    except (BLFParseError, struct.error, zlib.error, ValueError) as exc:
        raise ValueError("The BLF recording is damaged and cannot be read.") from exc


def _iter_blf_containers(path: Path, cut: bool) -> Iterator[dict[str, Any]]:
    """Read BLF data with the same checks as the Rust reader. A cut file may end anywhere."""
    with can.BLFReader(str(path)) as reader:
        size = os.fstat(reader.file.fileno()).st_size
        expanded = 0
        while head := reader.file.read(16):
            if len(head) < 16:
                break
            length, kind = struct.unpack_from("<LL", head, 8)
            if head[:4] != b"LOBJ" or not 16 <= length <= _BLF_MAX_OBJECT:
                raise ValueError("Invalid BLF container")
            last_part = reader.file.tell() + length - 16 > size
            body = reader.file.read(length - 16)
            reader.file.read(length % 4)
            if kind != 10:
                continue
            if len(body) < 16:
                if last_part:
                    break
                raise ValueError("Short BLF container")
            method, count = struct.unpack_from("<H6xL", body)
            expanded += count
            if count > _BLF_MAX_OBJECT or expanded > _BLF_MAX_EXPANDED:
                raise ValueError("BLF expansion limit exceeded")
            if method == 0:
                data = body[16:]
            elif method == 2:
                stream = zlib.decompressobj()
                data = stream.decompress(body[16:], count + 1)
                if not stream.eof and not last_part:
                    raise ValueError("Incomplete BLF compression")
            else:
                raise ValueError("Unsupported BLF compression")
            if len(data) != count and not (last_part and len(data) < count):
                raise ValueError("BLF expansion size mismatch")
            for message in reader._parse_container(data):
                frame = _from_message(message)
                if not _valid(frame):
                    raise ValueError("Invalid CAN frame")
                yield frame
        if not cut and (len(reader._tail) > 7 or any(reader._tail)):
            raise ValueError("Truncated BLF object")
