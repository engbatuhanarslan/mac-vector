"""Bus Session Logger (.asc, .blf, .csv) and Offline Timed Replayer with optional native codecs.

PEAK .trc and candump .log files can be imported and read, but not recorded.
"""

from __future__ import annotations

import asyncio
import csv
import ctypes
import logging
import os
import re
import shutil
import time
from dataclasses import dataclass
from datetime import datetime
from itertools import islice
from pathlib import Path
from queue import Full, Queue
from threading import Lock, RLock, Thread
from typing import Any, BinaryIO, Callable, Collection, Iterator, Literal

import can

from ..j1939 import decoder as j1939
from ..timing import sleep_for, sleep_until
from .text_formats import TEXT_FORMATS, TextReport, check_text_recording, is_text_recording, iter_text_rows

_LOG = logging.getLogger(__name__)


@dataclass
class RecordingStatus:
    active: bool = False
    filename: str | None = None
    filepath: str | None = None
    format: str | None = None
    frame_count: int = 0
    started_at: float | None = None
    dropped_frames: int = 0
    written_frames: int = 0
    error: str | None = None


@dataclass
class ReplayStatus:
    active: bool = False
    filename: str | None = None
    speed: float = 1.0
    replayed_frames: int = 0
    total_frames: int = 0
    error: str | None = None
    # Set for .trc and .log files when a part of the file could not be read.
    warning: str | None = None


_FIELDS = ("timestamp", "channel", "direction", "arbitration_id", "data", "is_extended",
           "is_fd", "is_remote", "is_error", "bitrate_switch", "error_state_indicator")
_FLAGS = _FIELDS[7:]
_Row = tuple[float, str, str, int, bytes, bool, bool, bool, bool, bool, bool]


LOG_FORMATS = ("asc", "blf", "csv")
READABLE_FORMATS = (*LOG_FORMATS, *TEXT_FORMATS)

MAX_FILENAME_BYTES = 255
_WINDOWS_RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
_FORBIDDEN_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def _validate_recording_filename(name: str) -> str:
    """Validate a recording basename against POSIX and Windows filename rules."""
    if not isinstance(name, str) or not name or name in (".", ".."):
        raise ValueError(f"Invalid recording filename: {name!r}")
    if _FORBIDDEN_FILENAME_RE.search(name):
        raise ValueError(f"Invalid recording filename: {name!r}")
    if name.endswith((" ", ".")):
        raise ValueError(f"Recording filename cannot end with a space or dot: {name!r}")
    if len(name) > MAX_FILENAME_BYTES or len(name.encode("utf-8")) > MAX_FILENAME_BYTES:
        raise ValueError(f"Recording filename is too long (max {MAX_FILENAME_BYTES} bytes)")
    parsed = Path(name)
    if parsed.name != name:
        raise ValueError(f"Invalid recording filename: {name!r}")
    if parsed.suffix.lstrip(".").lower() not in READABLE_FORMATS:
        raise ValueError(f"Invalid recording filename: {name!r}")
    stem = parsed.stem
    if not stem or stem.endswith((" ", ".")):
        raise ValueError(f"Invalid recording filename: {name!r}")
    reserved_base = name.split(".", 1)[0].rstrip(" ").upper()
    if reserved_base in _WINDOWS_RESERVED_NAMES:
        raise ValueError(f"Reserved recording filename is not allowed: {name!r}")
    return name


