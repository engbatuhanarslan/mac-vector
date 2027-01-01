"""Tests for passive offline SAE J1939 fault and network diagnostics (ASC and BLF)."""

from __future__ import annotations

import math
from pathlib import Path

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_CTS,
    TP_CTRL_EOM_ACK,
    TP_CTRL_RTS,
    build_j1939_id,
)
from macvector.logging_io.j1939_diagnostics import (
    MAX_J1939_LOG_FILE_BYTES,
    PGN_ACL,
    PGN_DM1,
    PGN_DM2,
    analyze_j1939_log,
    decode_dm_payload,
    decode_j1939_lamps,
    decode_j1939_name,
)

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"
T0 = 1_700_000_000.0

# Hand-calculated 8-byte little-endian NAME:
# identity=0x12345 (74565), mfg=0x2A5 (677), ecu_inst=5, fn_inst=19, fn=60 (0x3C),
# reserved=0, veh_sys=42 (0x2A), veh_sys_inst=6, industry_group=2, arb_addr=True
NAME_A_BYTES = bytes.fromhex("45 23 A1 54 9D 3C 54 A6")
NAME_A_HEX = "0xA6543C9D54A12345"

# Second distinct NAME for address conflict tests:
# identity=1, mfg=2, ecu_inst=0, fn_inst=0, fn=0, reserved=0, veh_sys=0, veh_sys_inst=0, ig=0, arb=False
# low32 = (2 << 21) | 1 = 0x00400001 -> LE: 01 00 40 00 00 00 00 00
NAME_B_BYTES = bytes.fromhex("01 00 40 00 00 00 00 00")
NAME_B_HEX = "0x0000000000400001"


def _write_can_log(path: Path, messages: list[can.Message]) -> Path:
    writer = can.ASCWriter(str(path)) if path.suffix == ".asc" else can.BLFWriter(str(path))
    for msg in sorted(messages, key=lambda m: m.timestamp):
        writer.on_message_received(msg)
    writer.stop()
    return path


def _msg(
    rel_s: float,
    arb_id: int,
    data: bytes,
    *,
    channel: int = 0,
    is_extended: bool = True,
    is_error: bool = False,
) -> can.Message:
    if is_error:
        return can.Message(timestamp=T0 + rel_s, is_error_frame=True, channel=channel)
    return can.Message(
        timestamp=T0 + rel_s,
        arbitration_id=arb_id,
        is_extended_id=is_extended,
        data=data,
        dlc=len(data),
        channel=channel,
    )


