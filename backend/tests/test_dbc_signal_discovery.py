"""Deterministic tests for read-only DBC signal discovery from observed RX frames."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from macvector.api.server import create_app
from macvector.dbc.discovery import discover_message_signals
from macvector.dbc.engine import DbcEngine
from macvector.models import CanFrameRecord, J1939FrameInfo, SignalUpdatePayload


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _make_frame(
    *,
    seq: int,
    channel: str = "CAN1",
    direction: str = "Rx",
    arbitration_id: int = 0x200,
    payload: bytes = b"\x00" * 8,
    is_extended: bool = False,
    is_fd: bool = False,
    is_remote: bool = False,
    is_error: bool = False,
    dlc: int | None = None,
    data_hex: str | None = None,
    is_tp_reassembled: bool = False,
) -> CanFrameRecord:
    if is_error:
        frame_type = "ERR"
    elif is_remote:
        frame_type = "RTR"
    elif is_fd:
        frame_type = "FD Ext" if is_extended else "FD Std"
    else:
        frame_type = "Ext" if is_extended else "Std"

    j1939_info = None
    if is_tp_reassembled:
        j1939_info = J1939FrameInfo(
            priority=6,
            edp=0,
            dp=0,
            pf=0xFE,
            ps=0xEC,
            pdu_format="PDU2",
            pgn=0xFEEC,
            pgn_hex="0x0FEEC",
            pgn_label="VI_FleetIdent",
            sa=0x00,
            sa_hex="0x00",
            da=0xFF,
            da_hex="0xFF",
            is_tp_reassembled=True,
            tp_protocol="BAM",
            tp_total_bytes=len(payload),
            tp_packets=2,
        )

    return CanFrameRecord(
        seq=seq,
        timestamp=1000.0 + seq * 0.01,
        rel_time=seq * 0.01,
        dt=0.01,
        channel=channel,
        direction=direction,  # type: ignore[arg-type]
        arbitration_id=arbitration_id,
        id_hex=f"0x{arbitration_id:08X}" if is_extended else f"0x{arbitration_id:03X}",
        frame_type=frame_type,  # type: ignore[arg-type]
        is_extended=is_extended,
        is_fd=is_fd,
        is_remote=is_remote,
        is_error=is_error,
        dlc=len(payload) if dlc is None else dlc,
        data_hex=payload.hex(" ").upper() if data_hex is None else data_hex,
        data_ascii="." * len(payload),
        j1939=j1939_info,
    )


def test_discovery_filters_channel_id_format_synthetic_invalid_and_length() -> None:
    dbc_text = """VERSION ""
NS_ :
BS_:
BU_: ECU
BO_ 512 TestMsg: 8 ECU
 SG_ KnownLow : 0|16@1+ (1,0) [0|65535] "" Vector__XXX
"""
    engine = DbcEngine()
    loaded = engine.load_dbc_string(dbc_text, "test.dbc", dbc_id="dbc_test")
    msg = loaded.frame_index[0x200]

    frames = [
        # Valid RX frames: Byte 2 (bits 16..23) changes across 4 values, Bytes 3..7 stay 0
        _make_frame(seq=1, payload=bytes([0x01, 0x00, 0x00, 0, 0, 0, 0, 0])),
        _make_frame(seq=2, payload=bytes([0x02, 0x00, 0x0F, 0, 0, 0, 0, 0])),
        _make_frame(seq=3, payload=bytes([0x03, 0x00, 0xF0, 0, 0, 0, 0, 0])),
        _make_frame(seq=4, payload=bytes([0x04, 0x00, 0xFF, 0, 0, 0, 0, 0])),
        # Excluded: Tx frame mutating Byte 5
        _make_frame(seq=5, direction="Tx", payload=bytes([0, 0, 0, 0, 0, 0xFF, 0, 0])),
        # Excluded: wrong channel mutating Byte 6
        _make_frame(seq=6, channel="CAN2", payload=bytes([0, 0, 0, 0, 0, 0, 0xFF, 0])),
        # Excluded: wrong format (Extended with same numeric ID 0x200) mutating Byte 7
        _make_frame(seq=7, is_extended=True, payload=bytes([0, 0, 0, 0, 0, 0, 0, 0xFF])),
        # Excluded: CAN FD frame mutating Byte 4
        _make_frame(seq=8, is_fd=True, payload=bytes([0, 0, 0, 0, 0xFF, 0, 0, 0])),
        # Excluded: synthetic J1939 TP reassembled frame mutating Byte 4
        _make_frame(seq=9, is_tp_reassembled=True, payload=bytes([0, 0, 0, 0, 0xAA, 0, 0, 0])),
        # Excluded: error, remote, malformed hex, mismatched length
        _make_frame(seq=10, is_error=True, payload=bytes([0, 0, 0, 0xFF, 0, 0, 0, 0])),
        _make_frame(seq=11, is_remote=True, payload=bytes([0, 0, 0, 0xFF, 0, 0, 0, 0])),
        _make_frame(seq=12, data_hex="ZZ YY", payload=b"\x00" * 8),
        _make_frame(seq=13, payload=bytes([0, 0, 0, 0xFF, 0, 0])),  # 6 bytes != 8
    ]

    result = discover_message_signals("dbc_test", msg, "CAN1", frames)

    assert result["status"] == "ok"
    assert result["sample_count"] == 4
    assert result["excluded_counts"]["tx"] == 1
    assert result["excluded_counts"]["wrong_format"] == 2
    assert result["excluded_counts"]["synthetic_or_invalid"] == 4
    assert result["excluded_counts"]["mismatched_length"] == 1
    assert len(result["candidates"]) == 1

    cand = result["candidates"][0]
    assert cand["start_bit"] == 16
    assert cand["length"] == 8
    assert cand["byte_span"] == [2]
    assert cand["sample_count"] == 4
    assert cand["transition_count"] == 3
    assert cand["unique_value_count"] == 4
    assert cand["min_raw_le"] == 0
    assert cand["max_raw_le"] == 255
    assert cand["default_draft"]["unit"] == ""
    assert cand["default_draft"]["scale"] == 1.0
    assert cand["default_draft"]["offset"] == 0.0
    assert "not inferred" in cand["evidence_summary"].lower()
    # Read-only guarantee: message still has only its original 1 signal
    assert len(msg.signals) == 1


def test_discovery_honors_motorola_and_multiplexed_coverage() -> None:
    dbc_text = """VERSION ""