def _create_exclusive_no_follow(path: Path, display_name: str) -> None:
    """Atomically create a new regular file at ``path``, refusing existing files and symlinks."""
    if path.is_symlink():
        raise RecordingExistsError(
            f"A recording named '{display_name}' already exists. Choose another name."
        )
    if os.name == "nt":
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        create_file = kernel32.CreateFileW
        create_file.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        create_file.restype = ctypes.c_void_p
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_int

        generic_write = 0x40000000
        create_new = 1
        file_attribute_normal = 0x00000080
        file_flag_open_reparse_point = 0x00200000
        invalid_handle = ctypes.c_void_p(-1).value

        handle = create_file(
            str(path),
            generic_write,
            0,
            None,
            create_new,
            file_attribute_normal | file_flag_open_reparse_point,
            None,
        )
        if handle == invalid_handle:
            err = ctypes.get_last_error()
            if err in (80, 183):  # ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS
                raise RecordingExistsError(
                    f"A recording named '{display_name}' already exists. Choose another name."
                )
            raise ctypes.WinError(err)
        close_handle(handle)
        return

    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags, 0o666)
    except FileExistsError as exc:
        raise RecordingExistsError(
            f"A recording named '{display_name}' already exists. Choose another name."
        ) from exc
    os.close(fd)


class RecordingExistsError(ValueError):
    """The name already belongs to a file in the recordings directory."""


class _PythonWriter:
    def __init__(self, path: Path, ext: str):
        self.ext = ext
        self.file = None
        if ext == "csv":
            self.file = path.open("w", newline="", encoding="utf-8")
            self.csv = csv.writer(self.file)
            self.csv.writerow(["timestamp", "channel", "direction", "arbitration_id_hex",
                               "is_extended", "is_fd", "dlc", "data_hex", *_FLAGS])
        else:
            self.writer = (can.ASCWriter if ext == "asc" else can.BLFWriter)(str(path))

    def write(self, row: _Row) -> None:
        ts, ch, direction, arb, data, ext, fd, remote, error, brs, esi = row
        if self.file:
            self.csv.writerow([f"{ts:.6f}", ch, direction, f"0x{arb:0{8 if ext else 3}X}",
                               int(ext), int(fd), len(data), data.hex(" ").upper(),
                               int(remote), int(error), int(brs), int(esi)])
            return
        number = int(ch[3:]) if ch.upper().startswith("CAN") and ch[3:].isdigit() else 1
        # python-can can silently shorten invalid payloads when packing Vector records.
        if not fd and len(data) > 8:
            raise ValueError("Classic CAN payload exceeds 8 bytes")
        if len(data) > 64:
            raise ValueError("CAN FD payload exceeds 64 bytes")
        if number > 65535:
            raise ValueError("Vector channel exceeds 65535")
        if self.ext == "blf" and fd and error and number > 255:
            raise ValueError("BLF FD error channel exceeds 255")
        self.writer.on_message_received(can.Message(
            timestamp=ts, channel=max(0, number - 1), is_rx=direction != "Tx",
            arbitration_id=arb, data=data, dlc=len(data), is_extended_id=ext, is_fd=fd,
            is_remote_frame=remote, is_error_frame=error, bitrate_switch=brs,
            error_state_indicator=esi,
        ))

    def stop(self) -> None:
        if self.file:
            self.file.close()
        else:
            self.writer.stop()


def is_unidentified_error(frame: dict[str, Any]) -> bool:
    """True for an error frame logged without a CAN ID, as ASC and most BLF files store it.

    It counts as a bus error, but its zero ID is a placeholder and not message 0x0.
    """
    return bool(frame["is_error"]) and not frame["arbitration_id"] and not frame["data"]


