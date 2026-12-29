"""Tests for SAE J1939 SPN 190 engine speed to pinned VSS mapping (#1206)."""

from __future__ import annotations

from pathlib import Path

import pytest

from macvector.dbc.engine import DbcEngine
from macvector.j1939.decoder import build_j1939_id
from macvector.models import DecodedSignalValue
from macvector.vss import (
    J1939_EEC1_PGN,
    J1939_ENGINE_SPEED_SPN,
    J1939_SPN190_MAX_VALID_RPM,
    VSS_ENGINE_SPEED_PATH,
    J1939EngineSpeedMapper,
    VssConversionError,
    VssMappingError,
    VssModel,
    build_j1939_engine_speed_mapper,
    load_default_sample_vss,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"


def _make_eec1_payload(raw_spn190: int) -> bytes:
    """Build an 8-byte J1939 EEC1 payload with raw 16-bit LE SPN 190 in bytes 3..4."""
    buf = bytearray(8)
    buf[3:5] = int(raw_spn190).to_bytes(2, byteorder="little", signed=False)
    return bytes(buf)


def test_j1939_spn190_valid_virtual_frames_and_boundary_values() -> None:
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = build_j1939_engine_speed_mapper()
    eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)

    # Normal operating speed: 1850.0 rpm (raw 14800)
    payload_normal, _ = dbc_engine.encode_frame(
        loaded.dbc_id,
        eec1_id,
        {"EngineSpeed": 1850.0},
    )
    res = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=payload_normal,
        dbc_ids=[loaded.dbc_id],
        timestamp=10.25,
        strict=True,
    )
    assert res.issues == []
    assert len(res.samples) == 1
    sample = res.samples[0]
    assert sample.vss_path == VSS_ENGINE_SPEED_PATH
    assert sample.value == pytest.approx(1850.0, abs=0.125)
    assert isinstance(sample.value, float)
    assert sample.unit == "rpm"
    assert sample.datatype == "float"
    assert sample.dbc_message == "EEC1"
    assert sample.dbc_signal == "EngineSpeed"
    assert sample.timestamp == 10.25

    # Boundary minimum: 0.0 rpm (raw 0x0000)
    res_zero = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=_make_eec1_payload(0x0000),
        dbc_ids=[loaded.dbc_id],
        strict=True,
    )
    assert res_zero.issues == []
    assert res_zero.samples[0].value == pytest.approx(0.0)
    assert res_zero.samples[0].unit == "rpm"

    # Boundary maximum valid operational value: 8031.875 rpm (raw 0xFAFF)
    res_max = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=_make_eec1_payload(0xFAFF),
        dbc_ids=[loaded.dbc_id],
        strict=True,
    )
    assert res_max.issues == []
    assert res_max.samples[0].value == pytest.approx(J1939_SPN190_MAX_VALID_RPM)
    assert res_max.samples[0].unit == "rpm"


def test_j1939_spn190_decoded_signal_lookup_by_spn_and_unit_conversion() -> None:
    mapper = build_j1939_engine_speed_mapper()

    # Matches by SPN 190 even when signal name is custom, and converts rps/Hz -> rpm
    res_rps = mapper.map_decoded_signals(
        {
            "CustomSpn190Name": DecodedSignalValue(
                raw=30.0,
                value=30.0,
                unit="rps",
                spn=J1939_ENGINE_SPEED_SPN,
            )
        },
        message_name="EEC1",
        pgn=J1939_EEC1_PGN,
        timestamp=42.0,
        strict=True,
    )
    assert res_rps.issues == []
    assert len(res_rps.samples) == 1
    assert res_rps.samples[0].vss_path == VSS_ENGINE_SPEED_PATH
    assert res_rps.samples[0].dbc_signal == "CustomSpn190Name"
    assert res_rps.samples[0].value == pytest.approx(1800.0)
    assert res_rps.samples[0].unit == "rpm"
    assert res_rps.samples[0].source_unit == "rps"
    assert res_rps.samples[0].datatype == "float"


