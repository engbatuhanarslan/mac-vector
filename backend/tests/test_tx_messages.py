"""Focused FastAPI regression tests for saved TX Message List endpoints (/api/transmit/messages*).

Strictly uses virtual buses and mocks — never opens real hardware or triggers physical device detection.
"""

from __future__ import annotations

from pathlib import Path
import time
from typing import Any
from unittest.mock import MagicMock

import can
from fastapi.testclient import TestClient
import pytest

import macvector.api.server as server_mod
from macvector.api.server import create_app
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.models import ChannelConfig


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _build_virtual_only_app(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    vcan_name: str,
    allow_virtual_bus_open: bool = True,
):
    """Create a FastAPI app isolated from hardware detection and any non-virtual bus access."""
    real_bus = can.Bus
    bus_opens: list[dict[str, Any]] = []

    def guarded_bus(*args: Any, **kwargs: Any) -> Any:
        iface = kwargs.get("interface")
        if iface is None and len(args) >= 2:
            iface = args[1]
        if not allow_virtual_bus_open:
            raise AssertionError(f"Expected zero can.Bus opens while stopped, got kwargs={kwargs!r}")
        if iface != "virtual":
            raise AssertionError(f"Blocked non-virtual can.Bus open in test: interface={iface!r}")
        bus_opens.append(dict(kwargs))
        return real_bus(*args, **kwargs)

    monkeypatch.setattr(can, "Bus", guarded_bus)
    monkeypatch.setattr(
        can,
        "detect_available_configs",
        MagicMock(side_effect=AssertionError("Hardware detection must not run in TX message tests")),
    )
    monkeypatch.setattr(
        server_mod,
        "discover_hardware_interfaces",
        MagicMock(side_effect=AssertionError("Hardware discovery endpoint must not be invoked")),
    )

    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord: WorkspaceSessionCoordinator = app.state.coordinator
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel=vcan_name,
            bitrate=500000,
            fd=False,
            dbc_ids=["dbc_powertrain_ev"],
            simulator_profile="none",
        )
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=False,
            interface="virtual",
            hardware_channel=f"{vcan_name}_unused",
            bitrate=250000,
            fd=False,
            simulator_profile="none",
        )
    )
    return app, coord, bus_opens


