"""Deterministic tests for Phase 4.1 ETS2 read-only receiver, VSS bridge, API, and fixture sender."""

from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
import time
from typing import Any

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.ets2 import (
    MAX_DATAGRAM_BYTES,
    VSS_ENGINE_SPEED_PATH,
    VSS_VEHICLE_SPEED_PATH,
    Ets2TelemetryReceiver,
)
from macvector.ets2 import receiver as ets2_receiver_mod
from _platform import REQUIRES_ETS2_UNIX_SOCKET

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DIR = REPO_ROOT / "sample_dbc"
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import ets2_fixture_sender  # noqa: E402


@pytest.fixture
def short_socket_dir() -> Path:
    """Provide a short user-private temp path well under macOS AF_UNIX 104-byte sun_path limit."""
    with tempfile.TemporaryDirectory(prefix="mv-ets2-", dir="/tmp") as tmp:
        yield Path(tmp) / "sockdir"


def _send_raw(socket_path: Path, payload: bytes) -> None:
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        sock.sendto(payload, str(socket_path))


def _send_json(socket_path: Path, obj: dict[str, Any]) -> None:
    _send_raw(socket_path, json.dumps(obj).encode("utf-8"))


def _wait_until(predicate, timeout_s: float = 1.5, step_s: float = 0.01) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(step_s)
    assert predicate(), "Timed out waiting for ETS2 receiver condition"


def _valid_pkt(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "version": 1,
        "source": "eut2",
        "sequence": 1,
        "paused_simulation_us": 1_000_000,
        "timer_restart": False,
        "paused": False,
        "rpm": 1200.0,
        "speed_mps": 10.0,
        "fixture": False,
    }
    base.update(overrides)
    return base


def test_ets2_start_reports_not_available_on_windows_without_raising(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ets2_receiver_mod.sys, "platform", "win32")
    sock_dir = tmp_path / "ets2-win"
    receiver = Ets2TelemetryReceiver(socket_dir=sock_dir, stale_timeout_s=1.0)
    started = receiver.start()
    assert started["running"] is False
    assert started["state"] == "error"
    assert "not available on windows yet" in (started["error"] or "").lower()
    assert not sock_dir.exists()

    app = create_app(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path / "recordings",
        ets2_socket_dir=sock_dir,
        auto_start_measurement=False,
    )
    with TestClient(app) as client:
        resp = client.post("/api/ets2/start")
        assert resp.status_code == 200
        body = resp.json()
        assert body["running"] is False
        assert body["state"] == "error"
        assert "not available on windows yet" in (body["error"] or "").lower()
        status = client.get("/api/ets2/status").json()
        assert status["running"] is False
        assert status["state"] == "error"
        assert "not available on windows yet" in (status["error"] or "").lower()


@REQUIRES_ETS2_UNIX_SOCKET
def test_socket_permissions_and_clean_start_stop_unlink(short_socket_dir: Path) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir, stale_timeout_s=1.0)
    assert receiver.snapshot()["state"] == "stopped"
    assert receiver.snapshot()["running"] is False

    started = receiver.start()
    try:
        assert started["running"] is True
        assert started["state"] == "waiting"
        assert receiver.socket_dir.exists()
        assert receiver.socket_path.exists()

        dir_mode = stat.S_IMODE(os.lstat(receiver.socket_dir).st_mode)
        sock_stat = os.lstat(receiver.socket_path)
        sock_mode = stat.S_IMODE(sock_stat.st_mode)

        assert dir_mode == 0o700
        assert stat.S_ISSOCK(sock_stat.st_mode)
        assert sock_mode == 0o600
    finally:
        stopped = receiver.stop()

    assert stopped["running"] is False
    assert stopped["state"] == "stopped"
    assert not receiver.socket_path.exists()


