#!/usr/bin/env python3
"""Report how closely cyclic transmit and log replay keep their pacing on this computer.

Usage: measure_cyclic_tx.py [SECONDS_PER_PERIOD]
Report only: no period fails the run. Uses the virtual bus only, on the engine's own event loop.
The times are those at which the engine hands each frame to python-can (or emits a replayed frame),
not times on a wire.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import platform
import statistics
import sys
import tempfile
import time

from uvicorn.loops.auto import auto_loop_factory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from macvector.can_bus.manager import WorkspaceSessionCoordinator  # noqa: E402
from macvector.logging_io.recorder import BusSessionLogger, OfflineLogReplayer  # noqa: E402
from macvector.models import TransmitRequest  # noqa: E402
from macvector.timing import sleep_for  # noqa: E402

PERIODS_MS = (5, 10, 20, 100)
TEST_ID = 0x5A5


async def measure(period_ms: int, simulator: bool, seconds: float, recordings: Path) -> tuple[list[float], float]:
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=ROOT / "sample_dbc", recordings_dir=recordings)
    if {cfg.interface for cfg in coordinator.channels.values()} != {"virtual"}:
        raise SystemExit("FAILED: a channel is not virtual")
    if not simulator:
        for config in coordinator.channels.values():
            config.simulator_profile = "none"
    await coordinator.start_measurement()
    try:
        transport = coordinator._transports["CAN1"]
        send = transport.send_frame
        times: list[float] = []

        async def timed_send(*args, **kwargs):
            if kwargs.get("arbitration_id") == TEST_ID:
                times.append(time.perf_counter())
            return await send(*args, **kwargs)

        transport.send_frame = timed_send
        job = await coordinator.transmit(
            TransmitRequest(channel="CAN1", arbitration_id=TEST_ID, periodic=True, period_ms=period_ms)
        )
        wall_start = time.perf_counter()
        cpu_start = time.process_time()
        await sleep_for(seconds)
        cpu_elapsed = time.process_time() - cpu_start
        wall_elapsed = max(time.perf_counter() - wall_start, 1e-6)
        await coordinator.stop_transmit_job(job.job_id)
    finally:
        await coordinator.stop_measurement()
    gaps = [(later - earlier) * 1000.0 for earlier, later in zip(times, times[1:])]
    return gaps, (cpu_elapsed / wall_elapsed) * 100.0


async def measure_replay(period_ms: int, seconds: float, recordings: Path) -> tuple[list[float], float]:
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=ROOT / "sample_dbc", recordings_dir=recordings)
    if {cfg.interface for cfg in coordinator.channels.values()} != {"virtual"}:
        raise SystemExit("FAILED: a channel is not virtual")

    logger = BusSessionLogger(recordings_dir=recordings)
    filename = f"replay_bench_{period_ms}ms.blf"
    logger.start(fmt="blf", filename=filename)
    frame_count = max(10, int((seconds * 1000.0) / period_ms) + 10)
    step_s = period_ms / 1000.0
    for idx in range(frame_count):
        logger.record_frame(1000.0 + idx * step_s, "CAN1", "Rx", TEST_ID, bytes([idx & 0xFF, 1, 2, 3, 4, 5, 6, 7]))
    stopped = logger.stop()
    assert stopped.filepath is not None

    await coordinator.start_measurement()
    try:
        times: list[float] = []
        replayer = OfflineLogReplayer(emit_callback=lambda _item: times.append(time.perf_counter()))
        await replayer.start(stopped.filepath, speed=1.0)
        wall_start = time.perf_counter()
        cpu_start = time.process_time()
        await sleep_for(seconds)
        cpu_elapsed = time.process_time() - cpu_start
        wall_elapsed = max(time.perf_counter() - wall_start, 1e-6)
        await replayer.stop()
    finally:
        await coordinator.stop_measurement()
    gaps = [(later - earlier) * 1000.0 for earlier, later in zip(times, times[1:])]
    return gaps, (cpu_elapsed / wall_elapsed) * 100.0


def _format_row(label: str, period_ms: int, gaps: list[float], cpu_pct: float) -> str:
    if len(gaps) < 2:
        raise SystemExit(f"FAILED: only {len(gaps)} intervals at {period_ms} ms ({label})")
    p95 = statistics.quantiles(gaps, n=20, method="inclusive")[-1]
    return (
        f"| {label} | {period_ms} | {statistics.fmean(gaps):.2f} | "
        f"{statistics.median(gaps):.2f} | {p95:.2f} | {min(gaps):.2f} | {max(gaps):.2f} | "
        f"{cpu_pct:.1f}% | {len(gaps)} |"
    )


def main() -> None:
    seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 10.0
    replay_seconds = min(seconds, 5.0)
    os.environ.pop("MACVECTOR_USE_RUST", None)  # The packaged engine has no Rust core.
    with asyncio.Runner(loop_factory=auto_loop_factory()) as runner, tempfile.TemporaryDirectory() as temp:
        loop = runner.get_loop()
        system = f"{platform.system()} {platform.machine()}, Python {platform.python_version()}"
        clock = time.get_clock_info("monotonic").resolution * 1000.0
        lines = [
            f"### Cyclic transmit timing (virtual bus): {system}",
            f"Event loop `{type(loop).__name__}`, monotonic clock resolution {clock:.3f} ms, {seconds:g} s per row.",
            "",
            "| Load | Requested ms | Mean ms | Median ms | p95 ms | Min ms | Max ms | CPU % | Intervals |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
        ]
        for simulator in (False, True):
            for period_ms in PERIODS_MS:
                gaps, cpu_pct = runner.run(measure(period_ms, simulator, seconds, Path(temp)))
                lines.append(_format_row("simulator" if simulator else "idle", period_ms, gaps, cpu_pct))

        lines.extend(
            [
                "",
                f"### Offline log replay timing (virtual bus + simulator): {system}",
                f"Replay speed 1.0x, {replay_seconds:g} s per row.",
                "",
                "| Load | Requested ms | Mean ms | Median ms | p95 ms | Min ms | Max ms | CPU % | Intervals |",
                "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for period_ms in PERIODS_MS:
            gaps, cpu_pct = runner.run(measure_replay(period_ms, replay_seconds, Path(temp)))
            lines.append(_format_row("replay+sim", period_ms, gaps, cpu_pct))

    report = "\n".join(lines) + "\n"
    print(report)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(report)


if __name__ == "__main__":
    main()