NS_ :
BS_:
BU_: ECU
BO_ 768 MuxMotoMsg: 8 ECU
 SG_ MotoSig : 3|12@0+ (1,0) [0|4095] "" Vector__XXX
 SG_ MuxSel M : 16|4@1+ (1,0) [0|15] "" Vector__XXX
 SG_ Branch0 m0 : 24|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ Branch1 m1 : 24|16@1+ (1,0) [0|65535] "" Vector__XXX
"""
    # MotoSig (start=3, len=12, big_endian) covers bits [3,2,1,0, 15,14,13,12,11,10,9,8]
    # So Byte 0 bits 4..7 (bits 4..7) are UNASSIGNED!
    # MuxSel covers bits 16..19; Branch0 covers 24..31; Branch1 covers 24..39.
    # Byte 5 (bits 40..47) is UNASSIGNED.
    engine = DbcEngine()
    loaded = engine.load_dbc_string(dbc_text, "mux_moto.dbc", dbc_id="dbc_mm")
    msg = loaded.frame_index[0x300]

    frames = [
        _make_frame(seq=1, arbitration_id=0x300, payload=bytes([0x00, 0x00, 0x00, 0x11, 0x22, 0x00, 0x00, 0x00])),
        _make_frame(seq=2, arbitration_id=0x300, payload=bytes([0xFF, 0xFF, 0x0F, 0x33, 0x44, 0xFF, 0x00, 0x00])),
    ]

    result = discover_message_signals("dbc_mm", msg, "CAN1", frames)
    assert result["status"] == "ok"
    assert result["is_multiplexed"] is True
    assert any("multiplexing" in w.lower() for w in result["warnings"])

    ranges = [(c["start_bit"], c["length"]) for c in result["candidates"]]
    # Must find Byte 0 upper nibble (4..7) and Byte 5 (40..47), and NEVER touch MotoSig or Mux/Branch bits!
    assert ranges == [(4, 4), (40, 8)]

    # Verify every candidate can be applied cleanly without overlap error
    for cand in result["candidates"]:
        draft = cand["default_draft"]
        engine.upsert_signal(
            dbc_id="dbc_mm",
            frame_id=0x300,
            existing_signal_name=None,
            payload=SignalUpdatePayload(**draft),
        )
    assert len(msg.signals) == 6


def test_discovery_bounded_sample_insufficient_data_and_no_changes() -> None:
    dbc_text = """VERSION ""
NS_ :
BS_:
BU_: ECU
BO_ 256 BoundedMsg: 8 ECU
 SG_ Existing : 0|8@1+ (1,0) [0|255] "" Vector__XXX
