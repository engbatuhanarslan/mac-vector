"""Bus Session Logger (.asc, .blf, .csv) and Offline Timed Replayer powered by python-can."""

from __future__ import annotations

import asyncio
import csv
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import time
from typing import Any, Callable, Literal

import can


@dataclass
class RecordingStatus:
    active: bool = False
    filename: str | None = None
    filepath: str | None = None
    format: str | None = None
    frame_count: int = 0
    started_at: float | None = None


@dataclass
class ReplayStatus:
    active: bool = False
    filename: str | None = None
    speed: float = 1.0
    replayed_frames: int = 0
    total_frames: int = 0


class BusSessionLogger:
    """Records live CAN traffic to Vector-compatible .asc, binary .blf, or .csv files."""

    def __init__(self, recordings_dir: str | Path) -> None:
        self.recordings_dir = Path(recordings_dir)
        self.recordings_dir.mkdir(parents=True, exist_ok=True)
        self._writer: Any = None
        self._csv_file: Any = None
        self._csv_writer: Any = None
        self.status = RecordingStatus()

    def start(
        self,
        fmt: Literal["asc", "blf", "csv"] = "asc",
        filename: str | None = None,
        prefix: str = "macvector_capture",
    ) -> RecordingStatus:
        self.stop()
        ext = fmt.lower()
        if filename:
            clean_name = filename
            if not clean_name.endswith(f".{ext}"):
                clean_name = f"{clean_name}.{ext}"
            path = self.recordings_dir / Path(clean_name).name
        else:
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
            path = self.recordings_dir / f"{prefix}_{stamp}.{ext}"
            counter = 1
            while path.exists():
                path = self.recordings_dir / f"{prefix}_{stamp}_{counter}.{ext}"
                counter += 1

        if ext == "asc":
            self._writer = can.ASCWriter(str(path))
        elif ext == "blf":
            self._writer = can.BLFWriter(str(path))
        elif ext == "csv":
            self._csv_file = path.open("w", newline="", encoding="utf-8")
            self._csv_writer = csv.writer(self._csv_file)
            self._csv_writer.writerow(
                ["timestamp", "channel", "direction", "arbitration_id_hex", "is_extended", "is_fd", "dlc", "data_hex"]
            )
        else:
            raise ValueError(f"Unsupported log format: {fmt}")

        self.status = RecordingStatus(
            active=True,
            filename=path.name,
            filepath=str(path),
            format=ext,
            frame_count=0,
            started_at=time.time(),
        )
        return self.status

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
    ) -> None:
        if not self.status.active:
            return

        if self._csv_writer is not None:
            self._csv_writer.writerow(
                [
                    f"{timestamp:.6f}",
                    channel,
                    direction,
                    f"0x{arbitration_id:08X}" if is_extended else f"0x{arbitration_id:03X}",
                    "1" if is_extended else "0",
                    "1" if is_fd else "0",
                    len(data),
                    data.hex(" ").upper(),
                ]
            )
            self.status.frame_count += 1
            return

        if self._writer is not None:
            # ASCWriter/BLFWriter maps integer channels 0, 1, ... cleanly
            ch_num = 0
            if channel.upper().startswith("CAN") and channel[3:].isdigit():
                ch_num = max(0, int(channel[3:]) - 1)
            msg = can.Message(
                timestamp=timestamp,
                arbitration_id=arbitration_id,
                is_extended_id=is_extended,
                is_fd=is_fd,
                is_remote_frame=is_remote,
                is_error_frame=is_error,
                dlc=len(data),
                data=data,
                channel=ch_num,
                is_rx=(direction != "Tx"),
            )
            self._writer.on_message_received(msg)
            self.status.frame_count += 1

    def stop(self) -> RecordingStatus:
        final = RecordingStatus(
            active=False,
            filename=self.status.filename,
            filepath=self.status.filepath,
            format=self.status.format,
            frame_count=self.status.frame_count,
            started_at=self.status.started_at,
        )
        if self._writer is not None:
            try:
                self._writer.stop()
            except Exception:
                pass
            self._writer = None
        if self._csv_file is not None:
            try:
                self._csv_file.flush()
                self._csv_file.close()
            except Exception:
                pass
            self._csv_file = None
            self._csv_writer = None
        self.status = final
        return final

    def list_files(self) -> list[dict[str, Any]]:
        files: list[dict[str, Any]] = []
        for p in sorted(self.recordings_dir.glob("*"), key=lambda x: x.stat().st_mtime, reverse=True):
            if p.suffix.lower() not in (".asc", ".blf", ".csv"):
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
        if not filename or "/" in filename or "\\" in filename or filename in (".", ".."):
            raise ValueError(f"Invalid recording filename: {filename!r}")
        if Path(filename).name != filename:
            raise ValueError(f"Invalid recording filename: {filename!r}")
        ext = Path(filename).suffix.lstrip(".").lower()
        if ext not in ("asc", "blf", "csv"):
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
    def read_log_frames_bounded(
        path: str | Path,
        max_frames: int | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Parse frames from .asc, .blf, or .csv log file, optionally bounded by max_frames."""
        p = Path(path)
        ext = p.suffix.lstrip(".").lower()
        frames: list[dict[str, Any]] = []
        truncated = False
        if ext == "csv":
            with p.open("r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    if max_frames is not None and len(frames) >= max_frames:
                        truncated = True
                        break
                    arb_str = (row.get("arbitration_id_hex") or "0").strip()
                    arb_id = int(arb_str, 16) if arb_str.lower().startswith("0x") else int(arb_str)
                    raw_hex = (row.get("data_hex") or "").replace(" ", "")
                    frames.append(
                        {
                            "timestamp": float(row.get("timestamp") or 0.0),
                            "channel": row.get("channel") or "CAN1",
                            "direction": row.get("direction") or "Rx",
                            "arbitration_id": arb_id,
                            "is_extended": row.get("is_extended") in ("1", "True", "true"),
                            "is_fd": row.get("is_fd") in ("1", "True", "true"),
                            "data": bytes.fromhex(raw_hex) if raw_hex else b"",
                        }
                    )
            return frames, truncated

        if ext not in ("asc", "blf"):
            raise ValueError(f"Unsupported log format: {ext}")

        reader_obj = can.ASCReader(str(p)) if ext == "asc" else can.BLFReader(str(p))
        try:
            for msg in reader_obj:
                if msg.is_error_frame and msg.arbitration_id == 0 and not msg.data:
                    continue
                if max_frames is not None and len(frames) >= max_frames:
                    truncated = True
                    break
                ch_val = msg.channel
                if isinstance(ch_val, int):
                    ch_name = f"CAN{ch_val + 1}"
                elif isinstance(ch_val, str) and ch_val:
                    ch_name = ch_val if ch_val.upper().startswith("CAN") else "CAN1"
                else:
                    ch_name = "CAN1"
                frames.append(
                    {
                        "timestamp": float(msg.timestamp or 0.0),
                        "channel": ch_name,
                        "direction": "Rx" if getattr(msg, "is_rx", True) else "Tx",
                        "arbitration_id": int(msg.arbitration_id),
                        "is_extended": bool(msg.is_extended_id),
                        "is_fd": bool(getattr(msg, "is_fd", False)),
                        "data": bytes(msg.data),
                    }
                )
        finally:
            stop_fn = getattr(reader_obj, "stop", None)
            if callable(stop_fn):
                stop_fn()
        return frames, truncated

    @staticmethod
    def read_log_frames(path: str | Path) -> list[dict[str, Any]]:
        """Parse frames from .asc, .blf, or .csv log file into normalized dicts."""
        frames, _ = BusSessionLogger.read_log_frames_bounded(path, max_frames=None)
        return frames


class OfflineLogReplayer:
    """Replays recorded .asc, .blf, or .csv logs offline into the live Trace & Graphics pipeline."""

    def __init__(self, emit_callback: Callable[[dict[str, Any]], None]) -> None:
        self._emit = emit_callback
        self._task: asyncio.Task[None] | None = None
        self.status = ReplayStatus()

    async def start(
        self,
        filepath: str | Path,
        speed: float = 1.0,
        channel_override: str | None = None,
    ) -> ReplayStatus:
        await self.stop()
        frames = BusSessionLogger.read_log_frames(filepath)
        self.status = ReplayStatus(
            active=True,
            filename=Path(filepath).name,
            speed=speed,
            replayed_frames=0,
            total_frames=len(frames),
        )
        self._task = asyncio.create_task(self._run_replay(frames, speed, channel_override))
        return self.status

    async def stop(self) -> ReplayStatus:
        self.status.active = False
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
        return self.status

    async def _run_replay(
        self,
        frames: list[dict[str, Any]],
        speed: float,
        channel_override: str | None,
    ) -> None:
        if not frames:
            self.status.active = False
            return
        prev_ts = frames[0]["timestamp"]
        for item in frames:
            if not self.status.active:
                break
            dt = max(0.0, item["timestamp"] - prev_ts)
            prev_ts = item["timestamp"]
            if dt > 0:
                await asyncio.sleep(min(dt / max(speed, 0.1), 0.5))
            emitted = dict(item)
            emitted["timestamp"] = time.time()
            if channel_override:
                emitted["channel"] = channel_override
            self._emit(emitted)
            self.status.replayed_frames += 1
        self.status.active = False