def _bam_messages(
    start_rel_s: float,
    sa: int,
    pgn: int,
    payload: bytes,
    *,
    channel: int = 0,
    spacing_s: float = 0.05,
    skip_seqs: set[int] | None = None,
) -> list[can.Message]:
    num_pkts = math.ceil(len(payload) / 7)
    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa, priority=7, da=0xFF)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa, priority=7, da=0xFF)
    cm_data = bytes([
        TP_CTRL_BAM,
        len(payload) & 0xFF,
        (len(payload) >> 8) & 0xFF,
        num_pkts,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    out = [_msg(start_rel_s, cm_id, cm_data, channel=channel)]
    skip = skip_seqs or set()
    for seq in range(1, num_pkts + 1):
        if seq in skip:
            continue
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        out.append(_msg(start_rel_s + seq * spacing_s, dt_id, bytes([seq]) + chunk, channel=channel))
    return out


def _rts_cts_messages(
    start_rel_s: float,
    sa: int,
    da: int,
    pgn: int,
    payload: bytes,
    *,
    channel: int = 0,
    spacing_s: float = 0.02,
) -> list[can.Message]:
    num_pkts = math.ceil(len(payload) / 7)
    rts_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa, priority=7, da=da)
    cts_id = build_j1939_id(pgn=PGN_TP_CM, sa=da, priority=7, da=sa)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa, priority=7, da=da)
    rts_data = bytes([
        TP_CTRL_RTS,
        len(payload) & 0xFF,
        (len(payload) >> 8) & 0xFF,
        num_pkts,
        num_pkts,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    cts_data = bytes([
        TP_CTRL_CTS,
        num_pkts,
        1,
        0xFF,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    out = [
        _msg(start_rel_s, rts_id, rts_data, channel=channel),
        _msg(start_rel_s + spacing_s * 0.5, cts_id, cts_data, channel=channel),
    ]
    for seq in range(1, num_pkts + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        out.append(_msg(start_rel_s + seq * spacing_s, dt_id, bytes([seq]) + chunk, channel=channel))
    eom_data = bytes([
        TP_CTRL_EOM_ACK,
        len(payload) & 0xFF,
        (len(payload) >> 8) & 0xFF,
        num_pkts,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    out.append(_msg(start_rel_s + (num_pkts + 1) * spacing_s, cts_id, eom_data, channel=channel))
    return out


# ---------------------------------------------------------------------------
# Hand-calculated byte layout unit checks
# ---------------------------------------------------------------------------


def test_hand_calculated_name_and_lamps_and_dtc_bytes() -> None:
    name = decode_j1939_name(NAME_A_BYTES)
    assert name is not None
    assert name["name_hex"] == NAME_A_HEX
    assert name["raw_hex"] == "4523A1549D3C54A6"
    assert name["identity_number"] == 0x12345
    assert name["manufacturer_code"] == 0x2A5
    assert name["ecu_instance"] == 5
    assert name["function_instance"] == 19
    assert name["function"] == 60
    assert name["reserved"] == 0
    assert name["vehicle_system"] == 42
    assert name["vehicle_system_instance"] == 6
    assert name["industry_group"] == 2
    assert name["arbitrary_address_capable"] is True

    # Lamps: byte0 = 0b11_01_00_10 = 0xD2, byte1 = 0b11_01_00_11 = 0xD3
    lamps = decode_j1939_lamps(0xD2, 0xD3)
    assert lamps == {
        "protect": "reserved",
        "amber_warning": "off",
        "red_stop": "on",
        "malfunction_indicator": "not_available",
        "protect_flash": "not_available",
        "amber_warning_flash": "slow",
        "red_stop_flash": "fast",
        "malfunction_indicator_flash": "not_available",
    }

    # SPN 520192 (0x7F000), FMI 3, OC 5, CM 0 -> 00 F0 E3 05, trailing FF FF
    lamps_out, dtcs, err = decode_dm_payload(bytes.fromhex("D2 D3 00 F0 E3 05 FF FF"))
    assert err is None and lamps_out == lamps and len(dtcs) == 1
    assert dtcs[0].spn == 520192
    assert dtcs[0].fmi == 3
    assert dtcs[0].occurrence_count == 5
    assert dtcs[0].conversion_method == 0
    assert dtcs[0].spn_ambiguous is False
    assert dtcs[0].raw_dtc_hex == "00F0E305"

    # SPN 110 (0x6E), FMI 16 (0x10), OC 127 -> None (not available), CM 0 -> 6E 00 10 7F
    _, dtcs2, err2 = decode_dm_payload(bytes.fromhex("04 FF 6E 00 10 7F FF FF"))
    assert err2 is None and len(dtcs2) == 1
    assert dtcs2[0].spn == 110
    assert dtcs2[0].fmi == 16
    assert dtcs2[0].occurrence_count is None

    # Conversion method 1 -> ambiguous SPN, raw bytes preserved
    _, dtcs3, err3 = decode_dm_payload(bytes.fromhex("04 FF 12 34 24 82 FF FF"))
    assert err3 is None and len(dtcs3) == 1
    assert dtcs3[0].spn is None
    assert dtcs3[0].spn_ambiguous is True
    assert dtcs3[0].conversion_method == 1
    assert dtcs3[0].fmi == 4
    assert dtcs3[0].occurrence_count == 2
    assert dtcs3[0].raw_dtc_hex == "12342482"


# ---------------------------------------------------------------------------
# End-to-end ASC & BLF scenarios
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_single_frame_dm1_and_no_fault_and_11bit_ignored(tmp_path: Path, fmt: str) -> None:
    """Single-frame DM1 fault, no-fault DM1 on another ECU, and ignored 11-bit frames."""
    acl_sa00 = build_j1939_id(pgn=PGN_ACL, sa=0x00, priority=6, da=0xFF)
    dm1_sa00 = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    dm1_sa03 = build_j1939_id(pgn=PGN_DM1, sa=0x03, priority=6)

    msgs = [
        # 11-bit standard frame must be ignored
        _msg(0.0, 0x123, bytes.fromhex("04 FF 00 F0 E3 05 FF FF"), is_extended=False),
        # SA 0x00 claims NAME_A then reports single-frame DM1 (SPN 520192, FMI 3, OC 5)
        _msg(0.1, acl_sa00, NAME_A_BYTES),
        _msg(0.2, dm1_sa00, bytes.fromhex("D2 D3 00 F0 E3 05 FF FF")),
        # SA 0x03 sends no-fault DM1 (all-zero DTC + 0xFF padding), no ACL -> identity unknown
        _msg(0.3, dm1_sa03, bytes.fromhex("00 FF 00 00 00 00 FF FF")),
    ]
    path = _write_can_log(tmp_path / f"single.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert res["summary"]["ignored_standard_frames"] == 1
    assert res["summary"]["j1939_frames"] == 3
    assert res["summary"]["control_unit_count"] == 2
    assert res["summary"]["fault_count"] == 1
    assert res["summary"]["truncated"] is False

    units = {u["source_address"]: u for u in res["control_units"]}
    assert units[0x00]["identity_known"] is True
    assert units[0x00]["current_name"]["name_hex"] == NAME_A_HEX
    assert units[0x00]["dm1_seen"] is True
    assert units[0x00]["active_fault_count"] == 1

    # SA 0x03: DM1 seen, 0 faults, identity unknown
    assert units[0x03]["identity_known"] is False
    assert units[0x03]["current_name"] is None
    assert units[0x03]["dm1_seen"] is True
    assert units[0x03]["dm1_count"] == 1
    assert units[0x03]["active_fault_count"] == 0

    fault = res["faults"][0]
    assert fault["channel"] == "CAN1"
    assert fault["source_address"] == 0x00
    assert fault["dm_type"] == "DM1"
    assert fault["spn"] == 520192
    assert fault["fmi"] == 3
    assert fault["occurrence_count"] == 5
    assert fault["state"] == "last_seen"
    assert fault["cleared_at"] is None
    assert fault["first_seen_name"]["name_hex"] == NAME_A_HEX
    assert fault["lamps"]["red_stop"] == "on"


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_bam_rts_cts_interleaved_units_and_error_frames_between_packets(
    tmp_path: Path, fmt: str
) -> None:
    """Two faults by BAM, DM2 by RTS/CTS, two units interleaved, error frames between packets."""
    # SA 0x00 BAM DM1 with 2 faults: (SPN 520192, FMI 3, OC 5) and (SPN 110, FMI 16, OC 127->None)
    bam_payload = bytes.fromhex("04 FF 00 F0 E3 05 6E 00 10 7F")
    bam_msgs = _bam_messages(1.0, sa=0x00, pgn=PGN_DM1, payload=bam_payload, spacing_s=0.1)

    # SA 0x17 RTS/CTS DM2 to DA 0xF9 with 2 faults: (SPN 190, FMI 0, OC 1) and CM=1 (12 34 24 82)
    rts_payload = bytes.fromhex("00 FF BE 00 00 01 12 34 24 82")
    rts_msgs = _rts_cts_messages(1.03, sa=0x17, da=0xF9, pgn=PGN_DM2, payload=rts_payload, spacing_s=0.05)

    # Error frames inserted right between TP.DT packets must be counted and never disrupt reassembly
    err_msgs = [_msg(1.07, 0, b"", is_error=True), _msg(1.15, 0, b"", is_error=True)]

    path = _write_can_log(tmp_path / f"multi.{fmt}", bam_msgs + rts_msgs + err_msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert res["summary"]["error_frames"] == 2
    assert res["summary"]["incomplete_transfer_count"] == 0
    assert res["summary"]["dm1_message_count"] == 1
    assert res["summary"]["dm2_message_count"] == 1
    assert res["summary"]["fault_count"] == 4

    dm1_faults = [f for f in res["faults"] if f["dm_type"] == "DM1"]
    assert {(f["spn"], f["fmi"], f["occurrence_count"]) for f in dm1_faults} == {
        (520192, 3, 5),
        (110, 16, None),
    }

    dm2_faults = [f for f in res["faults"] if f["dm_type"] == "DM2"]
    assert len(dm2_faults) == 2
    by_cm = {f["conversion_method"]: f for f in dm2_faults}
    assert by_cm[0]["spn"] == 190 and by_cm[0]["fmi"] == 0 and by_cm[0]["state"] == "snapshot"
    assert by_cm[1]["spn"] is None
    assert by_cm[1]["spn_ambiguous"] is True
    assert by_cm[1]["raw_dtc_hex"] == "12342482"
    assert by_cm[1]["fmi"] == 4
    assert by_cm[1]["occurrence_count"] == 2
    assert by_cm[1]["state"] == "snapshot"

    # DM2 appears as snapshot events, not intervals
    dm2_tl = [ev for ev in res["timeline"] if ev["kind"] == "dm2_snapshot"]
    assert len(dm2_tl) == 2
    assert all(ev["end_time"] is None and ev["state"] == "snapshot" for ev in dm2_tl)


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_same_address_on_two_channels_isolated(tmp_path: Path, fmt: str) -> None:
    """Same SA 0x00 on CAN1 and CAN2 must remain completely separate."""
    acl_id = build_j1939_id(pgn=PGN_ACL, sa=0x00, priority=6, da=0xFF)
    dm1_id = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    msgs = [
        _msg(0.1, acl_id, NAME_A_BYTES, channel=0),
        _msg(0.2, dm1_id, bytes.fromhex("04 FF 6E 00 10 01 FF FF"), channel=0),
        _msg(0.15, acl_id, NAME_B_BYTES, channel=1),
        _msg(0.25, dm1_id, bytes.fromhex("10 FF BE 00 00 02 FF FF"), channel=1),
    ]
    path = _write_can_log(tmp_path / f"two_channels.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert res["summary"]["channels_seen"] == ["CAN1", "CAN2"]
    assert len(res["control_units"]) == 2
    units_by_ch = {u["channel"]: u for u in res["control_units"]}
    assert units_by_ch["CAN1"]["current_name"]["name_hex"] == NAME_A_HEX
    assert units_by_ch["CAN2"]["current_name"]["name_hex"] == NAME_B_HEX
    assert units_by_ch["CAN1"]["has_address_conflict"] is False
    assert units_by_ch["CAN2"]["has_address_conflict"] is False

    faults_by_ch = {f["channel"]: f for f in res["faults"]}
    assert faults_by_ch["CAN1"]["spn"] == 110
    assert faults_by_ch["CAN1"]["first_seen_name"]["name_hex"] == NAME_A_HEX
    assert faults_by_ch["CAN2"]["spn"] == 190
    assert faults_by_ch["CAN2"]["first_seen_name"]["name_hex"] == NAME_B_HEX

    # Channel filter returns only CAN2
    can2_only = analyze_j1939_log(path, filename=path.name, channel="CAN2")
    assert len(can2_only["control_units"]) == 1
    assert can2_only["control_units"][0]["channel"] == "CAN2"
    assert can2_only["summary"]["channels_seen"] == ["CAN1", "CAN2"]


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_fault_appears_clears_returns_and_dm1_stops(tmp_path: Path, fmt: str) -> None:
    """Fault appears, clears on later DM1, returns with higher OC, then DM1 stops."""
    dm1_id = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    eec1_id = build_j1939_id(pgn=61444, sa=0x00, priority=3)
    msgs = [
        _msg(1.0, dm1_id, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),  # appears OC=1
        _msg(2.0, dm1_id, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),  # still active
        _msg(3.0, dm1_id, bytes.fromhex("00 FF 00 00 00 00 FF FF")),  # cleared!
        _msg(5.0, dm1_id, bytes.fromhex("04 FF 6E 00 10 02 FF FF")),  # returns OC=2
        _msg(10.0, eec1_id, bytes(8)),  # DM1 stopped; other traffic continues
    ]
    path = _write_can_log(tmp_path / f"lifecycle.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert len(res["faults"]) == 1
    f = res["faults"][0]
    assert f["message_count"] == 3
    assert f["occurrence_count"] == 2
    assert [c["occurrence_count"] for c in f["occurrence_changes"]] == [1, 2]
    assert f["state"] == "last_seen"
    assert f["cleared_at"] is None

    intervals = [ev for ev in res["timeline"] if ev["kind"] == "fault_interval"]
    assert len(intervals) == 2
    assert intervals[0]["state"] == "cleared"
    assert intervals[0]["start_rel_s"] == pytest.approx(0.0, abs=1e-3)
    assert intervals[0]["last_seen_rel_s"] == pytest.approx(1.0, abs=1e-3)
    assert intervals[0]["end_rel_s"] == pytest.approx(2.0, abs=1e-3)

    assert intervals[1]["state"] == "last_seen"
    assert intervals[1]["start_rel_s"] == pytest.approx(4.0, abs=1e-3)
    assert intervals[1]["last_seen_rel_s"] == pytest.approx(4.0, abs=1e-3)
    assert intervals[1]["end_time"] is None


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_address_change_conflict_and_cannot_claim(tmp_path: Path, fmt: str) -> None:
    """Address change (same NAME moves SA), address conflict (two NAMEs on one SA), cannot-claim (SA 254)."""
    acl_sa10 = build_j1939_id(pgn=PGN_ACL, sa=0x10, priority=6, da=0xFF)
    acl_sa11 = build_j1939_id(pgn=PGN_ACL, sa=0x11, priority=6, da=0xFF)
    acl_sa254 = build_j1939_id(pgn=PGN_ACL, sa=254, priority=6, da=0xFF)
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)

    msgs = [
        _msg(1.0, acl_sa10, NAME_A_BYTES),  # NAME_A claims 0x10
        _msg(1.5, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),  # fault while NAME_A holds 0x10
        _msg(2.0, acl_sa10, NAME_B_BYTES),  # NAME_B claims 0x10 -> address conflict!
        _msg(2.5, dm1_sa10, bytes.fromhex("10 FF BE 00 00 01 FF FF")),  # fault while NAME_B holds 0x10
        _msg(3.0, acl_sa11, NAME_A_BYTES),  # NAME_A moves to 0x11 -> address change!
        _msg(4.0, acl_sa254, NAME_B_BYTES),  # SA 254 -> cannot claim!
    ]
    path = _write_can_log(tmp_path / f"acl.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    units = {u["source_address"]: u for u in res["control_units"]}
    assert units[0x10]["has_address_conflict"] is True
    assert [h["name_hex"] for h in units[0x10]["name_history"]] == [NAME_A_HEX, NAME_B_HEX]
    assert units[0x11]["current_name"]["name_hex"] == NAME_A_HEX
    assert units[254]["cannot_claim"] is True
    assert units[254]["name_history"][0]["cannot_claim"] is True

    # Each fault links to the NAME valid at first sight
    faults_by_spn = {f["spn"]: f for f in res["faults"]}
    assert faults_by_spn[110]["first_seen_name"]["name_hex"] == NAME_A_HEX
    assert faults_by_spn[190]["first_seen_name"]["name_hex"] == NAME_B_HEX

    tl_kinds = [ev["kind"] for ev in res["timeline"]]
    assert "address_claimed" in tl_kinds
    assert "address_conflict" in tl_kinds
    assert "address_changed" in tl_kinds
    assert "cannot_claim" in tl_kinds
    changed_ev = next(ev for ev in res["timeline"] if ev["kind"] == "address_changed")
    assert changed_ev["previous_source_address"] == 0x10
    assert changed_ev["source_address"] == 0x11


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_malformed_length_and_missing_packet_incomplete_transfer(tmp_path: Path, fmt: str) -> None:
    """Malformed DM1 length is reported without guessing; missing TP packet counts as incomplete."""
    dm1_sa00 = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    # 5-byte DM1 (lamps + 3 incomplete bytes) must be reported malformed and not clear active fault
    valid_dm1 = _msg(1.0, dm1_sa00, bytes.fromhex("04 FF 6E 00 10 01 FF FF"))
    malformed_dm1 = _msg(2.0, dm1_sa00, bytes.fromhex("04 FF 6E 00 10"))

    # Missing packet 2 of 2 in a BAM DM1 from SA 0x0B -> incomplete transfer
    incomplete_bam = _bam_messages(
        3.0,
        sa=0x0B,
        pgn=PGN_DM1,
        payload=bytes.fromhex("04 FF 00 F0 E3 05 6E 00 10 01"),
        skip_seqs={2},
    )

    path = _write_can_log(tmp_path / f"bad.{fmt}", [valid_dm1, malformed_dm1, *incomplete_bam])
    res = analyze_j1939_log(path, filename=path.name)

    assert res["summary"]["malformed_message_count"] == 1
    assert len(res["malformed_messages"]) == 1
    assert res["malformed_messages"][0]["source_address"] == 0x00
    assert res["malformed_messages"][0]["length"] == 5

    # Active fault on SA 0x00 was NOT falsely cleared by the malformed DM1
    assert len(res["faults"]) == 1
    assert res["faults"][0]["state"] == "last_seen"

    units = {u["source_address"]: u for u in res["control_units"]}
    assert units[0x00]["malformed_messages"] == 1
    assert units[0x0B]["incomplete_transfers"] == 1
    assert res["summary"]["incomplete_transfer_count"] == 1


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_limits_truncation_and_optional_dbc_spn_name(tmp_path: Path, fmt: str) -> None:
    """Frame limit and timeline limit set truncated=True; DBC SPN name used only when loaded."""
    dm1_id = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    msgs = [
        _msg(float(i), dm1_id, bytes.fromhex("04 FF 6E 00 10 01 FF FF"))
        for i in range(10)
    ]
    path = _write_can_log(tmp_path / f"limits.{fmt}", msgs)

    # Frame cap
    trunc_frames = analyze_j1939_log(path, filename=path.name, max_frames=4)
    assert trunc_frames["summary"]["truncated"] is True
    assert trunc_frames["summary"]["frame_limit_reached"] is True
    exact = analyze_j1939_log(path, filename=path.name, max_frames=10)
    assert exact["summary"]["frame_limit_reached"] is False
    assert trunc_frames["summary"]["total_frames"] == 4
    assert "4 CAN frames" in (trunc_frames["summary"]["truncation_reason"] or "")

    # Timeline cap (using distinct DM2 snapshots)
    dm2_id = build_j1939_id(pgn=PGN_DM2, sa=0x00, priority=6)
    dm2_msgs = [
        _msg(float(i), dm2_id, bytes.fromhex("00 FF 6E 00 10 01 FF FF"))
        for i in range(6)
    ]
    dm2_path = _write_can_log(tmp_path / f"tl_cap.{fmt}", dm2_msgs)
    trunc_tl = analyze_j1939_log(dm2_path, filename=dm2_path.name, max_timeline_events=3)
    assert trunc_tl["summary"]["truncated"] is True
    assert trunc_tl["summary"]["frame_limit_reached"] is False
    assert len(trunc_tl["timeline"]) == 3
    assert "Timeline limited to 3" in (trunc_tl["summary"]["truncation_reason"] or "")

    # Optional DBC SPN name lookup (no SAE tables bundled)
    dbc_text = """VERSION ""
NS_ :
\tBA_DEF_
\tBA_
\tBA_DEF_DEF_
BS_:
BU_: ECU
BO_ 2566844926 ET1: 8 ECU
 SG_ EngineCoolantTemp : 0|8@1+ (1,-40) [-40|210] "C" ECU
BA_DEF_ SG_ "SPN" INT 0 524287;
BA_DEF_DEF_ "SPN" 0;
BA_ "SPN" SG_ 2566844926 EngineCoolantTemp 110;
"""
    engine = DbcEngine()
    dbc_id = engine.load_dbc_string(dbc_text, "spn110.dbc", dbc_id="spn110").dbc_id
    with_dbc = analyze_j1939_log(
        path,
        filename=path.name,
        channel_dbc_ids={"CAN1": [dbc_id]},
        dbc_engine=engine,
    )
    assert with_dbc["faults"][0]["spn"] == 110
    assert with_dbc["faults"][0]["spn_name"] == "EngineCoolantTemp"

    without_dbc = analyze_j1939_log(path, filename=path.name)
    assert without_dbc["faults"][0]["spn"] == 110
    assert without_dbc["faults"][0]["spn_name"] is None


def test_j1939_analyze_api_endpoint_and_validation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """POST /api/logging/j1939/analyze validates filename, size, and returns diagnostics."""
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    dm1_id = build_j1939_id(pgn=PGN_DM1, sa=0x00, priority=6)
    _write_can_log(
        tmp_path / "api_j1939.asc",
        [_msg(0.1, dm1_id, bytes.fromhex("04 FF 00 F0 E3 05 FF FF"))],
    )

    with TestClient(app) as client:
        resp = client.post("/api/logging/j1939/analyze", json={"filename": "api_j1939.asc"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["summary"]["filename"] == "api_j1939.asc"
        assert body["summary"]["fault_count"] == 1
        assert body["faults"][0]["spn"] == 520192
        assert body["faults"][0]["fmi"] == 3

        # Missing file -> 404
        missing = client.post("/api/logging/j1939/analyze", json={"filename": "does_not_exist.asc"})
        assert missing.status_code == 404

        # Path traversal -> 400
        traversal = client.post("/api/logging/j1939/analyze", json={"filename": "../secret.asc"})
        assert traversal.status_code == 400

        # Exceeds 512 MiB limit -> 400
        monkeypatch.setattr(
            "macvector.logging_io.j1939_diagnostics.MAX_J1939_LOG_FILE_BYTES", 10
        )
        too_big = client.post("/api/logging/j1939/analyze", json={"filename": "api_j1939.asc"})
        assert too_big.status_code == 400
        assert "512 MiB" in too_big.json()["detail"]


# ---------------------------------------------------------------------------
# Review 1 regression tests (items 1-7; each fails on a72b2a7)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_1_cleared_fault_not_counted_as_active(tmp_path: Path, fmt: str) -> None:
    """Item 1: F then N -> fault is cleared, active_fault_count=0, cleared_fault_count=1."""
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    msgs = [
        _msg(1.0, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),  # F (SPN 110 / FMI 16)
        _msg(2.0, dm1_sa10, bytes.fromhex("00 FF 00 00 00 00 FF FF")),  # N (no-fault DM1)
    ]
    path = _write_can_log(tmp_path / f"r1.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert len(res["faults"]) == 1
    assert res["faults"][0]["state"] == "cleared"
    unit = res["control_units"][0]
    assert unit["active_fault_count"] == 0
    assert unit["cleared_fault_count"] == 1
    assert unit["valid_dm1_count"] == 2


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_2_faults_separated_by_device_on_sa_handoff(tmp_path: Path, fmt: str) -> None:
    """Item 2: A claims 0x10, F, B claims 0x10, F -> two separate faults, one per device."""
    acl_sa10 = build_j1939_id(pgn=PGN_ACL, sa=0x10, priority=6, da=0xFF)
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    msgs = [
        _msg(1.0, acl_sa10, NAME_A_BYTES),
        _msg(1.5, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),
        _msg(2.0, acl_sa10, NAME_B_BYTES),
        _msg(2.5, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),
    ]
    path = _write_can_log(tmp_path / f"r2.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert len(res["faults"]) == 2
    by_name = {f["first_seen_name"]["name_hex"]: f for f in res["faults"]}
    assert set(by_name.keys()) == {NAME_A_HEX, NAME_B_HEX}
    assert by_name[NAME_A_HEX]["message_count"] == 1
    assert by_name[NAME_B_HEX]["message_count"] == 1
    assert by_name[NAME_A_HEX]["state"] == "last_seen"
    assert by_name[NAME_B_HEX]["state"] == "last_seen"


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_3_other_device_cannot_clear_fault_and_unknown_first_claim_rebinds(
    tmp_path: Path, fmt: str
) -> None:
    """Item 3: B's no-fault DM1 cannot clear A's fault; pre-claim unknown fault rebinds to first claim."""
    acl_sa10 = build_j1939_id(pgn=PGN_ACL, sa=0x10, priority=6, da=0xFF)
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    acl_sa20 = build_j1939_id(pgn=PGN_ACL, sa=0x20, priority=6, da=0xFF)
    dm1_sa20 = build_j1939_id(pgn=PGN_DM1, sa=0x20, priority=6)
    msgs = [
        # SA 0x10: A claims, F, B claims, N -> A's fault stays last_seen (not cleared)
        _msg(1.0, acl_sa10, NAME_A_BYTES),
        _msg(1.5, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),
        _msg(2.0, acl_sa10, NAME_B_BYTES),
        _msg(2.5, dm1_sa10, bytes.fromhex("00 FF 00 00 00 00 FF FF")),
        # SA 0x20: unknown sends F, then NAME_B claims (first claim), then F again, then N
        _msg(3.0, dm1_sa20, bytes.fromhex("04 FF 6E 00 10 01 FF FF")),
        _msg(3.5, acl_sa20, NAME_B_BYTES),
        _msg(4.0, dm1_sa20, bytes.fromhex("04 FF 6E 00 10 02 FF FF")),
        _msg(4.5, dm1_sa20, bytes.fromhex("00 FF 00 00 00 00 FF FF")),
    ]
    path = _write_can_log(tmp_path / f"r3.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    sa10_faults = [f for f in res["faults"] if f["source_address"] == 0x10]
    assert len(sa10_faults) == 1
    assert sa10_faults[0]["first_seen_name"]["name_hex"] == NAME_A_HEX
    assert sa10_faults[0]["state"] == "last_seen"
    assert sa10_faults[0]["cleared_at"] is None

    sa10_intervals = [
        ev for ev in res["timeline"]
        if ev["kind"] == "fault_interval" and ev["source_address"] == 0x10
    ]
    assert len(sa10_intervals) == 1
    assert sa10_intervals[0]["state"] == "last_seen"
    assert sa10_intervals[0]["end_time"] is None

    sa20_faults = [f for f in res["faults"] if f["source_address"] == 0x20]
    assert len(sa20_faults) == 1
    assert sa20_faults[0]["first_seen_name"] is None  # first seen before claim
    assert sa20_faults[0]["message_count"] == 2
    assert sa20_faults[0]["state"] == "cleared"
    assert sa20_faults[0]["cleared_at"] is not None


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_4_address_release_no_false_conflict_and_aba_conflict(
    tmp_path: Path, fmt: str
) -> None:
    """Item 4: Moving or cannot-claim releases SA (no conflict); A-B-A on one SA conflicts twice."""
    acl_10 = build_j1939_id(pgn=PGN_ACL, sa=0x10, priority=6, da=0xFF)
    acl_11 = build_j1939_id(pgn=PGN_ACL, sa=0x11, priority=6, da=0xFF)
    acl_20 = build_j1939_id(pgn=PGN_ACL, sa=0x20, priority=6, da=0xFF)
    acl_30 = build_j1939_id(pgn=PGN_ACL, sa=0x30, priority=6, da=0xFF)
    acl_254 = build_j1939_id(pgn=PGN_ACL, sa=254, priority=6, da=0xFF)

    msgs = [
        # Case A: A claims 0x10, moves to 0x11, B claims 0x10 -> normal claim, no conflict
        _msg(1.0, acl_10, NAME_A_BYTES),
        _msg(2.0, acl_11, NAME_A_BYTES),
        _msg(3.0, acl_10, NAME_B_BYTES),
        # Case B: A claims 0x20, sends cannot-claim (254), B moves 0x10 -> 0x20, no conflict
        _msg(4.0, acl_20, NAME_A_BYTES),
        _msg(5.0, acl_254, NAME_A_BYTES),
        _msg(6.0, acl_20, NAME_B_BYTES),
        # Case C: A, B, A on 0x30 -> conflict each time holder changes (2 conflict events)
        _msg(7.0, acl_30, NAME_A_BYTES),
        _msg(8.0, acl_30, NAME_B_BYTES),
        _msg(9.0, acl_30, NAME_A_BYTES),
    ]
    path = _write_can_log(tmp_path / f"r4.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    units = {u["source_address"]: u for u in res["control_units"]}
    assert units[0x10]["has_address_conflict"] is False
    assert units[0x20]["has_address_conflict"] is False
    assert units[0x30]["has_address_conflict"] is True

    sa10_events = [ev["kind"] for ev in res["timeline"] if ev["source_address"] == 0x10]
    assert sa10_events == ["address_claimed", "address_claimed"]
    sa20_events = [ev["kind"] for ev in res["timeline"] if ev["source_address"] == 0x20]
    assert sa20_events == ["address_changed", "address_changed"]
    sa30_events = [ev["kind"] for ev in res["timeline"] if ev["source_address"] == 0x30]
    assert sa30_events == ["address_claimed", "address_conflict", "address_conflict"]


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_5_malformed_tail_preserves_valid_fault_and_does_not_clear(
    tmp_path: Path, fmt: str
) -> None:
    """Item 5: 04 FF 6E 00 10 01 00 00 reports malformed, keeps SPN 110/FMI 16, and clears nothing."""
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    msgs = [
        _msg(1.0, dm1_sa10, bytes.fromhex("04 FF BE 00 00 01 FF FF")),  # SPN 190 / FMI 0
        _msg(2.0, dm1_sa10, bytes.fromhex("04 FF 6E 00 10 01 00 00")),  # SPN 110 / FMI 16 + bad 00 00 tail
    ]
    path = _write_can_log(tmp_path / f"r5.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    assert res["summary"]["malformed_message_count"] == 1
    assert len(res["malformed_messages"]) == 1
    faults_by_spn = {f["spn"]: f for f in res["faults"]}
    assert 110 in faults_by_spn
    assert faults_by_spn[110]["fmi"] == 16
    assert faults_by_spn[110]["occurrence_count"] == 1
    # Earlier fault SPN 190 was NOT cleared by the malformed DM1
    assert faults_by_spn[190]["state"] == "last_seen"
    assert faults_by_spn[190]["cleared_at"] is None


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_review_6_cannot_claim_only_after_acl_and_valid_dm1_count(
    tmp_path: Path, fmt: str
) -> None:
    """Item 6: SA 254 sending only PGN Request has cannot_claim=False; malformed-only DM1 has valid_dm1_count=0."""
    rqst_sa254 = build_j1939_id(pgn=59904, sa=254, priority=6, da=0xFF)
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    msgs = [
        _msg(1.0, rqst_sa254, bytes.fromhex("00 EE 00")),  # Request for ACL from SA 254
        _msg(1.5, build_j1939_id(pgn=PGN_ACL, sa=254, priority=6, da=0xFF), b"\x01"),  # no NAME
        _msg(2.0, dm1_sa10, bytes.fromhex("04")),  # 1-byte malformed DM1 only
    ]
    path = _write_can_log(tmp_path / f"r6.{fmt}", msgs)
    res = analyze_j1939_log(path, filename=path.name)

    units = {u["source_address"]: u for u in res["control_units"]}
    assert units[254]["cannot_claim"] is False
    assert units[0x10]["dm1_count"] == 1
    assert units[0x10]["valid_dm1_count"] == 0
    assert res["summary"]["dm1_message_count"] == 1
    assert res["summary"]["valid_dm1_message_count"] == 0


def test_review_7_fault_cap_sets_truncated(tmp_path: Path) -> None:
    """Item 7: the fault list is capped and says so."""
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    fault_msgs = [
        _msg(float(i), dm1_sa10, bytes([0x04, 0xFF, i & 0xFF, 0x00, 0x01, 0x01, 0xFF, 0xFF]))
        for i in range(1, 8)
    ]
    p_faults = _write_can_log(tmp_path / "cap_faults.asc", fault_msgs)
    r_faults = analyze_j1939_log(p_faults, filename=p_faults.name, max_faults=3)
    assert r_faults["summary"]["truncated"] is True
    assert r_faults["summary"]["frame_limit_reached"] is False
    assert len(r_faults["faults"]) == 3
    assert "Fault list limited to 3" in (r_faults["summary"]["truncation_reason"] or "")


def test_review_7_name_history_cap_sets_truncated(tmp_path: Path) -> None:
    """Item 7: more than 64 different NAMEs on one SA set truncated."""
    acl_sa10 = build_j1939_id(pgn=PGN_ACL, sa=0x10, priority=6, da=0xFF)
    acl_msgs = [
        _msg(i * 0.01, acl_sa10, (i + 1).to_bytes(8, "little"))
        for i in range(66)
    ]
    p_names = _write_can_log(tmp_path / "cap_names.asc", acl_msgs)
    r_names = analyze_j1939_log(p_names, filename=p_names.name)
    assert r_names["summary"]["truncated"] is True
    assert r_names["summary"]["frame_limit_reached"] is False
    assert len(r_names["control_units"][0]["name_history"]) == 64
    assert "NAME history limited to 64" in (r_names["summary"]["truncation_reason"] or "")


def test_review_7_occurrence_change_cap_sets_truncated(tmp_path: Path) -> None:
    """Item 7: more than 128 occurrence count changes of one fault set truncated."""
    dm1_sa10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    occ_msgs = [
        _msg(
            i * 0.01,
            dm1_sa10,
            bytes([0x04, 0xFF, 0x6E, 0x00, 0x10, (i % 120) + 1, 0xFF, 0xFF]),
        )
        for i in range(132)
    ]
    p_occ = _write_can_log(tmp_path / "cap_occ.asc", occ_msgs)
    r_occ = analyze_j1939_log(p_occ, filename=p_occ.name)
    assert r_occ["summary"]["truncated"] is True
    assert r_occ["summary"]["frame_limit_reached"] is False
    assert len(r_occ["faults"][0]["occurrence_changes"]) == 128
    assert "Occurrence count history limited to 128" in (
        r_occ["summary"]["truncation_reason"] or ""
    )


_F = bytes.fromhex("04 FF 6E 00 10 01 FF FF")
_N = bytes.fromhex("00 FF 00 00 00 00 FF FF")


def _analyze_sa10(tmp_path: Path, steps: list[tuple[int, int, bytes]]) -> dict:
    """Write one frame per second from (pgn, sa, payload) steps and analyze the log."""
    msgs = [
        _msg(
            float(i),
            build_j1939_id(pgn=pgn, sa=sa, priority=6, da=0xFF),
            payload,
        )
        for i, (pgn, sa, payload) in enumerate(steps, start=1)
    ]
    path = _write_can_log(tmp_path / "steps.asc", msgs)
    return analyze_j1939_log(path, filename=path.name)


def test_review_3_same_device_clears_its_fault_after_regaining_the_address(tmp_path: Path) -> None:
    """A: F, B takes the SA, A takes it back and sends N: only A's own N clears the fault."""
    res = _analyze_sa10(tmp_path, [
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_DM1, 0x10, _F),
        (PGN_ACL, 0x10, NAME_B_BYTES),
        (PGN_DM1, 0x10, _N),
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_DM1, 0x10, _N),
    ])
    (fault,) = res["faults"]
    assert fault["device_name_hex"] == NAME_A_HEX
    assert fault["state"] == "cleared"
    assert fault["cleared_rel_s"] == pytest.approx(5.0)  # A's N at t=6, not B's at t=4
    (interval,) = [ev for ev in res["timeline"] if ev["kind"] == "fault_interval"]
    assert interval["state"] == "last_seen"
    assert interval["end_time"] is None


def test_review_3_unknown_senders_from_different_periods_are_not_mixed(tmp_path: Path) -> None:
    """Faults sent while nobody holds the SA belong to the next claimant, not a later unknown."""
    res = _analyze_sa10(tmp_path, [
        (PGN_DM1, 0x10, _F),  # unknown, then bound to A
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_ACL, 0x11, NAME_A_BYTES),  # A leaves 0x10
        (PGN_DM1, 0x10, _F),  # unknown, then bound to B
        (PGN_ACL, 0x10, NAME_B_BYTES),
        (PGN_ACL, 0x12, NAME_B_BYTES),  # B leaves 0x10
        (PGN_DM1, 0x10, _N),  # a third, unknown sender clears nothing
    ])
    assert [(f["device_name_hex"], f["message_count"], f["state"]) for f in res["faults"]] == [
        (NAME_A_HEX, 1, "last_seen"),
        (NAME_B_HEX, 1, "last_seen"),
    ]
    assert all(f["first_seen_name"] is None for f in res["faults"])


def test_review_3_returning_device_continues_its_fault_record(tmp_path: Path) -> None:
    """A leaves, F is sent before A re-claims: both DM1s join one record that A then clears."""
    res = _analyze_sa10(tmp_path, [
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_DM1, 0x10, _F),
        (PGN_ACL, 0x11, NAME_A_BYTES),
        (PGN_DM1, 0x10, _F),
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_DM1, 0x10, _N),
    ])
    (fault,) = res["faults"]
    assert fault["message_count"] == 2
    assert fault["first_seen_name"]["name_hex"] == NAME_A_HEX
    assert len(fault["occurrence_changes"]) == 1
    assert fault["state"] == "cleared"


def test_review_4_remaining_claimant_holds_address_after_conflict(tmp_path: Path) -> None:
    """A and B conflict on 0x10, B moves away: later faults on 0x10 belong to A."""
    res = _analyze_sa10(tmp_path, [
        (PGN_ACL, 0x10, NAME_A_BYTES),
        (PGN_ACL, 0x10, NAME_B_BYTES),
        (PGN_ACL, 0x11, NAME_B_BYTES),
        (PGN_DM1, 0x10, _F),
    ])
    (fault,) = res["faults"]
    assert fault["device_name_hex"] == NAME_A_HEX
    assert res["control_units"][0]["current_name"]["name_hex"] == NAME_A_HEX


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_j1939_analysis_closes_the_recording(tmp_path: Path, fmt: str) -> None:
    """The file can be removed after an early stop (Windows refuses if it is open)."""
    dm1_id = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    path = _write_can_log(tmp_path / f"close.{fmt}", [_msg(float(i), dm1_id, _F) for i in range(20)])
    assert analyze_j1939_log(path, filename=path.name, max_frames=1)["summary"]["truncated"] is True
    path.unlink()


def test_j1939_analysis_closes_an_unreadable_recording(tmp_path: Path) -> None:
    path = tmp_path / "broken.blf"
    path.write_bytes(b"not a CAN log")
    failed = False
    try:
        analyze_j1939_log(path, filename=path.name)
    except Exception:  # noqa: BLE001 - only the file handle matters here
        failed = True
    assert failed
    path.unlink()


# ---------------------------------------------------------------------------
# Incomplete DM1/DM2 payloads and damaged transfers (ASC and BLF)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("payload", ["00 FF", "00 FF FF", "00 FF FF FF FF", "00 FF 00 00 00"])
def test_dm_payload_without_a_complete_fault_field_is_malformed(payload: str) -> None:
    lamps, dtcs, reason = decode_dm_payload(bytes.fromhex(payload))
    assert lamps is None and dtcs == []
    assert reason is not None and "expected at least 6" in reason


@pytest.mark.parametrize("payload", ["00 FF 00 00 00 00", "00 FF FF FF FF FF FF FF"])
def test_dm_payload_with_an_empty_fault_field_stays_valid(payload: str) -> None:
    lamps, dtcs, reason = decode_dm_payload(bytes.fromhex(payload))
    assert lamps is not None and dtcs == [] and reason is None


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_short_dm1_and_dm2_do_not_clear_faults(tmp_path: Path, fmt: str) -> None:
    dm1, dm2 = (build_j1939_id(pgn=pgn, sa=0x10, priority=6) for pgn in (PGN_DM1, PGN_DM2))
    path = _write_can_log(tmp_path / f"short.{fmt}", [
        _msg(0.0, dm1, _F),
        _msg(1.0, dm1, bytes.fromhex("00 FF")),
        _msg(2.0, dm1, bytes.fromhex("00 FF FF FF FF")),
        _msg(3.0, dm2, bytes.fromhex("00 FF")),
    ])
    res = analyze_j1939_log(path, filename=path.name)
    (fault,), (unit,) = res["faults"], res["control_units"]
    assert fault["state"] == "last_seen" and fault["cleared_at"] is None
    assert (unit["dm1_count"], unit["valid_dm1_count"]) == (3, 1)
    assert (unit["dm2_count"], unit["valid_dm2_count"]) == (1, 0)
    assert unit["malformed_messages"] == 3


_TP_SA = 0x21


def _analyze_tp(
    tmp_path: Path, fmt: str, da: int, steps: list[tuple[float, int, str]]
) -> dict:
    """Analyze an open fault (SPN 110) followed by (time, TP PGN, hex payload) from one unit."""
    msgs = [_msg(0.0, build_j1939_id(pgn=PGN_DM1, sa=_TP_SA, priority=6), _F)]
    msgs += [
        _msg(t, build_j1939_id(pgn=pgn, sa=_TP_SA, priority=7, da=da), bytes.fromhex(data))
        for t, pgn, data in steps
    ]
    path = _write_can_log(tmp_path / f"tp.{fmt}", msgs)
    return analyze_j1939_log(path, filename=path.name)


_PEERS = [pytest.param("20", 0xFF, id="BAM"), pytest.param("10", 0x30, id="RTS")]


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("ctrl", "da"), _PEERS)
@pytest.mark.parametrize("after_s", [1.2, 20.0])
def test_wrong_packet_count_is_an_incomplete_transfer(
    tmp_path: Path, fmt: str, ctrl: str, da: int, after_s: float
) -> None:
    """22 bytes announced in 2 packets: nothing decoded or cleared, one incomplete transfer."""
    res = _analyze_tp(tmp_path, fmt, da, [
        (1.0, PGN_TP_CM, f"{ctrl} 16 00 02 FF CA FE 00"),
        (1.05, PGN_TP_DT, "01 04 FF 64 00 01 05 BE"),
        (1.1, PGN_TP_DT, "02 00 03 02 6E 00 00 07"),
        (after_s, 61444, "00 00 00 00 00 00 00 00"),
    ])
    assert [(f["spn"], f["state"]) for f in res["faults"]] == [(110, "last_seen")]
    assert res["control_units"][0]["incomplete_transfers"] == 1
    assert res["summary"]["incomplete_transfer_count"] == 1


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("ctrl", "da"), _PEERS)
def test_invalid_announcement_and_the_transfer_it_ends_are_both_incomplete(
    tmp_path: Path, fmt: str, ctrl: str, da: int
) -> None:
    res = _analyze_tp(tmp_path, fmt, da, [
        (1.0, PGN_TP_CM, f"{ctrl} 0A 00 02 FF CA FE 00"),
        (1.05, PGN_TP_DT, "01 04 FF 64 00 01 05 BE"),
        (1.1, PGN_TP_CM, f"{ctrl} 16 00 02 FF CA FE 00"),
        (1.15, PGN_TP_DT, "02 00 03 02 6E 00 00 07"),
    ])
    assert [(f["spn"], f["state"]) for f in res["faults"]] == [(110, "last_seen")]
    assert res["control_units"][0]["incomplete_transfers"] == 2


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("ctrl", "da"), _PEERS)
def test_short_data_packet_is_an_incomplete_transfer_unless_repeated(
    tmp_path: Path, fmt: str, ctrl: str, da: int
) -> None:
    steps = [
        (1.0, PGN_TP_CM, f"{ctrl} 0E 00 02 FF CA FE 00"),
        (1.05, PGN_TP_DT, "01 04 FF 64 00"),
        (1.1, PGN_TP_DT, "02 00 03 02 6E 00 10 07"),
    ]
    res = _analyze_tp(tmp_path, fmt, da, steps)
    assert [(f["spn"], f["state"]) for f in res["faults"]] == [(110, "last_seen")]
    assert res["control_units"][0]["incomplete_transfers"] == 1

    res = _analyze_tp(tmp_path, fmt, da, [*steps, (1.15, PGN_TP_DT, "01 04 FF 64 00 01 05 BE")])
    assert {(f["spn"], f["fmi"], f["state"]) for f in res["faults"]} == {
        (100, 1, "last_seen"), (190, 3, "last_seen"), (110, 16, "last_seen"),
    }
    assert res["control_units"][0]["incomplete_transfers"] == 0


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_short_data_packet_does_not_extend_the_session(tmp_path: Path, fmt: str) -> None:
    """The analysis counts the transfer as lost exactly when the reassembler drops it."""
    res = _analyze_tp(tmp_path, fmt, 0xFF, [
        (1.0, PGN_TP_CM, "20 0A 00 02 FF CA FE 00"),
        (4.0, PGN_TP_DT, "01 04 FF 64"),
        (7.0, PGN_TP_DT, "01 04 FF 64 00 01 05 BE"),
        (7.1, PGN_TP_DT, "02 00 03 02 FF FF FF FF"),
    ])
    assert [(f["spn"], f["state"]) for f in res["faults"]] == [(110, "last_seen")]
    assert res["control_units"][0]["incomplete_transfers"] == 1


# ---------------------------------------------------------------------------
# What the log does not prove: stray packets, limits, retries, unreadable claims
# ---------------------------------------------------------------------------

_BAM = (0xFF, PGN_TP_CM, "20 0A 00 02 FF CA FE 00")
_RTS = (0x30, PGN_TP_CM, "10 0A 00 02 FF CA FE 00")
_P1 = "01 04 FF 64 00 01 05 BE"  # with _P2: SPN 100 FMI 1 and SPN 190 FMI 3
_P2 = "02 00 03 02 FF FF FF FF"
_SPN_100 = "04 FF 64 00 01 05 FF FF"
_EMPTY = "00 FF 00 00 00 00 FF FF"
_BOTH = [(100, 1, "last_seen"), (190, 3, "last_seen")]


def _analyze_steps(
    tmp_path: Path, fmt: str, steps: list[tuple[float, int, int, str]], **limits: int
) -> dict:
    """Analyze (time, DA, PGN, hex payload) frames of unit 0x21. 11-bit frames use PGN 0."""
    msgs = [
        _msg(t, 0x123, bytes.fromhex(data), is_extended=False) if pgn == 0
        else _msg(
            t, build_j1939_id(pgn=pgn, sa=_TP_SA, priority=7, da=da), bytes.fromhex(data)
        )
        for t, da, pgn, data in steps
    ]
    path = _write_can_log(tmp_path / f"steps.{fmt}", msgs)
    return analyze_j1939_log(path, filename=path.name, **limits)


def _fault_states(res: dict) -> list[tuple[int, int, str]]:
    return sorted((f["spn"], f["fmi"], f["state"]) for f in res["faults"])


_STRAY_LOGS = [
    # (steps, faults, incomplete transfers, packets without a transfer)
    pytest.param([
        (0.0, *_BAM),
        (0.01, 0xF9, PGN_TP_DT, "01 11 22 33 44 05 66 77"),
        (0.05, 0xFF, PGN_TP_DT, _P1),
        (0.06, 0xF9, PGN_TP_DT, "02 88 09 0A 0B 0C 0D 0E"),
        (0.10, 0xFF, PGN_TP_DT, _P2),
    ], _BOTH, 0, 2, id="40-addressed-packets-inside-a-bam"),
    pytest.param([
        (0.0, 0xFF, PGN_DM1, _SPN_100),
        (1.0, *_BAM),
        (1.01, 0xF9, PGN_TP_DT, "01 00 FF 00 00 00 00 11"),
        (1.02, 0xF9, PGN_TP_DT, "02 00 00 00 FF FF FF FF"),
        (1.05, 0xFF, PGN_TP_DT, _P1),
        (1.10, 0xFF, PGN_TP_DT, _P2),
    ], _BOTH, 0, 2, id="41-addressed-packets-do-not-clear-a-fault"),
    pytest.param([
        (0.0, 0xFF, PGN_DM1, _EMPTY),
        (1.05, 0xFF, PGN_TP_DT, _P1),
        (1.10, 0xFF, PGN_TP_DT, _P2),
    ], [], 0, 2, id="42-lost-announcement"),
    pytest.param([
        (0.0, 0xFF, PGN_DM1, _EMPTY),
        (1.0, 0xFF, PGN_TP_CM, "20 0A 00 02 FF CA FE"),
        (1.05, 0xFF, PGN_TP_DT, _P1),
        (1.10, 0xFF, PGN_TP_DT, _P2),
    ], [], 0, 2, id="43-short-announcement"),
    pytest.param([
        (0.0, 0xFF, PGN_DM1, _SPN_100),
        (1.0, *_BAM),
        (1.01, 0xF9, PGN_TP_CM, "10 12 00 03 FF EB FE 00"),
        (1.02, 0xF9, PGN_TP_DT, "01 41 42 43 44 45 46 47"),
        (1.03, 0xF9, PGN_TP_CM, "FF 02 FF FF FF EB FE 00"),
        (1.04, 0xF9, PGN_TP_DT, "02 48 49 4A 4B 4C 4D 4E"),
        (1.05, 0xFF, PGN_TP_DT, _P1),
        (1.10, 0xFF, PGN_TP_DT, _P2),
    ], _BOTH, 1, 1, id="57-packet-after-an-abort"),
    pytest.param([
        (0.0, *_BAM),
        (0.01, 0xF9, PGN_TP_CM, "10 0A 00 02 FF EB FE 00"),
        (0.02, 0xF9, PGN_TP_DT, "01 41 42 43 44 45 46 47"),
        (0.03, 0xF9, PGN_TP_DT, "02 48 49 4A FF FF FF FF"),
        (0.06, 0xFF, PGN_TP_DT, _P1),
        (0.07, 0xF9, PGN_TP_DT, "02 48 49 4A FF FF FF FF"),
    ], [], 1, 1, id="58-packet-repeated-after-completion"),
]


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("steps", "faults", "incomplete", "stray"), _STRAY_LOGS)
def test_packets_without_a_transfer_are_counted_and_never_decoded(
    tmp_path: Path, fmt: str, steps: list, faults: list, incomplete: int, stray: int
) -> None:
    res = _analyze_steps(tmp_path, fmt, steps)
    (unit,) = res["control_units"]
    assert _fault_states(res) == faults
    assert unit["incomplete_transfers"] == incomplete
    assert unit["data_packets_without_transfer"] == stray


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_packets_of_a_rejected_announcement_are_not_counted_twice(
    tmp_path: Path, fmt: str
) -> None:
    res = _analyze_steps(tmp_path, fmt, [
        (1.0, 0xFF, PGN_TP_CM, "20 16 00 02 FF CA FE 00"),
        (1.05, 0xFF, PGN_TP_DT, _P1),
        (1.10, 0xFF, PGN_TP_DT, _P2),
    ])
    (unit,) = res["control_units"]
    assert (unit["incomplete_transfers"], unit["data_packets_without_transfer"]) == (1, 0)


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("pgn", "left_out"), [
    pytest.param(PGN_DM1, (True, False), id="47-DM1"),
    pytest.param(PGN_DM2, (False, True), id="DM2"),
])
def test_unit_says_when_its_fault_was_left_out_by_the_fault_limit(
    tmp_path: Path, fmt: str, pgn: int, left_out: tuple[bool, bool]
) -> None:
    dm1_10 = build_j1939_id(pgn=PGN_DM1, sa=0x10, priority=6)
    path = _write_can_log(tmp_path / f"cap.{fmt}", [
        _msg(0.0, dm1_10, bytes.fromhex("04 FF 01 00 01 01 FF FF")),
        _msg(1.0, dm1_10, bytes.fromhex("04 FF 02 00 01 01 FF FF")),
        _msg(2.0, build_j1939_id(pgn=pgn, sa=0x20, priority=6), bytes.fromhex(_SPN_100)),
        _msg(3.0, dm1_10, bytes.fromhex("04 FF 02 00 01 01 FF FF")),  # already listed
    ])
    res = analyze_j1939_log(path, filename=path.name, max_faults=2)
    flags = {
        u["source_address"]: (u["dm1_faults_left_out"], u["dm2_faults_left_out"])
        for u in res["control_units"]
    }
    assert len(res["faults"]) == 2
    assert flags == {0x10: (False, False), 0x20: left_out}


_SHORT_CLAIM = "45 23 61 24 95 21 AA"


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("steps", "unreadable", "identity_known", "malformed"), [
    pytest.param([
        (0.0, 0xFF, PGN_DM1, _SPN_100),
        (1.0, 0xFF, PGN_DM1, "00 FF BE 00 02 01 12"),
        (2.0, 0xFF, PGN_DM1, "00"),
        (3.0, 0xFF, PGN_DM1, "00 FF 64 00 01"),
        (4.0, 0xFF, PGN_ACL, _SHORT_CLAIM),
    ], 1, False, 4, id="17-after-unreadable-dm1"),
    pytest.param([
        (0.0, 0xFF, PGN_ACL, _SHORT_CLAIM),
        (1.0, 0xFF, PGN_DM1, _SPN_100),
    ], 1, False, 1, id="44-only-claim"),
    pytest.param([
        (0.0, 0xFF, PGN_ACL, NAME_A_BYTES.hex()),
        (1.0, 0xFF, PGN_ACL, _SHORT_CLAIM),
    ], 1, True, 1, id="after-a-readable-claim"),
    pytest.param([(0.0, 0xFF, PGN_DM1, "00")], 0, False, 1, id="no-claim"),
])
def test_unit_says_when_its_address_claim_was_unreadable(
    tmp_path: Path, fmt: str, steps: list, unreadable: int, identity_known: bool, malformed: int
) -> None:
    (unit,) = _analyze_steps(tmp_path, fmt, steps)["control_units"]
    assert unit["unreadable_address_claims"] == unreadable
    assert unit["identity_known"] is identity_known
    assert unit["malformed_messages"] == malformed


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("steps", "max_frames", "incomplete", "open_at_limit"), [
    pytest.param(
        [(0.0, *_BAM), (0.1, 0xFF, PGN_TP_DT, _P1), (0.2, 0xFF, PGN_TP_DT, _P2)],
        2, 0, 1, id="61-last-packet-after-the-limit",
    ),
    pytest.param(
        [(0.0, *_BAM), (0.1, 0xFF, PGN_TP_DT, _P1)],
        2, 1, 0, id="real-end-exactly-at-the-limit",
    ),
    pytest.param(
        [(0.0, 0xFF, PGN_TP_CM, "20 16 00 02 FF CA FE 00"), (0.1, 0xFF, PGN_TP_DT, _P1),
         (0.2, 0xFF, PGN_TP_DT, _P2)],
        2, 1, 0, id="rejected-announcement-can-never-complete",
    ),
    pytest.param(
        [(0.0, *_BAM), (0.1, 0xFF, PGN_TP_DT, _P1), (9.0, 0, 0, "00"), (9.1, 0, 0, "00")],
        3, 1, 0, id="timed-out-before-the-limit",
    ),
])
def test_transfer_open_at_the_frame_limit_is_not_proven_incomplete(
    tmp_path: Path, fmt: str, steps: list, max_frames: int, incomplete: int, open_at_limit: int
) -> None:
    res = _analyze_steps(tmp_path, fmt, steps, max_frames=max_frames)
    (unit,) = res["control_units"]
    assert unit["incomplete_transfers"] == incomplete
    assert unit["transfers_open_at_frame_limit"] == open_at_limit
    assert res["summary"]["incomplete_transfer_count"] == incomplete


_RTS_DONE = [(0.52, 0x30, PGN_TP_DT, _P1), (0.53, 0x30, PGN_TP_DT, _P2)]
_LATER = (20.0, 0xFF, 61444, "00 00 00 00 00 00 00 00")


@pytest.mark.parametrize("fmt", ["asc", "blf"])
@pytest.mark.parametrize(("steps", "incomplete"), [
    pytest.param([(0.0, *_RTS), (0.5, *_RTS), *_RTS_DONE], 0, id="46-completes"),
    pytest.param([(0.0, *_RTS), (0.5, *_RTS), (1.0, *_RTS), _LATER], 1, id="times-out"),
    pytest.param([(0.0, *_RTS), (0.5, *_RTS)], 1, id="open-at-the-end"),
    pytest.param([(0.0, *_RTS), (6.0, *_RTS)], 2, id="again-after-the-timeout"),
    pytest.param(
        [(0.0, 0x30, PGN_TP_CM, "10 0B 00 02 FF CA FE 00"), (0.5, *_RTS), *_RTS_DONE],
        1, id="different-announcement",
    ),
    # Data was already sent, so the log may have lost the rest of that message.
    pytest.param(
        [(0.0, *_RTS), (0.1, 0x30, PGN_TP_DT, _P1), (0.5, *_RTS), *_RTS_DONE],
        1, id="again-after-data",
    ),
    pytest.param([(0.0, *_BAM), (0.5, *_BAM)], 2, id="a-broadcast-is-never-a-retry"),
])
def test_identical_rts_before_any_data_is_a_retry(
    tmp_path: Path, fmt: str, steps: list, incomplete: int
) -> None:
    (unit,) = _analyze_steps(tmp_path, fmt, steps)["control_units"]
    assert unit["incomplete_transfers"] == incomplete


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_identical_rts_after_the_receiver_confirmed_is_a_new_message(
    tmp_path: Path, fmt: str
) -> None:
    """The receiver got the first message, but its data packets are missing in the log."""
    rts_id = build_j1939_id(pgn=PGN_TP_CM, sa=_TP_SA, priority=7, da=0x30)
    ack_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x30, priority=7, da=_TP_SA)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=_TP_SA, priority=7, da=0x30)
    rts = bytes.fromhex(_RTS[2])
    path = _write_can_log(tmp_path / f"ack.{fmt}", [
        _msg(0.0, rts_id, rts),
        _msg(0.1, ack_id, bytes.fromhex("13 0A 00 02 FF CA FE 00")),
        _msg(1.0, rts_id, rts),
        _msg(1.1, dt_id, bytes.fromhex(_P1)),
        _msg(1.2, dt_id, bytes.fromhex(_P2)),
    ])
    res = analyze_j1939_log(path, filename=path.name)
    units = {u["source_address"]: u["incomplete_transfers"] for u in res["control_units"]}
    assert units == {_TP_SA: 1, 0x30: 0}
