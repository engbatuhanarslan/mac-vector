"""Focused deterministic regression tests for PEAK PCAN diagnostics, virtual single-shot TX,
disconnected physical TX safety, and CAN/CAN-FD frame ID & payload validation.

Strictly uses virtual buses and mocks — never opens real hardware or sends on physical CAN interfaces.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import can
import can.interfaces.pcan.basic as pcan_basic_mod
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
import macvector.can_bus.hardware as hw_mod
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.models import ChannelConfig, TransmitRequest


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _install_safe_bus_guard(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Allow only python-can 'virtual' buses; record and block any physical interface open attempt."""
    real_bus = can.Bus
    physical_calls: list[dict[str, Any]] = []

    def guarded_bus(*args: Any, **kwargs: Any) -> Any:
        iface = kwargs.get("interface")
        if iface is None and len(args) >= 2:
            iface = args[1]
        if iface != "virtual":
            physical_calls.append({"args": args, "kwargs": dict(kwargs)})
            raise AssertionError(f"Physical can.Bus open blocked by test safety guard: interface={iface!r}")
        return real_bus(*args, **kwargs)

    monkeypatch.setattr(can, "Bus", guarded_bus)
    return physical_calls


async def test_virtual_single_shot_delivery_to_separate_receiver_and_no_periodic_sends(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Single-shot virtual TX delivers exact frame once to a separate virtual receiver with zero periodic repeats."""
    physical_calls = _install_safe_bus_guard(monkeypatch)
    vchan = "vcan_single_shot_regression"

    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel=vchan,
            bitrate=500000,
            fd=False,
            simulator_profile="none",
        )
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=False,
            interface="virtual",
            hardware_channel="vcan_unused_2",
            simulator_profile="none",
        )
    )

    separate_rx = can.Bus(interface="virtual", channel=vchan, receive_own_messages=False)
    try:
        await coord.start_measurement()
        info = await coord.transmit(
            TransmitRequest(
                channel="CAN1",
                arbitration_id=0x123,
                is_extended=False,
                is_fd=False,
                periodic=False,
                period_ms=15,
                mode="raw",
                data_hex="DE AD BE EF 01 02 03 04",
            )
        )

        assert info.periodic is False
        assert info.active is False
        assert info.sent_count == 1
        assert coord.list_transmit_jobs() == []

        first_msg = await asyncio.to_thread(separate_rx.recv, 0.5)
        assert first_msg is not None, "Expected single-shot frame on separate virtual receiver"
        assert first_msg.arbitration_id == 0x123
        assert bool(first_msg.is_extended_id) is False
        assert bytes(first_msg.data) == bytes.fromhex("DE AD BE EF 01 02 03 04")

        # Wait well past multiple period_ms intervals to prove no unintended cyclic job was scheduled
        await asyncio.sleep(0.08)
        extra_msg = separate_rx.recv(timeout=0.0)
        assert extra_msg is None, f"Unexpected repeated frame received after single-shot TX: {extra_msg}"
        assert coord.list_transmit_jobs() == []
        assert coord.stats["CAN1"].tx_count == 1
        assert physical_calls == []
    finally:
        await coord.stop_measurement()
        separate_rx.shutdown()


def test_missing_pcan_driver_on_darwin_reports_no_detected_channels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When Darwin lacks MacCAN PCBUSB library, PCAN interface reports driver_available=False and detected_channels=[]."""
    monkeypatch.setattr(hw_mod.platform, "system", lambda: "Darwin")
    driver = MagicMock(side_effect=OSError("PCBUSB library not found"))
    monkeypatch.setattr(pcan_basic_mod, "PCANBasic", driver)
    probe = MagicMock(return_value=[])
    monkeypatch.setattr(can, "detect_available_configs", probe)

    available, channels, notes = hw_mod._check_pcan_driver()
    assert not available
    assert channels == []
    assert "PCBUSB" in notes
    probe.assert_not_called()


@pytest.mark.parametrize("running", [False, True], ids=["stopped", "running"])
def test_disconnected_physical_tx_does_not_auto_open_hardware(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, running: bool,
) -> None:
    """A stopped measurement or a failed physical channel must never auto-open on TX."""
    bus = MagicMock(side_effect=AssertionError("Unexpected hardware access"))
    monkeypatch.setattr(can, "Bus", bus)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord = app.state.coordinator
    coord.upsert_channel(ChannelConfig(
        id="CAN1", interface="pcan", hardware_channel="PCAN_USBBUS1", simulator_profile="none",
    ))
    coord.channels["CAN2"].enabled = False
    coord.running = running
    if running:
        coord.stats["CAN1"].status = "error"

    with TestClient(app) as client:
        res = client.post("/api/transmit/send", json={
            "channel": "CAN1", "arbitration_id": 0x100, "periodic": running, "data_hex": "01 02",
        })
        assert res.status_code == 400
        expected = "not connected" if running else "start measurement explicitly"
        assert expected in res.json()["detail"]
        bus.assert_not_called()
        assert coord.list_transmit_jobs() == []


@pytest.mark.parametrize(
    ("case_name", "req_overrides"),
    [
        ("negative_arbitration_id", {"arbitration_id": -1, "is_extended": False, "data_hex": "01 02"}),
        ("standard_id_above_11_bit", {"arbitration_id": 0x800, "is_extended": False, "data_hex": "01 02"}),
        ("extended_id_above_29_bit", {"arbitration_id": 0x20000000, "is_extended": True, "data_hex": "01 02"}),
        ("invalid_raw_hex_characters", {"arbitration_id": 0x100, "is_extended": False, "data_hex": "GG HH"}),
        ("invalid_odd_length_raw_hex", {"arbitration_id": 0x100, "is_extended": False, "data_hex": "ABC"}),
        (
            "classic_can_payload_over_8_bytes",
            {
                "arbitration_id": 0x100,
                "is_extended": False,
                "is_fd": False,
                "data_hex": " ".join(["AA"] * 9),
            },
        ),
        (
            "can_fd_payload_over_64_bytes",
            {
                "arbitration_id": 0x100,
                "is_extended": False,
                "is_fd": True,
                "data_hex": " ".join(["BB"] * 65),
            },
        ),
        (
            "fd_frame_on_classic_non_fd_channel",
            {
                "channel": "CAN1",
                "arbitration_id": 0x100,
                "is_extended": False,
                "is_fd": True,
                "data_hex": " ".join(["CC"] * 12),
            },
        ),
    ],
)
@pytest.mark.parametrize("is_periodic", [False, True], ids=["single_shot", "periodic"])
def test_invalid_ids_payload_lengths_and_fd_on_classic_rejected_before_scheduling_or_sending(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case_name: str,
    req_overrides: dict[str, Any],
    is_periodic: bool,
) -> None:
    """Invalid IDs, raw hex, Classic >8B, FD >64B, and FD-on-Classic must fail before send_frame or job scheduling."""
    _install_safe_bus_guard(monkeypatch)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord: WorkspaceSessionCoordinator = app.state.coordinator

    # CAN1 = Classic CAN (fd=False), CAN2 = CAN FD enabled (fd=True)
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel=f"vcan_classic_{case_name}_{is_periodic}",
            bitrate=500000,
            fd=False,
            simulator_profile="none",
        )
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=True,
            interface="virtual",
            hardware_channel=f"vcan_fd_{case_name}_{is_periodic}",
            bitrate=500000,
            fd=True,
            data_bitrate=2000000,
            simulator_profile="none",
        )
    )

    target_channel = "CAN2" if case_name == "can_fd_payload_over_64_bytes" else "CAN1"
    payload: dict[str, Any] = {
        "channel": target_channel,
        "arbitration_id": 0x100,
        "is_extended": False,
        "is_fd": False,
        "periodic": is_periodic,
        "period_ms": 20,
        "mode": "raw",
        "data_hex": "01 02 03 04",
        **req_overrides,
    }

    with TestClient(app) as client:
        start_res = client.post("/api/measurement/start")
        assert start_res.status_code == 200

        # Spy on active virtual transports to prove send_frame is NEVER invoked on invalid requests
        send_spy = AsyncMock()
        assert "CAN1" in coord._transports
        for tr in coord._transports.values():
            monkeypatch.setattr(tr, "send_frame", send_spy)

        res = client.post("/api/transmit/send", json=payload)
        assert res.status_code in (400, 422), (
            f"Case {case_name} (periodic={is_periodic}) should be rejected with 400/422, "
            f"got {res.status_code}: {res.text}"
        )
        assert send_spy.call_count == 0, (
            f"Case {case_name} invoked transport.send_frame despite invalid request"
        )
        assert coord.list_transmit_jobs() == [], (
            f"Case {case_name} scheduled a periodic TX job despite invalid request: {coord.list_transmit_jobs()}"
        )