def test_j1939_spn190_missing_inputs() -> None:
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = build_j1939_engine_speed_mapper()
    eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)

    # 1. Empty or None decoded signals
    res_empty = mapper.map_decoded_signals({}, strict=False)
    assert res_empty.samples == []
    assert len(res_empty.issues) == 1
    assert res_empty.issues[0].code == "missing_signal"

    res_none_dict = mapper.map_decoded_signals(None, strict=False)
    assert res_none_dict.samples == []
    assert res_none_dict.issues[0].code == "missing_signal"

    # 2. Other signals present, SPN 190 missing
    res_missing_spn = mapper.map_decoded_signals(
        {"ActualEngineTorquePct": DecodedSignalValue(raw=50, value=50, unit="%", spn=513)},
        strict=False,
    )
    assert res_missing_spn.samples == []
    assert res_missing_spn.issues[0].code == "missing_signal"

    # 3. Signal present with None value
    res_none_val = mapper.map_decoded_signals({"EngineSpeed": None}, strict=False)
    assert res_none_val.samples == []
    assert res_none_val.issues[0].code == "missing_signal"

    # 4. Truncated EEC1 frame (< 5 bytes -> bytes 3..4 for SPN 190 absent; must not zero-pad to 0 rpm)
    res_trunc = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=b"\x00\x01\x02\x03",
        dbc_ids=[loaded.dbc_id],
        strict=False,
    )
    assert res_trunc.samples == []
    assert len(res_trunc.issues) == 1
    assert res_trunc.issues[0].code == "missing_signal"

    # 5. Wrong PGN (e.g. CCVS1 PGN 65265 instead of EEC1 PGN 61444)
    ccvs1_id = build_j1939_id(pgn=65265, sa=0x00, priority=6)
    res_wrong_pgn = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=ccvs1_id,
        data=bytes(8),
        dbc_ids=[loaded.dbc_id],
        strict=False,
    )
    assert res_wrong_pgn.samples == []
    assert res_wrong_pgn.issues[0].code == "wrong_pgn"

    # 6. No matching DBC loaded
    empty_dbc = DbcEngine()
    res_no_dbc = mapper.map_can_frame(
        empty_dbc,
        arbitration_id=eec1_id,
        data=_make_eec1_payload(8000),
        strict=False,
    )
    assert res_no_dbc.samples == []
    assert res_no_dbc.issues[0].code == "missing_signal"

    # Strict mode raises VssConversionError for missing signal
    with pytest.raises(VssConversionError) as exc_info:
        mapper.map_decoded_signals({}, strict=True)
    assert exc_info.value.code == "missing_signal"


def test_j1939_spn190_unavailable_error_and_reserved_inputs() -> None:
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = build_j1939_engine_speed_mapper()
    eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)

    # 1. Raw 0xFFFF (8191.875 rpm) and 0xFF00 (8160.0 rpm) -> j1939_unavailable
    for raw_unavail in (0xFF00, 0xFFFF):
        res = mapper.map_can_frame(
            dbc_engine,
            arbitration_id=eec1_id,
            data=_make_eec1_payload(raw_unavail),
            dbc_ids=[loaded.dbc_id],
            strict=False,
        )
        assert res.samples == []
        assert len(res.issues) == 1
        assert res.issues[0].code == "j1939_unavailable"

    # 2. Raw 0xFE00 (8128.0 rpm) and 0xFEFF (8159.875 rpm) -> j1939_error
    for raw_err in (0xFE00, 0xFEFF):
        res = mapper.map_can_frame(
            dbc_engine,
            arbitration_id=eec1_id,
            data=_make_eec1_payload(raw_err),
            dbc_ids=[loaded.dbc_id],
            strict=False,
        )
        assert res.samples == []
        assert len(res.issues) == 1
        assert res.issues[0].code == "j1939_error"

    # 3. Raw 0xFB00 (8032.0 rpm, parameter-specific / reserved) -> j1939_reserved
    res_reserved = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=_make_eec1_payload(0xFB00),
        dbc_ids=[loaded.dbc_id],
        strict=False,
    )
    assert res_reserved.samples == []
    assert res_reserved.issues[0].code == "j1939_reserved"

    # 4. Decoded physical 8191.875 rpm (without raw bytes) -> j1939_unavailable
    res_phys_unavail = mapper.map_decoded_signals(
        {"EngineSpeed": DecodedSignalValue(raw=8191.875, value=8191.875, unit="rpm", spn=190)},
        strict=False,
    )
    assert res_phys_unavail.samples == []
    assert res_phys_unavail.issues[0].code == "j1939_unavailable"

    # 5. Decoded label "NotAvailable" / "Error" -> explicit unavailable / error
    res_label_unavail = mapper.map_decoded_signals(
        {
            "EngineSpeed": DecodedSignalValue(
                raw=65535,
                value=8191.875,
                unit="rpm",
                label="NotAvailable",
                spn=190,
            )
        },
        strict=False,
    )
    assert res_label_unavail.samples == []
    assert res_label_unavail.issues[0].code == "j1939_unavailable"

    res_label_err = mapper.map_decoded_signals(
        {
            "EngineSpeed": DecodedSignalValue(
                raw=65024,
                value=8128.0,
                unit="rpm",
                label="Error",
                spn=190,
            )
        },
        strict=False,
    )
    assert res_label_err.samples == []
    assert res_label_err.issues[0].code == "j1939_error"

    # 6. Negative RPM and NaN/Inf rejected explicitly
    res_neg = mapper.map_decoded_signals(
        {"EngineSpeed": DecodedSignalValue(raw=-10, value=-10.0, unit="rpm", spn=190)},
        strict=False,
    )
    assert res_neg.samples == []
    assert res_neg.issues[0].code == "negative_not_allowed"

    # Strict mode raises on unavailable
    with pytest.raises(VssConversionError) as exc_info:
        mapper.map_can_frame(
            dbc_engine,
            arbitration_id=eec1_id,
            data=_make_eec1_payload(0xFFFF),
            dbc_ids=[loaded.dbc_id],
            strict=True,
        )
    assert exc_info.value.code == "j1939_unavailable"


