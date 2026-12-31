"""Tests for the read-only recording review engine and REST API."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.review import (
    MAX_SIGNALS_SELECTED,
    MAX_TRACE_WINDOW_FRAMES,
    _INDEX_CACHE,
    _begin_request,
    _finish_request,
    downsample_peak_preserving,
    make_signal_key,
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


def _make_client(tmp_path: Path, *, load_dbc: bool = False, j1939_can2: bool = False) -> TestClient:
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
    if j1939_can2:
        resp = client.post(
            "/api/dbc/load-sample",
            json={"sample_name": "j1939_heavy_duty", "bind_channel": "CAN2"},
        )
        assert resp.status_code == 200
    return client


def test_downsample_peak_preserving_keeps_short_spike() -> None:
    points = [(i * 0.01, 10.0) for i in range(1000)]
    points[333] = (3.33, 999.0)
    points[777] = (7.77, -500.0)
    points.append((5.0, float("nan")))
    points.append((6.0, float("inf")))

    out, downsampled = downsample_peak_preserving(points, buckets=100, start_s=0.0, end_s=10.0)
    assert downsampled is True
    assert len(out) <= 202
    values = [p["v"] for p in out]
    assert 999.0 in values
    assert -500.0 in values


@pytest.mark.parametrize("fmt,writer", [("csv", _write_csv), ("asc", _write_asc), ("blf", _write_blf)])
def test_open_and_seek_start_middle_end_matches_full_scan(
    tmp_path: Path, fmt: str, writer
) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"
    rows = [
        (
            100.0 + i * 0.01,
            "CAN1",
            "Rx" if i % 2 == 0 else "Tx",
            0x550 + (i % 5),
            bytes([i % 256, (i // 256) % 256, 0, 0, 0, 0, 0, 0]),
            False,
        )
        for i in range(600)
    ]
    fname = f"sample.{fmt}"
    path = rec_dir / fname
    writer(path, rows)
    full_frames = BusSessionLogger.read_log_frames(path)
    assert len(full_frames) == 600

    opened = client.post("/api/logging/review/open", json={"filename": fname})
    assert opened.status_code == 200
    summary = opened.json()
    assert summary["filename"] == fname
    assert summary["format"] == fmt
    assert summary["frame_count"] == 600
    assert summary["empty"] is False
    assert summary["has_out_of_order"] is False
    assert summary["duration_s"] == pytest.approx(5.99, abs=1e-3)
    assert summary["has_dbc_match"] is False

    # Start
    start_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 0.0, "limit": 20},
    ).json()
    assert start_win["window_start_index"] == 0
    assert start_win["frames"][0]["arbitration_id"] == full_frames[0]["arbitration_id"]
    assert start_win["frames"][0]["data_hex"] == full_frames[0]["data"].hex(" ").upper()

    # Middle
    mid_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 3.0, "limit": 20, "before": 10},
    ).json()
    assert len(mid_win["frames"]) == 20
    for f in mid_win["frames"]:
        ref = full_frames[f["seq"] - 1]
        assert f["arbitration_id"] == ref["arbitration_id"]
        assert f["data_hex"] == ref["data"].hex(" ").upper()

    # End
    end_win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 99.0, "limit": 20},
    ).json()
    assert len(end_win["frames"]) >= 1
    assert end_win["frames"][-1]["seq"] == 600
    assert end_win["frames"][-1]["data_hex"] == full_frames[-1]["data"].hex(" ").upper()


@pytest.mark.parametrize("fmt,writer", [("csv", _write_csv), ("asc", _write_asc), ("blf", _write_blf)])
def test_equal_and_out_of_order_timestamps_all_formats(
    tmp_path: Path, fmt: str, writer
) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"
    rows = [
        (10.0, "CAN1", "Rx", 0x510, b"\x01\x00\x00\x00\x00\x00\x00\x00", False),
        (10.0, "CAN1", "Rx", 0x510, b"\x02\x00\x00\x00\x00\x00\x00\x00", False),
        (12.0, "CAN1", "Rx", 0x511, b"\x03\x00\x00\x00\x00\x00\x00\x00", False),
        (11.0, "CAN1", "Rx", 0x512, b"\x04\x00\x00\x00\x00\x00\x00\x00", False),
        (10.0, "CAN1", "Rx", 0x510, b"\x05\x00\x00\x00\x00\x00\x00\x00", False),
        (13.0, "CAN1", "Rx", 0x513, b"\x06\x00\x00\x00\x00\x00\x00\x00", False),
    ]
    fname = f"unordered.{fmt}"
    if fmt == "asc":
        # can.ASCWriter clamps decreasing timestamps; write raw ASC lines to test real out-of-order input.
        lines = ["date Thu Jan 1 00:00:00.000 2026", "base hex  timestamps absolute"]
        for ts, ch, direction, arb, data, _ext in rows:
            ch_num = int(ch[3:])
            lines.append(f"   {ts:.6f} {ch_num}  {arb:X}             {direction}   d {len(data)} {data.hex(' ').upper()}")
        (rec_dir / fname).write_text("\n".join(lines) + "\n", encoding="utf-8")
    else:
        writer(rec_dir / fname, rows)

    summary = client.post("/api/logging/review/open", json={"filename": fname}).json()
    assert summary["frame_count"] == 6
    assert summary["duration_s"] == pytest.approx(3.0, abs=1e-3)
    assert summary["has_out_of_order"] is True

    win = client.post(
        "/api/logging/review/frames",
        json={"filename": fname, "time_s": 0.0, "limit": 50},
    ).json()
    assert len(win["frames"]) >= 1
    assert win["cancelled"] is False


def test_exact_cursor_readout_matches_trace_and_handles_slow_signal(tmp_path: Path) -> None:
    """Regression test for Must-Fix #1: cursor_values returns exact last decoded sample <= cursor."""
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    dbc_loaded = client.app.state.coordinator.dbc_engine.get_loaded("dbc_powertrain_ev")
    assert dbc_loaded is not None

    std_msgs = [m for m in dbc_loaded.db.messages if not m.is_extended_frame and m.signals]
    fast_msg = std_msgs[0]
    slow_msg = std_msgs[1]
    fast_sig = fast_msg.signals[0]
    slow_sig = slow_msg.signals[0]

    def enc(msg, sig_name: str, val: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in msg.signals}
        payload[sig_name] = val
        return msg.encode(payload, strict=False)

    fast_lo = fast_sig.minimum if fast_sig.minimum is not None else 0
    fast_hi = fast_sig.maximum if fast_sig.maximum is not None else (fast_lo + 10)
    slow_lo = slow_sig.minimum if slow_sig.minimum is not None else 0
    slow_hi = slow_sig.maximum if slow_sig.maximum is not None else (slow_lo + 10)
    slow_expected = slow_lo + (slow_hi - slow_lo) * 0.5

    rows = []
    # Emit 1 slow sample at t = 0.05 s, then 600 fast frames from t = 0.00 to 5.99 s.
    slow_data = enc(slow_msg, slow_sig.name, slow_expected)
    for i in range(600):
        t = i * 0.01
        if i == 5:
            rows.append((t, "CAN1", "Rx", slow_msg.frame_id, slow_data, False))
        # Discrete values cycling across [fast_lo, fast_hi]
        frac = (i % 5) / 4.0
        v = fast_lo + (fast_hi - fast_lo) * frac
        rows.append((t, "CAN1", "Rx", fast_msg.frame_id, enc(fast_msg, fast_sig.name, v), False))

    _write_csv(rec_dir / "cursor_exact.csv", rows)
    fast_key = make_signal_key("CAN1", fast_msg.frame_id, False, fast_msg.name, fast_sig.name)
    slow_key = make_signal_key("CAN1", slow_msg.frame_id, False, slow_msg.name, slow_sig.name)

    opened = client.post("/api/logging/review/open", json={"filename": "cursor_exact.csv"}).json()
    assert any(s["key"] == fast_key for s in opened["signals"])
    assert any(s["key"] == slow_key for s in opened["signals"])

    # Seek to t = 5.00 s: slow signal's last sample was at t = 0.05 s (way outside 250-row Trace window!).
    win = client.post(
        "/api/logging/review/frames",
        json={
            "filename": "cursor_exact.csv",
            "time_s": 5.00,
            "limit": 50,
            "signal_keys": [fast_key, slow_key],
        },
    ).json()
    cv = win["cursor_values"]
    assert cv[fast_key]["status"] == "ok"
    assert cv[slow_key]["status"] == "ok"
    assert cv[slow_key]["rel_time"] == pytest.approx(0.05, abs=1e-4)

    # Confirm fast signal cursor value matches the exact last matching Trace row <= 5.00 s.
    matching_rows = [f for f in win["frames"] if f["arbitration_id"] == fast_msg.frame_id and f["rel_time"] <= 5.00 + 1e-9]
    assert matching_rows
    last_row = matching_rows[-1]
    assert cv[fast_key]["value"] == pytest.approx(last_row["signals"][fast_sig.name]["value"], rel=1e-4, abs=1e-4)

    # Seek to t = 0.01 s (before slow signal's first sample at 0.05 s) -> honest not_found.
    early = client.post(
        "/api/logging/review/frames",
        json={"filename": "cursor_exact.csv", "time_s": 0.01, "limit": 20, "signal_keys": [slow_key]},
    ).json()
    assert early["cursor_values"][slow_key]["status"] == "not_found"
    assert early["cursor_values"][slow_key]["value"] is None


