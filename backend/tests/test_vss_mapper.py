"""Tests for explicit DBC-to-VSS mappings using local/virtual CAN frames (#1205)."""

from __future__ import annotations

from pathlib import Path

import pytest

from macvector.dbc.engine import DbcEngine
from macvector.models import DecodedSignalValue
from macvector.vss import (
    DbcToVssMapper,
    DbcVssMapping,
    VssConversionError,
    VssMappingError,
    VssModel,
    build_ev_vehicle_speed_mappings,
    build_j1939_sample_mappings,
    load_default_sample_vss,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"


def test_j1939_vehicle_speed_and_rpm_end_to_end_virtual_frames() -> None:
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded_dbc = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    dbc_id = loaded_dbc.dbc_id

    mapper = DbcToVssMapper(vss, build_j1939_sample_mappings())

    # Encode a virtual J1939 CCVS1 frame (PGN 65265 / 0xFEF1) with 88.5 km/h
    ccvs1_id = 0x18FEF100
    ccvs1_payload, _ = dbc_engine.encode_frame(
        dbc_id,
        ccvs1_id,
        {"WheelBasedVehicleSpeed": 88.5},
    )
    res_speed = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=ccvs1_id,
        data=ccvs1_payload,
        is_extended=True,
        pgn=65265,
        dbc_ids=[dbc_id],
        timestamp=12.5,
        strict=True,
    )
    assert res_speed.issues == []
    assert len(res_speed.samples) == 1
    speed_sample = res_speed.samples[0]
    assert speed_sample.vss_path == "Vehicle.Speed"
    assert speed_sample.value == pytest.approx(88.5, abs=0.01)
    assert speed_sample.unit == "km/h"
    assert speed_sample.datatype == "float"
    assert speed_sample.dbc_message == "CCVS1"
    assert speed_sample.dbc_signal == "WheelBasedVehicleSpeed"
    assert speed_sample.timestamp == 12.5

    # Encode a virtual J1939 EEC1 frame (PGN 61444 / 0xF004) with 1850.0 rpm
    eec1_id = 0x0CF00400
    eec1_payload, _ = dbc_engine.encode_frame(
        dbc_id,
        eec1_id,
        {"EngineSpeed": 1850.0},
    )
    res_rpm = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=eec1_payload,
        is_extended=True,
        pgn=61444,
        dbc_ids=[dbc_id],
        timestamp=12.6,
        strict=True,
    )
    assert res_rpm.issues == []
    assert len(res_rpm.samples) == 1
    rpm_sample = res_rpm.samples[0]
    assert rpm_sample.vss_path == "Vehicle.Powertrain.CombustionEngine.Speed"
    assert rpm_sample.value == pytest.approx(1850.0, abs=0.25)
    assert rpm_sample.unit == "rpm"
    assert rpm_sample.datatype == "float"


def test_ev_powertrain_vehicle_speed_example() -> None:
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded_dbc = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc")
    dbc_id = loaded_dbc.dbc_id

    mapper = DbcToVssMapper(vss, build_ev_vehicle_speed_mappings())

    # ABS_WheelSpeeds (ID 768 / 0x300, Motorola big-endian) with 64.25 km/h
    payload, _ = dbc_engine.encode_frame(
        dbc_id,
        768,
        {
            "WheelSpeedFL": 64.25,
            "WheelSpeedFR": 64.20,
            "WheelSpeedRL": 64.15,
            "WheelSpeedRR": 64.10,
        },
    )
    result = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=768,
        data=payload,
        is_extended=False,
        dbc_ids=[dbc_id],
        strict=True,
    )
    assert result.issues == []
    assert len(result.samples) == 1
    assert result.samples[0].vss_path == "Vehicle.Speed"
    assert result.samples[0].value == pytest.approx(64.25, abs=0.01)
    assert result.samples[0].unit == "km/h"


def test_mapping_applies_unit_conversion_and_ignores_unmapped_signals() -> None:
    vss = load_default_sample_vss()
    mapper = DbcToVssMapper(
        vss,
        [
            DbcVssMapping(
                dbc_message="ChassisSpeed",
                dbc_signal="VehSpdMps",
                vss_path="Vehicle.Speed",
            )
        ],
    )

    # Decoded signal in m/s converts to canonical km/h; unmapped signals are ignored
    result = mapper.map_decoded_signals(
        "ChassisSpeed",
        {
            "VehSpdMps": DecodedSignalValue(raw=250, value=25.0, unit="m/s"),
            "UnmappedSignal": DecodedSignalValue(raw=1, value=999.0, unit="km/h"),
        },
        strict=True,
    )
    assert len(result.samples) == 1
    assert result.samples[0].vss_path == "Vehicle.Speed"
    assert result.samples[0].value == pytest.approx(90.0)
    assert result.samples[0].unit == "km/h"

    # Unmapped message produces empty result
    empty_res = mapper.map_decoded_signals(
        "OtherMessage",
        {"Speed": DecodedSignalValue(raw=50, value=50.0, unit="km/h")},
    )
    assert empty_res.samples == []
    assert empty_res.issues == []


