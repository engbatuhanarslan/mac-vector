"""Receive timestamps of drivers that do not count from 1970."""

from __future__ import annotations

import asyncio
from pathlib import Path
import time

import can
import pytest

from macvector.can_bus.manager import PythonCanChannelTransport, WorkspaceSessionCoordinator
from macvector.can_bus.rx_clock import RxClock
from macvector.models import ChannelConfig

WALL = 1_800_000_000.0
UPTIME = 1_764_000.0


def test_wall_time_is_not_changed() -> None:
    clock = RxClock()
    # Also a late frame, and one from a clock that runs ahead.
    for timestamp in (WALL, WALL - 60.0, WALL + 2.0):
        assert clock.to_wall_time(timestamp, WALL) == timestamp


@pytest.mark.parametrize("missing", [0.0, None, float("nan"), float("inf")])
def test_missing_timestamp_becomes_the_arrival_time(missing: float | None) -> None:
    assert RxClock().to_wall_time(missing, WALL) == WALL


def test_driver_intervals_are_kept_when_frames_arrive_late() -> None:
    clock = RxClock()
    delays = [0.001, 0.030, 0.002, 0.400, 0.001]
    times = [
        clock.to_wall_time(UPTIME + i * 0.05, WALL + i * 0.05 + delay)
        for i, delay in enumerate(delays)
    ]
    for earlier, later in zip(times, times[1:]):
        assert later - earlier == pytest.approx(0.05, abs=1e-5)


def test_late_first_frame_does_not_put_later_frames_in_the_future() -> None:
    clock = RxClock()
    clock.to_wall_time(UPTIME, WALL + 2.0)
    assert clock.to_wall_time(UPTIME + 2.05, WALL + 2.051) <= WALL + 2.051 + 0.05


def test_counter_wrap_and_paused_clock_continue_on_the_wall_clock() -> None:
    wrap = RxClock()
    last = 2**32 / 1e6  # gs_usb counts microseconds in 32 bits.
    wrap.to_wall_time(last, WALL)
    assert wrap.to_wall_time(0.01, WALL + 0.01) == WALL + 0.01

    paused = RxClock()
    paused.to_wall_time(UPTIME, WALL)
    assert paused.to_wall_time(UPTIME + 0.05, WALL + 3600.0) == WALL + 3600.0


@pytest.mark.asyncio
async def test_boot_relative_frames_advance_on_the_measurement_time_axis(
    tmp_path: Path,
) -> None:
    """The plot, Trace and recordings all read rel_time and timestamp from this record."""
    coordinator = WorkspaceSessionCoordinator(tmp_path, tmp_path)
    transport = PythonCanChannelTransport(
        ChannelConfig(id="CAN1", name="CAN1", interface="virtual", hardware_channel="rx_clock")
    )
    transport.set_receive_callback(coordinator._handle_raw_event)
    transport._reader = can.AsyncBufferedReader()
    frames = coordinator.subscribe()
    started = time.time()
    coordinator._measurement_t0 = started
    coordinator.running = True

    task = asyncio.create_task(transport._consume_loop())
    try:
        for i in range(5):
            transport._reader.on_message_received(
                can.Message(
                    arbitration_id=0x0CF00480, is_extended_id=True, data=bytes(8),
                    timestamp=UPTIME + i * 0.05,
                )
            )
            await asyncio.sleep(0.05)
        records = [await asyncio.wait_for(frames.get(), 2.0) for _ in range(5)]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert records[-1].rel_time > records[0].rel_time + 0.15
    assert all(later.rel_time > earlier.rel_time for earlier, later in zip(records, records[1:]))
    assert all(started - 0.1 <= record.timestamp <= time.time() + 0.1 for record in records)