def test_signal_mode_fd_and_payload_validation_before_scheduling_or_sending(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Signal-mode TX with >8B DBC message or is_fd=True on Classic CAN channel is rejected before send/scheduling."""
    _install_safe_bus_guard(monkeypatch)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord: WorkspaceSessionCoordinator = app.state.coordinator

    fd_dbc = """VERSION ""
NS_ :
BS_:
BU_: ECU_FD
BO_ 768 FD_Telemetry: 16 ECU_FD
 SG_ PayloadWord0 : 0|64@1+ (1,0) [0|1000] "" Vector__XXX
 SG_ PayloadWord1 : 64|64@1+ (1,0) [0|1000] "" Vector__XXX
"""
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel="vcan_sig_classic",
            bitrate=500000,
            fd=False,
            simulator_profile="none",
        )
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=False,
            interface="virtual",
            hardware_channel="vcan_sig_unused",
            simulator_profile="none",
        )
    )

    with TestClient(app) as client:
        up = client.post(
            "/api/dbc/upload-text",
            json={"filename": "fd_test.dbc", "content": fd_dbc, "bind_channel": "CAN1"},
        )
        assert up.status_code == 200
        dbc_id = up.json()["dbc_id"]

        assert client.post("/api/measurement/start").status_code == 200
        send_spy = AsyncMock()
        assert "CAN1" in coord._transports
        for tr in coord._transports.values():
            monkeypatch.setattr(tr, "send_frame", send_spy)

        # 16-byte DBC message transmitted on Classic (fd=False) channel must be rejected
        res_classic_16b = client.post(
            "/api/transmit/send",
            json={
                "channel": "CAN1",
                "arbitration_id": 768,
                "is_extended": False,
                "is_fd": False,
                "periodic": True,
                "period_ms": 25,
                "mode": "signals",
                "dbc_id": dbc_id,
                "signal_values": {"PayloadWord0": 42, "PayloadWord1": 99},
            },
        )
        assert res_classic_16b.status_code == 400
        assert "Classic CAN payload length" in res_classic_16b.json()["detail"]

        # Requesting is_fd=True with standard 8-byte EV message on Classic (fd=False) channel must also be rejected
        res_fd_flag_on_classic = client.post(
            "/api/transmit/send",
            json={
                "channel": "CAN1",
                "arbitration_id": 256,
                "is_extended": False,
                "is_fd": True,
                "periodic": False,
                "period_ms": 25,
                "mode": "signals",
                "dbc_id": "dbc_powertrain_ev",
                "signal_values": {"GearSelector": 3},
            },
        )
        assert res_fd_flag_on_classic.status_code == 400
        assert "CAN FD frame" in res_fd_flag_on_classic.json()["detail"]

        assert send_spy.call_count == 0
        assert coord.list_transmit_jobs() == []
