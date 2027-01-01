"""Tests for strictly passive offline CAN log traffic profiler and anomaly inspector."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.traffic_analysis import analyze_traffic_log

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _write_log(
    recordings_dir: Path,
    filename: str,
    fmt: str,
    frames: list[dict],
) -> Path:
    logger = BusSessionLogger(recordings_dir)
    logger.start(fmt=fmt, filename=filename)
    for f in frames:
        logger.record_frame(
            timestamp=f["timestamp"],
            channel=f.get("channel", "CAN1"),
            direction=f.get("direction", "Rx"),
            arbitration_id=f["arbitration_id"],
            data=f["data"],
            is_extended=f.get("is_extended", False),
            is_fd=f.get("is_fd", False),
            is_remote=f.get("is_remote", False),
            is_error=f.get("is_error", False),
        )
    logger.stop()
    return recordings_dir / filename


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_traffic_analysis_format_parity_channel_filter_and_bus_load(tmp_path: Path, fmt: str) -> None:
    frames = []
    # 10 periodic frames on CAN1 ID 0x100 every 0.1s (changing bytes 0 and 2)
    for i in range(10):
        frames.append({
            "timestamp": 100.0 + i * 0.1,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x100,
            "data": bytes([i, 0xAA, i * 2, 0x00, 0x00, 0x00, 0x00, 0x00]),
        })
    # 4 frames on CAN2 ID 0x200
    for i in range(4):
        frames.append({
            "timestamp": 100.05 + i * 0.2,
            "channel": "CAN2",
            "direction": "Tx",
            "arbitration_id": 0x200,
            "data": bytes([0x11, 0x22, 0x33, 0x44]),
        })

    path = _write_log(tmp_path, f"parity.{fmt}", fmt, frames)

    # Without bitrate -> bus load must be None (never guessed)
    no_load = analyze_traffic_log(path, filename=path.name, channel=None, bitrate=None, bucket_count=10)
    assert no_load["summary"]["total_frames"] == 14
    assert no_load["summary"]["rx_frames"] == 10
    assert no_load["summary"]["tx_frames"] == 4
    assert no_load["summary"]["unique_ids"] == 2
    assert no_load["summary"]["estimated_bus_load_pct"] is None
    assert no_load["summary"]["peak_bucket_bus_load_pct"] is None
    assert all(b["estimated_bus_load_pct"] is None for b in no_load["timeline"])
    assert len(no_load["summary"]["channels_seen"]) == 2

    # With channel filter CAN1 + bitrate 500k -> estimated load computed, constant 100ms intervals -> sigma == 0.0
    can1_only = analyze_traffic_log(path, filename=path.name, channel="CAN1", bitrate=500_000, bucket_count=10)
    assert can1_only["summary"]["total_frames"] == 10
    assert can1_only["summary"]["unique_ids"] == 1
    assert can1_only["summary"]["estimated_bus_load_pct"] is not None
    assert can1_only["summary"]["estimated_bus_load_pct"] > 0.0
    assert can1_only["summary"]["peak_bucket_bus_load_pct"] is not None

    row = can1_only["id_stats"][0]
    assert row["id_hex"] == "0x100"
    assert row["frame_count"] == 10
    assert row["share_pct"] == 100.0
    assert row["changing_byte_count"] == 2
    assert row["min_interval_ms"] == pytest.approx(100.0, abs=0.2)
    assert row["mean_interval_ms"] == pytest.approx(100.0, abs=0.2)
    assert row["p95_interval_ms"] == pytest.approx(100.0, abs=0.2)
    assert row["max_interval_ms"] == pytest.approx(100.0, abs=0.2)
    assert row["interval_variation_ms"] == pytest.approx(0.0, abs=0.2)


def test_traffic_anomalies_burst_error_gap_dlc_and_dbc_lookup(tmp_path: Path) -> None:
    frames = []
    # Steady 10ms stream on 0x100 (Inverter_Status in sample powertrain_ev DBC) for 10 frames,
    # then a 500ms gap, then a burst of 25 frames in 20ms, plus an error frame and a DLC change.
    t = 10.0
    for i in range(10):
        frames.append({
            "timestamp": t,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x100,
            "data": bytes([i, 0, 0, 0, 0, 0, 0, 0]),
        })
        t += 0.010

    # Large gap (+0.5s) -> interval_gap anomaly
    t += 0.500
    frames.append({
        "timestamp": t,
        "channel": "CAN1",
        "direction": "Rx",
        "arbitration_id": 0x100,
        "data": bytes([99, 0, 0, 0]),  # DLC changed from 8 -> 4 -> dlc_change anomaly
    })

    # Burst window at t + 1.0s: 25 frames within 0.025s
    t_burst = t + 1.0
    for i in range(25):
        frames.append({
            "timestamp": t_burst + i * 0.001,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x201,
            "data": bytes([i & 0xFF] * 8),
        })

    # Error frame in the burst window
    frames.append({
        "timestamp": t_burst + 0.015,
        "channel": "CAN1",
        "direction": "Rx",
        "arbitration_id": 0x201,
        "data": bytes([0xFF]),
        "is_error": True,
    })

    _write_log(tmp_path, "anomalies.csv", "csv", frames)

    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        res = client.post(
            "/api/logging/traffic/analyze",
            json={
                "filename": "anomalies.csv",
                "channel": "CAN1",
                "bitrate": 500_000,
                "bucket_count": 20,
            },
        )
        assert res.status_code == 200
        body = res.json()

        anomaly_types = {a["type"] for a in body["anomalies"]}
        assert "interval_gap" in anomaly_types
        assert "dlc_change" in anomaly_types
        assert "burst_window" in anomaly_types
        assert "error_cluster" in anomaly_types

        # Verify chronological ordering of anomalies
        timestamps = [a["timestamp"] for a in body["anomalies"]]
        assert timestamps == sorted(timestamps)

        # Verify DBC message name resolved read-only for 0x100
        stat_100 = next(r for r in body["id_stats"] if r["arbitration_id"] == 0x100)
        assert stat_100["dbc_message_name"] == "VCU_DriveCommand"
        assert stat_100["dlc_varied"] is True
        assert stat_100["min_dlc"] == 4
        assert stat_100["max_dlc"] == 8
        assert "dlc_change" in stat_100["anomaly_flags"]
        assert "interval_gap" in stat_100["anomaly_flags"]

        # Verify strictly passive: measurement still stopped and zero TX jobs
        health = client.get("/api/health").json()
        assert health["running"] is False
        assert client.get("/api/transmit/jobs").json() == []


def test_empty_single_frame_non_monotonic_canfd_and_bounds(tmp_path: Path) -> None:
    # 1. Empty CSV
    empty_path = tmp_path / "empty.csv"
    empty_path.write_text(
        "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex,is_remote,is_error,bitrate_switch,error_state_indicator\n",
        encoding="utf-8",
    )
    empty_res = analyze_traffic_log(empty_path, filename="empty.csv")
    assert empty_res["summary"]["total_frames"] == 0
    assert empty_res["timeline"] == []
    assert empty_res["id_stats"] == []
    assert empty_res["anomalies"] == []

    # 2. Single frame -> duration 0, intervals None (never guessed)
    single_path = _write_log(
        tmp_path,
        "single.csv",
        "csv",
        [{"timestamp": 5.0, "arbitration_id": 0x123, "data": bytes([1, 2, 3])}],
    )
    single_res = analyze_traffic_log(single_path, filename="single.csv", bitrate=500_000)
    assert single_res["summary"]["total_frames"] == 1
    assert single_res["summary"]["duration_s"] == 0.0
    assert single_res["summary"]["estimated_bus_load_pct"] is None
    assert single_res["id_stats"][0]["mean_interval_ms"] is None
    assert single_res["id_stats"][0]["interval_variation_ms"] is None

    # 3. Non-monotonic + CAN FD frames
    mixed_path = _write_log(
        tmp_path,
        "mixed.csv",
        "csv",
        [
            {"timestamp": 10.0, "arbitration_id": 0x300, "data": bytes(16), "is_fd": True},
            {"timestamp": 9.5, "arbitration_id": 0x300, "data": bytes(16), "is_fd": True},  # non-monotonic
            {"timestamp": 10.2, "arbitration_id": 0x300, "data": bytes(16), "is_fd": True},
        ],
    )
    mixed_res = analyze_traffic_log(mixed_path, filename="mixed.csv", bucket_count=10)
    assert mixed_res["summary"]["fd_frames"] == 3
    assert mixed_res["summary"]["total_frames"] == 3
    # Only 1 valid positive interval (10.0 -> 10.2), so variation must be None (<2 intervals)
    assert mixed_res["id_stats"][0]["mean_interval_ms"] == pytest.approx(200.0, abs=0.1)
    assert mixed_res["id_stats"][0]["interval_variation_ms"] is None

    # 4. Bounded max_frames truncation
    trunc_res = analyze_traffic_log(mixed_path, filename="mixed.csv", max_frames=2)
    assert trunc_res["summary"]["truncated"] is True
    assert trunc_res["summary"]["frame_limit_reached"] is True
    assert trunc_res["summary"]["total_frames"] == 2
    assert "2 CAN frames" in (trunc_res["summary"]["truncation_reason"] or "")

    # 5. API validation (path traversal, missing file, invalid bitrate, invalid bucket_count)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        assert client.post("/api/logging/traffic/analyze", json={"filename": "../evil.csv"}).status_code == 400
        assert client.post("/api/logging/traffic/analyze", json={"filename": "nope.csv"}).status_code == 404
        assert client.post("/api/logging/traffic/analyze", json={"filename": "single.csv", "bitrate": 0}).status_code == 422
        assert client.post("/api/logging/traffic/analyze", json={"filename": "single.csv", "bucket_count": 5}).status_code == 422


def test_frame_limit_is_reported_apart_from_the_other_limits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only the frame limit means that a part of the recording was not read."""
    path = _write_log(
        tmp_path,
        "limits.csv",
        "csv",
        [
            {"timestamp": i * 0.01, "arbitration_id": 0x100 + i, "data": b"\x00", "is_error": True}
            for i in range(4)
        ],
    )

    def summary(**limits: int) -> dict:
        return analyze_traffic_log(path, filename=path.name, **limits)["summary"]

    complete = summary()
    assert (complete["truncated"], complete["frame_limit_reached"]) == (False, False)
    exact = summary(max_frames=4)
    assert (exact["truncated"], exact["frame_limit_reached"]) == (False, False)
    stopped = summary(max_frames=3)
    assert (stopped["truncated"], stopped["frame_limit_reached"]) == (True, True)
    anomalies = summary(max_anomalies=1)
    assert (anomalies["truncated"], anomalies["frame_limit_reached"]) == (True, False)
    nothing_matched = summary(max_frames=3, channel="CAN9")
    assert nothing_matched["total_frames"] == 0
    assert nothing_matched["frame_limit_reached"] is True

    monkeypatch.setattr("macvector.logging_io.traffic_analysis.MAX_UNIQUE_ID_KEYS", 2)
    ids = summary()
    assert (ids["truncated"], ids["frame_limit_reached"]) == (True, False)