def test_j1939_distinct_source_addresses_not_dropped_or_mixed(tmp_path: Path) -> None:
    """Regression test for Must-Fix #2: EEC1 from SA 0x00 and SA 0x21 stay separate."""
    client = _make_client(tmp_path, j1939_can2=True)
    rec_dir = tmp_path / "recordings"
    rows = []
    # 400 alternating EEC1 frames: SA 0x00 (0x0CF00400) vs SA 0x21 (0x0CF00421).
    for i in range(400):
        t = i * 0.01
        if i % 2 == 0:
            # 1000 rpm -> raw 8000 (0x1F40 LE in bytes 3,4)
            rows.append((t, "CAN2", "Rx", 0x0CF00400, bytes([0, 0, 0, 0x40, 0x1F, 0, 0, 0]), True))
        else:
            # 2000 rpm -> raw 16000 (0x3E80 LE in bytes 3,4)
            rows.append((t, "CAN2", "Rx", 0x0CF00421, bytes([0, 0, 0, 0x80, 0x3E, 0, 0, 0]), True))
    _write_csv(rec_dir / "j1939_multi_sa.csv", rows)

    opened = client.post("/api/logging/review/open", json={"filename": "j1939_multi_sa.csv"}).json()
    sa00_sigs = [s for s in opened["signals"] if s["id_hex"] == "0x0CF00400"]
    sa21_sigs = [s for s in opened["signals"] if s["id_hex"] == "0x0CF00421"]
    assert len(sa00_sigs) > 0
    assert len(sa21_sigs) > 0
    assert "SA 0x00" in sa00_sigs[0]["source_label"]
    assert "SA 0x21" in sa21_sigs[0]["source_label"]

    rpm_00 = next(s for s in sa00_sigs if "Speed" in s["signal_name"] or "RPM" in s["signal_name"] or s["unit"] == "rpm")
    rpm_21 = next(s for s in sa21_sigs if s["signal_name"] == rpm_00["signal_name"])
    assert rpm_00["key"] != rpm_21["key"]

    sig_resp = client.post(
        "/api/logging/review/signals",
        json={"filename": "j1939_multi_sa.csv", "signal_keys": [rpm_00["key"], rpm_21["key"]], "buckets": 50},
    ).json()
    assert len(sig_resp["series"]) == 2
    s0, s1 = sig_resp["series"]
    assert s0["raw_point_count"] == 200
    assert s1["raw_point_count"] == 200
    assert s0["min_value"] == pytest.approx(s0["max_value"])
    assert s1["min_value"] == pytest.approx(s1["max_value"])
    assert s0["min_value"] != s1["min_value"]