@REQUIRES_ETS2_UNIX_SOCKET
def test_driving_conversion_reverse_zero_and_intervals(short_socket_dir: Path) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir, stale_timeout_s=2.0)
    receiver.start()
    try:
        # Initial waiting state before producer connects
        snap0 = receiver.snapshot()
        assert snap0["state"] == "waiting"
        assert snap0["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is False
        assert snap0["signals"][VSS_VEHICLE_SPEED_PATH]["value"] is None
        assert snap0["signals"][VSS_ENGINE_SPEED_PATH]["available"] is False
        assert snap0["signals"][VSS_ENGINE_SPEED_PATH]["value"] is None

        # Forward driving sample: 10.0 m/s -> 36.0 km/h
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=1, paused_simulation_us=1_000_000, rpm=1450.5, speed_mps=10.0),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 1)
        snap1 = receiver.snapshot()
        assert snap1["state"] == "live"
        assert snap1["segment_id"] == 1
        assert snap1["sample_interval_ms"] is None
        assert snap1["is_fixture_data"] is False
        assert snap1["signals"][VSS_VEHICLE_SPEED_PATH] == {
            "path": VSS_VEHICLE_SPEED_PATH,
            "value": pytest.approx(36.0),
            "raw_mps": pytest.approx(10.0),
            "unit": "km/h",
            "available": True,
        }
        assert snap1["signals"][VSS_ENGINE_SPEED_PATH] == {
            "path": VSS_ENGINE_SPEED_PATH,
            "value": pytest.approx(1450.5),
            "unit": "rpm",
            "available": True,
        }

        # Negative reverse speed: -2.5 m/s -> -9.0 km/h, 50 ms interval
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=2, paused_simulation_us=1_050_000, rpm=850.0, speed_mps=-2.5),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 2)
        snap2 = receiver.snapshot()
        assert snap2["state"] == "live"
        assert snap2["sample_interval_ms"] == pytest.approx(50.0)
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["value"] == pytest.approx(-9.0)
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["raw_mps"] == pytest.approx(-2.5)
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is True

        # Legitimate zero speed and zero rpm remain available (not missing)
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=3, paused_simulation_us=1_100_000, rpm=0.0, speed_mps=0.0),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 3)
        snap3 = receiver.snapshot()
        assert snap3["signals"][VSS_VEHICLE_SPEED_PATH]["value"] == 0.0
        assert snap3["signals"][VSS_VEHICLE_SPEED_PATH]["raw_mps"] == 0.0
        assert snap3["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is True
        assert snap3["signals"][VSS_ENGINE_SPEED_PATH]["value"] == 0.0
        assert snap3["signals"][VSS_ENGINE_SPEED_PATH]["available"] is True
    finally:
        receiver.stop()


@REQUIRES_ETS2_UNIX_SOCKET
def test_missing_null_values_never_coerced_to_zero(short_socket_dir: Path) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir)
    receiver.start()
    try:
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=1, rpm=None, speed_mps=12.0),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 1)
        snap1 = receiver.snapshot()
        assert snap1["signals"][VSS_ENGINE_SPEED_PATH]["value"] is None
        assert snap1["signals"][VSS_ENGINE_SPEED_PATH]["available"] is False
        assert snap1["signals"][VSS_VEHICLE_SPEED_PATH]["value"] == pytest.approx(43.2)
        assert snap1["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is True

        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=2, paused_simulation_us=1_050_000, rpm=1300.0, speed_mps=None),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 2)
        snap2 = receiver.snapshot()
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["value"] is None
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["raw_mps"] is None
        assert snap2["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is False
        assert snap2["signals"][VSS_ENGINE_SPEED_PATH]["value"] == pytest.approx(1300.0)
        assert snap2["signals"][VSS_ENGINE_SPEED_PATH]["available"] is True
    finally:
        receiver.stop()


@REQUIRES_ETS2_UNIX_SOCKET
def test_pause_resume_and_timer_restart_segments(short_socket_dir: Path) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir)
    receiver.start()
    try:
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=5, paused_simulation_us=2_000_000, paused=False),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 1)
        assert receiver.snapshot()["state"] == "live"
        assert receiver.snapshot()["segment_id"] == 1

        # Pause marks live driving inactive and resets interval tracking
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=6, paused_simulation_us=2_050_000, paused=True),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 2)
        paused_snap = receiver.snapshot()
        assert paused_snap["state"] == "paused"
        assert paused_snap["paused"] is True
        assert paused_snap["sample_interval_ms"] is None
        assert paused_snap["segment_id"] == 1

        # Resume -> live; first frame after pause has sample_interval_ms None, next computes interval
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=7, paused_simulation_us=2_050_000, paused=False),
        )
        _send_json(
            receiver.socket_path,
            _valid_pkt(sequence=8, paused_simulation_us=2_090_000, paused=False),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 4)
        resumed_snap = receiver.snapshot()
        assert resumed_snap["state"] == "live"
        assert resumed_snap["paused"] is False
        assert resumed_snap["sample_interval_ms"] == pytest.approx(40.0)
        assert resumed_snap["segment_id"] == 1

        # timer_restart increments segment_id and permits sequence reset to 0
        _send_json(
            receiver.socket_path,
            _valid_pkt(
                sequence=0,
                paused_simulation_us=100_000,
                timer_restart=True,
                paused=False,
            ),
        )
        _wait_until(lambda: receiver.snapshot()["sample_count"] == 5)
        restart_snap = receiver.snapshot()
        assert restart_snap["state"] == "live"
        assert restart_snap["segment_id"] == 2
        assert restart_snap["sequence"] == 0
        assert restart_snap["sample_interval_ms"] is None
    finally:
        receiver.stop()