def test_mapping_validation_and_invalid_value_handling() -> None:
    # Empty VSS model rejected
    with pytest.raises(VssMappingError, match="empty VSS model"):
        DbcToVssMapper(VssModel.empty())

    vss = load_default_sample_vss()

    # Unknown VSS path rejected
    with pytest.raises(VssMappingError, match="Invalid VSS target path"):
        DbcToVssMapper(
            vss,
            [
                DbcVssMapping(
                    dbc_message="CCVS1",
                    dbc_signal="WheelBasedVehicleSpeed",
                    vss_path="Vehicle.DoesNotExist",
                )
            ],
        )

    # Branch path rejected
    with pytest.raises(VssMappingError, match="branch"):
        DbcToVssMapper(
            vss,
            [
                DbcVssMapping(
                    dbc_message="CCVS1",
                    dbc_signal="WheelBasedVehicleSpeed",
                    vss_path="Vehicle.Powertrain",
                )
            ],
        )

    # Duplicate registration rejected
    mapper = DbcToVssMapper(vss, build_j1939_sample_mappings())
    with pytest.raises(VssMappingError, match="Duplicate mapping"):
        mapper.register(build_j1939_sample_mappings()[0])

    # Non-strict mode records invalid-value issue instead of crashing
    res = mapper.map_decoded_signals(
        "EEC1",
        {"EngineSpeed": DecodedSignalValue(raw=-50, value=-50.0, unit="rpm")},
        strict=False,
    )
    assert res.samples == []
    assert len(res.issues) == 1
    assert res.issues[0].code == "negative_not_allowed"
    assert res.issues[0].vss_path == "Vehicle.Powertrain.CombustionEngine.Speed"

    # Strict mode raises VssConversionError
    with pytest.raises(VssConversionError) as exc_info:
        mapper.map_decoded_signals(
            "EEC1",
            {"EngineSpeed": DecodedSignalValue(raw=-50, value=-50.0, unit="rpm")},
            strict=True,
        )
    assert exc_info.value.code == "negative_not_allowed"


def test_mapping_normalizes_numeric_strings_before_scale_and_offset() -> None:
    # Regression #1205: scale=2, offset=1 must yield 21.0 for both 10 and "10"
    vss = load_default_sample_vss()
    mapper = DbcToVssMapper(
        vss,
        [
            DbcVssMapping(
                dbc_message="TestSpeed",
                dbc_signal="RawSpd",
                vss_path="Vehicle.Speed",
                source_unit="km/h",
                scale=2.0,
                offset=1.0,
            )
        ],
    )

    res_int = mapper.map_decoded_signals("TestSpeed", {"RawSpd": 10}, strict=True)
    res_str = mapper.map_decoded_signals("TestSpeed", {"RawSpd": "10"}, strict=True)
    res_decoded_str = mapper.map_decoded_signals(
        "TestSpeed",
        {"RawSpd": DecodedSignalValue(raw="10", value="10", unit="km/h")},
        strict=True,
    )

    assert res_int.samples[0].value == pytest.approx(21.0)
    assert res_str.samples[0].value == pytest.approx(21.0)
    assert res_decoded_str.samples[0].value == pytest.approx(21.0)

    # Invalid inputs with scale/offset follow the exact same invalid-value handling
    res_bad = mapper.map_decoded_signals("TestSpeed", {"RawSpd": "not-a-number"}, strict=False)
    assert res_bad.samples == []
    assert len(res_bad.issues) == 1
    assert res_bad.issues[0].code == "invalid_type"


def test_mapping_handles_huge_int_and_scaling_overflow_explicitly() -> None:
    # Regression #1204/#1205: 10**400 and scaling overflow must never leak OverflowError
    vss = load_default_sample_vss()
    mapper = DbcToVssMapper(
        vss,
        [
            DbcVssMapping(
                dbc_message="TestSpeed",
                dbc_signal="RawSpd",
                vss_path="Vehicle.Speed",
                source_unit="km/h",
                scale=2.0,
                offset=1.0,
            )
        ],
    )

    # Non-strict records explicit MappingIssue
    res_huge = mapper.map_decoded_signals("TestSpeed", {"RawSpd": 10**400}, strict=False)
    assert res_huge.samples == []
    assert len(res_huge.issues) == 1
    assert res_huge.issues[0].code == "out_of_range"

    res_scale_ovf = mapper.map_decoded_signals("TestSpeed", {"RawSpd": 1e308}, strict=False)
    assert res_scale_ovf.samples == []
    assert len(res_scale_ovf.issues) == 1
    assert res_scale_ovf.issues[0].code == "out_of_range"

    # Strict raises VssConversionError
    with pytest.raises(VssConversionError) as exc_huge:
        mapper.map_decoded_signals("TestSpeed", {"RawSpd": 10**400}, strict=True)
    assert exc_huge.value.code == "out_of_range"

    with pytest.raises(VssConversionError) as exc_scale:
        mapper.map_decoded_signals("TestSpeed", {"RawSpd": 1e308}, strict=True)
    assert exc_scale.value.code == "out_of_range"