def test_superseded_request_cancellation_event() -> None:
    """Regression test for Must-Fix #3: starting a newer request cancels the earlier event."""
    ev1 = _begin_request("frames", "/fake/path.csv")
    assert ev1.is_set() is False
    ev2 = _begin_request("frames", "/fake/path.csv")
    assert ev1.is_set() is True
    assert ev2.is_set() is False
    _finish_request("frames", "/fake/path.csv", ev2)


def test_dbc_decode_and_peak_preserving_signal_endpoint(tmp_path: Path) -> None:
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    dbc_loaded = client.app.state.coordinator.dbc_engine.get_loaded("dbc_powertrain_ev")
    assert dbc_loaded is not None
    cantools_msg = next(m for m in dbc_loaded.db.messages if not m.is_extended_frame and m.signals)
    sig = cantools_msg.signals[0]
    arb_id = cantools_msg.frame_id

    lo = sig.minimum if sig.minimum is not None else 0
    hi = sig.maximum if sig.maximum is not None else (lo + 100)
    mid = (lo + hi) / 2.0

    def encode_val(v: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in cantools_msg.signals}
        payload[sig.name] = max(lo, min(hi, v))
        return cantools_msg.encode(payload, strict=False)

    base_data = encode_val(mid)
    spike_data = encode_val(hi)
    dip_data = encode_val(lo)
    rows = [(i * 0.01, "CAN1", "Rx", arb_id, spike_data if i == 125 else dip_data if i == 375 else base_data, False) for i in range(500)]
    _write_csv(rec_dir / "dbc_spike.csv", rows)

    target_key = make_signal_key("CAN1", arb_id, False, cantools_msg.name, sig.name)
    opened = client.post("/api/logging/review/open", json={"filename": "dbc_spike.csv"}).json()
    assert opened["has_dbc_match"] is True
    assert any(s["key"] == target_key for s in opened["signals"])

    body = client.post(
        "/api/logging/review/signals",
        json={"filename": "dbc_spike.csv", "signal_keys": [target_key], "buckets": 25},
    ).json()
    series = body["series"][0]
    assert series["raw_point_count"] == 500
    assert series["downsampled"] is True
    vals = [p["v"] for p in series["points"]]
    assert series["max_value"] == pytest.approx(max(vals), rel=1e-3, abs=1e-3)
    assert series["min_value"] == pytest.approx(min(vals), rel=1e-3, abs=1e-3)

    too_many = [target_key] + [f"CAN1.0x{0x700+i:03X}.FakeMsg.Sig{i}" for i in range(MAX_SIGNALS_SELECTED + 3)]
    resp_cap = client.post(
        "/api/logging/review/signals",
        json={"filename": "dbc_spike.csv", "signal_keys": too_many, "buckets": 25},
    ).json()
    assert resp_cap["truncated"] is True
    assert len(resp_cap["series"]) + len(resp_cap["missing_signals"]) == MAX_SIGNALS_SELECTED


