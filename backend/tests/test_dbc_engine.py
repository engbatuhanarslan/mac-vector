"""Unit tests for CANdb++ DBC engine, 8x8 bit matrix Intel/Motorola layout, editing, and export."""

from __future__ import annotations

from pathlib import Path
import struct

import pytest

from macvector.dbc.engine import DbcEngine, compute_signal_bits
from macvector.models import SignalUpdatePayload


SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def test_intel_and_motorola_bit_layout() -> None:
    # Intel 16-bit starting at bit 24 -> bits 24..39
    intel_bits = compute_signal_bits(24, 16, "little_endian")
    assert intel_bits == list(range(24, 40))

    # Motorola 16-bit starting at MSB bit 7 -> Byte 0 (7..0) then Byte 1 (15..8)
    moto_bits = compute_signal_bits(7, 16, "big_endian")
    assert moto_bits == [7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10, 9, 8]


def test_dbc_decode_encode_and_j1939_pgn_matching() -> None:
    engine = DbcEngine()
    ev = engine.load_dbc_file(SAMPLE_DIR / "powertrain_ev.dbc", dbc_id="ev")
    j1939 = engine.load_dbc_file(SAMPLE_DIR / "j1939_heavy_duty.dbc", dbc_id="j1939")

    # Encode EV VCU_DriveCommand (0x100) from physical signals and decode back
    raw, _ = engine.encode_frame(
        dbc_id=ev.dbc_id,
        arbitration_id=0x100,
        signal_values={"GearSelector": 3, "AccelPedalPos": 50.0, "TorqueRequestNm": 215.5},
    )
    msg_name, sender, signals = engine.decode_frame([ev.dbc_id], 0x100, raw, is_extended=False)
    assert msg_name == "VCU_DriveCommand"
    assert sender == "VCU"
    assert signals["GearSelector"].label == "Drive"
    assert abs(float(signals["AccelPedalPos"].value) - 50.0) < 0.5
    assert abs(float(signals["TorqueRequestNm"].value) - 215.5) < 0.2

    # Decode J1939 EEC1 sent from a non-zero Source Address (0x0CF00411 -> SA 0x11, still PGN 61444!)
    eec1_payload = struct.pack("<BBBHBBB", 0x02, 185, 180, int(1600 / 0.125), 0, 0, 185)
    j_name, _, j_sigs = engine.decode_frame(
        [j1939.dbc_id],
        arbitration_id=0x0CF00411,
        data=eec1_payload,
        is_extended=True,
        pgn=61444,
    )
    assert j_name == "EEC1"
    assert float(j_sigs["EngineSpeed"].value) == 1600.0
    assert j_sigs["EngineTorqueMode"].label == "CruiseControl"
    assert j_sigs["EngineSpeed"].spn == 190


def test_signal_edit_overlap_validation_and_export() -> None:
    engine = DbcEngine()
    ev = engine.load_dbc_file(SAMPLE_DIR / "powertrain_ev.dbc", dbc_id="ev")

    # Attempting to add an overlapping signal on 0x100 bit 0 should raise ValueError
    with pytest.raises(ValueError, match="Bit overlap"):
        engine.upsert_signal(
            dbc_id=ev.dbc_id,
            frame_id=0x100,
            existing_signal_name=None,
            payload=SignalUpdatePayload(
                name="BadOverlapSig",
                start_bit=0,
                length=8,
                byte_order="little_endian",
            ),
        )

    # Adding a clean non-overlapping signal in unused byte 6 (bits 48..55) succeeds
    detail = engine.upsert_signal(
        dbc_id=ev.dbc_id,
        frame_id=0x100,
        existing_signal_name=None,
        payload=SignalUpdatePayload(
            name="DriverSteeringAngle",
            start_bit=48,
            length=16,
            byte_order="little_endian",
            value_type="signed",
            scale=0.1,
            offset=0.0,
            minimum=-540.0,
            maximum=540.0,
            unit="deg",
            comment="Added in CANdb++ test",
        ),
    )
    msg_256 = next(m for m in detail["messages"] if m["frame_id"] == 0x100)
    assert any(s["name"] == "DriverSteeringAngle" for s in msg_256["signals"])

    exported = engine.export_dbc_string(ev.dbc_id)
    assert "SG_ DriverSteeringAngle" in exported


def test_remove_database_and_decode_frame_unbound_channel() -> None:
    engine = DbcEngine()
    ev = engine.load_dbc_file(SAMPLE_DIR / "powertrain_ev.dbc", dbc_id="ev")
    raw, _ = engine.encode_frame(
        dbc_id=ev.dbc_id,
        arbitration_id=0x100,
        signal_values={"GearSelector": 3, "AccelPedalPos": 25.0, "TorqueRequestNm": 100.0},
    )

    # Explicit empty list (channel with all DBCs unbound) must NOT fall back to all loaded DBCs
    msg_name, sender, signals = engine.decode_frame([], 0x100, raw, is_extended=False)
    assert msg_name is None
    assert sender is None
    assert signals == {}

    # None searches all loaded databases
    msg_name_all, sender_all, signals_all = engine.decode_frame(None, 0x100, raw, is_extended=False)
    assert msg_name_all == "VCU_DriveCommand"
    assert sender_all == "VCU"
    assert signals_all["GearSelector"].label == "Drive"

    # Removing an existing database returns True and unloads it; removing non-existent returns False
    assert engine.remove_database("nonexistent_dbc") is False
    assert engine.remove_database(ev.dbc_id) is True
    assert engine.get_loaded(ev.dbc_id) is None
    assert engine.remove_database(ev.dbc_id) is False

    # After removal, searching all databases no longer matches
    assert engine.decode_frame(None, 0x100, raw, is_extended=False) == (None, None, {})

