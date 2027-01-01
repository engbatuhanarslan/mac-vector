"""Regression tests for cyclic TX and log replay pacing on coarse-clock event loops.

Simulates Windows' ~15.625 ms asyncio monotonic clock resolution on any OS by
setting ``loop._clock_resolution = 0.015625`` on the running BaseEventLoop while
background loop activity wakes ``_run_once()`` frequently.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import time
from typing import Any

import pytest

from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.logging_io.recorder import BusSessionLogger, OfflineLogReplayer
from macvector.models import TransmitRequest
from macvector.timing import sleep_for

COARSE_RESOLUTION_S = 0.015625  # Windows GetTickCount64 tick (~15.625 ms)
TEST_ID = 0x5A5


class _LoopWaker:
    """Keeps the event loop waking up frequently, like the simulator or RX traffic."""

    def __init__(self) -> None:
        self._stop = False
        self._task: asyncio.Task[None] | None = None

    async def __aenter__(self) -> _LoopWaker:
        self._task = asyncio.create_task(self._run())
        return self

    async def _run(self) -> None:
        while not self._stop:
            await asyncio.sleep(0.001)

    async def __aexit__(self, *_: Any) -> None:
        self._stop = True
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)


def _set_coarse_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    loop = asyncio.get_running_loop()
    assert hasattr(loop, "_clock_resolution"), f"Expected BaseEventLoop, got {type(loop)}"
    monkeypatch.setattr(loop, "_clock_resolution", COARSE_RESOLUTION_S)


@pytest.mark.parametrize("period_ms", [5, 10])
async def test_cyclic_tx_does_not_burst_on_coarse_clock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    period_ms: int,
) -> None:
    monkeypatch.delenv("MACVECTOR_USE_RUST", raising=False)
    _set_coarse_clock(monkeypatch)

    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    for cfg in coordinator.channels.values():
        cfg.simulator_profile = "none"

    await coordinator.start_measurement()
    try:
        transport = coordinator._transports["CAN1"]
        orig_send = transport.send_frame
        send_times: list[float] = []

        async def timed_send(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("arbitration_id") == TEST_ID:
                send_times.append(time.perf_counter())
            return await orig_send(*args, **kwargs)

        transport.send_frame = timed_send  # type: ignore[method-assign]

        async with _LoopWaker():
            job = await coordinator.transmit(
                TransmitRequest(
                    channel="CAN1",
                    arbitration_id=TEST_ID,
                    periodic=True,
                    period_ms=period_ms,
                )
            )
            try:
                # Wait for enough frames to verify pacing without relying on asyncio.sleep
                # or a short fixed wall-clock window that can expire on a slow runner.
                deadline = time.perf_counter() + 5.0
                while len(send_times) < 10 and time.perf_counter() < deadline:
                    await asyncio.to_thread(time.sleep, 0.01)
            finally:
                await coordinator.stop_transmit_job(job.job_id)
    finally:
        await coordinator.stop_measurement()

    gaps_ms = [(b - a) * 1000.0 for a, b in zip(send_times, send_times[1:])]
    assert len(gaps_ms) >= 5, f"Expected >= 5 intervals, got {len(gaps_ms)}"
    min_gap = min(gaps_ms)
    assert min_gap >= period_ms * 0.95, (
        f"Cyclic TX fired early on coarse clock at {period_ms} ms: "
        f"min={min_gap:.2f} ms, count={len(gaps_ms)}"
    )


async def test_cyclic_tx_does_not_catch_up_with_burst_after_late_frame(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MACVECTOR_USE_RUST", raising=False)
    _set_coarse_clock(monkeypatch)

    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    for cfg in coordinator.channels.values():
        cfg.simulator_profile = "none"

    await coordinator.start_measurement()
    try:
        transport = coordinator._transports["CAN1"]
        orig_send = transport.send_frame
        send_times: list[float] = []

        async def stalled_send(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("arbitration_id") == TEST_ID:
                send_times.append(time.perf_counter())
                if len(send_times) == 2:
                    # Simulate a 35 ms stall on frame 2 (3.5x the 10 ms period).
                    await asyncio.to_thread(time.sleep, 0.035)
            return await orig_send(*args, **kwargs)

        transport.send_frame = stalled_send  # type: ignore[method-assign]

        async with _LoopWaker():
            job = await coordinator.transmit(
                TransmitRequest(channel="CAN1", arbitration_id=TEST_ID, periodic=True, period_ms=10)
            )
            try:
                deadline = time.perf_counter() + 5.0
                while len(send_times) < 8 and time.perf_counter() < deadline:
                    await asyncio.to_thread(time.sleep, 0.01)
            finally:
                await coordinator.stop_transmit_job(job.job_id)
    finally:
        await coordinator.stop_measurement()

    gaps_ms = [(b - a) * 1000.0 for a, b in zip(send_times, send_times[1:])]
    assert len(gaps_ms) >= 5, f"Expected >= 5 intervals, got {len(gaps_ms)}"
    assert min(gaps_ms) >= 9.5, f"Unexpected catch-up burst after stall: gaps_ms={gaps_ms}"


@pytest.mark.parametrize(("recorded_gap_s", "speed"), [(0.010, 1.0), (0.010, 2.0)])
async def test_replay_does_not_burst_on_coarse_clock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    recorded_gap_s: float,
    speed: float,
) -> None:
    _set_coarse_clock(monkeypatch)

    logger = BusSessionLogger(recordings_dir=tmp_path)
    logger.start(fmt="blf", filename=f"coarse_{int(speed * 10)}.blf")
    frame_count = 12
    for idx in range(frame_count):
        logger.record_frame(
            1000.0 + idx * recorded_gap_s,
            "CAN1",
            "Rx",
            0x210,
            bytes([idx, 1, 2, 3, 4, 5, 6, 7]),
        )
    stopped = logger.stop()
    assert stopped.filepath is not None

    emit_times: list[float] = []
    replayer = OfflineLogReplayer(emit_callback=lambda _item: emit_times.append(time.perf_counter()))

    async with _LoopWaker():
        await replayer.start(stopped.filepath, speed=speed)
        deadline = time.perf_counter() + 5.0
        while replayer.status.active and time.perf_counter() < deadline:
            await asyncio.to_thread(time.sleep, 0.01)
        await replayer.stop()

    assert len(emit_times) == frame_count
    expected_ms = (recorded_gap_s / speed) * 1000.0
    gaps_ms = [(b - a) * 1000.0 for a, b in zip(emit_times, emit_times[1:])]
    min_gap = min(gaps_ms)
    assert min_gap >= expected_ms * 0.95, (
        f"Replay fired early on coarse clock (expected >= {expected_ms:.2f} ms): "
        f"min={min_gap:.2f} ms, gaps={gaps_ms}"
    )


async def test_stop_remains_prompt_on_coarse_clock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MACVECTOR_USE_RUST", raising=False)
    _set_coarse_clock(monkeypatch)

    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    for cfg in coordinator.channels.values():
        cfg.simulator_profile = "none"

    await coordinator.start_measurement()
    try:
        # 10 s period uses the coarse asyncio.sleep prefix; 10 ms uses the high-res tail.
        long_job = await coordinator.transmit(
            TransmitRequest(channel="CAN1", arbitration_id=0x5A6, periodic=True, period_ms=10_000)
        )
        short_job = await coordinator.transmit(
            TransmitRequest(channel="CAN1", arbitration_id=0x5A7, periodic=True, period_ms=10)
        )
        await asyncio.to_thread(time.sleep, 0.03)

        t0 = time.perf_counter()
        assert await coordinator.stop_transmit_job(long_job.job_id) is True
        assert await coordinator.stop_transmit_job(short_job.job_id) is True
        elapsed = time.perf_counter() - t0
        assert elapsed < 0.5, f"Stopping cyclic TX jobs took too long: {elapsed:.3f}s"
    finally:
        await coordinator.stop_measurement()


async def test_replay_does_not_catch_up_after_late_frame(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_coarse_clock(monkeypatch)

    logger = BusSessionLogger(recordings_dir=tmp_path)
    logger.start(fmt="blf", filename="replay_stall.blf")
    for idx in range(8):
        logger.record_frame(1000.0 + idx * 0.010, "CAN1", "Rx", 0x211, bytes([idx] * 8))
    stopped = logger.stop()
    assert stopped.filepath is not None

    emit_times: list[float] = []

    def emit_with_stall(_item: dict[str, Any]) -> None:
        emit_times.append(time.perf_counter())
        if len(emit_times) == 2:
            time.sleep(0.035)

    replayer = OfflineLogReplayer(emit_callback=emit_with_stall)
    async with _LoopWaker():
        await replayer.start(stopped.filepath, speed=1.0)
        deadline = time.perf_counter() + 5.0
        while replayer.status.active and time.perf_counter() < deadline:
            await asyncio.to_thread(time.sleep, 0.01)
        await replayer.stop()

    assert len(emit_times) == 8
    gaps_ms = [(b - a) * 1000.0 for a, b in zip(emit_times, emit_times[1:])]
    assert min(gaps_ms) >= 9.5, f"Unexpected replay catch-up burst after stall: gaps_ms={gaps_ms}"


async def test_coarse_clock_sleep_does_not_busy_spin(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_coarse_clock(monkeypatch)

    wall_start = time.perf_counter()
    cpu_start = time.process_time()
    for _ in range(5):
        await sleep_for(0.010)
    await sleep_for(0.100)
    cpu_elapsed = time.process_time() - cpu_start
    wall_elapsed = time.perf_counter() - wall_start

    assert wall_elapsed >= 0.148, f"Expected >= 0.148 s total wait, got {wall_elapsed:.4f} s"
    # Must sleep rather than spin a CPU core.
    assert cpu_elapsed < wall_elapsed * 0.5, (
        f"Coarse-clock wait burned CPU: cpu={cpu_elapsed:.4f}s, wall={wall_elapsed:.4f}s"
    )