def test_crud_raw_and_dbc_when_stopped_opens_no_bus_and_blocks_stopped_start(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Create, edit, list, and delete raw + DBC TX messages while stopped without opening any bus; start is blocked (409)."""
    app, coord, bus_opens = _build_virtual_only_app(
        tmp_path,
        monkeypatch,
        vcan_name="vcan_tx_stopped_crud",
        allow_virtual_bus_open=False,
    )

    with TestClient(app) as client:
        assert client.get("/api/transmit/messages").json() == []

        # 1. Create raw message while stopped (blank name defaults to hex ID, hex normalized)
        raw_res = client.post(
            "/api/transmit/messages",
            json={
                "name": "   ",
                "channel": "CAN1",
                "arbitration_id": 0x1A5,
                "is_extended": False,
                "is_fd": False,
                "periodic": True,
                "period_ms": 50,
                "mode": "raw",
                "data_hex": "0xde, ad, be, ef",
            },
        )
        assert raw_res.status_code == 200
        raw_msg = raw_res.json()
        raw_id = raw_msg["id"]
        assert raw_msg["name"] == "0x1A5"
        assert raw_msg["data_hex"] == "DE AD BE EF"
        assert raw_msg["periodic"] is True

        # 2. Create DBC signals-mode message while stopped (blank name defaults to DBC message name)
        dbc_res = client.post(
            "/api/transmit/messages",
            json={
                "name": "",
                "channel": "CAN1",
                "arbitration_id": 256,  # VCU_DriveCommand in powertrain_ev.dbc
                "periodic": True,
                "period_ms": 20,
                "mode": "signals",
                "dbc_id": "dbc_powertrain_ev",
                "signal_values": {
                    "GearSelector": 3,
                    "AccelPedalPos": 40.0,
                    "TorqueRequestNm": 120.0,
                },
            },
        )
        assert dbc_res.status_code == 200
        dbc_msg = dbc_res.json()
        dbc_msg_id = dbc_msg["id"]
        assert dbc_msg["name"] == "VCU_DriveCommand"
        assert len(bytes.fromhex(dbc_msg["data_hex"])) == 8

        # 3. List both saved rows
        listed = client.get("/api/transmit/messages").json()
        assert [m["id"] for m in listed] == [raw_id, dbc_msg_id]

        # 4. Edit raw and DBC messages while stopped
        edit_raw = client.put(
            f"/api/transmit/messages/{raw_id}",
            json={
                "name": "Wakeup_Frame",
                "channel": "CAN1",
                "arbitration_id": 0x1A5,
                "is_extended": False,
                "is_fd": False,
                "periodic": False,
                "period_ms": 100,
                "mode": "raw",
                "data_hex": "11 22 33 44",
            },
        )
        assert edit_raw.status_code == 200
        assert edit_raw.json()["name"] == "Wakeup_Frame"
        assert edit_raw.json()["data_hex"] == "11 22 33 44"
        assert edit_raw.json()["periodic"] is False

        edit_dbc = client.put(
            f"/api/transmit/messages/{dbc_msg_id}",
            json={
                "name": "Drive_Torque_200Nm",
                "channel": "CAN1",
                "arbitration_id": 256,
                "periodic": True,
                "period_ms": 25,
                "mode": "signals",
                "dbc_id": "dbc_powertrain_ev",
                "signal_values": {
                    "GearSelector": 4,
                    "AccelPedalPos": 75.0,
                    "TorqueRequestNm": 200.0,
                },
            },
        )
        assert edit_dbc.status_code == 200
        assert edit_dbc.json()["name"] == "Drive_Torque_200Nm"
        assert edit_dbc.json()["data_hex"] != dbc_msg["data_hex"]

        # 5. Starting a saved message while measurement is stopped must be blocked (409) without auto-starting
        blocked_start = client.post(f"/api/transmit/messages/{raw_id}/start")
        assert blocked_start.status_code == 409
        assert "Start measurement" in blocked_start.json()["detail"]
        assert coord.running is False
        assert coord._transports == {}
        assert coord.list_transmit_jobs() == []
        assert bus_opens == []

        # Unknown message ID returns 404 on edit/start/delete
        assert (
            client.put(
                "/api/transmit/messages/msg_missing",
                json={"channel": "CAN1", "arbitration_id": 0x100, "mode": "raw", "data_hex": "01"},
            ).status_code
            == 404
        )
        assert client.post("/api/transmit/messages/msg_missing/start").status_code == 404
        assert client.delete("/api/transmit/messages/msg_missing").status_code == 404

        # 6. Delete both saved messages while stopped
        del_raw = client.delete(f"/api/transmit/messages/{raw_id}")
        assert del_raw.status_code == 200
        assert del_raw.json() == {"removed": True}

        del_dbc = client.delete(f"/api/transmit/messages/{dbc_msg_id}")
        assert del_dbc.status_code == 200
        assert client.get("/api/transmit/messages").json() == []
        assert bus_opens == []


def test_two_concurrent_virtual_cyclic_messages_independent_start_stop_and_active_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Start/stop two concurrent virtual cyclic messages independently while preserving rows, and reject active edit/delete/duplicates."""
    vchan = "vcan_tx_concurrent_cyclic"
    app, coord, _ = _build_virtual_only_app(tmp_path, monkeypatch, vcan_name=vchan)

    rx_bus = can.Bus(interface="virtual", channel=vchan, receive_own_messages=False)
    try:
        with TestClient(app) as client:
            msg_a = client.post(
                "/api/transmit/messages",
                json={
                    "name": "Cyclic_Raw_A",
                    "channel": "CAN1",
                    "arbitration_id": 0x201,
                    "periodic": True,
                    "period_ms": 15,
                    "mode": "raw",
                    "data_hex": "AA 01",
                },
            ).json()
            msg_b = client.post(
                "/api/transmit/messages",
                json={
                    "name": "Cyclic_DBC_B",
                    "channel": "CAN1",
                    "arbitration_id": 256,  # 0x100 VCU_DriveCommand
                    "periodic": True,
                    "period_ms": 15,
                    "mode": "signals",
                    "dbc_id": "dbc_powertrain_ev",
                    "signal_values": {"GearSelector": 3, "TorqueRequestNm": 95.0},
                },
            ).json()
            dup_same_id = client.post(
                "/api/transmit/messages",
                json={
                    "name": "Duplicate_0x201",
                    "channel": "CAN1",
                    "arbitration_id": 0x201,
                    "periodic": True,
                    "period_ms": 25,
                    "mode": "raw",
                    "data_hex": "BB 02",
                },
            ).json()

            assert client.post("/api/measurement/start").status_code == 200

            # Start both cyclic messages A and B concurrently
            start_a = client.post(f"/api/transmit/messages/{msg_a['id']}/start")
            assert start_a.status_code == 200
            assert start_a.json()["job_id"] == msg_a["id"]
            assert start_a.json()["active"] is True

            start_b = client.post(f"/api/transmit/messages/{msg_b['id']}/start")
            assert start_b.status_code == 200
            assert start_b.json()["job_id"] == msg_b["id"]
            assert start_b.json()["active"] is True

            # Verify both frames arrive repeatedly on separate virtual receiver
            seen_counts = {0x201: 0, 256: 0}
            deadline = time.monotonic() + 1.0
            while time.monotonic() < deadline and (seen_counts[0x201] < 2 or seen_counts[256] < 2):
                rx = rx_bus.recv(timeout=0.05)
                if rx is not None and rx.arbitration_id in seen_counts:
                    seen_counts[rx.arbitration_id] += 1
            assert seen_counts[0x201] >= 2
            assert seen_counts[256] >= 2

            # Reject re-starting already active saved message (409)
            restart_active = client.post(f"/api/transmit/messages/{msg_a['id']}/start")
            assert restart_active.status_code == 409
            assert "Stop the running message first" in restart_active.json()["detail"]

            # Reject editing or deleting an active cyclic message (409)
            edit_active = client.put(
                f"/api/transmit/messages/{msg_a['id']}",
                json={
                    "name": "Mutate_While_Active",
                    "channel": "CAN1",
                    "arbitration_id": 0x201,
                    "periodic": True,
                    "period_ms": 20,
                    "mode": "raw",
                    "data_hex": "CC 03",
                },
            )
            assert edit_active.status_code == 409
            assert "Stop the running message first" in edit_active.json()["detail"]

            delete_active = client.delete(f"/api/transmit/messages/{msg_a['id']}")
            assert delete_active.status_code == 409
            assert "Stop the running message first" in delete_active.json()["detail"]

            # Reject duplicate cyclic message with same channel, arbitration_id, and format (400)
            dup_saved_start = client.post(f"/api/transmit/messages/{dup_same_id['id']}/start")
            assert dup_saved_start.status_code == 400
            assert "already active" in dup_saved_start.json()["detail"]

            dup_adhoc_send = client.post(
                "/api/transmit/send",
                json={
                    "channel": "CAN1",
                    "arbitration_id": 0x201,
                    "is_extended": False,
                    "periodic": True,
                    "period_ms": 30,
                    "mode": "raw",
                    "data_hex": "FF",
                },
            )
            assert dup_adhoc_send.status_code == 400
            assert "already active" in dup_adhoc_send.json()["detail"]

            # Reject hijacking a saved message ID through ad-hoc /api/transmit/send
            hijack_res = client.post(
                "/api/transmit/send",
                json={
                    "job_id": dup_same_id["id"],
                    "channel": "CAN1",
                    "arbitration_id": 0x333,
                    "periodic": False,
                    "mode": "raw",
                    "data_hex": "01",
                },
            )
            assert hijack_res.status_code == 400
            assert "saved message start action" in hijack_res.json()["detail"]

            # Stop message A via DELETE /api/transmit/jobs/{id}: B keeps running and both saved rows stay intact
            stop_a = client.delete(f"/api/transmit/jobs/{msg_a['id']}")
            assert stop_a.status_code == 200
            assert stop_a.json() == {"stopped": True, "job_id": msg_a["id"]}

            # Drain any already-queued frames from before stop_a completed
            while rx_bus.recv(timeout=0.01) is not None:
                pass

            post_stop_a = 0
            post_stop_b = 0
            check_until = time.monotonic() + 0.12
            while time.monotonic() < check_until:
                rx = rx_bus.recv(timeout=0.02)
                if rx is None:
                    continue
                if rx.arbitration_id == 0x201:
                    post_stop_a += 1
                elif rx.arbitration_id == 256:
                    post_stop_b += 1

            assert post_stop_a == 0, "Stopped message A must emit no further cyclic frames"
            assert post_stop_b >= 2, "Message B must continue running after message A stops"

            # Saved message rows are preserved after stopping A (and after stopping B)
            rows_mid = client.get("/api/transmit/messages").json()
            assert [r["id"] for r in rows_mid] == [msg_a["id"], msg_b["id"], dup_same_id["id"]]

            # Now stopped message A can be edited and started again, or deleted after stop
            edit_after_stop = client.put(
                f"/api/transmit/messages/{msg_a['id']}",
                json={
                    "name": "Cyclic_Raw_A_Updated",
                    "channel": "CAN1",
                    "arbitration_id": 0x202,
                    "periodic": True,
                    "period_ms": 20,
                    "mode": "raw",
                    "data_hex": "AA 99",
                },
            )
            assert edit_after_stop.status_code == 200

            stop_b = client.delete(f"/api/transmit/jobs/{msg_b['id']}")
            assert stop_b.status_code == 200
            assert coord.list_transmit_jobs() == []

            rows_after = client.get("/api/transmit/messages").json()
            assert [r["id"] for r in rows_after] == [msg_a["id"], msg_b["id"], dup_same_id["id"]]
            client.post("/api/measurement/stop")
    finally:
        rx_bus.shutdown()


def test_saved_single_shot_message_sends_once_preserves_row_and_can_fire_again(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Starting a non-periodic saved TX message delivers exactly one frame, leaves no active job, and preserves the row."""
    vchan = "vcan_tx_saved_single_shot"
    app, coord, _ = _build_virtual_only_app(tmp_path, monkeypatch, vcan_name=vchan)

    rx_bus = can.Bus(interface="virtual", channel=vchan, receive_own_messages=False)
    try:
        with TestClient(app) as client:
            created = client.post(
                "/api/transmit/messages",
                json={
                    "name": "OneShot_Diag_Ping",
                    "channel": "CAN1",
                    "arbitration_id": 0x7DF,
                    "periodic": False,
                    "period_ms": 15,
                    "mode": "raw",
                    "data_hex": "02 01 00 00 00 00 00 00",
                },
            )
            assert created.status_code == 200
            msg_id = created.json()["id"]

            assert client.post("/api/measurement/start").status_code == 200

            fire1 = client.post(f"/api/transmit/messages/{msg_id}/start")
            assert fire1.status_code == 200
            body1 = fire1.json()
            assert body1["job_id"] == msg_id
            assert body1["periodic"] is False
            assert body1["active"] is False
            assert body1["sent_count"] == 1
            assert client.get("/api/transmit/jobs").json() == []

            rx1 = rx_bus.recv(timeout=0.5)
            assert rx1 is not None
            assert rx1.arbitration_id == 0x7DF
            assert bytes(rx1.data) == bytes.fromhex("02 01 00 00 00 00 00 00")

            # Ensure no periodic follow-up frames arrive
            time.sleep(0.06)
            assert rx_bus.recv(timeout=0.0) is None

            # Row remains saved and can be triggered again immediately
            assert [m["id"] for m in client.get("/api/transmit/messages").json()] == [msg_id]
            fire2 = client.post(f"/api/transmit/messages/{msg_id}/start")
            assert fire2.status_code == 200
            assert fire2.json()["sent_count"] == 1
            rx2 = rx_bus.recv(timeout=0.5)
            assert rx2 is not None and rx2.arbitration_id == 0x7DF
            assert coord.stats["CAN1"].tx_count == 2

            client.post("/api/measurement/stop")
    finally:
        rx_bus.shutdown()


@pytest.mark.parametrize(
    ("case_name", "draft"),
    [
        (
            "unknown_channel",
            {"channel": "CAN99", "arbitration_id": 0x100, "mode": "raw", "data_hex": "01 02"},
        ),
        (
            "standard_id_over_11_bit",
            {"channel": "CAN1", "arbitration_id": 0x800, "is_extended": False, "mode": "raw", "data_hex": "01"},
        ),
        (
            "extended_id_over_29_bit",
            {"channel": "CAN1", "arbitration_id": 0x20000000, "is_extended": True, "mode": "raw", "data_hex": "01"},
        ),
        (
            "odd_hex_digits",
            {"channel": "CAN1", "arbitration_id": 0x100, "mode": "raw", "data_hex": "123"},
        ),
        (
            "non_hex_characters",
            {"channel": "CAN1", "arbitration_id": 0x100, "mode": "raw", "data_hex": "ZZ 11"},
        ),
        (
            "classic_payload_over_8_bytes",
            {"channel": "CAN1", "arbitration_id": 0x100, "is_fd": False, "mode": "raw", "data_hex": " ".join(["AA"] * 9)},
        ),
        (
            "fd_frame_on_classic_channel",
            {"channel": "CAN1", "arbitration_id": 0x100, "is_fd": True, "mode": "raw", "data_hex": "01 02"},
        ),
        (
            "signals_mode_without_dbc_id",
            {"channel": "CAN1", "arbitration_id": 256, "mode": "signals", "dbc_id": None},
        ),
        (
            "signals_mode_with_missing_dbc_id",
            {"channel": "CAN1", "arbitration_id": 256, "mode": "signals", "dbc_id": "dbc_nonexistent"},
        ),
        (
            "signals_mode_unknown_message_frame_id",
            {"channel": "CAN1", "arbitration_id": 0x777, "mode": "signals", "dbc_id": "dbc_powertrain_ev"},
        ),
    ],
)
def test_invalid_tx_message_drafts_rejected_on_create_and_edit_without_mutating_state(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case_name: str,
    draft: dict[str, Any],
) -> None:
    """Invalid raw/signal payloads and IDs are rejected (400) on create and update without opening a bus or corrupting saved rows."""
    app, _coord, bus_opens = _build_virtual_only_app(
        tmp_path,
        monkeypatch,
        vcan_name=f"vcan_invalid_{case_name}",
        allow_virtual_bus_open=False,
    )

    with TestClient(app) as client:
        valid = client.post(
            "/api/transmit/messages",
            json={
                "name": "Valid_Baseline",
                "channel": "CAN1",
                "arbitration_id": 0x120,
                "mode": "raw",
                "data_hex": "01 02 03",
            },
        ).json()

        bad_create = client.post("/api/transmit/messages", json=draft)
        assert bad_create.status_code == 400, f"{case_name} expected 400 on create, got {bad_create.status_code}"

        bad_update = client.put(f"/api/transmit/messages/{valid['id']}", json=draft)
        assert bad_update.status_code == 400, f"{case_name} expected 400 on update, got {bad_update.status_code}"

        # Baseline row remains untouched
        rows = client.get("/api/transmit/messages").json()
        assert len(rows) == 1
        assert rows[0]["name"] == "Valid_Baseline"
        assert rows[0]["data_hex"] == "01 02 03"
        assert bus_opens == []


def test_deleted_dbc_and_stale_dbc_encoding_rejected_before_sending(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Saved signal-mode messages reject start (400) when their DBC is deleted or when DBC signal encoding changes until re-saved."""
    vchan = "vcan_tx_stale_and_deleted_dbc"
    app, coord, _ = _build_virtual_only_app(tmp_path, monkeypatch, vcan_name=vchan)

    custom_dbc = """VERSION ""
NS_ :
BS_:
BU_: ECU_TX
BO_ 600 Custom_Cmd: 8 ECU_TX
 SG_ TargetSpeed : 0|16@1+ (1,0) [0|5000] "rpm" Vector__XXX
"""

    rx_bus = can.Bus(interface="virtual", channel=vchan, receive_own_messages=False)
    try:
        with TestClient(app) as client:
            uploaded = client.post(
                "/api/dbc/upload-text",
                json={"filename": "custom_tx.dbc", "content": custom_dbc, "bind_channel": "CAN1"},
            )
            assert uploaded.status_code == 200
            dbc_id = uploaded.json()["dbc_id"]

            saved_res = client.post(
                "/api/transmit/messages",
                json={
                    "name": "Custom_Speed_Cmd",
                    "channel": "CAN1",
                    "arbitration_id": 600,
                    "periodic": False,
                    "period_ms": 50,
                    "mode": "signals",
                    "dbc_id": dbc_id,
                    "signal_values": {"TargetSpeed": 100},
                },
            )
            assert saved_res.status_code == 200
            saved_msg = saved_res.json()
            msg_id = saved_msg["id"]
            assert saved_msg["data_hex"] == "64 00 00 00 00 00 00 00"

            assert client.post("/api/measurement/start").status_code == 200

            # 1. Mutate the signal scaling/offset in CANdb++ Studio so encoded bytes for TargetSpeed=100 change
            upd_sig = client.put(
                f"/api/dbc/{dbc_id}/messages/600/signals/TargetSpeed",
                json={
                    "name": "TargetSpeed",
                    "start_bit": 0,
                    "length": 16,
                    "byte_order": "little_endian",
                    "value_type": "unsigned",
                    "scale": 0.5,  # raw becomes 200 (0xC8 0x00) instead of 100 (0x64 0x00)
                    "offset": 0.0,
                    "minimum": 0.0,
                    "maximum": 5000.0,
                    "unit": "rpm",
                },
            )
            assert upd_sig.status_code == 200

            # Starting the stale saved message must fail with 400 and send nothing on the bus
            stale_start = client.post(f"/api/transmit/messages/{msg_id}/start")
            assert stale_start.status_code == 400
            assert "DBC encoding changed" in stale_start.json()["detail"]
            assert rx_bus.recv(timeout=0.05) is None
            assert coord.stats["CAN1"].tx_count == 0

            # Reviewing & re-saving the message refreshes data_hex and allows sending
            resaved = client.put(
                f"/api/transmit/messages/{msg_id}",
                json={
                    "name": "Custom_Speed_Cmd",
                    "channel": "CAN1",
                    "arbitration_id": 600,
                    "periodic": False,
                    "period_ms": 50,
                    "mode": "signals",
                    "dbc_id": dbc_id,
                    "signal_values": {"TargetSpeed": 100},
                },
            )
            assert resaved.status_code == 200
            assert resaved.json()["data_hex"] == "C8 00 00 00 00 00 00 00"

            ok_start = client.post(f"/api/transmit/messages/{msg_id}/start")
            assert ok_start.status_code == 200
            rx_ok = rx_bus.recv(timeout=0.5)
            assert rx_ok is not None and bytes(rx_ok.data) == bytes.fromhex("C8 00 00 00 00 00 00 00")

            # 2. Delete the DBC and verify starting or re-saving with that deleted DBC is rejected cleanly (400)
            assert client.delete(f"/api/dbc/{dbc_id}").status_code == 200

            deleted_dbc_start = client.post(f"/api/transmit/messages/{msg_id}/start")
            assert deleted_dbc_start.status_code == 400
            assert "unavailable" in deleted_dbc_start.json()["detail"].lower()
            assert rx_bus.recv(timeout=0.05) is None

            deleted_dbc_update = client.put(
                f"/api/transmit/messages/{msg_id}",
                json={
                    "name": "Custom_Speed_Cmd",
                    "channel": "CAN1",
                    "arbitration_id": 600,
                    "periodic": False,
                    "period_ms": 50,
                    "mode": "signals",
                    "dbc_id": dbc_id,
                    "signal_values": {"TargetSpeed": 100},
                },
            )
            assert deleted_dbc_update.status_code == 400
            assert "unavailable" in deleted_dbc_update.json()["detail"].lower()

            client.post("/api/measurement/stop")
    finally:
        rx_bus.shutdown()