def _rows(path: Path, batch: int) -> Iterator[_Row]:
    if is_text_recording(path):
        for _, text_row in iter_text_rows(path):
            yield text_row
        return
    if path.suffix.lower() not in (".asc", ".blf", ".csv"):
        raise ValueError(f"Unsupported log format: {path.suffix}")
    native = getattr(j1939._rust_core, "LogReader", None)
    if native:
        try:
            reader = native(str(path))
            while rows := reader.read_batch(batch):
                yield from rows
        except OSError as exc:
            if exc.errno is not None:
                raise
            raise ValueError(str(exc)) from exc
        return

    ext = path.suffix.lower()
    if ext == ".csv":
        with path.open(encoding="utf-8-sig", newline="") as file:
            csv_reader = csv.DictReader(file)
            if csv_reader.fieldnames and not {"timestamp", "arbitration_id_hex"}.issubset(csv_reader.fieldnames):
                raise ValueError("Missing CSV timestamp or arbitration_id_hex")
            for row in csv_reader:
                arb = (row.get("arbitration_id_hex") or "0").strip()
                flags = [row.get(k) in ("1", "True", "true") for k in _FIELDS[5:]]
                yield (float(row.get("timestamp") or 0), row.get("channel") or "CAN1",
                       row.get("direction") or "Rx", int(arb, 16 if arb.lower().startswith("0x") else 10),
                       bytes.fromhex((row.get("data_hex") or "").replace(" ", "")), *flags)
        return
    reader = (can.ASCReader if ext == ".asc" else can.BLFReader)(str(path))
    try:
        for m in reader:
            ch = f"CAN{m.channel + 1}" if isinstance(m.channel, int) else "CAN1"
            yield (float(m.timestamp), ch, "Rx" if m.is_rx else "Tx", m.arbitration_id,
                   bytes(m.data), m.is_extended_id, m.is_fd, m.is_remote_frame,
                   m.is_error_frame, m.bitrate_switch, m.error_state_indicator)
    finally:
        reader.stop()