def test_empty_corrupt_unsupported_deleted_and_traversal(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"

    (rec_dir / "empty.csv").write_text("", encoding="utf-8")
    assert client.post("/api/logging/review/open", json={"filename": "empty.csv"}).json()["empty"] is True

    _write_csv(rec_dir / "header_only.csv", [])
    assert client.post("/api/logging/review/open", json={"filename": "header_only.csv"}).json()["empty"] is True

    (rec_dir / "corrupt.csv").write_text("timestamp,arbitration_id_hex\nnot_a_number,0x100\n", encoding="utf-8")
    r_corrupt = client.post("/api/logging/review/open", json={"filename": "corrupt.csv"})
    assert r_corrupt.status_code == 400
    assert "corrupt" in r_corrupt.json()["detail"].lower()

    (rec_dir / "corrupt.blf").write_bytes(b"NOT_A_REAL_BLF_HEADER_1234567890")
    assert client.post("/api/logging/review/open", json={"filename": "corrupt.blf"}).status_code == 400

    (rec_dir / "notes.txt").write_text("hello", encoding="utf-8")
    assert client.post("/api/logging/review/open", json={"filename": "notes.txt"}).status_code == 400

    assert client.post("/api/logging/review/open", json={"filename": "deleted.csv"}).status_code == 404

    outside = tmp_path / "secret.csv"
    _write_csv(outside, [(1.0, "CAN1", "Rx", 0x100, b"\x00", False)])
    for bad in ("../secret.csv", str(outside), "sub/../empty.csv"):
        assert client.post("/api/logging/review/open", json={"filename": bad}).status_code == 400

    link = rec_dir / "escape.csv"
    link.symlink_to(outside)
    assert client.post("/api/logging/review/open", json={"filename": "escape.csv"}).status_code == 400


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
        assert client.post(endpoint, json={"filename": "missing.csv"}).status_code == 401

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


def test_extended_j1939_frames_endpoint_with_and_without_dbc(tmp_path: Path) -> None:
    """Regression test for Bug #1: 29-bit extended frames must return 200 with valid j1939 info."""
    # Without matching DBC (plain extended frame 0x18FF1234)
    client_no_dbc = _make_client(tmp_path)
    rec_dir = tmp_path / "recordings"
    _write_csv(
        rec_dir / "ext_raw.csv",
        [
            (1.0, "CAN1", "Rx", 0x18FF1234, b"\x01\x02\x03\x04\x05\x06\x07\x08", True),
            (1.1, "CAN1", "Rx", 0x18FF1234, b"\x11\x12\x13\x14\x15\x16\x17\x18", True),
        ],
    )
    assert client_no_dbc.post("/api/logging/review/open", json={"filename": "ext_raw.csv"}).status_code == 200
    r_raw = client_no_dbc.post(
        "/api/logging/review/frames",
        json={"filename": "ext_raw.csv", "time_s": 0.0, "limit": 10},
    )
    assert r_raw.status_code == 200
    raw_frames = r_raw.json()["frames"]
    assert len(raw_frames) == 2
    assert raw_frames[0]["j1939"]["sa_hex"] == "0x34"
    assert raw_frames[0]["j1939"]["pgn_hex"] == "0x0FF12"

    # With J1939 DBC on CAN2, alternating SA 0x00 and SA 0x21
    client = _make_client(tmp_path / "j1939_case", j1939_can2=True)
    j_dir = tmp_path / "j1939_case" / "recordings"
    rows = [
        (10.0, "CAN2", "Rx", 0x0CF00400, bytes([0, 0, 0, 0x40, 0x1F, 0, 0, 0]), True),  # 1000 rpm
        (10.1, "CAN2", "Rx", 0x0CF00421, bytes([0, 0, 0, 0x80, 0x3E, 0, 0, 0]), True),  # 2000 rpm
    ]
    _write_csv(j_dir / "j1939_frames.csv", rows)
    opened = client.post("/api/logging/review/open", json={"filename": "j1939_frames.csv"}).json()
    rpm_00 = next(s for s in opened["signals"] if s["id_hex"] == "0x0CF00400" and s["unit"] == "rpm")
    rpm_21 = next(s for s in opened["signals"] if s["id_hex"] == "0x0CF00421" and s["signal_name"] == rpm_00["signal_name"])

    r_frames = client.post(
        "/api/logging/review/frames",
        json={
            "filename": "j1939_frames.csv",
            "time_s": 0.1,
            "limit": 10,
            "signal_keys": [rpm_00["key"], rpm_21["key"]],
        },
    )
    assert r_frames.status_code == 200
    body = r_frames.json()
    assert len(body["frames"]) == 2
    assert body["frames"][0]["j1939"]["sa_hex"] == "0x00"
    assert body["frames"][1]["j1939"]["sa_hex"] == "0x21"
    cv = body["cursor_values"]
    assert cv[rpm_00["key"]]["status"] == "ok"
    assert cv[rpm_21["key"]]["status"] == "ok"
    assert cv[rpm_00["key"]]["value"] != cv[rpm_21["key"]]["value"]


def test_sparse_signal_cursor_across_checkpoint_boundaries(tmp_path: Path) -> None:
    """Regression test for Bug #3: sparse signal inside the window's own checkpoint must be found."""
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    dbc_loaded = client.app.state.coordinator.dbc_engine.get_loaded("dbc_powertrain_ev")
    assert dbc_loaded is not None
    std_msgs = [m for m in dbc_loaded.db.messages if not m.is_extended_frame and m.signals]
    sparse_msg = std_msgs[0]
    sparse_sig = sparse_msg.signals[0]
    lo = sparse_sig.minimum if sparse_sig.minimum is not None else 0.0
    hi = sparse_sig.maximum if sparse_sig.maximum is not None else (lo + 10.0)

    def enc(v: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in sparse_msg.signals}
        payload[sparse_sig.name] = max(lo, min(hi, v))
        return sparse_msg.encode(payload, strict=False)

    # 9,000 frames (>2 checkpoints of 4096): sparse message appears every 1,000 frames.
    rows = []
    expected_at: list[tuple[float, float]] = []
    for i in range(9000):
        t = i * 0.001
        if i % 1000 == 0:
            val = lo + (hi - lo) * ((i // 1000) / 8.0)
            data = enc(val)
            rows.append((t, "CAN1", "Rx", sparse_msg.frame_id, data, False))
            decoded = sparse_msg.decode(data, decode_choices=False)[sparse_sig.name]
            expected_at.append((round(t, 6), float(decoded)))
        else:
            rows.append((t, "CAN1", "Rx", 0x555, b"\x00\x00\x00\x00\x00\x00\x00\x00", False))

    _write_csv(rec_dir / "sparse_cp.csv", rows)
    key = make_signal_key("CAN1", sparse_msg.frame_id, False, sparse_msg.name, sparse_sig.name)
    assert client.post("/api/logging/review/open", json={"filename": "sparse_cp.csv"}).status_code == 200

    # Check cursors just inside checkpoint 2 (e.g. 5.6s where last sparse sample was 5.0s, inside same checkpoint!).
    for probe_t in (0.5, 4.05, 4.5, 5.6, 8.2, 8.99):
        exp = max((e for e in expected_at if e[0] <= probe_t), key=lambda x: x[0])
        win = client.post(
            "/api/logging/review/frames",
            json={"filename": "sparse_cp.csv", "time_s": probe_t, "limit": 50, "signal_keys": [key]},
        ).json()
        cv = win["cursor_values"][key]
        assert cv["status"] == "ok"
        assert cv["rel_time"] == pytest.approx(exp[0], abs=1e-6), f"mismatch at {probe_t}"
        assert cv["value"] == pytest.approx(exp[1], rel=1e-3, abs=1e-3)


def test_epoch_timestamp_rounding_and_same_microsecond_tie(tmp_path: Path) -> None:
    """Regression test for Bug #4: clicking a row using rounded rel_time matches that exact row."""
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    dbc_loaded = client.app.state.coordinator.dbc_engine.get_loaded("dbc_powertrain_ev")
    assert dbc_loaded is not None
    msg = next(m for m in dbc_loaded.db.messages if not m.is_extended_frame and m.signals)
    sig = msg.signals[0]
    lo = sig.minimum if sig.minimum is not None else 0.0
    hi = sig.maximum if sig.maximum is not None else (lo + 10.0)

    def enc(frac: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in msg.signals}
        payload[sig.name] = max(lo, min(hi, lo + (hi - lo) * frac))
        return msg.encode(payload, strict=False)

    base = 1767200000.123456
    # First pair forces sub-microsecond rounding; second pair shares the exact same microsecond (last wins).
    rows = [
        (base, "CAN1", "Rx", msg.frame_id, enc(0.0), False),
        (base + 0.0100004, "CAN1", "Rx", msg.frame_id, enc(0.5), False),
        (base + 0.0200001, "CAN1", "Rx", msg.frame_id, enc(0.25), False),
        (base + 0.0200004, "CAN1", "Rx", msg.frame_id, enc(0.75), False),
    ]
    _write_csv(rec_dir / "epoch_tie.csv", rows)
    key = make_signal_key("CAN1", msg.frame_id, False, msg.name, sig.name)
    assert client.post("/api/logging/review/open", json={"filename": "epoch_tie.csv"}).status_code == 200

    first_win = client.post(
        "/api/logging/review/frames",
        json={"filename": "epoch_tie.csv", "time_s": 0.0, "limit": 20, "signal_keys": [key]},
    ).json()
    frames = first_win["frames"]

    # Clicking row 2 via its rounded rel_time must return row 2's value, never row 1!
    clicked_rel = frames[1]["rel_time"]
    row2_val = frames[1]["signals"][sig.name]["value"]
    win2 = client.post(
        "/api/logging/review/frames",
        json={"filename": "epoch_tie.csv", "time_s": clicked_rel, "limit": 20, "signal_keys": [key]},
    ).json()
    assert win2["cursor_values"][key]["status"] == "ok"
    assert win2["cursor_values"][key]["value"] == pytest.approx(row2_val, rel=1e-4, abs=1e-4)

    # Same-microsecond pair (rows 3 & 4): last frame in file order (row 4) wins deterministically.
    tie_rel = frames[3]["rel_time"]
    row4_val = frames[3]["signals"][sig.name]["value"]
    win_tie = client.post(
        "/api/logging/review/frames",
        json={"filename": "epoch_tie.csv", "time_s": tie_rel, "limit": 20, "signal_keys": [key]},
    ).json()
    assert win_tie["cursor_values"][key]["value"] == pytest.approx(row4_val, rel=1e-4, abs=1e-4)


def test_cancellation_isolated_per_client_id() -> None:
    """Check (a): two different clients reviewing the same file must not cancel each other."""
    ev_a = _begin_request("frames", "/same/file.csv", "client-a")
    ev_b = _begin_request("frames", "/same/file.csv", "client-b")
    assert ev_a.is_set() is False
    assert ev_b.is_set() is False
    _finish_request("frames", "/same/file.csv", ev_a, "client-a")
    _finish_request("frames", "/same/file.csv", ev_b, "client-b")


def test_long_out_of_order_recording_exact_cursor_and_fast_seek(tmp_path: Path) -> None:
    """Regression test for Bug #1: >50,000-frame out-of-order CSV/ASC/BLF must return exact cursor."""
    client = _make_client(tmp_path, load_dbc=True)
    rec_dir = tmp_path / "recordings"
    dbc_loaded = client.app.state.coordinator.dbc_engine.get_loaded("dbc_powertrain_ev")
    assert dbc_loaded is not None
    msg = next(m for m in dbc_loaded.db.messages if not m.is_extended_frame and m.signals)
    sig = msg.signals[0]
    lo = sig.minimum if sig.minimum is not None else 0.0
    hi = sig.maximum if sig.maximum is not None else (lo + 10.0)

    def enc(frac: float) -> bytes:
        payload = {s.name: (s.minimum if s.minimum is not None else 0) for s in msg.signals}
        payload[sig.name] = max(lo, min(hi, lo + (hi - lo) * frac))
        return msg.encode(payload, strict=False)

    # 60,000 frames (> MAX_CURSOR_BACKSCAN_FRAMES = 50,000), single swapped pair at indices 500 & 501.
    N = 60_000
    enc_table = [enc((k % 11) / 10.0) for k in range(11)]
    val_table = [float(msg.decode(d, decode_choices=False)[sig.name]) for d in enc_table]
    rows: list[tuple[float, str, str, int, bytes, bool]] = []
    for i in range(N):
        rows.append((i * 0.001, "CAN1", "Rx", msg.frame_id, enc_table[i % 11], False))
    # Swap 500 and 501 so the whole file is flagged has_out_of_order = True.
    rows[500], rows[501] = rows[501], rows[500]
    rows[500] = (501 * 0.001, *rows[500][1:])
    rows[501] = (500 * 0.001, *rows[501][1:])

    fname = "ooo_60k.csv"
    _write_csv(rec_dir / fname, rows)
    key = make_signal_key("CAN1", msg.frame_id, False, msg.name, sig.name)
    opened = client.post("/api/logging/review/open", json={"filename": fname}).json()
    assert opened["has_out_of_order"] is True
    assert opened["frame_count"] == N

    # Probe before and well after frame 50,000: must match brute-force exact value, NEVER stale 49.999s!
    for probe_t in (10.0, 49.5, 55.0, 59.999):
        target_i = int(round(probe_t * 1000))
        expected_val = val_table[target_i % 11]
        win = client.post(
            "/api/logging/review/frames",
            json={"filename": fname, "time_s": probe_t, "limit": 50, "signal_keys": [key]},
        ).json()
        cv = win["cursor_values"][key]
        assert cv["status"] == "ok", f"unexpected status at {probe_t}: {cv}"
        assert cv["rel_time"] == pytest.approx(probe_t, abs=1e-6)
        assert cv["value"] == pytest.approx(expected_val, rel=1e-4, abs=1e-4)
