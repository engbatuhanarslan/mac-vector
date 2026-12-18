"""Unit tests for .asc, .blf, and .csv bus session recording and offline replay."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from macvector.logging_io.recorder import BusSessionLogger, OfflineLogReplayer


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_log_record_and_read_roundtrip(tmp_path: Path, fmt: str) -> None:
    logger = BusSessionLogger(recordings_dir=tmp_path)
    st = logger.start(fmt=fmt, filename=f"trip_test.{fmt}")  # type: ignore[arg-type]
    assert st.active is True

    logger.record_frame(1000.10, "CAN1", "Rx", 0x100, bytes.fromhex("03 7D 00 40 08 11 00 00"), is_extended=False)
    logger.record_frame(1000.12, "CAN2", "Rx", 0x0CF00400, bytes.fromhex("02 B9 B4 00 32 00 00 B9"), is_extended=True)
    stopped = logger.stop()
    assert stopped.active is False
    assert stopped.frame_count == 2
    assert stopped.filepath is not None

    parsed = BusSessionLogger.read_log_frames(stopped.filepath)
    assert len(parsed) == 2
    assert parsed[0]["arbitration_id"] == 0x100
    assert parsed[0]["is_extended"] is False
    assert parsed[1]["arbitration_id"] == 0x0CF00400
    assert parsed[1]["is_extended"] is True


async def test_offline_replayer_emits_frames(tmp_path: Path) -> None:
    logger = BusSessionLogger(recordings_dir=tmp_path)
    st = logger.start(fmt="blf", filename="replay_me.blf")
    for idx in range(5):
        logger.record_frame(2000.0 + idx * 0.01, "CAN1", "Rx", 0x110, bytes([idx, 1, 2, 3, 4, 5, 6, 7]))
    stopped = logger.stop()
    assert stopped.filepath is not None

    received: list[dict[str, Any]] = []
    replayer = OfflineLogReplayer(emit_callback=lambda item: received.append(item))
    await replayer.start(stopped.filepath, speed=10.0)
    await asyncio.sleep(0.15)
    assert len(received) == 5
    assert received[0]["arbitration_id"] == 0x110