@REQUIRES_ETS2_UNIX_SOCKET
def test_stale_timeout_disconnect_and_reconnect_with_deterministic_clock(
    short_socket_dir: Path,
) -> None:
    now = [100.0]
    receiver = Ets2TelemetryReceiver(
        socket_dir=short_socket_dir,
        stale_timeout_s=1.0,
        clock=lambda: now[0],
    )
    receiver.start()
    try:
        assert receiver.ingest_datagram(
            json.dumps(_valid_pkt(sequence=10, paused_simulation_us=1_000_000)).encode("utf-8")
        )
        assert receiver.snapshot()["state"] == "live"
        assert receiver.snapshot()["segment_id"] == 1

        # Advance monotonic clock past stale_timeout_s
        now[0] = 101.5
        disconnected = receiver.snapshot()
        assert disconnected["state"] == "disconnected"
        assert disconnected["last_received_age_ms"] == pytest.approx(1500.0)

        # Reconnect after disconnect allows sequence reset and increments segment_id
        now[0] = 102.0
        assert receiver.ingest_datagram(
            json.dumps(_valid_pkt(sequence=0, paused_simulation_us=50_000)).encode("utf-8")
        )
        reconnected = receiver.snapshot()
        assert reconnected["state"] == "live"
        assert reconnected["segment_id"] == 2
        assert reconnected["sequence"] == 0
        assert reconnected["sample_interval_ms"] is None
    finally:
        receiver.stop()


@REQUIRES_ETS2_UNIX_SOCKET
def test_invalid_malformed_out_of_order_and_oversized_datagrams_dropped(
    short_socket_dir: Path,
) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir, stale_timeout_s=5.0)
    receiver.start()
    try:
        # Establish one valid baseline sample
        assert receiver.ingest_datagram(
            json.dumps(_valid_pkt(sequence=5, rpm=1100.0, speed_mps=8.0)).encode("utf-8")
        )

        bad_payloads: list[bytes] = [
            b"",
            b"{not valid json",
            b"[]",
            b"\xff\xfe\xfd",
            json.dumps(_valid_pkt(version=2, sequence=6)).encode("utf-8"),
            json.dumps(_valid_pkt(version=True, sequence=6)).encode("utf-8"),
            json.dumps(_valid_pkt(source="ats", sequence=6)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=-1)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=True)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, paused_simulation_us=-5)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, paused_simulation_us=False)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, timer_restart="yes")).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, paused=1)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, rpm=True)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, speed_mps=False)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=6, fixture="true")).encode("utf-8"),
            # NaN and Infinity JSON constants
            b'{"version":1,"source":"eut2","sequence":6,"paused_simulation_us":10,"timer_restart":false,"paused":false,"rpm":NaN,"speed_mps":1.0}',
            b'{"version":1,"source":"eut2","sequence":6,"paused_simulation_us":10,"timer_restart":false,"paused":false,"rpm":1000.0,"speed_mps":Infinity}',
            # Out-of-order and duplicate sequence
            json.dumps(_valid_pkt(sequence=5, rpm=2000.0, speed_mps=20.0)).encode("utf-8"),
            json.dumps(_valid_pkt(sequence=4, rpm=2000.0, speed_mps=20.0)).encode("utf-8"),
            # Oversized datagram (> MAX_DATAGRAM_BYTES)
            b"{" + (b" " * (MAX_DATAGRAM_BYTES + 32)) + b"}",
        ]

        for raw in bad_payloads:
            assert receiver.ingest_datagram(raw) is False

        # Also test malformed datagram over actual AF_UNIX socket
        _send_raw(receiver.socket_path, b"{malformed-on-wire")
        _wait_until(lambda: receiver.snapshot()["dropped_count"] == len(bad_payloads) + 1)

        snap = receiver.snapshot()
        assert snap["sample_count"] == 1
        assert snap["dropped_count"] == len(bad_payloads) + 1
        # Baseline valid state remains completely uncorrupted
        assert snap["sequence"] == 5
        assert snap["signals"][VSS_ENGINE_SPEED_PATH]["value"] == pytest.approx(1100.0)
        assert snap["signals"][VSS_VEHICLE_SPEED_PATH]["value"] == pytest.approx(28.8)
    finally:
        receiver.stop()


@REQUIRES_ETS2_UNIX_SOCKET
def test_history_ring_buffer_is_bounded(short_socket_dir: Path) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir, max_history=5)
    for seq in range(1, 13):
        assert receiver.ingest_datagram(
            json.dumps(_valid_pkt(sequence=seq, paused_simulation_us=seq * 50_000)).encode("utf-8")
        )
    snap = receiver.snapshot()
    assert snap["sample_count"] == 12
    assert len(snap["history"]) == 5
    assert [h["sequence"] for h in snap["history"]] == [8, 9, 10, 11, 12]


