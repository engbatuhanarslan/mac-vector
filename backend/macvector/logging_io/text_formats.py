"""Import of PEAK TRC (.trc) and SocketCAN candump (.log) recordings. Both are read only.

python-can 4.7 has readers for both formats. They are not used, because they drop or misread lines
without a report: "123#112" gives the bytes 11 02, a TRC file with an unknown version is read as
version 1.0, and a bad number stops the reading. Here a line is a frame only if all of it is valid.
Every other line is counted. The tests compare this reader with python-can on undamaged files.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta
import os
from pathlib import Path
import re
from threading import Lock
from typing import Any

TEXT_FORMATS = ("trc", "log")
MAX_TEXT_CHANNELS = 16

_MAX_LINE = 65_536
_SNIFF_BYTES = 1 << 20
_SNIFF_LINES = 2_000
_SCAN_BLOCK = 4 << 20
# Times below this are counted from the start of the recording. As a date it is March 1973.
_EPOCH_MIN = 1e8
_FD_LENGTHS = (0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64)

_Row = tuple[float, str, str, int, bytes, bool, bool, bool, bool, bool, bool]
# What a line is: "frame", "undirected" (a frame without Rx or Tx), "comment", "other" (status or
# event), "unsupported" (a frame type this app does not have), "loss", "damaged" or "restart".
_Parsed = tuple[_Row | None, str]


@dataclass
class TextDetails:
    """What is special about a text recording. Part of the read report."""

    layout: str
    time_base: str
    recording_start: str | None = None
    # App channel to the name in the file. None if the file does not name a channel.
    channel_names: dict[str, str | None] = field(default_factory=dict)
    undirected_frame_count: int = 0
    other_line_count: int = 0
    unsupported_frame_count: int = 0
    loss_report_count: int = 0
    clock_changed: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "layout": self.layout,
            "time_base": self.time_base,
            "recording_start": self.recording_start,
            "channel_names": dict(self.channel_names),
            "undirected_frame_count": self.undirected_frame_count,
            "other_line_count": self.other_line_count,
            "unsupported_frame_count": self.unsupported_frame_count,
            "loss_report_count": self.loss_report_count,
            "notes": self.notes(),
        }

    def messages(self) -> list[str]:
        """Reasons why frames of the bus are missing in the result."""
        out = []
        if self.unsupported_frame_count:
            out.append(
                f"{self.unsupported_frame_count} CAN XL or long J1939 frame(s) were not read, "
                "because MacVector does not support them."
            )
        if self.loss_report_count:
            out.append(f"The file says {self.loss_report_count} time(s) that frames were lost during the recording.")
        return out

    def notes(self) -> list[str]:
        """Facts about the format. They do not make the result incomplete."""
        out = ["This format has no end marker. If the file was cut at the end of a line, this cannot be seen."]
        if self.undirected_frame_count:
            out.append(
                f"The file gives no direction for {self.undirected_frame_count} frame(s). They are shown as Rx."
            )
        if None in self.channel_names.values():
            out.append("The file does not name a channel. All frames are shown on CAN1.")
        if self.clock_changed:
            out.append("The clock of the recording computer changed during the recording.")
        if self.other_line_count:
            out.append(f"{self.other_line_count} status or event line(s) are not shown.")
        return out


@dataclass
class TextReport:
    """What could not be read. Filled while the recording is read."""

    incomplete_reason: str | None = None
    skipped_line_count: int = 0
    first_skipped_line: int | None = None
    source: TextDetails | None = None

    def messages(self) -> list[str]:
        out = []
        if self.incomplete_reason is not None:
            out.append(f"The recording is incomplete: {self.incomplete_reason}")
        if self.skipped_line_count:
            lines = "line was" if self.skipped_line_count == 1 else "lines were"
            out.append(
                f"{self.skipped_line_count} damaged {lines} skipped, first at line {self.first_skipped_line}."
            )
        return out + (self.source.messages() if self.source else [])

    @property
    def frames_missing(self) -> bool:
        source = self.source
        return bool(self.skipped_line_count or source and (source.unsupported_frame_count or source.loss_report_count))


# --- candump -------------------------------------------------------------------------------------

_HH = rb"[0-9A-Fa-f]{2}"
_FD_DATA = b"|".join(rb"(?:%s){%d}" % (_HH, n) for n in reversed(_FD_LENGTHS))
# The whole line has to match, so the channel scan and the reader always agree.
_CANDUMP_LINE = re.compile(
    rb"^\((\d{1,12}\.\d{6}(?:\d{3})?)\) {1,40}([!-~]{1,32}) "
    rb"(?:([0-7][0-9A-Fa-f]{2})|([0-3][0-9A-Fa-f]{7}))#"
    rb"(?:#([0-9A-Fa-f])(%s)|(R)(?:[0-8]|8_[9A-Fa-f])?|((?:%s){0,8})(?:_[9A-Fa-f])?)"
    rb"(?: ([RT]))?[ \t]*\r?$" % (_FD_DATA, _HH),
    re.MULTILINE,
)
_CANDUMP_XL = re.compile(
    rb"\(\d+\.\d+\) +\S+ +[0-9A-F]{5}#[0-9A-F]{2}:[0-9A-F]{2}:[0-9A-F]{8}#(?:[0-9A-F]{2})+(?: [RT])?\s*", re.IGNORECASE
)
_CANDUMP_LOSS = re.compile(rb"DROPCOUNT: dropped \d+ CAN frames? on ")
_CANDUMP_DATE = re.compile(rb"\s*\(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d")
_CANDUMP_SCREEN = re.compile(
    rb"\s*(?:\([^)]*\)\s+)?\S+\s+(?:(?:RX|TX)\s+[-BEP ]+\s+)?[0-9A-F]{3,8}\s+\[\s*\d+\]", re.IGNORECASE
)


def map_channels(names: set[str]) -> dict[str, str]:
    """Give each interface its own app channel: can0 is CAN1, can1 is CAN2.

    Other names take the channel of their last number if it is free, else the first free one. The
    result depends only on the names, so every reader of a file gets the same channels.
    """
    if len(names) > MAX_TEXT_CHANNELS:
        raise ValueError(
            f"The recording has {len(names)} interfaces. MacVector can read up to {MAX_TEXT_CHANNELS}."
        )
    result: dict[str, str] = {}
    free = set(range(1, MAX_TEXT_CHANNELS + 1))

    def wanted(name: str) -> int:
        number = re.search(r"\d{1,4}\Z", name)
        return int(number.group()) + 1 if number else 0

    plain = [name for name in names if re.fullmatch(r"can(0|[1-9]\d*)", name)]
    others = names.difference(plain)
    for group in (plain, others):
        for name in sorted(group, key=lambda n: (wanted(n), n)):
            number = wanted(name) if wanted(name) in free else min(free)
            free.remove(number)
            result[name] = f"CAN{number}"
    return result


@dataclass
class _CandumpScan:
    names: set[str] = field(default_factory=set)
    first: float | None = None
    last: float = 0.0
    steps: int = 0
    steps_back: int = 0
    clock_changed: bool = False

    def add(self, found: list[tuple[bytes, ...]]) -> None:
        last = self.last
        if self.first is None and found:
            self.first = last = float(found[0][0])
        back = 0
        names = set()
        for item in found:
            time = float(item[0])
            names.add(item[1])
            if time < last:
                back += 1
            if abs(time - last) > 1e7:
                self.clock_changed = True
            last = time
        self.names.update(name.decode("ascii") for name in names)
        if len(self.names) > 1000:  # Keeps the memory small for a file with random names.
            raise ValueError(
                f"The recording has more than 1000 interfaces. MacVector can read up to {MAX_TEXT_CHANNELS}."
            )
        self.last = last
        self.steps += len(found)
        self.steps_back += back


def _scan_candump(path: Path) -> _CandumpScan:
    """Read the whole file once. Channels must be known before the first frame is given out."""
    scan = _CandumpScan()
    rest = b""
    with path.open("rb") as file:
        while block := file.read(_SCAN_BLOCK):
            block = rest + block
            end = block.rfind(b"\n") + 1
            scan.add(_CANDUMP_LINE.findall(block, 0, end))
            rest = block[end:]
            if len(rest) > _MAX_LINE:
                rest = b"\0"  # Too long for a frame. The mark keeps its last part from looking like one.
    if (match := _CANDUMP_LINE.match(rest)) and match.group(9):
        scan.add([match.groups()])
    return scan


class _Candump:
    layout = "candump log"

    def __init__(self, path: Path) -> None:
        scan = _scan_candump(path)
        first = scan.first if scan.first is not None else 0.0
        self.time_base = "epoch" if first >= _EPOCH_MIN else "recording_start"
        if self.time_base != "epoch" and scan.steps_back >= 3 and scan.steps_back * 10 > scan.steps:
            raise ValueError(
                "The times in this candump file go back again and again, so they look like time differences "
                "(candump -t d). Record with \"candump -l\" to get usable times."
            )
        self.recording_start = None
        self.clock_changed = scan.clock_changed
        self.channels = map_channels(scan.names)
        self.data_offset = 0
        self.data_line = 1
        self._by_name = {name.encode("ascii"): channel for name, channel in self.channels.items()}

    def channel_names(self) -> dict[str, str | None]:
        return {channel: name for name, channel in sorted(self.channels.items(), key=lambda x: int(x[1][3:]))}

    def parse(self, raw: bytes) -> _Parsed:
        match = _CANDUMP_LINE.match(raw)
        if match is None:
            return None, _candump_other(raw)
        time, name, std, ext, flags, fd_data, remote, data, direction = match.groups()
        # Without a line end, more data bytes may have followed.
        if direction is None and not raw.endswith(b"\n"):
            return None, "damaged"
        channel = self._by_name.get(name)
        if channel is None:  # The file grew after the scan.
            return None, "damaged"
        shown = "Tx" if direction == b"T" else "Rx"
        kind = "frame" if direction else "undirected"
        arb = int(std or ext, 16)
        if ext and arb & 0x20000000:
            # The ID holds error flags here and not a CAN ID.
            return (float(time), channel, shown, 0, b"", False, False, False, True, False, False), kind
        bits = int(flags, 16) if flags else 0
        payload = bytes.fromhex((fd_data if flags else data or b"").decode("ascii"))
        return (float(time), channel, shown, arb, payload, ext is not None, flags is not None,
                remote is not None, False, bool(bits & 1), bool(bits & 2)), kind


def _candump_other(raw: bytes) -> str:
    if not raw.strip():
        return "comment"
    if _CANDUMP_LOSS.match(raw):
        return "loss"
    return "unsupported" if _CANDUMP_XL.fullmatch(raw) else "damaged"


def _candump_kind(raw: bytes) -> str:
    return "frame" if _CANDUMP_LINE.match(raw) else _candump_other(raw)


def _check_candump(path: Path) -> None:
    lines = _first_lines(path)
    if _mostly_readable(lines, _candump_kind):
        return
    hint = "Record with \"candump -l\" or \"candump -L\" and import that file."
    # A short part is enough here. These patterns are slow on a very long line.
    lines = [line[:200] for line in lines]
    if any(_CANDUMP_DATE.match(line) for line in lines):
        raise ValueError(f"This candump file has dates as times, which MacVector cannot read. {hint}")
    if any(_CANDUMP_SCREEN.match(line) for line in lines):
        raise ValueError(f"This file holds the screen output of candump and not its log format. {hint}")
    raise ValueError("The file is not a candump recording. MacVector reads .log files only in the candump log format.")


# --- TRC -----------------------------------------------------------------------------------------

_TRC_VERSIONS = ("1.0", "1.1", "1.2", "1.3", "2.0", "2.1")
_TRC_COLUMNS = re.compile(r"(?:N,)?O,T,(?:B,)?I,d,(?:R,)?[lL],D")
_TRC_RESTART = re.compile(rb";\s*(?:\$FILEVERSION|\$STARTTIME|Start time:)", re.IGNORECASE)
_TRC_START = datetime(1899, 12, 30)
_TRC_FD_TYPES = {b"FD": (False, False), b"FB": (True, False), b"FE": (False, True), b"BI": (True, True)}
_OVERRUN = 0x2


class _Trc:
    time_base = "recording_start"
    clock_changed = False

    def __init__(self, path: Path) -> None:
        version: str | None = None
        columns: str | None = None
        self.recording_start: str | None = None
        from_python_can = False
        self.data_offset = 0
        self.data_line = 1
        with path.open("rb") as file:
            while raw := file.readline(_MAX_LINE):
                line = raw.removeprefix(b"\xef\xbb\xbf").strip() if self.data_offset == 0 else raw.strip()
                if line and not line.startswith(b";") or self.data_offset > _SNIFF_BYTES:
                    break
                self.data_offset += len(raw)
                self.data_line += 1
                text = line.decode("latin-1")
                key, _, value = text.partition("=")
                key = key.upper().replace(" ", "")
                if key == ";$FILEVERSION":
                    version = value.strip()
                elif key == ";$COLUMNS":
                    columns = value.replace(" ", "")
                elif key == ";$STARTTIME":
                    self.recording_start = _trc_start(value)
                from_python_can |= "Generated by python-can" in text
        self.has_version = version is not None
        version = version or "1.0"  # Only version 1.0 has no version line.
        if version not in _TRC_VERSIONS:
            raise ValueError(
                f"PEAK TRC version {version[:16]!r} is not supported. MacVector reads versions "
                f"{', '.join(_TRC_VERSIONS)}."
            )
        self.layout = f"TRC {version}"
        self.major = version[0]
        if self.major == "2" and (columns is None or not _TRC_COLUMNS.fullmatch(columns)):
            raise ValueError("The TRC file has no valid $COLUMNS line, so its columns are not known.")
        columns = {"1.0": "N,O,I,L,D", "1.1": "N,O,T,I,L,D", "1.2": "N,O,B,T,I,L,D",
                   "1.3": "N,O,B,T,I,R,L,D"}.get(version, columns) or ""
        self.has_bus = "B" in columns
        # python-can writes 29-bit IDs with at least seven digits. PEAK always writes eight.
        long_id = b"{7,8}" if from_python_can else b"{8}"
        parts = {
            "N": rb"\d+\)" if self.major == "1" else rb"\d+",
            "O": rb"(?P<time>\d{1,15}(?:\.\d+)?)",
            "T": rb"(?P<type>Rx|Tx|Warng|Error)" if self.major == "1" else rb"(?P<type>DT|FD|FB|FE|BI|RR)",
            "B": rb"(?P<bus>\d{1,2})",
            "I": rb"(?:(?P<std>0[0-7][0-9A-Fa-f]{2})|(?P<ext>[0-9A-Fa-f]%s))" % long_id,
            "d": rb"(?P<dir>Rx|Tx)",
            "R": rb"(?:-|[0-9A-Fa-f]{1,3})",
            "L": rb"(?P<length>\d{1,4})",
            "l": rb"(?P<length>\d{1,4})",
            "D": rb"(?P<data>\S.*)",
        }
        names = columns.split(",")
        self._length_is_code = "L" in names
        body = rb"\s+".join(parts[name] for name in names[:-1])
        self._frame = re.compile(rb"\s*" + body + rb"(?:\s+" + parts["D"] + rb")?\s*")
        # These lines have empty or "-" fields, so only the fields before them are fixed.
        front = rb"\s*(?:\d+\s+)?" if "N" in names else rb"\s*"
        self._event = re.compile(front + parts["O"] + rb"\s+(?P<type>ER|ST|EC|EV)(?:\s+(?P<rest>.*))?", re.DOTALL)

    def channel_names(self) -> dict[str, str | None]:
        return {} if self.has_bus else {"CAN1": None}

    def parse(self, raw: bytes) -> _Parsed:
        match = self._frame.fullmatch(raw)
        if match is None:
            return self._parse_other(raw)
        found = match.groupdict()
        channel = self._channel(found.get("bus"))
        if channel is None:
            return None, "damaged"
        time = float(found["time"]) / 1000
        ident = int(found["std"] or found["ext"], 16)
        length = int(found["length"])
        text = (found["data"] or b"").strip()
        if self.major == "1":
            return self._parse_v1(found, time, channel, ident, length, text)
        kind = found["type"]
        if ident > 0x1FFFFFFF:
            return None, "damaged"
        tail = (found["ext"] is not None, kind in _TRC_FD_TYPES, kind == b"RR", False,
                *_TRC_FD_TYPES.get(kind, (False, False)))
        shown = found["dir"].decode("ascii")
        if kind == b"RR":
            return (None, "damaged") if text or length > 8 else ((time, channel, shown, ident, b"", *tail), "frame")
        data = _hex(text)
        if data is None:
            return None, "damaged"
        if kind == b"DT":
            return _classic((time, channel, shown, ident, data, *tail), length, "frame")
        if self._length_is_code:
            length = _FD_LENGTHS[length] if length < len(_FD_LENGTHS) else -1
        if len(data) != length or length not in _FD_LENGTHS:
            return None, "damaged"
        return (time, channel, shown, ident, data, *tail), "frame"

    def _channel(self, bus: bytes | None) -> str | None:
        if not self.has_bus:
            return "CAN1"
        return f"CAN{int(bus)}" if bus and bus.isdigit() and 1 <= int(bus) <= MAX_TEXT_CHANNELS else None

    def _parse_v1(self, found: dict[str, Any], time: float, channel: str, ident: int, length: int,
                  text: bytes) -> _Parsed:
        kind = found.get("type")
        if kind is None:  # Version 1.0 has no type column.
            if ident == 0xFFFFFFFF:
                kind = b"Warng"
            elif text.startswith(b"ERROR"):
                kind, text = b"Error", text[5:].strip()
        if kind == b"Warng":
            code = b"".join(text.split()[:length])
            if ident != 0xFFFFFFFF or length not in (2, 4) or not re.fullmatch(rb"[0-9A-Fa-f]+", code):
                return None, "damaged"
            return None, "loss" if int(code, 16) & _OVERRUN else "other"
        if kind == b"Error":
            data = _hex(text)
            if data is None or len(data) != 4 or length != 4:
                return None, "damaged"
            # The first byte says if the error came while sending (0) or receiving (1).
            row = (time, channel, "Tx" if data[0] == 0 else "Rx", 0, b"", False, False, False, True, False, False)
            return row, "frame" if data[0] <= 1 else "undirected"
        if ident > 0x1FFFFFFF:
            return None, "damaged"
        remote = text == b"RTR"
        data = b"" if remote else _hex(text)
        if data is None or remote and length > 8:
            return None, "damaged"
        row = (time, channel, (kind or b"Rx").decode("ascii"), ident, data, found["ext"] is not None,
               False, remote, False, False, False)
        named = "frame" if kind else "undirected"
        return (row, named) if remote else _classic(row, length, named)

    def _parse_other(self, raw: bytes) -> _Parsed:
        line = raw.strip()
        if not line or line.startswith(b";"):
            return None, "restart" if _TRC_RESTART.match(line) else "comment"
        match = self._event.fullmatch(raw) if self.major == "2" else None
        if match is None:
            return None, "damaged"
        kind = match["type"]
        if kind == b"EV":
            return None, "other"
        fields = (match["rest"] or b"").split()
        channel = self._channel(fields.pop(0) if self.has_bus and fields else None)
        # Version 2.0 leaves the ID and the length empty. Version 2.1 has "-" and the length.
        if fields[:1] == [b"-"]:
            fields.pop(0)
        direction = fields.pop(0) if fields else b""
        if fields[:1] == [b"-"]:
            fields.pop(0)
        size = {b"ER": 5, b"ST": 4, b"EC": 2}[kind]
        if len(fields) == size + 1 and fields[0] == b"%d" % size:
            fields.pop(0)
        data = _hex(b" ".join(fields))
        if channel is None or direction not in (b"Rx", b"Tx") or data is None or len(data) != size:
            return None, "damaged"
        if kind == b"ER":
            return (float(match["time"]) / 1000, channel, direction.decode("ascii"), 0, b"",
                    False, False, False, True, False, False), "frame"
        lost = kind == b"ST" and int.from_bytes(data, "big") & _OVERRUN
        return None, "loss" if lost else "other"


def _classic(row: _Row, length: int, kind: str) -> _Parsed:
    if len(row[4]) != length:
        return None, "damaged"
    return (row, kind) if length <= 8 else (None, "unsupported")


def _hex(text: bytes) -> bytes | None:
    try:
        return bytes.fromhex(text.decode("ascii"))
    except ValueError:
        return None


def _trc_start(value: str) -> str | None:
    """The header has local time without a zone, so it is given as text and never added to the times."""
    try:
        return (_TRC_START + timedelta(days=float(value), microseconds=500)).isoformat(timespec="milliseconds")
    except (ValueError, OverflowError):
        return None


def _check_trc(path: Path) -> _Trc:
    trc = _Trc(path)
    lines = _first_lines(path, trc.data_offset)
    if (trc.has_version and not lines) or _mostly_readable(lines, lambda raw: trc.parse(raw)[1]):
        return trc
    if trc.has_version:
        raise ValueError(f"The lines of this file do not have the columns of {trc.layout}.")
    raise ValueError("The file is not a readable PEAK TRC recording. It has no version line and no version 1.0 lines.")


# --- Shared --------------------------------------------------------------------------------------


def _first_lines(path: Path, offset: int = 0) -> list[bytes]:
    """Lines from the start of the data. A line end is added to the last one, which may be cut."""
    with path.open("rb") as file:
        file.seek(offset)
        block = file.read(_SNIFF_BYTES)
        if file.read(1):
            block = block[:block.rfind(b"\n") + 1]
    lines = (line for line in block.split(b"\n") if line.strip())
    return [line + b"\n" for line, _ in zip(lines, range(_SNIFF_LINES))]


def _mostly_readable(lines: list[bytes], kind_of: Callable[[bytes], str]) -> bool:
    kinds = [kind_of(line) for line in lines]
    good = sum(kind not in ("damaged", "comment", "restart") for kind in kinds)
    return good > 0 and good >= kinds.count("damaged")


_CACHE: OrderedDict[tuple[str, int, int], _Candump | _Trc] = OrderedDict()
_CACHE_LOCK = Lock()


def check_text_recording(path: Path) -> None:
    """Raise ValueError with a message for the user if the content is not the format of the suffix."""
    if path.stat().st_size == 0:
        raise ValueError("The recording is empty.")
    if path.suffix.lower() == ".trc":
        _check_trc(path)
    else:
        _check_candump(path)


def _open(path: Path) -> _Candump | _Trc:
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns)
    with _CACHE_LOCK:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
    if stat.st_size == 0:
        raise ValueError("The recording is empty.")
    if path.suffix.lower() == ".trc":
        reader: _Candump | _Trc = _check_trc(path)
    else:
        _check_candump(path)
        reader = _Candump(path)
    with _CACHE_LOCK:
        _CACHE[key] = reader
        while len(_CACHE) > 8:
            _CACHE.popitem(last=False)
    return reader


def is_text_recording(path: Path) -> bool:
    return path.suffix.lower().lstrip(".") in TEXT_FORMATS


def iter_text_rows(path: Path, report: TextReport | None = None, offset: int | None = None) -> Iterator[tuple[int, _Row]]:
    """Yield the byte offset of the line and the frame. ``offset`` starts at a line found
    before. The line numbers in the report are then wrong."""
    reader = _open(path)
    report = report if report is not None else TextReport()
    details = report.source = TextDetails(
        reader.layout, reader.time_base, reader.recording_start, reader.channel_names(),
        clock_changed=reader.clock_changed,
    )
    position = reader.data_offset if offset is None else offset
    number = reader.data_line - 1
    parse, names = reader.parse, details.channel_names
    with path.open("rb") as file:
        file.seek(position)
        while raw := file.readline(_MAX_LINE + 1):
            number += 1
            start = position
            position += len(raw)
            if len(raw) > _MAX_LINE:
                while raw and not raw.endswith(b"\n"):
                    raw = file.readline(_MAX_LINE + 1)
                    position += len(raw)
                row, kind = None, "damaged"
            else:
                row, kind = parse(raw)
                if not raw.endswith(b"\n"):
                    report.incomplete_reason = "the last line has no line end, so the file was probably cut off."
            if row is not None:
                if kind == "undirected":
                    details.undirected_frame_count += 1
                if row[1] not in names:
                    names[row[1]] = f"Bus {row[1][3:]}"
                yield start, row
            elif kind == "damaged":
                report.skipped_line_count += 1
                if report.first_skipped_line is None:
                    report.first_skipped_line = number
            elif kind == "other":
                details.other_line_count += 1
            elif kind == "unsupported":
                details.unsupported_frame_count += 1
            elif kind == "loss":
                details.loss_report_count += 1
            elif kind == "restart":
                report.incomplete_reason = (
                    f"a second recording starts at line {number}. Only the first one was read."
                )
                return
