"""Integration tests for FastAPI REST endpoints, virtual CAN + J1939 simulator, TX scheduler, and WebSocket streaming."""

from __future__ import annotations

import asyncio
from pathlib import Path
import time

from fastapi.testclient import TestClient

from macvector.api.server import create_app


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def test_full_api_and_websocket_virtual_bus_flow(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    with TestClient(app) as client:
        # 1. Health & macOS hardware discovery
        health = client.get("/api/health").json()
        assert health["status"] == "ok"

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