class BusSessionLogger:
    """Records live CAN traffic to Vector-compatible .asc, binary .blf, or .csv files."""

    def __init__(self, recordings_dir: str | Path, queue_size: int = 65536) -> None:
        self.recordings_dir = Path(recordings_dir)
        self.recordings_dir.mkdir(parents=True, exist_ok=True)
        self._writer: Any = None
        if queue_size <= 0:
            raise ValueError("queue_size must be positive")
        self._queue: Queue[_Row | None] = Queue(queue_size)
        self._thread: Thread | None = None
        self._lifecycle = RLock()
        self._gate = Lock()
        self.status = RecordingStatus()

    def start(
        self,
        fmt: Literal["asc", "blf", "csv"] = "asc",
        filename: str | None = None,
        prefix: str = "macvector_capture",
    ) -> RecordingStatus:
        ext = fmt.lower()
        if ext not in LOG_FORMATS:
            raise ValueError(f"Unsupported log format: {fmt}")
        with self._lifecycle:
            # Claim the name first, so a refused one leaves the current recording running.
            path = self._reserve_name(ext, filename, prefix)
            try:
                self.stop()
                return self._start(path, ext)
            except BaseException:
                path.unlink(missing_ok=True)
                raise

    def _reserve_name(self, ext: str, filename: str | None, prefix: str) -> Path:
        if filename:
            if not isinstance(filename, str) or ":" in filename:
                raise ValueError(f"Invalid recording filename: {filename!r}")
            if filename.endswith((" ", ".")):
                raise ValueError(f"Recording filename cannot end with a space or dot: {filename!r}")
            name = Path(filename if filename.endswith(f".{ext}") else f"{filename}.{ext}").name
            return self._create_new(name)
        stem = f"{prefix}_{datetime.now():%Y%m%d_%H%M%S_%f}"
        name = f"{stem}.{ext}"
        counter = 0
        while True:
            try:
                return self._create_new(name)
            except RecordingExistsError:
                counter += 1
                name = f"{stem}_{counter}.{ext}"

    def _create_new(self, name: str) -> Path:
        """Create an empty file for this name. An existing file or link is never opened."""
        clean_name = _validate_recording_filename(name)
        path = self.recordings_dir / clean_name
        _create_exclusive_no_follow(path, clean_name)
        return path

    def import_file(self, filename: str, source: BinaryIO) -> Path:
        """Copy an uploaded log into the recordings directory under a name that is still free."""
        if not isinstance(filename, str) or not filename or ":" in filename:
            raise ValueError(f"Invalid recording filename: {filename!r}")
        path = self._create_new(Path(filename).name)
        try:
            with path.open("wb") as target:
                shutil.copyfileobj(source, target, 1024 * 1024)
            if is_text_recording(path):
                check_text_recording(path)
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return path

    def _start(self, path: Path, ext: str) -> RecordingStatus:
        native = getattr(j1939._rust_core, "LogWriter", None)
        self._writer = native(str(path)) if native else _PythonWriter(path, ext)
        status = RecordingStatus(active=True, filename=path.name, filepath=str(path),
                                 format=ext, started_at=time.time())
        worker = Thread(target=self._drain, args=(status,), name="MacVector recording", daemon=True)
        try:
            worker.start()
        except Exception:
            self._writer.stop()
            raise
        with self._gate:
            self.status = status
            self._thread = worker
        return status

    def _drain(self, status: RecordingStatus) -> None:
        # Keep consuming after failure so even a full queue can accept the stop marker.
        while (row := self._queue.get()) is not None:
            if status.error is None:
                try:
                    self._writer.write(row)
                    status.written_frames += 1
                    continue
                except Exception as exc:
                    with self._gate:
                        status.error = f"Write failed: {exc}"
                        status.active = False
            with self._gate:
                status.dropped_frames += 1
        try:
            self._writer.stop()
        except Exception as exc:
            status.error = f"{status.error or ''} Finalization failed: {exc}".strip()

    def record_frame(
        self,
        timestamp: float,
        channel: str,
        direction: str,
        arbitration_id: int,
        data: bytes,
        is_extended: bool = False,
        is_fd: bool = False,
        is_remote: bool = False,
        is_error: bool = False,
        bitrate_switch: bool = False,
        error_state_indicator: bool = False,
    ) -> None:
        # Never hold this gate over disk I/O, blocking queue operations or join.
        with self._gate:
            if not self.status.active:
                return
            try:
                self._queue.put_nowait((timestamp, channel, direction, arbitration_id, bytes(data),
                                        is_extended, is_fd, is_remote, is_error,
                                        bitrate_switch, error_state_indicator))
                self.status.frame_count += 1
            except Full:
                self.status.dropped_frames += 1

    def stop(self) -> RecordingStatus:
        with self._lifecycle:
            with self._gate:
                self.status.active = False
            if self._thread is not None:
                self._queue.put(None)
                self._thread.join()
                self._thread = self._writer = None
                if self.status.error or self.status.dropped_frames:
                    _LOG.warning("Recording %s stopped with %d drops, error=%s",
                                 self.status.filename, self.status.dropped_frames, self.status.error)
            return self.status

    def list_files(self) -> list[dict[str, Any]]:
        files: list[dict[str, Any]] = []
        for p in sorted(self.recordings_dir.glob("*"), key=lambda x: x.stat().st_mtime, reverse=True):
            if p.suffix.lstrip(".").lower() not in READABLE_FORMATS:
                continue
            stat = p.stat()
            files.append(
                {
                    "filename": p.name,
                    "format": p.suffix.lstrip(".").lower(),
                    "size_bytes": stat.st_size,
                    "modified_at": stat.st_mtime,
                }
            )
        return files

    def resolve_recording_path(self, filename: str) -> Path:
        """Validate and resolve a recording filename strictly inside recordings_dir."""
        if not isinstance(filename, str) or not filename or "/" in filename or "\\" in filename or filename in (".", ".."):
            raise ValueError(f"Invalid recording filename: {filename!r}")
        if Path(filename).name != filename:
            raise ValueError(f"Invalid recording filename: {filename!r}")
        ext = Path(filename).suffix.lstrip(".").lower()
        if ext not in READABLE_FORMATS:
            raise ValueError(f"Unsupported log format for '{filename}'")
        base_dir = self.recordings_dir.resolve()
        candidate = (self.recordings_dir / filename).resolve()
        try:
            candidate.relative_to(base_dir)
        except ValueError as exc:
            raise ValueError(f"Recording path escapes recordings directory: {filename!r}") from exc
        if not candidate.exists() or not candidate.is_file():
            raise FileNotFoundError(f"Recording '{filename}' not found")
        return candidate

    @staticmethod
    def iter_log_frames(path: str | Path, batch: int = 1024) -> Iterator[dict[str, Any]]:
        for row in _rows(Path(path), batch):
            if not abs(row[0]) <= 1e12 or not 0 <= row[3] <= 0x1FFFFFFF or len(row[4]) > 64:
                raise ValueError("Invalid CAN frame")
            yield dict(zip(_FIELDS, row))

    @staticmethod
    def read_log_frames_bounded(
        path: str | Path, max_frames: int | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        limit = None if max_frames is None else max(0, max_frames)
        rows = BusSessionLogger.iter_log_frames(path, 1024 if limit is None else 1)
        try:
            frames = list(islice(rows, limit))
            return frames, limit is not None and next(rows, None) is not None
        finally:
            rows.close()

    @staticmethod
    def read_log_frames(path: str | Path) -> list[dict[str, Any]]:
        """Parse frames from a log file in one of READABLE_FORMATS into normalized dicts."""
        frames, _ = BusSessionLogger.read_log_frames_bounded(path, max_frames=None)
        return frames


class OfflineLogReplayer:
    """Replays recorded or imported logs offline into the live Trace & Graphics pipeline."""

    def __init__(self, emit_callback: Callable[[dict[str, Any]], None]) -> None:
        self._emit = emit_callback
        self._task: asyncio.Task[None] | None = None
        self.status = ReplayStatus()
        self._generation = 0

    async def start(
        self,
        filepath: str | Path,
        speed: float = 1.0,
        channel_override: str | None = None,
        known_channels: Collection[str] | None = None,
    ) -> ReplayStatus:
        """Start a replay. ``known_channels`` are the channels that the callback can keep apart.

        An imported .trc or .log file with other channels is refused, unless the override is set.
        """
        # A stop or newer start can arrive during cancellation or the count pass.
        generation = self._generation + 1
        await self.stop()
        if generation != self._generation:
            return self.status

        text_report = TextReport() if is_text_recording(Path(filepath)) else None
        channels: set[str] = set()

        def count() -> int:
            total = 0
            if text_report is not None:
                for _, row in iter_text_rows(Path(filepath), text_report):
                    if self._generation != generation:
                        break
                    channels.add(row[1])
                    total += 1
                return total
            for _ in _rows(Path(filepath), 1024):
                if self._generation != generation:
                    break
                total += 1
            return total

        total = await asyncio.to_thread(count)
        if generation != self._generation:
            return self.status
        if known_channels is not None and not channel_override and (missing := channels.difference(known_channels)):
            names = ", ".join(sorted(missing, key=lambda ch: (len(ch), ch)))
            raise ValueError(
                f"The recording uses channels that are not set up: {names}. "
                "Add them, or choose one channel for the whole replay."
            )
        frames = BusSessionLogger.iter_log_frames(filepath)
        self.status = ReplayStatus(
            active=True,
            filename=Path(filepath).name,
            speed=speed,
            replayed_frames=0,
            total_frames=total,
            warning=" ".join(text_report.messages()) or None if text_report is not None else None,
        )
        self._task = asyncio.create_task(self._run_replay(frames, speed, channel_override))
        return self.status

    async def stop(self) -> ReplayStatus:
        self._generation += 1
        self.status.active = False
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        return self.status

    async def _run_replay(
        self,
        frames: Iterator[dict[str, Any]],
        speed: float,
        channel_override: str | None,
    ) -> None:
        prev_ts: float | None = None
        last_emit: float | None = None
        try:
            while batch := await asyncio.to_thread(lambda: list(islice(frames, 512))):
                for item in batch:
                    ts = item["timestamp"]
                    if prev_ts is not None and ts > prev_ts:
                        gap_s = min((ts - prev_ts) / max(speed, 0.1), 0.5)
                        if last_emit is not None:
                            await sleep_until(last_emit + gap_s)
                        else:
                            await sleep_for(gap_s)
                    prev_ts = ts
                    last_emit = time.perf_counter()
                    item["timestamp"] = time.time()
                    if channel_override:
                        item["channel"] = channel_override
                    self._emit(item)
                    self.status.replayed_frames += 1
        except Exception as exc:
            self.status.error = str(exc)
        finally:
            self.status.active = False