def test_j1939_engine_speed_mapper_validation() -> None:
    with pytest.raises(VssMappingError, match="empty VSS model"):
        J1939EngineSpeedMapper(VssModel.empty())

    vss = load_default_sample_vss()
    with pytest.raises(VssMappingError, match="unit 'rpm'"):
        J1939EngineSpeedMapper(vss, vss_path="Vehicle.Speed")


@pytest.mark.parametrize(
    ("can_id", "hint", "issue"),
    [
        (build_j1939_id(pgn=65265, sa=1, priority=6), J1939_EEC1_PGN, "wrong_pgn"),
        (build_j1939_id(pgn=J1939_EEC1_PGN, sa=1, priority=3), 65265, "wrong_pgn"),
        (0x38F00401, None, "invalid_frame"),
        (-1, J1939_EEC1_PGN, "invalid_frame"),
    ],
)
def test_frame_identity_cannot_be_overridden(can_id: int, hint: int | None, issue: str) -> None:
    dbc = DbcEngine()
    dbc.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = build_j1939_engine_speed_mapper()
    payload = _make_eec1_payload(8000)
    result = mapper.map_can_frame(dbc, can_id, payload, pgn=hint)
    assert not result.samples
    assert result.issues[0].code == issue
    with pytest.raises(VssConversionError) as exc:
        mapper.map_can_frame(dbc, can_id, payload, pgn=hint, strict=True)
    assert exc.value.code == issue


def test_signal_name_fallback_requires_absent_spn() -> None:
    mapper = build_j1939_engine_speed_mapper()
    other = DecodedSignalValue(raw=12, value=12, unit="rpm", spn=513)
    result = mapper.map_decoded_signals({"EngineSpeed": other})
    assert not result.samples
    assert result.issues[0].code == "missing_signal"
    unnamed_spn = DecodedSignalValue(raw=12, value=12, unit="rpm")
    assert mapper.map_decoded_signals({"EngineSpeed": unnamed_spn}).samples[0].value == 12


@pytest.mark.parametrize("rpm", [8159.9, float("nan"), float("inf"), -float("inf")])
def test_invalid_decoded_speed_never_produces_a_sample(rpm: float) -> None:
    mapper = build_j1939_engine_speed_mapper()
    result = mapper.map_decoded_signals({"EngineSpeed": rpm})
    assert not result.samples
    assert result.issues
    with pytest.raises(VssConversionError):
        mapper.map_decoded_signals({"EngineSpeed": rpm}, strict=True)
