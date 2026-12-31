"""Tests for the read-only recording review engine and REST API."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.logging_io.review import (
    MAX_SIGNALS_SELECTED,
    MAX_TRACE_WINDOW_FRAMES,
    _INDEX_CACHE,
    downsample_peak_preserving,
)


def _write_csv(path: Path, rows: list[tuple[float, str, str, int, bytes, bool]]) -> None:
    lines = [
        "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex,is_remote,is_error,bitrate_switch,error_state_indicator"
    ]
    for ts, ch, direction, arb, data, is_ext in rows:
        id_hex = f"0x{arb:0{8 if is_ext else 3}X}"
        lines.append(
            f"{ts:.6f},{ch},{direction},{id_hex},{int(is_ext)},0,{len(data)},{data.hex(' ').upper()},0,0,0,0"
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _write_asc(path: Path, rows: list[tuple[float, str, str, int, bytes, bool]]) -> None:
    writer = can.ASCWriter(str(path))
    try:
        for ts, ch, direction, arb, data, is_ext in rows:
            ch_num = int(ch[3:]) - 1 if ch.upper().startswith("CAN") and ch[3:].isdigit() else 0
            writer.on_message_received(
                can.Message(
                    timestamp=ts,
                    channel=max(0, ch_num),
                    is_rx=direction != "Tx",
                    arbitration_id=arb,
                    data=data,
                    is_extended_id=is_ext,
                )
            )
    finally:
        writer.stop()


def _write_blf(path: Path, rows: list[tuple[float, str, str, int, bytes, bool]]) -> None:
    writer = can.BLFWriter(str(path))
    try:
        for ts, ch, direction, arb, data, is_ext in rows:
            ch_num = int(ch[3:]) - 1 if ch.upper().startswith("CAN") and ch[3:].isdigit() else 0
            writer.on_message_received(
                can.Message(
                    timestamp=ts,
                    channel=max(0, ch_num),
                    is_rx=direction != "Tx",
                    arbitration_id=arb,
                    data=data,
                    is_extended_id=is_ext,
                )
            )
    finally:
        writer.stop()


@pytest.fixture(autouse=True)
def _clear_review_cache() -> None:
    _INDEX_CACHE.clear()


def _make_client(tmp_path: Path, *, load_dbc: bool = False) -> TestClient:
    rec_dir = tmp_path / "recordings"
    rec_dir.mkdir(parents=True, exist_ok=True)
    app = create_app(recordings_dir=rec_dir, allowed_hosts=("testserver",))
    client = TestClient(app)
    if load_dbc:
        resp = client.post(
            "/api/dbc/load-sample",
            json={"sample_name": "powertrain_ev", "bind_channel": "CAN1"},
        )
        assert resp.status_code == 200
    return client


def test_downsample_peak_preserving_keeps_short_spike() -> None:
    # 1,000 flat points with a single sharp positive spike and negative dip.
    points = [(i * 0.01, 10.0) for i in range(1000)]
    points[333] = (3.33, 999.0)
    points[777] = (7.77, -500.0)
    # Include non-finite values that must be ignored.
    points.append((5.0, float("nan")))
    points.append((6.0, float("inf")))

    out, downsampled = downsample_peak_preserving(points, buckets=100, start_s=0.0, end_s=10.0)
    assert downsampled is True
    assert len(out) <= 202
    values = [p["v"] for p in out]
    assert 999.0 in values
    assert -500.0 in values
    assert all(p["t"] == p["t"] for p in out)


@pytest.mark.parametrize("fmt,writer", [("csv", _write_csv), ("asc", _write_asc), ("blf", _write_blf)])
def test_open_and_seek_start_middle_end_all_formats(
    tmp_path: Path, fmt: str, writer
) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"
    rows = [
        (100.0 + i * 0.01, "CAN1", "Rx" if i % 2 == 0 else "Tx", 0x550 + (i % 5), bytes([i % 256, 0, 0, 0, 0, 0, 0, 0]), False)
        for i in range(600)
    ]
    fname = f"sample.{fmt}"
    writer(rec_dir / fname, rows)

    opened = client.post("/api/logging/review/open", json={"filename": fname})
    assert opened.status_code == 200
    summary = opened.json()
    assert summary["filename"] == fname
    assert summary["format"] == fmt
    assert summary["frame_count"] == 600
    assert summary["empty"] is False
    assert summary["has_out_of_order"] is False
    assert summary["duration_s"] == pytest.approx(5.99, abs=1e-3)
    assert summary["has_dbc_match"] is False  # No DBC loaded

    # Seek start
    start_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 0.0, "limit": 20},
    ).json()
    assert start_win["window_start_index"] == 0
    assert len(start_win["frames"]) == 20
    assert start_win["truncated"] is True
    assert start_win["frames"][0]["rel_time"] == pytest.approx(0.0, abs=1e-3)

    # Seek middle
    mid_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 3.0, "limit": 20, "before": 10},
    ).json()
    assert len(mid_win["frames"]) == 20
    assert 290 <= mid_win["window_start_index"] <= 305
    assert any(abs(f["rel_time"] - 3.0) <= 0.02 for f in mid_win["frames"])

    # Seek end
    end_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 99.0, "limit": 20},
    ).json()
    assert len(end_win["frames"]) >= 1
    assert end_win["frames"][-1]["seq"] == 600
    assert end_win["frames"][-1]["rel_time"] == pytest.approx(5.99, abs=1e-3)


def test_equal_and_out_of_order_timestamps(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"
    rows = [
        (10.0, "CAN1", "Rx", 0x100, b"\x01\x00\x00\x00\x00\x00\x00\x00", False),
        (10.0, "CAN1", "Rx", 0x100, b"\x02\x00\x00\x00\x00\x00\x00\x00", False),
        (12.0, "CAN1", "Rx", 0x101, b"\x03\x00\x00\x00\x00\x00\x00\x00", False),
        (11.0, "CAN1", "Rx", 0x102, b"\x04\x00\x00\x00\x00\x00\x00\x00", False),
        (10.0, "CAN1", "Rx", 0x100, b"\x05\x00\x00\x00\x00\x00\x00\x00", False),
        (13.0, "CAN1", "Rx", 0x103, b"\x06\x00\x00\x00\x00\x00\x00\x00", False),
    ]
    _write_csv(rec_dir / "unordered.csv", rows)

    summary = client.post("/api/logging/review/open", json={"filename": "unordered.csv"}).json()
    assert summary["frame_count"] == 6
    assert summary["start_time"] == pytest.approx(10.0)
    assert summary["end_time"] == pytest.approx(13.0)
    assert summary["duration_s"] == pytest.approx(3.0)
    assert summary["has_out_of_order"] is True

    win = client.post(
        "/api/logging/review/frames",
        json={"filename": "unordered.csv", "time_s": 0.0, "limit": 50},
    ).json()
    assert len(win["frames"]) == 6
    assert win["truncated"] is False


def test_dbc_decode_and_peak_preserving_signal_endpoint(tmp_path: Path) -> None:
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    # Find a standard message and numeric signal from the loaded sample DBC.
    dbc_list = client.get("/api/dbc").json()
    dbc_id = dbc_list[0]["dbc_id"]
    detail = client.get(f"/api/dbc/{dbc_id}").json()
    msg = next(m for m in detail["messages"] if not m["is_extended"] and m["signals"])
    sig = msg["signals"][0]
    arb_id = msg["frame_id"]

    db_loaded = client.app.state.coordinator.dbc_engine.get_loaded(dbc_id)
    assert db_loaded is not None
    cantools_msg = db_loaded.db.get_message_by_frame_id(arb_id)

    def encode_val(v: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in cantools_msg.signals}
        lo = sig["minimum"] if sig["minimum"] is not None else 0
        hi = sig["maximum"] if sig["maximum"] is not None else (lo + 100)
        clamped = max(lo, min(hi, v))
        payload[sig["name"]] = clamped
        return cantools_msg.encode(payload, strict=False)

    lo = sig["minimum"] if sig["minimum"] is not None else 0
    hi = sig["maximum"] if sig["maximum"] is not None else (lo + 100)
    mid = (lo + hi) / 2.0
    base_data = encode_val(mid)
    spike_data = encode_val(hi)
    dip_data = encode_val(lo)

    rows = []
    for i in range(500):
        data = spike_data if i == 125 else dip_data if i == 375 else base_data
        rows.append((i * 0.01, "CAN1", "Rx", arb_id, data, False))
    _write_csv(rec_dir / "dbc_spike.csv", rows)

    opened = client.post("/api/logging/review/open", json={"filename": "dbc_spike.csv"}).json()
    assert opened["has_dbc_match"] is True
    target_key = f"CAN1.{msg['name']}.{sig['name']}"
    assert any(s["key"] == target_key for s in opened["signals"])

    # Request downsampled series with a small bucket count — spike and dip must survive.
    resp = client.post(
        "/api/logging/review/signals",
        json={"filename": "dbc_spike.csv", "signal_keys": [target_key], "buckets": 25},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["series"]) == 1
    series = body["series"][0]
    assert series["raw_point_count"] == 500
    assert series["downsampled"] is True
    assert body["truncated"] is True
    vals = [p["v"] for p in series["points"]]
    assert series["max_value"] == pytest.approx(max(vals), rel=1e-3, abs=1e-3)
    assert series["min_value"] == pytest.approx(min(vals), rel=1e-3, abs=1e-3)

    # Requesting more than MAX_SIGNALS_SELECTED truncates and reports it.
    too_many = [target_key] + [f"CAN1.FakeMsg.Sig{i}" for i in range(MAX_SIGNALS_SELECTED + 3)]
    resp_cap = client.post(
        "/api/logging/review/signals",
        json={"filename": "dbc_spike.csv", "signal_keys": too_many, "buckets": 25},
    ).json()
    assert resp_cap["truncated"] is True
    assert len(resp_cap["series"]) + len(resp_cap["missing_signals"]) == MAX_SIGNALS_SELECTED


def test_empty_corrupt_unsupported_deleted_and_traversal(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"

    # Empty 0-byte CSV
    (rec_dir / "empty.csv").write_text("", encoding="utf-8")
    r_empty = client.post("/api/logging/review/open", json={"filename": "empty.csv"})
    assert r_empty.status_code == 200
    assert r_empty.json()["empty"] is True
    assert r_empty.json()["frame_count"] == 0

    # Header-only CSV
    _write_csv(rec_dir / "header_only.csv", [])
    r_hdr = client.post("/api/logging/review/open", json={"filename": "header_only.csv"})
    assert r_hdr.status_code == 200
    assert r_hdr.json()["empty"] is True

    # Corrupt CSV
    (rec_dir / "corrupt.csv").write_text("timestamp,arbitration_id_hex\nnot_a_number,0x100\n", encoding="utf-8")
    r_corrupt = client.post("/api/logging/review/open", json={"filename": "corrupt.csv"})
    assert r_corrupt.status_code == 400
    assert "corrupt" in r_corrupt.json()["detail"].lower()

    # Corrupt BLF
    (rec_dir / "corrupt.blf").write_bytes(b"NOT_A_REAL_BLF_HEADER_1234567890")
    r_blf = client.post("/api/logging/review/open", json={"filename": "corrupt.blf"})
    assert r_blf.status_code == 400

    # Unsupported extension
    (rec_dir / "notes.txt").write_text("hello", encoding="utf-8")
    r_txt = client.post("/api/logging/review/open", json={"filename": "notes.txt"})
    assert r_txt.status_code == 400

    # Missing / deleted file
    r_missing = client.post("/api/logging/review/open", json={"filename": "deleted.csv"})
    assert r_missing.status_code == 404

    # Path traversal and symlink escape
    outside = tmp_path / "secret.csv"
    _write_csv(outside, [(1.0, "CAN1", "Rx", 0x100, b"\x00", False)])
    for bad in ("../secret.csv", str(outside), "sub/../empty.csv"):
        r_bad = client.post("/api/logging/review/open", json={"filename": bad})
        assert r_bad.status_code == 400

    link = rec_dir / "escape.csv"
    link.symlink_to(outside)
    r_sym = client.post("/api/logging/review/open", json={"filename": "escape.csv"})
    assert r_sym.status_code == 400


def test_review_causes_no_tx_and_leaves_live_state_unchanged(tmp_path: Path) -> None:
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    _write_csv(
        rec_dir / "passive.csv",
        [(i * 0.05, "CAN1", "Rx", 0x100, b"\x01\x02\x03\x04\x05\x06\x07\x08", False) for i in range(50)],
    )
    coordinator = client.app.state.coordinator
    before_status = coordinator.get_status_snapshot()
    before_frames = coordinator.get_recent_frames(limit=50)
    before_tx_jobs = coordinator.list_transmit_jobs()

    with patch.object(coordinator, "transmit", side_effect=AssertionError("TX must not be called")):
        assert client.post("/api/logging/review/open", json={"filename": "passive.csv"}).status_code == 200
        assert client.post(
            "/api/logging/review/frames",
            json={"filename": "passive.csv", "time_s": 1.0, "limit": 25},
        ).status_code == 200
        assert client.post(
            "/api/logging/review/signals",
            json={"filename": "passive.csv", "signal_keys": [], "buckets": 50},
        ).status_code == 200

    assert coordinator.get_status_snapshot() == before_status
    assert coordinator.running is False
    assert coordinator.replayer.status.active is False
    assert coordinator.get_recent_frames(limit=50) == before_frames
    assert coordinator.list_transmit_jobs() == before_tx_jobs


def test_review_endpoints_enforced_by_local_api_guard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MACVECTOR_API_TOKEN", "test-secret-token")
    rec_dir = tmp_path / "recordings"
    rec_dir.mkdir(parents=True, exist_ok=True)
    app = create_app(recordings_dir=rec_dir, allowed_hosts=("testserver",))
    client = TestClient(app)

    for endpoint in (
        "/api/logging/review/open",
        "/api/logging/review/frames",
        "/api/logging/review/signals",
    ):
        resp = client.post(endpoint, json={"filename": "missing.csv"})
        assert resp.status_code == 401

    resp_auth = client.post(
        "/api/logging/review/open",
        json={"filename": "missing.csv"},
        headers={"X-MacVector-Token": "test-secret-token"},
    )
    assert resp_auth.status_code == 404


def test_window_limit_validation(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    resp = client.post(
        "/api/logging/review/frames",
        json={"filename": "any.csv", "time_s": 0.0, "limit": MAX_TRACE_WINDOW_FRAMES + 1},
    )
    assert resp.status_code == 422
