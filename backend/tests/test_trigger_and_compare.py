"""Acceptance and regression tests for Feature 8 (Triggered Logging) and Feature 13 (Offline Log Compare)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.logging_io.recorder import BusSessionLogger
from macvector.protocol_base import BusProtocolFamily, RawBusEvent


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _encode_ev_frame(coord: WorkspaceSessionCoordinator, arb_id: int, signals: dict[str, float | int | str]) -> bytes:
    payload, _msg = coord.dbc_engine.encode_frame("dbc_powertrain_ev", arb_id, signals)
    return payload


def _inject_live_rx(
    coord: WorkspaceSessionCoordinator,
    *,
    channel: str,
    timestamp: float,
    arbitration_id: int,
    payload: bytes,
    is_extended: bool = False,
) -> None:
    coord._handle_raw_event(
        RawBusEvent(
            protocol=BusProtocolFamily.CAN,
            channel=channel,
            timestamp=timestamp,
            direction="Rx",
            identifier=arbitration_id,
            payload=payload,
            is_extended=is_extended,
            is_fd=False,
            is_remote=False,
            is_error=False,
        ),
        record_to_logger=True,
        is_live=True,
    )


def test_feature8_trigger_api_contract_and_validation(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        # Initial GET /api/logging/trigger contract
        init_res = client.get("/api/logging/trigger")
        assert init_res.status_code == 200
        init_body = init_res.json()
        assert set(init_body.keys()) >= {"enabled", "key", "op", "threshold", "format", "fired", "error"}
        assert init_body["enabled"] is False
        assert init_body["fired"] is False
        assert init_body["error"] is None

        # Valid PUT /api/logging/trigger arming RPM > 3000
        arm_payload = {
            "enabled": True,
            "key": "CAN1.Inverter_Status.MotorRPM",
            "op": ">",
            "threshold": 3000.0,
            "format": "csv",
        }
        put_res = client.put("/api/logging/trigger", json=arm_payload)
        assert put_res.status_code == 200
        put_body = put_res.json()
        assert put_body == {
            **arm_payload,
            "fired": False,
            "error": None,
        }

        # GET reflects armed config
        get_armed = client.get("/api/logging/trigger")
        assert get_armed.status_code == 200
        assert get_armed.json() == put_body

        # Validation: enabled=True with empty key -> 400
        bad_key = client.put(
            "/api/logging/trigger",
            json={"enabled": True, "key": "   ", "op": ">", "threshold": 3000, "format": "asc"},
        )
        assert bad_key.status_code == 400

        # Validation: invalid operator or format -> 422
        bad_op = client.put(
            "/api/logging/trigger",
            json={"enabled": True, "key": "CAN1.Inverter_Status.MotorRPM", "op": ">=", "threshold": 3000, "format": "asc"},
        )
        assert bad_op.status_code == 422

        bad_fmt = client.put(
            "/api/logging/trigger",
            json={"enabled": True, "key": "CAN1.Inverter_Status.MotorRPM", "op": ">", "threshold": 3000, "format": "json"},
        )
        assert bad_fmt.status_code == 422


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_feature8_rpm_crossing_equality_first_frame_once_disarm_and_rearm(tmp_path: Path, fmt: str) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        coord: WorkspaceSessionCoordinator = app.state.coordinator
        coord.channels["CAN1"].simulator_profile = "none"
        coord.channels["CAN2"].enabled = False

        # Arm MotorRPM > 3000
        res = client.put(
            "/api/logging/trigger",
            json={
                "enabled": True,
                "key": "CAN1.Inverter_Status.MotorRPM",
                "op": ">",
                "threshold": 3000,
                "format": fmt,
            },
        )
        assert res.status_code == 200

        # 1) Initial sample already above threshold (3500) must NOT fire without crossing from <= 3000
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.00,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 3500}),
        )
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False

        # 2) Drop below threshold (2500), then hit exact equality (3000) -> MUST NOT fire at equality
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.02,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 2500}),
        )
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.04,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 3000}),
        )
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False

        # Other channel with same message/signal name must NOT fire CAN1 trigger
        coord.channels["CAN2"].dbc_ids = ["dbc_powertrain_ev"]
        _inject_live_rx(
            coord,
            channel="CAN2",
            timestamp=100.05,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 2900}),
        )
        _inject_live_rx(
            coord,
            channel="CAN2",
            timestamp=100.06,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 3200}),
        )
        assert coord.logger.status.active is False

        # 3) Real crossing on CAN1: 3000 -> 3001 starts real automatic recording and records triggering frame ONCE
        crossing_payload = _encode_ev_frame(coord, 272, {"MotorRPM": 3001})
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.08,
            arbitration_id=272,
            payload=crossing_payload,
        )
        assert coord.logger.status.active is True
        assert coord.logger.status.format == fmt
        assert coord.logger.status.frame_count == 1
        trig_after_fire = client.get("/api/logging/trigger").json()
        assert trig_after_fire["fired"] is True
        assert trig_after_fire["error"] is None
        first_file = coord.logger.status.filepath
        assert first_file is not None

        # Subsequent frame is appended cleanly without re-triggering or duplicating the first frame
        followup_payload = _encode_ev_frame(coord, 272, {"MotorRPM": 3250})
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.10,
            arbitration_id=272,
            payload=followup_payload,
        )
        assert coord.logger.status.filepath == first_file
        assert coord.logger.status.frame_count == 2

        stop_res = client.post("/api/logging/stop")
        assert stop_res.status_code == 200

        recorded_frames = BusSessionLogger.read_log_frames(first_file)
        assert len(recorded_frames) == 2
        assert recorded_frames[0]["data"] == crossing_payload
        assert recorded_frames[1]["data"] == followup_payload

        # Even after stopping logger, fired trigger does NOT auto-restart until re-armed
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.12,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 2000}),
        )
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.14,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 3500}),
        )
        assert coord.logger.status.active is False

        # 4) Disarm prevents firing on new crossings
        disarm_res = client.put(
            "/api/logging/trigger",
            json={
                "enabled": False,
                "key": "CAN1.Inverter_Status.MotorRPM",
                "op": ">",
                "threshold": 3000,
                "format": fmt,
            },
        )
        assert disarm_res.status_code == 200
        assert disarm_res.json()["enabled"] is False
        assert disarm_res.json()["fired"] is False

        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.16,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 2500}),
        )
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.18,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 3400}),
        )
        assert coord.logger.status.active is False

        # 5) Rearm resets fired=False and fires again on next valid crossing (also testing '<' operator)
        rearm_res = client.put(
            "/api/logging/trigger",
            json={
                "enabled": True,
                "key": "CAN1.Inverter_Status.MotorRPM",
                "op": "<",
                "threshold": 1000,
                "format": fmt,
            },
        )
        assert rearm_res.status_code == 200
        assert rearm_res.json()["fired"] is False

        # Equality at 1000 does not fire '<'
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.20,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 1000}),
        )
        assert coord.logger.status.active is False

        # Crossing 1000 -> 999 fires
        low_payload = _encode_ev_frame(coord, 272, {"MotorRPM": 999})
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=100.22,
            arbitration_id=272,
            payload=low_payload,
        )
        assert coord.logger.status.active is True
        assert coord.logger.status.filepath != first_file
        assert client.get("/api/logging/trigger").json()["fired"] is True
        second_file = coord.logger.status.filepath
        client.post("/api/logging/stop")
        assert second_file is not None
        second_frames = BusSessionLogger.read_log_frames(second_file)
        assert len(second_frames) == 1
        assert second_frames[0]["data"] == low_payload


def test_feature8_j1939_remote_request_stays_idle_then_fires_on_genuine_crossing(
    tmp_path: Path,
) -> None:
    """Arming CAN2.EEC1.EngineSpeed < 3000 must ignore an empty RTR frame (0x0CF00400, is_remote=True) after 3100 RPM, then fire on a real 2999 RPM sample."""
    app = create_app(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
        static_dir=tmp_path / "no_static",
    )
    with TestClient(app) as client:
        coord: WorkspaceSessionCoordinator = app.state.coordinator
        coord.channels["CAN1"].enabled = False
        coord.channels["CAN2"].simulator_profile = "none"

        arm_res = client.put(
            "/api/logging/trigger",
            json={
                "enabled": True,
                "key": "CAN2.EEC1.EngineSpeed",
                "op": "<",
                "threshold": 3000.0,
                "format": "asc",
            },
        )
        assert arm_res.status_code == 200

        eec1_ext_id = 0x0CF00400
        payload_3100, _ = coord.dbc_engine.encode_frame(
            "dbc_j1939_heavy_duty", eec1_ext_id, {"EngineSpeed": 3100.0}
        )
        payload_2999, _ = coord.dbc_engine.encode_frame(
            "dbc_j1939_heavy_duty", eec1_ext_id, {"EngineSpeed": 2999.0}
        )

        # 1) Genuine 3100 RPM sample primes pre-crossing state (>= 3000) without starting capture
        _inject_live_rx(
            coord,
            channel="CAN2",
            timestamp=500.00,
            arbitration_id=eec1_ext_id,
            payload=payload_3100,
            is_extended=True,
        )
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False

        # 2) Remote request (is_remote=True, empty payload) on the same extended ID must NOT zero-pad into 0 RPM or corrupt _trigger_prev_value
        coord._handle_raw_event(
            RawBusEvent(
                protocol=BusProtocolFamily.J1939,
                channel="CAN2",
                timestamp=500.02,
                direction="Rx",
                identifier=eec1_ext_id,
                payload=b"",
                is_extended=True,
                is_fd=False,
                is_remote=True,
                is_error=False,
            ),
            record_to_logger=True,
            is_live=True,
        )
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False

        # 3) Genuine 2999 RPM sample crosses below 3000 and starts automatic capture with that frame
        _inject_live_rx(
            coord,
            channel="CAN2",
            timestamp=500.04,
            arbitration_id=eec1_ext_id,
            payload=payload_2999,
            is_extended=True,
        )
        assert coord.logger.status.active is True
        assert coord.logger.status.frame_count == 1
        trig_state = client.get("/api/logging/trigger").json()
        assert trig_state["fired"] is True
        assert trig_state["error"] is None

        captured_path = coord.logger.status.filepath
        assert captured_path is not None
        client.post("/api/logging/stop")
        frames = BusSessionLogger.read_log_frames(captured_path)
        assert len(frames) == 1
        assert frames[0]["arbitration_id"] == eec1_ext_id
        assert frames[0]["data"] == payload_2999


async def test_feature8_protects_manual_recording_and_ignores_offline_replay(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        coord: WorkspaceSessionCoordinator = app.state.coordinator
        coord.channels["CAN1"].simulator_profile = "none"
        coord.channels["CAN2"].enabled = False

        # Create a synthetic replay log with a clear RPM crossing 2500 -> 3500
        replay_logger = BusSessionLogger(recordings_dir=tmp_path)
        replay_st = replay_logger.start(fmt="csv", filename="synthetic_crossing.csv")
        replay_logger.record_frame(10.00, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 2500}))
        replay_logger.record_frame(10.01, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 3500}))
        replay_logger.stop()
        assert replay_st.filepath is not None

        # Arm trigger RPM > 3000
        client.put(
            "/api/logging/trigger",
            json={
                "enabled": True,
                "key": "CAN1.Inverter_Status.MotorRPM",
                "op": ">",
                "threshold": 3000,
                "format": "asc",
            },
        )

        # Part A: Replay crossing MUST be ignored by trigger (no recording started, fired stays False)
        await coord.replayer.start(filepath=replay_st.filepath, speed=20.0)
        deadline = asyncio.get_running_loop().time() + 2.0
        while coord.replayer.status.active and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.02)
        assert coord.replayer.status.replayed_frames == 2
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False

        # Part B: Active manual recording MUST be protected when live signal crosses threshold
        manual_start = client.post("/api/logging/start", json={"format": "csv", "filename": "manual_protected.csv"})
        assert manual_start.status_code == 200
        manual_filename = manual_start.json()["filename"]
        assert manual_filename == "manual_protected.csv"

        p2500 = _encode_ev_frame(coord, 272, {"MotorRPM": 2500})
        p3400 = _encode_ev_frame(coord, 272, {"MotorRPM": 3400})
        _inject_live_rx(coord, channel="CAN1", timestamp=200.00, arbitration_id=272, payload=p2500)
        _inject_live_rx(coord, channel="CAN1", timestamp=200.02, arbitration_id=272, payload=p3400)

        # Manual session was NOT stopped, overwritten, or replaced by a trigger capture
        assert coord.logger.status.active is True
        assert coord.logger.status.filename == "manual_protected.csv"
        assert coord.logger.status.frame_count == 2
        assert client.get("/api/logging/trigger").json()["fired"] is False

        stopped = client.post("/api/logging/stop").json()
        assert stopped["filename"] == "manual_protected.csv"
        assert stopped["frame_count"] == 2

        # Part C: Truncated short payload (< DBC DLC) must NOT pad zeros into a false trigger crossing
        client.put(
            "/api/logging/trigger",
            json={
                "enabled": True,
                "key": "CAN1.Inverter_Status.MotorRPM",
                "op": "<",
                "threshold": 1000,
                "format": "csv",
            },
        )
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=201.00,
            arbitration_id=272,
            payload=_encode_ev_frame(coord, 272, {"MotorRPM": 2000}),
        )
        # 2-byte truncated payload (DLC 2 instead of expected 8 for Inverter_Status) -> ignored
        _inject_live_rx(
            coord,
            channel="CAN1",
            timestamp=201.02,
            arbitration_id=272,
            payload=b"\x00\x00",
        )
        assert coord.logger.status.active is False
        assert client.get("/api/logging/trigger").json()["fired"] is False


def test_feature13_compare_two_logs_elapsed_time_distinct_files_and_no_side_effects(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        coord: WorkspaceSessionCoordinator = app.state.coordinator

        # Write two distinct synthetic logs starting at completely different wall-clock timestamps
        writer = BusSessionLogger(recordings_dir=tmp_path)

        writer.start(fmt="csv", filename="run_cold.csv")
        writer.record_frame(1500.50, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 1000, "InverterTempC": 25}))
        writer.record_frame(1501.75, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 2200, "InverterTempC": 28}))
        writer.stop()

        writer.start(fmt="asc", filename="run_hot.asc")
        writer.record_frame(9800.25, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 1100, "InverterTempC": 65}))
        writer.record_frame(9802.25, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 3100, "InverterTempC": 72}))
        writer.stop()

        # Snapshot live/replay/recent-frame state before compare
        status_before = coord.get_status_snapshot()
        stats_before = coord.get_statistics_snapshot()
        recent_before = len(coord.get_recent_frames())
        ws_queue = coord.subscribe()

        try:
            res = client.post("/api/logging/compare", json={"files": ["run_cold.csv", "run_hot.asc"]})
            assert res.status_code == 200
            body = res.json()

            # Ordered logs matching requested [filenameA, filenameB]
            assert "logs" in body
            assert [item["filename"] for item in body["logs"]] == ["run_cold.csv", "run_hot.asc"]

            log_a, log_b = body["logs"]
            assert log_a["truncated"] is False
            assert log_b["truncated"] is False

            # Series are deterministically sorted and points use seconds relative to each log's own start (t=0.0)
            keys_a = [s["key"] for s in log_a["series"]]
            assert keys_a == sorted(keys_a)
            rpm_a = next(s for s in log_a["series"] if s["key"] == "CAN1.Inverter_Status.MotorRPM")
            assert rpm_a["unit"] == "rpm"
            assert rpm_a["points"] == [
                {"t": 0.0, "v": 1000.0},
                {"t": 1.25, "v": 2200.0},
            ]

            rpm_b = next(s for s in log_b["series"] if s["key"] == "CAN1.Inverter_Status.MotorRPM")
            assert rpm_b["unit"] == "rpm"
            assert rpm_b["points"] == [
                {"t": 0.0, "v": 1100.0},
                {"t": 2.0, "v": 3100.0},
            ]

            # Reverse request order preserves requested order
            rev = client.post("/api/logging/compare", json={"files": ["run_hot.asc", "run_cold.csv"]})
            assert rev.status_code == 200
            assert [item["filename"] for item in rev.json()["logs"]] == ["run_hot.asc", "run_cold.csv"]

            # Zero side effects on live measurement, replay, logger, recent frames, or WebSocket subscribers
            assert coord.get_status_snapshot() == status_before
            assert coord.get_statistics_snapshot() == stats_before
            assert len(coord.get_recent_frames()) == recent_before
            assert ws_queue.empty()
        finally:
            coord.unsubscribe(ws_queue)


def test_feature13_compare_bad_inputs_and_missing_files(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        coord: WorkspaceSessionCoordinator = app.state.coordinator
        writer = BusSessionLogger(recordings_dir=tmp_path)
        writer.start(fmt="csv", filename="valid.csv")
        writer.record_frame(1.0, "CAN1", "Rx", 272, _encode_ev_frame(coord, 272, {"MotorRPM": 500}))
        writer.stop()

        # Wrong count (0, 1, or 3 files) -> 400
        for bad_list in ([], ["valid.csv"], ["valid.csv", "valid.csv", "valid.csv"]):
            res = client.post("/api/logging/compare", json={"files": bad_list})
            assert res.status_code == 400

        # Non-existent file -> 404
        missing_res = client.post("/api/logging/compare", json={"files": ["valid.csv", "does_not_exist.asc"]})
        assert missing_res.status_code == 404

        # Path traversal / subdirectories / unsupported extension -> 400
        outside_file = tmp_path.parent / "secret_outside.csv"
        outside_file.write_text("timestamp,channel\n1.0,CAN1\n", encoding="utf-8")
        try:
            trav_res = client.post("/api/logging/compare", json={"files": ["valid.csv", "../secret_outside.csv"]})
            assert trav_res.status_code == 400
        finally:
            outside_file.unlink(missing_ok=True)

        (tmp_path / "notes.txt").write_text("not a log", encoding="utf-8")
        ext_res = client.post("/api/logging/compare", json={"files": ["valid.csv", "notes.txt"]})
        assert ext_res.status_code == 400

        # Malformed CSV content -> 400
        (tmp_path / "corrupt.csv").write_text(
            "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\n"
            "not_a_float,CAN1,Rx,0x110,0,0,8,ZZ\n",
            encoding="utf-8",
        )
        corrupt_res = client.post("/api/logging/compare", json={"files": ["valid.csv", "corrupt.csv"]})
        assert corrupt_res.status_code == 400