@REQUIRES_ETS2_UNIX_SOCKET
def test_api_endpoints_isolation_and_lifespan_shutdown(
    tmp_path: Path, short_socket_dir: Path
) -> None:
    app = create_app(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
        ets2_socket_dir=short_socket_dir,
    )
    socket_path = short_socket_dir / "telemetry.sock"

    with TestClient(app) as client:
        # Initial status is stopped
        st0 = client.get("/api/ets2/status")
        assert st0.status_code == 200
        assert st0.json()["state"] == "stopped"

        # Reject arbitrary external socket paths via API
        bad_path_res = client.post(
            "/api/ets2/start",
            json={"socket_path": "/tmp/evil.sock"},
        )
        assert bad_path_res.status_code == 422

        # Reject bool stale_timeout_s
        bad_bool_res = client.post("/api/ets2/start", json={"stale_timeout_s": True})
        assert bad_bool_res.status_code == 422

        # Start with valid short stale timeout
        start_res = client.post("/api/ets2/start", json={"stale_timeout_s": 0.2})
        assert start_res.status_code == 200
        assert start_res.json()["running"] is True
        assert start_res.json()["state"] == "waiting"
        assert socket_path.exists()

        # Deliver telemetry datagram over Unix socket
        _send_json(
            socket_path,
            _valid_pkt(sequence=1, rpm=1600.0, speed_mps=20.0, fixture=True),
        )
        _wait_until(lambda: client.get("/api/ets2/status").json()["sample_count"] == 1)
        live = client.get("/api/ets2/status").json()
        assert live["state"] == "live"
        assert live["is_fixture_data"] is True
        assert live["signals"][VSS_VEHICLE_SPEED_PATH]["value"] == pytest.approx(72.0)

        # Strict CAN isolation: zero CAN Trace frames, zero CAN TX jobs, measurement untouched
        health = client.get("/api/health").json()
        assert health["running"] is False
        frames = client.get("/api/frames/recent").json()
        assert frames == []
        tx_jobs = client.get("/api/transmit/jobs").json()
        assert tx_jobs == []

        # Wait past stale_timeout_s (0.2s) -> transitions to disconnected
        time.sleep(0.26)
        disc = client.get("/api/ets2/status").json()
        assert disc["state"] == "disconnected"

        # Reset clears history and counters while keeping receiver running in waiting state
        reset_res = client.post("/api/ets2/reset")
        assert reset_res.status_code == 200
        reset_body = reset_res.json()
        assert reset_body["running"] is True
        assert reset_body["state"] == "waiting"
        assert reset_body["sample_count"] == 0
        assert reset_body["history"] == []

    # FastAPI lifespan shutdown must stop receiver and unlink socket cleanly
    assert not socket_path.exists()


@REQUIRES_ETS2_UNIX_SOCKET
@pytest.mark.parametrize(
    "scenario,expected_state,expected_segment_id",
    [
        ("drive", "live", 1),
        ("reverse", "live", 1),
        ("missing", "live", 1),
        ("pause", "live", 1),
        ("timer_restart", "live", 2),
    ],
)
def test_fixture_sender_cli_scenarios_against_live_receiver(
    short_socket_dir: Path,
    scenario: str,
    expected_state: str,
    expected_segment_id: int,
) -> None:
    receiver = Ets2TelemetryReceiver(socket_dir=short_socket_dir, stale_timeout_s=2.0)
    receiver.start()
    try:
        expected_packets = ets2_fixture_sender.build_scenario_packets(scenario)
        exit_code = ets2_fixture_sender.main(
            [
                "--socket",
                str(receiver.socket_path),
                "--scenario",
                scenario,
                "--interval-ms",
                "0",
            ]
        )
        assert exit_code == 0

        _wait_until(lambda: receiver.snapshot()["sample_count"] == len(expected_packets))
        snap = receiver.snapshot()
        assert snap["state"] == expected_state
        assert snap["is_fixture_data"] is True
        assert snap["dropped_count"] == 0
        assert snap["segment_id"] == expected_segment_id

        if scenario == "reverse":
            assert any(
                item["speed_kmh"] is not None and item["speed_kmh"] < 0
                for item in snap["history"]
            )
        elif scenario == "missing":
            assert snap["signals"][VSS_VEHICLE_SPEED_PATH]["available"] is False
            assert snap["signals"][VSS_ENGINE_SPEED_PATH]["available"] is False
        elif scenario == "pause":
            assert any(item["paused"] is True for item in snap["history"])
            assert snap["paused"] is False
    finally:
        receiver.stop()
