"""Integration tests for FastAPI REST endpoints, virtual CAN + J1939 simulator, TX scheduler, and WebSocket streaming."""

from __future__ import annotations

import asyncio
from pathlib import Path
import time

from fastapi.testclient import TestClient
import pytest

from macvector.api import server
from macvector.api.server import create_app


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def test_full_api_and_websocket_virtual_bus_flow(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    with TestClient(app) as client:
        # 1. Health & hardware discovery
        health = client.get("/api/health").json()
        assert health["status"] == "ok"
        caps = health["platform_capabilities"]
        assert caps["platform"] in ("macos", "linux", "windows")
        assert isinstance(caps["scripts"]["available"], bool)
        assert isinstance(caps["ets2"]["available"], bool)

        hw = client.get("/api/hardware/interfaces").json()
        names = {item["interface"] for item in hw}
        assert {"virtual", "slcan", "pcan", "gs_usb", "canalystii"}.issubset(names)

        # 2. Preloaded DBC inspection
        dbcs = client.get("/api/dbc").json()
        assert len(dbcs) == 2
        ev_detail = client.get("/api/dbc/dbc_powertrain_ev").json()
        assert len(ev_detail["messages"]) == 5
        assert len(ev_detail["messages"][0]["bit_matrix"]["cells"]) == 8

        # 3. Start measurement (spawns virtual EV + J1939 + TP simulators on CAN1 & CAN2)
        start_res = client.post("/api/measurement/start").json()
        assert start_res["running"] is True

        # 4. Start periodic signal-mode transmit job on CAN1
        tx_res = client.post(
            "/api/transmit/send",
            json={
                "channel": "CAN1",
                "arbitration_id": 256,
                "mode": "signals",
                "dbc_id": "dbc_powertrain_ev",
                "periodic": True,
                "period_ms": 40,
                "signal_values": {"GearSelector": 4, "AccelPedalPos": 80.0, "TorqueRequestNm": 310.0},
            },
        )
        assert tx_res.status_code == 200
        job_id = tx_res.json()["job_id"]

        # 5. Connect WebSocket stream and collect frames until we observe EV, J1939, TX, and TP reassembly
        collected = []
        with client.websocket_connect("/ws/stream") as ws:
            deadline = time.time() + 2.5
            while time.time() < deadline:
                packet = ws.receive_json()
                collected.extend(packet.get("frames", []))
                has_tp = any(
                    f.get("j1939") and f["j1939"].get("is_tp_reassembled")
                    for f in collected
                )
                if has_tp and len(collected) >= 30:
                    break

        assert any(f["channel"] == "CAN1" and f["message_name"] == "VCU_DriveCommand" for f in collected)
        assert any(f["channel"] == "CAN1" and f["direction"] == "Tx" for f in collected)
        assert any(f["channel"] == "CAN2" and f["message_name"] == "EEC1" for f in collected)
        tp_frames = [
            f for f in collected
            if f.get("j1939") and f["j1939"].get("is_tp_reassembled") and f["dlc"] > 8
        ]
        assert len(tp_frames) >= 1, "Expected reassembled multi-packet J1939 Transport Protocol frame (>8 bytes)"
        assert tp_frames[0]["message_name"] in ("VI_FleetIdent", "EC1_EngineConfig")
        assert len(tp_frames[0]["signals"]) >= 4

        # 6. Cleanly stop periodic TX and measurement
        client.delete(f"/api/transmit/jobs/{job_id}")
        stop_res = client.post("/api/measurement/stop").json()
        assert stop_res["running"] is False


def test_dbc_upload_bind_and_delete_flow(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    custom_dbc = """VERSION ""
NS_ :
BS_:
BU_: ECU_TEST
BO_ 512 Test_Frame: 8 ECU_TEST
 SG_ TestSignal : 0|16@1+ (1,0) [0|65535] "rpm" Vector__XXX
"""
    with TestClient(app) as client:
        # Upload DBC via text and bind to CAN1
        upload_res = client.post(
            "/api/dbc/upload-text",
            json={
                "filename": "custom_test.dbc",
                "content": custom_dbc,
                "bind_channel": "CAN1",
            },
        )
        assert upload_res.status_code == 200
        uploaded_id = upload_res.json()["dbc_id"]

        # Verify present in GET /api/dbc and bound to CAN1
        dbc_ids = [d["dbc_id"] for d in client.get("/api/dbc").json()]
        assert uploaded_id in dbc_ids
        channels_before = client.get("/api/channels").json()["configs"]
        assert uploaded_id in channels_before["CAN1"]["dbc_ids"]

        # Delete via DELETE /api/dbc/{dbc_id}
        del_res = client.delete(f"/api/dbc/{uploaded_id}")
        assert del_res.status_code == 200
        del_body = del_res.json()
        assert del_body["status"] == "deleted"
        assert del_body["dbc_id"] == uploaded_id
        can1_in_resp = next(c for c in del_body["channels"] if c["id"] == "CAN1")
        assert uploaded_id not in can1_in_resp["dbc_ids"]

        # Verify removed from GET /api/dbc and from CAN1's dbc_ids
        dbc_ids_after = [d["dbc_id"] for d in client.get("/api/dbc").json()]
        assert uploaded_id not in dbc_ids_after
        channels_after = client.get("/api/channels").json()["configs"]
        assert uploaded_id not in channels_after["CAN1"]["dbc_ids"]

        # Deleting a non-existent DBC returns 404
        not_found_res = client.delete("/api/dbc/dbc_does_not_exist")
        assert not_found_res.status_code == 404


@pytest.mark.parametrize(
    ("raw_platform", "expected_platform", "expected_available"),
    [
        ("darwin", "macos", True),
        ("linux", "linux", False),
        ("win32", "windows", False),
    ],
)
def test_health_reports_platform_capabilities_for_each_os(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_platform: str,
    expected_platform: str,
    expected_available: bool,
) -> None:
    monkeypatch.setattr(server.sys, "platform", raw_platform)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    with TestClient(app) as client:
        caps = client.get("/api/health").json()["platform_capabilities"]
        assert caps["platform"] == expected_platform
        for feature in ("scripts", "ets2"):
            assert caps[feature]["available"] is expected_available
            if expected_available:
                assert caps[feature]["reason"] is None
            else:
                assert isinstance(caps[feature]["reason"], str) and len(caps[feature]["reason"]) > 10