"""
    engine = DbcEngine()
    loaded = engine.load_dbc_string(dbc_text, "bounded.dbc", dbc_id="dbc_b")
    msg = loaded.frame_index[0x100]

    # Insufficient data: 0 frames and 1 frame
    res0 = discover_message_signals("dbc_b", msg, "CAN1", [])
    assert res0["status"] == "insufficient_data"
    assert res0["candidates"] == []

    res1 = discover_message_signals(
        "dbc_b", msg, "CAN1", [_make_frame(seq=1, arbitration_id=0x100, payload=b"\x00" * 8)]
    )
    assert res1["status"] == "insufficient_data"
    assert res1["sample_count"] == 1

    # No changes across valid frames
    static_frames = [
        _make_frame(seq=1, arbitration_id=0x100, payload=bytes([0x01, 0xAA, 0, 0, 0, 0, 0, 0])),
        _make_frame(seq=2, arbitration_id=0x100, payload=bytes([0x02, 0xAA, 0, 0, 0, 0, 0, 0])),
    ]
    res_static = discover_message_signals("dbc_b", msg, "CAN1", static_frames)
    assert res_static["status"] == "no_changes"
    assert res_static["candidates"] == []

    # Bounded sampling: early frame changed Byte 7, but last 4 frames only change Byte 1
    bounded_frames = [
        _make_frame(seq=1, arbitration_id=0x100, payload=bytes([0, 0x00, 0, 0, 0, 0, 0, 0xFF])),
        _make_frame(seq=2, arbitration_id=0x100, payload=bytes([0, 0x01, 0, 0, 0, 0, 0, 0x00])),
        _make_frame(seq=3, arbitration_id=0x100, payload=bytes([0, 0x02, 0, 0, 0, 0, 0, 0x00])),
        _make_frame(seq=4, arbitration_id=0x100, payload=bytes([0, 0x03, 0, 0, 0, 0, 0, 0x00])),
        _make_frame(seq=5, arbitration_id=0x100, payload=bytes([0, 0x04, 0, 0, 0, 0, 0, 0x00])),
    ]
    res_bounded = discover_message_signals("dbc_b", msg, "CAN1", bounded_frames, max_samples=4)
    assert res_bounded["status"] == "ok"
    assert res_bounded["sample_count"] == 4
    assert res_bounded["matched_rx_total"] == 5
    # Byte 7 was outside the last 4 frames, so only Byte 1 (bits 8..10) should be discovered
    assert [(c["start_bit"], c["length"]) for c in res_bounded["candidates"]] == [(8, 3)]


def test_discovery_api_endpoint_apply_export_and_reset(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    with TestClient(app) as client:
        coord = app.state.coordinator
        # VCU_DriveCommand (0x100) in powertrain_ev.dbc has unused bytes 6..7 (bits 48..63)
        coord._recent_frames.append(
            _make_frame(seq=1, channel="CAN1", arbitration_id=0x100, payload=bytes([0, 0, 0, 0, 0, 0, 0x00, 0x00]))
        )
        coord._recent_frames.append(
            _make_frame(seq=2, channel="CAN1", arbitration_id=0x100, payload=bytes([0, 0, 0, 0, 0, 0, 0xFF, 0x00]))
        )

        before_detail = client.get("/api/dbc/dbc_powertrain_ev").json()
        before_msg = next(m for m in before_detail["messages"] if m["frame_id"] == 0x100)
        before_sig_count = len(before_msg["signals"])

        resp = client.get("/api/dbc/dbc_powertrain_ev/messages/256/discover?channel=CAN1")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["sample_count"] == 2
        assert any(c["start_bit"] == 48 and c["length"] == 8 for c in body["candidates"])

        # Discovery must NOT implicitly mutate the DBC
        mid_detail = client.get("/api/dbc/dbc_powertrain_ev").json()
        mid_msg = next(m for m in mid_detail["messages"] if m["frame_id"] == 0x100)
        assert len(mid_msg["signals"]) == before_sig_count

        # Deliberate user apply via existing signal creation endpoint & export
        cand = next(c for c in body["candidates"] if c["start_bit"] == 48 and c["length"] == 8)
        edited_draft = {**cand["default_draft"], "name": "ObservedCounter", "comment": "Reviewed manually"}
        create_resp = client.post(
            "/api/dbc/dbc_powertrain_ev/messages/256/signals",
            json=edited_draft,
        )
        assert create_resp.status_code == 200
        exported = client.get("/api/dbc/dbc_powertrain_ev/export").text
        assert "SG_ ObservedCounter : 48|8@1+" in exported

        # After applying, re-discovering no longer reports bits 48..55
        after_resp = client.get("/api/dbc/dbc_powertrain_ev/messages/256/discover?channel=CAN1")
        assert after_resp.status_code == 200
        assert after_resp.json()["status"] == "no_changes"

        # Reset via project reload clears recent frames and returns insufficient_data
        project = client.get("/api/project").json()
        load_resp = client.post("/api/project", json=project)
        assert load_resp.status_code == 200
        reset_resp = client.get("/api/dbc/dbc_powertrain_ev/messages/256/discover?channel=CAN1")
        assert reset_resp.status_code == 200
        assert reset_resp.json()["status"] == "insufficient_data"
        assert reset_resp.json()["sample_count"] == 0
