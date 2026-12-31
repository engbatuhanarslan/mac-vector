"""Focused tests for Steps 3-6: listen-only mode, live statistics, missing-frame monitor, and PCAN reconnect."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from unittest.mock import patch

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.can_bus.manager import (
    _PCAN_ERROR_BUSHEAVY,
    _PCAN_ERROR_ILLHW,
    _PCAN_ERROR_OK,
    WorkspaceSessionCoordinator,
)
from macvector.models import ChannelConfig, TransmitRequest, TxMessageDraft


class _FakePcanBus(can.BusABC):
    def __init__(
        self,
        *,
        status_code: int = _PCAN_ERROR_OK,
        fail_send: Exception | None = None,
        listen_only: bool | None = None,
        **kwargs,
    ):
        self.kwargs = {**kwargs, **({"listen_only": listen_only} if listen_only is not None else {})}
        self.channel_info = str(kwargs.get("channel", "PCAN_USBBUS1"))
        self.status_code = status_code
        self.fail_send = fail_send
        self.sent: list[can.Message] = []
        self.shutdown_called = False
        super().__init__(channel=self.channel_info)

    def status(self) -> int:
        return self.status_code

    def send(self, msg: can.Message, timeout: float | None = None) -> None:
        if self.fail_send is not None:
            raise self.fail_send
        self.sent.append(msg)

    def _recv_internal(self, timeout: float | None = None):
        time.sleep(min(timeout or 0.01, 0.01))
        return None, False

    def shutdown(self) -> None:
        self.shutdown_called = True
        super().shutdown()


@pytest.mark.asyncio
async def test_step3_listen_only_virtual_and_pcan_and_reject_others(tmp_path: Path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)

    # Reject listen_only on unsupported interfaces
    with pytest.raises(ValueError, match="listen_only"):
        coord.upsert_channel(
            ChannelConfig(id="CAN3", interface="slcan", hardware_channel="/dev/tty0", listen_only=True)
        )

    # Virtual listen-only: no simulator started, TX blocked at coordinator, saved message, and transport
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel="vcan_lo_1",
            listen_only=True,
            simulator_profile="ev_powertrain",
        )
    )
    coord.channels["CAN2"].enabled = False
    await coord.start_measurement()
    try:
        transport = coord._transports["CAN1"]
        assert transport._sim is None
        with pytest.raises(RuntimeError, match="listen-only"):
            await coord.transmit(TransmitRequest(channel="CAN1", arbitration_id=0x123, data_hex="01 02"))
        saved = coord.save_tx_message(TxMessageDraft(channel="CAN1", arbitration_id=0x124, data_hex="AA BB"))
        with pytest.raises(RuntimeError, match="listen-only"):
            await coord.start_tx_message(saved.id)
        with pytest.raises(RuntimeError, match="listen-only"):
            await transport.send_frame(0x125, b"\x01\x02")
    finally:
        await coord.stop_measurement()

    # PCAN listen_only passes listen_only=True to can.Bus and fails closed if driver rejects it
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="pcan",
            hardware_channel="PCAN_USBBUS1",
            listen_only=True,
        )
    )
    created: list[_FakePcanBus] = []

    def fake_bus(**kwargs):
        b = _FakePcanBus(**kwargs)
        created.append(b)
        return b

    with patch("macvector.can_bus.manager.can.Bus", side_effect=fake_bus):
        await coord.start_measurement()
        assert created and created[0].kwargs.get("listen_only") is True
        created[0].status_code = _PCAN_ERROR_ILLHW
        coord._poll_channel_bus_status("CAN1", force=True)
        assert coord.stats["CAN1"].status == "error"
        assert coord.stats["CAN1"].last_tx_error is None
        assert coord.stats["CAN1"].tx_attempt_count == 0
        await coord.stop_measurement()

    with patch("macvector.can_bus.manager.can.Bus", side_effect=can.CanInitializationError("listen_only unsupported")):
        snap = await coord.start_measurement()
        assert snap["channels"]["CAN1"]["status"] == "error"
        assert "listen_only unsupported" in (snap["channels"]["CAN1"]["error_message"] or "")
        await coord.stop_measurement()


@pytest.mark.asyncio
async def test_step4_and_step5_live_stats_exclude_replay_and_detect_missing(tmp_path: Path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN1"].simulator_profile = "none"
    coord.channels["CAN2"].enabled = False
    await coord.start_measurement()
    try:
        # Feed replayed frame -> must NOT pollute live stats or monitor
        coord._on_replayed_frame(
            {
                "channel": "CAN1",
                "timestamp": 100.0,
                "direction": "Rx",
                "arbitration_id": 0x700,
                "data": b"\x01\x02",
                "is_extended": False,
                "is_fd": False,
            }
        )
        assert coord.stats["CAN1"].rx_count == 0
        assert coord.get_statistics_snapshot()["messages"] == []

        # Record 4 live RX frames at 100ms intervals -> learns period_ms ~= 100.0
        t0 = 1000.0
        for i in range(4):
            coord.bus_monitor.record_frame("CAN1", 0x200, False, "Rx", now_mono=t0 + i * 0.1)

        snap_ok = coord.get_statistics_snapshot(now_mono=t0 + 0.35)
        rec_ok = snap_ok["messages"][0]
        assert rec_ok["period_ms"] == pytest.approx(100.0, abs=1.0)
        assert rec_ok["state"] == "ok"
        assert rec_ok["hz"] > 0

        # Late at 160ms age
        snap_late = coord.get_statistics_snapshot(now_mono=t0 + 0.3 + 0.16)
        assert snap_late["messages"][0]["state"] == "late"

        # Missing at 350ms age, and Hz decays to 0 after 1s idle
        snap_missing = coord.get_statistics_snapshot(now_mono=t0 + 0.3 + 0.35)
        assert snap_missing["messages"][0]["state"] == "missing"

        snap_idle = coord.get_statistics_snapshot(now_mono=t0 + 2.0)
        assert snap_idle["messages"][0]["hz"] == 0.0

        # No false alarms when stopped
        await coord.stop_measurement()
        snap_stopped = coord.get_statistics_snapshot(now_mono=t0 + 5.0)
        assert snap_stopped["messages"][0]["state"] == "ok"
    finally:
        if coord.running:
            await coord.stop_measurement()


@pytest.mark.asyncio
async def test_step6_pcan_loss_and_manual_reconnect_isolated(tmp_path: Path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(id="CAN1", enabled=True, interface="pcan", hardware_channel="PCAN_USBBUS1")
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=True,
            interface="virtual",
            hardware_channel="vcan_iso_2",
            simulator_profile="none",
        )
    )

    pcan_buses: list[_FakePcanBus] = []
    orig_bus = can.Bus

    def bus_factory(**kwargs):
        if kwargs.get("interface") == "pcan":
            b = _FakePcanBus(**kwargs)
            pcan_buses.append(b)
            return b
        return orig_bus(**kwargs)

    with patch("macvector.can_bus.manager.can.Bus", side_effect=bus_factory):
        await coord.start_measurement()
        try:
            req1 = TransmitRequest(
                channel="CAN1", arbitration_id=0x111, data_hex="01", periodic=True, period_ms=50
            )
            req1.confirmation_token = coord.confirm_transmit(req1).confirmation_token
            job1 = await coord.transmit(req1)
            job2 = await coord.transmit(
                TransmitRequest(channel="CAN2", arbitration_id=0x222, data_hex="02", periodic=True, period_ms=50)
            )
            await asyncio.sleep(0.08)
            assert job1.active and job2.active

            # Simulate PCAN hardware loss on CAN1
            pcan_buses[-1].status_code = _PCAN_ERROR_ILLHW
            coord._poll_channel_bus_status("CAN1", force=True)
            await asyncio.sleep(0.05)

            # CAN1 stopped & in error; CAN2 unaffected and still active
            assert not job1.active
            assert coord.stats["CAN1"].status == "error"
            assert job2.active and coord.stats["CAN2"].status == "connected"

            # Reconnect rejected on virtual channel
            with pytest.raises(ValueError, match="PCAN"):
                await coord.reconnect_channel("CAN2")

            # Manual reconnect on CAN1 succeeds, does NOT auto-restart job1, keeps CAN2 intact
            snap = await coord.reconnect_channel("CAN1")
            assert snap["channels"]["CAN1"]["status"] == "connected"
            assert snap["channels"]["CAN2"]["status"] == "connected"
            assert not job1.active
            assert job2.active
        finally:
            await coord.stop_measurement()

        # Reconnect rejected when stopped
        with pytest.raises(RuntimeError, match="running"):
            await coord.reconnect_channel("CAN1")


def test_api_statistics_and_reconnect_endpoints(tmp_path: Path):
    app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path, static_dir=tmp_path / "none")
    with TestClient(app) as client:
        res = client.get("/api/statistics")
        assert res.status_code == 200
        body = res.json()
        assert "messages" in body and "errors" in body

        # Reconnect while stopped -> 409
        res_rec = client.post("/api/channels/CAN1/reconnect")
        assert res_rec.status_code == 409


@pytest.mark.asyncio
async def test_review_followups_pcan_signature_disconnect_and_race(tmp_path: Path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(id="CAN1", enabled=True, interface="pcan", hardware_channel="PCAN_USBBUS1", listen_only=True)
    )
    coord.channels["CAN2"].enabled = False

    # 1. Explicit PcanBus.__init__ capability check rejects before calling can.Bus
    bus_called = False

    def should_not_be_called(**kwargs):
        nonlocal bus_called
        bus_called = True
        return _FakePcanBus(**kwargs)

    class _OldPcanBus:
        def __init__(self, channel="PCAN_USBBUS1", bitrate=500000):
            pass

    with patch("can.interfaces.pcan.pcan.PcanBus", _OldPcanBus), patch(
        "macvector.can_bus.manager.can.Bus", side_effect=should_not_be_called
    ):
        snap = await coord.start_measurement()
        assert not bus_called
        assert snap["channels"]["CAN1"]["status"] == "error"
        assert "listen_only" in (snap["channels"]["CAN1"]["error_message"] or "")
        await coord.stop_measurement()

    # 2. Forced poll revealing PCAN loss prevents writing to disconnected transport;
    #    reconnect awaits prior disconnect and clears stale last_tx_error.
    coord.upsert_channel(
        ChannelConfig(id="CAN1", enabled=True, interface="pcan", hardware_channel="PCAN_USBBUS1", listen_only=False)
    )
    buses: list[_FakePcanBus] = []

    def make_pcan(**kwargs):
        b = _FakePcanBus(**kwargs)
        buses.append(b)
        return b

    with patch("macvector.can_bus.manager.can.Bus", side_effect=make_pcan):
        await coord.start_measurement()
        try:
            buses[0].status_code = _PCAN_ERROR_ILLHW
            with pytest.raises(RuntimeError, match="lost"):
                await coord.transmit(TransmitRequest(channel="CAN1", arbitration_id=0x123, data_hex="01"))
            assert len(buses[0].sent) == 0
            assert coord.stats["CAN1"].last_tx_error is not None

            # Reconnect awaits prior disconnect and clears stale last_tx_error
            snap = await coord.reconnect_channel("CAN1")
            assert buses[0].shutdown_called
            assert snap["channels"]["CAN1"]["status"] == "connected"
            assert snap["channels"]["CAN1"]["last_tx_error"] is None

            # 3. Reconnect racing with stop_measurement cannot leave an open transport
            orig_connect = type(coord._transports["CAN1"]).connect

            async def slow_connect_then_stop(self_transport):
                await coord.stop_measurement()
                await orig_connect(self_transport)

            with patch("macvector.can_bus.manager.PythonCanChannelTransport.connect", slow_connect_then_stop):
                with pytest.raises(RuntimeError, match="stopped during reconnect"):
                    await coord.reconnect_channel("CAN1")
            assert "CAN1" not in coord._transports
            assert all(bus.shutdown_called for bus in buses)
        finally:
            if coord.running:
                await coord.stop_measurement()


def test_live_counts_and_rate_do_not_include_replayed_rx_or_tx(tmp_path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.running = True
    coord.stats["CAN1"].status = "connected"
    for direction in ("Rx", "Tx"):
        coord._on_replayed_frame(dict(channel="CAN1", timestamp=1.2, direction=direction,
                                      arbitration_id=0x255, data=[1, 2]))
    assert len(coord.get_recent_frames()) == 2
    channel = coord.get_status_snapshot()["channels"]["CAN1"]
    assert all(channel[k] == 0 for k in ("fps", "bus_load_pct", "rx_count", "tx_count"))
    assert coord.get_statistics_snapshot() == {"messages": [], "errors": []}


def test_dbc_timeout_recovers_and_preserves_identifier_format(tmp_path):
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.running = True
    coord.stats["CAN1"].status = "connected"
    dbc = coord.dbc_engine.load_dbc_string(
        'VERSION ""\nNS_ :\nBS_:\nBU_: ECU\nBO_ 256 Cmd: 8 ECU\n'
        ' SG_ State : 0|8@1+ (1,0) [0|255] "" Vector__XXX\n'
        'BA_DEF_ BO_ "GenMsgCycleTime" INT 0 5000;\n'
        'BA_ "GenMsgCycleTime" BO_ 256 100;\n', "test.dbc"
    )
    coord.channels["CAN1"].dbc_ids = [dbc.dbc_id]
    for extended in (False, True):
        coord.bus_monitor.record_frame("CAN1", 256, extended, "Rx", now_mono=1)
    snapshot = coord.get_statistics_snapshot(now_mono=1.4)["messages"]
    assert [m["state"] for m in snapshot] == ["missing", "learning"]
    coord.bus_monitor.record_frame("CAN1", 256, False, "Rx", now_mono=1.5)
    assert coord.get_statistics_snapshot(now_mono=1.51)["messages"][0]["state"] == "ok"


def test_rx_interval_variation_and_max_gap_unavailable_vs_zero_and_gaps():
    from macvector.can_bus.monitor import LiveBusMonitor

    monitor = LiveBusMonitor()

    def snap(now: float) -> dict:
        return monitor.snapshot(
            running=True,
            channel_active_fn=lambda _ch: True,
            dbc_cycle_fn=lambda _ch, _id, _ext: None,
            now_mono=now,
        )["messages"][0]

    # 1 frame -> 0 valid intervals: both variation and max_gap are unavailable (None)
    monitor.record_frame("CAN1", 0x120, False, "Rx", now_mono=10.0)
    m1 = snap(10.5)
    assert m1["interval_variation_ms"] is None
    assert m1["max_gap_ms"] is None

    # 2 frames (100 ms interval) -> 1 valid interval: max_gap available, variation still unavailable
    monitor.record_frame("CAN1", 0x120, False, "Rx", now_mono=10.1)
    m2 = snap(10.15)
    assert m2["interval_variation_ms"] is None
    assert m2["max_gap_ms"] == 100.0

    # 3 frames (two identical 100 ms intervals) -> variation is 0.0 (not None)
    monitor.record_frame("CAN1", 0x120, False, "Rx", now_mono=10.2)
    m3 = snap(10.25)
    assert m3["interval_variation_ms"] == 0.0
    assert m3["max_gap_ms"] == 100.0

    # Introduce a 350 ms gap, then return to 100 ms cadence -> max_gap persists at 350.0
    monitor.record_frame("CAN1", 0x120, False, "Rx", now_mono=10.55)
    monitor.record_frame("CAN1", 0x120, False, "Rx", now_mono=10.65)
    m5 = snap(10.70)
    # Valid intervals: [100.0, 100.0, 350.0, 100.0] -> mean=162.5, pop std=sqrt(11718.75)=108.25
    assert m5["interval_variation_ms"] == pytest.approx(108.25, abs=0.01)
    assert m5["max_gap_ms"] == 350.0
    # Without a DBC cycle, the 350 ms spike prevents learned_period_ms -> "learning";
    # with a 100 ms DBC cycle, state recovers to "ok" while max_gap_ms still preserves 350.0.
    assert m5["state"] == "learning"
    m5_dbc = monitor.snapshot(
        running=True,
        channel_active_fn=lambda _ch: True,
        dbc_cycle_fn=lambda _ch, _id, _ext: 100.0,
        now_mono=10.70,
    )["messages"][0]
    assert m5_dbc["state"] == "ok"
    assert m5_dbc["max_gap_ms"] == 350.0


def test_rx_interval_stats_mixed_traffic_and_invalid_nonmonotonic_timing():
    import math
    from macvector.can_bus.monitor import LiveBusMonitor

    monitor = LiveBusMonitor()

    # Mix: CAN1 Std Rx, CAN1 Ext Rx, CAN2 Std Rx, CAN1 Std Tx on same arbitration ID 0x100
    for t in (1.0, 1.1, 1.2):
        monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=t)
    # Inject invalid (NaN, inf), duplicate (1.2), and backwards (1.05) timestamps on CAN1 Std Rx
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=math.nan)
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=math.inf)
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=-math.inf)
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=1.2)
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=1.05)
    # Next valid frame at 1.3 should measure 100 ms from 1.2 (NOT 250 ms from 1.05!)
    monitor.record_frame("CAN1", 0x100, False, "Rx", now_mono=1.3)

    # CAN1 Ext Rx with jitter: intervals [50 ms, 150 ms] -> mean=100, pop std=50.0, max_gap=150.0
    for t in (1.0, 1.05, 1.20):
        monitor.record_frame("CAN1", 0x100, True, "Rx", now_mono=t)

    # CAN2 Std Rx with 1 frame only -> both None
    monitor.record_frame("CAN2", 0x100, False, "Rx", now_mono=1.0)

    # CAN1 Std Tx with multiple frames -> always None
    for t in (1.0, 1.1, 1.5):
        monitor.record_frame("CAN1", 0x100, False, "Tx", now_mono=t)

    msgs = {
        (m["channel"], m["arbitration_id"], m["is_extended"], m["direction"]): m
        for m in monitor.snapshot(
            running=True,
            channel_active_fn=lambda _ch: True,
            dbc_cycle_fn=lambda _ch, _id, _ext: None,
            now_mono=1.35,
        )["messages"]
    }

    can1_std_rx = msgs[("CAN1", 0x100, False, "Rx")]
    assert can1_std_rx["interval_variation_ms"] == 0.0
    assert can1_std_rx["max_gap_ms"] == 100.0

    can1_ext_rx = msgs[("CAN1", 0x100, True, "Rx")]
    assert can1_ext_rx["interval_variation_ms"] == 50.0
    assert can1_ext_rx["max_gap_ms"] == 150.0

    can2_std_rx = msgs[("CAN2", 0x100, False, "Rx")]
    assert can2_std_rx["interval_variation_ms"] is None
    assert can2_std_rx["max_gap_ms"] is None

    can1_std_tx = msgs[("CAN1", 0x100, False, "Tx")]
    assert can1_std_tx["interval_variation_ms"] is None
    assert can1_std_tx["max_gap_ms"] is None
    assert can1_std_tx["period_ms"] is None
    assert can1_std_tx["state"] is None


@pytest.mark.asyncio
async def test_rx_interval_stats_reset_on_new_measurement_and_bounded_memory(tmp_path: Path):
    from macvector.can_bus.monitor import LEARN_WINDOW_SIZE, MAX_MESSAGE_KEYS, LiveBusMonitor

    # 1. Reset across measurement sessions via coordinator
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN1"].simulator_profile = "none"
    coord.channels["CAN2"].enabled = False
    await coord.start_measurement()
    try:
        for t in (100.0, 100.1, 100.6):
            coord.bus_monitor.record_frame("CAN1", 0x300, False, "Rx", now_mono=t)
        first = coord.get_statistics_snapshot(now_mono=100.65)["messages"][0]
        assert first["max_gap_ms"] == 500.0
        assert first["interval_variation_ms"] == 200.0
    finally:
        await coord.stop_measurement()

    # Starting a new measurement clears prior session's max_gap and variation
    await coord.start_measurement()
    try:
        assert coord.get_statistics_snapshot()["messages"] == []
        for t in (200.0, 200.05, 200.10):
            coord.bus_monitor.record_frame("CAN1", 0x300, False, "Rx", now_mono=t)
        second = coord.get_statistics_snapshot(now_mono=200.12)["messages"][0]
        assert second["max_gap_ms"] == 50.0
        assert second["interval_variation_ms"] == 0.0
    finally:
        await coord.stop_measurement()

    # 2. Bounded memory: key cap & per-tracker interval window cap
    monitor = LiveBusMonitor()
    for i in range(MAX_MESSAGE_KEYS + 25):
        monitor.record_frame("CAN1", i, False, "Rx", now_mono=1.0)
    assert len(monitor._messages) == MAX_MESSAGE_KEYS

    for k in range(500):
        monitor.record_frame("CAN1", 0x18FEF100, True, "Rx", now_mono=10.0 + k * 0.02)
    tracker = monitor._messages[("CAN1", 0x18FEF100, True, "Rx")]
    assert len(tracker.intervals_ms) == LEARN_WINDOW_SIZE
    snap_msg = tracker.snapshot(now_mono=20.0, dbc_cycle_ms=None, evaluate_health=True)
    assert snap_msg["interval_variation_ms"] == 0.0
    assert snap_msg["max_gap_ms"] == 20.0
