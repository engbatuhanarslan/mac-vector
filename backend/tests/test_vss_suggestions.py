"""Tests for name- and unit-compatible DBC-to-VSS mapping suggestions (#1208)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
from macvector.j1939.decoder import build_j1939_id, decode_j1939_id
from macvector.models import CanFrameRecord, DecodedSignalValue
from macvector.vss import (
    DbcSignalDescriptor,
    DbcToVssMapper,
    VssMappingError,
    VssModel,
    check_unit_compatibility,
    load_default_sample_vss,
    load_vss_dict,
    suggest_mappings,
    suggest_mappings_from_dbc_engine,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"


def test_unit_compatibility_classification() -> None:
    assert check_unit_compatibility("km/h", "km/h") == "exact"
    assert check_unit_compatibility("kph", "km/h") == "exact"
    assert check_unit_compatibility("m/s", "km/h") == "convertible"
    assert check_unit_compatibility("mph", "km/h") == "convertible"

    assert check_unit_compatibility("rpm", "rpm") == "exact"
    assert check_unit_compatibility("rev/min", "rpm") == "exact"
    assert check_unit_compatibility("rps", "rpm") == "convertible"
    assert check_unit_compatibility("rad/s", "rpm") == "convertible"

    # Cross-family or missing units are strictly incompatible
    assert check_unit_compatibility("km/h", "rpm") == "incompatible"
    assert check_unit_compatibility("degC", "km/h") == "incompatible"
    assert check_unit_compatibility("kPa", "rpm") == "incompatible"
    assert check_unit_compatibility("", "km/h") == "incompatible"
    assert check_unit_compatibility("", "rpm") == "incompatible"


def test_j1939_sample_suggestions_rank_canonical_signals_and_never_auto_apply() -> None:
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = DbcToVssMapper(vss)

    report = suggest_mappings_from_dbc_engine(
        vss,
        dbc_engine,
        dbc_ids=[loaded.dbc_id],
        existing_mappings=mapper.list_mappings(),
    )

    # Hard invariant: never silently auto-applies
    assert report.auto_applied is False
    assert report.requires_confirmation is True
    assert mapper.list_mappings() == []

    # Top suggestion for Vehicle.Speed should be CCVS1.WheelBasedVehicleSpeed (SPN 84)
    speed_suggestions = [s for s in report.suggestions if s.vss_path == "Vehicle.Speed"]
    assert len(speed_suggestions) >= 1
    assert speed_suggestions[0].dbc_message == "CCVS1"
    assert speed_suggestions[0].dbc_signal == "WheelBasedVehicleSpeed"
    assert speed_suggestions[0].unit_compatibility == "exact"
    assert speed_suggestions[0].ambiguous is False
    assert speed_suggestions[0].auto_applied is False
    assert speed_suggestions[0].requires_confirmation is True

    # Top suggestion for CombustionEngine.Speed should be EEC1.EngineSpeed (SPN 190)
    rpm_suggestions = [
        s for s in report.suggestions if s.vss_path == "Vehicle.Powertrain.CombustionEngine.Speed"
    ]
    assert len(rpm_suggestions) >= 1
    assert rpm_suggestions[0].dbc_message == "EEC1"
    assert rpm_suggestions[0].dbc_signal == "EngineSpeed"
    assert rpm_suggestions[0].unit_compatibility == "exact"
    assert rpm_suggestions[0].ambiguous is False

    # Incompatible-unit signals (degC, kPa, %, Nm, unitless) must never be suggested
    suggested_names = {s.dbc_signal for s in report.suggestions}
    assert "EngineCoolantTemp" not in suggested_names
    assert "EngineOilPressure" not in suggested_names
    assert "EngineTorqueMode" not in suggested_names
    assert "ReferenceEngineTorque" not in suggested_names

    # Explicit user approval via to_mapping() is required before mapper has any mapping
    mapper.register(rpm_suggestions[0].to_mapping())
    assert len(mapper.list_mappings()) == 1
    assert mapper.list_mappings()[0].vss_path == "Vehicle.Powertrain.CombustionEngine.Speed"


def test_ev_wheel_speed_ambiguity_multiple_dbc_sources_flagged() -> None:
    """All four EV wheel speeds (FL/FR/RL/RR) compete equally for Vehicle.Speed and must be flagged ambiguous."""
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc")

    report = suggest_mappings_from_dbc_engine(vss, dbc_engine, dbc_ids=[loaded.dbc_id])

    assert report.auto_applied is False
    assert "Vehicle.Speed" in report.ambiguous_vss_paths

    wheel_suggestions = [
        s for s in report.suggestions if s.dbc_message == "ABS_WheelSpeeds" and s.vss_path == "Vehicle.Speed"
    ]
    assert len(wheel_suggestions) == 4
    for s in wheel_suggestions:
        assert s.ambiguous is True
        assert s.ambiguity_reason == "multiple_dbc_sources"
        assert len(s.competing_dbc_signals) == 3
        assert s.auto_applied is False


def test_multiple_vss_targets_ambiguity_and_convertible_units() -> None:
    """One DBC signal matching two equally plausible VSS targets must be flagged ambiguous."""
    vss = load_vss_dict(
        {
            "Vehicle": {
                "type": "branch",
                "children": {
                    "Speed": {
                        "type": "sensor",
                        "datatype": "float",
                        "unit": "km/h",
                        "description": "Vehicle speed.",
                    },
                    "Chassis": {
                        "type": "branch",
                        "children": {
                            "Speed": {
                                "type": "sensor",
                                "datatype": "float",
                                "unit": "km/h",
                                "description": "Chassis speed.",
                            }
                        },
                    },
                },
            }
        }
    )

    # A generic "Speed" signal in m/s (convertible to km/h) matches both Vehicle.Speed and Vehicle.Chassis.Speed
    report = suggest_mappings(
        vss,
        [DbcSignalDescriptor(dbc_message="NavMsg", dbc_signal="Speed", unit="m/s")],
    )

    assert report.auto_applied is False
    assert "NavMsg.Speed" in report.ambiguous_dbc_signals
    assert len(report.suggestions) == 2
    for s in report.suggestions:
        assert s.unit_compatibility == "convertible"
        assert s.ambiguous is True
        assert s.ambiguity_reason == "multiple_vss_targets"
        assert len(s.competing_vss_paths) == 1


def test_empty_vss_model_rejected() -> None:
    with pytest.raises(VssMappingError, match="empty VSS model"):
        suggest_mappings(VssModel.empty(), [])


def test_rest_api_suggestions_explicit_mappings_and_evaluate_contract() -> None:
    app = create_app()
    client = TestClient(app)

    # Before VSS model is loaded, suggestions and adding mappings return 400
    assert client.get("/api/vss/suggestions").status_code == 400
    assert (
        client.post(
            "/api/vss/mappings",
            json={
                "dbc_message": "EEC1",
                "dbc_signal": "EngineSpeed",
                "vss_path": "Vehicle.Powertrain.CombustionEngine.Speed",
            },
        ).status_code
        == 400
    )

    # Load sample VSS model and J1939 sample DBC
    assert client.post("/api/vss/load-sample").status_code == 200
    assert (
        client.post(
            "/api/dbc/load-sample",
            json={"sample_name": "j1939_heavy_duty"},
        ).status_code
        == 200
    )

    # GET /api/vss/suggestions is read-only and never auto-applies
    sug_res = client.get("/api/vss/suggestions")
    assert sug_res.status_code == 200
    sug_body = sug_res.json()
    assert sug_body["auto_applied"] is False
    assert sug_body["requires_confirmation"] is True
    assert len(sug_body["suggestions"]) >= 2

    # Confirm zero mappings were auto-applied
    assert client.get("/api/vss/mappings").json() == {"mappings": []}

    # Explicitly approve and register a mapping (user action)
    top_rpm = next(
        s
        for s in sug_body["suggestions"]
        if s["vss_path"] == "Vehicle.Powertrain.CombustionEngine.Speed"
    )
    add_res = client.post(
        "/api/vss/mappings",
        json={
            "dbc_message": top_rpm["dbc_message"],
            "dbc_signal": top_rpm["dbc_signal"],
            "vss_path": top_rpm["vss_path"],
            "source_unit": top_rpm["source_unit"],
        },
    )
    assert add_res.status_code == 200
    assert len(add_res.json()["mappings"]) == 1

    # Suggestion now marks already_mapped=True
    sug_after = client.get("/api/vss/suggestions").json()
    rpm_after = next(
        s
        for s in sug_after["suggestions"]
        if s["dbc_message"] == "EEC1" and s["dbc_signal"] == "EngineSpeed"
    )
    assert rpm_after["already_mapped"] is True

    # Evaluate virtual decoded signals against registered explicit mappings
    eval_res = client.post(
        "/api/vss/evaluate",
        json={
            "dbc_message": "EEC1",
            "signals": {"EngineSpeed": 1850.0},
            "timestamp": 1.25,
        },
    )
    assert eval_res.status_code == 200
    eval_body = eval_res.json()
    assert eval_body["issues"] == []
    assert len(eval_body["samples"]) == 1
    assert eval_body["samples"][0]["vss_path"] == "Vehicle.Powertrain.CombustionEngine.Speed"
    assert eval_body["samples"][0]["value"] == pytest.approx(1850.0)
    assert eval_body["samples"][0]["unit"] == "rpm"

    # GET /api/vss/values returns clean virtual snapshot
    val_res = client.get("/api/vss/values")
    assert val_res.status_code == 200
    assert val_res.json()["loaded"] is True
    assert val_res.json()["mapping_count"] == 1

    # Delete mapping explicitly
    del_res = client.delete(
        "/api/vss/mappings",
        params={
            "dbc_message": "EEC1",
            "dbc_signal": "EngineSpeed",
            "vss_path": "Vehicle.Powertrain.CombustionEngine.Speed",
        },
    )
    assert del_res.status_code == 200
    assert del_res.json() == {"removed": True, "mappings": []}


def test_evaluate_and_values_handle_j1939_spn190_invalid_bands_and_clear_stale_samples() -> None:
    """Regression #1208+#1206: evaluate and values reject SPN 190 invalid bands and clear stale samples."""
    app = create_app()
    client = TestClient(app)

    assert client.post("/api/vss/load-sample").status_code == 200
    assert (
        client.post(
            "/api/vss/mappings",
            json={
                "dbc_message": "EEC1",
                "dbc_signal": "EngineSpeed",
                "vss_path": "Vehicle.Powertrain.CombustionEngine.Speed",
                "source_unit": "rpm",
            },
        ).status_code
        == 200
    )

    # POST /api/vss/evaluate rejects 8191.875 (0xFFFF), 8128.0 (0xFE00), 8032.0 (0xFB00), and missing
    for val, expected_code in (
        (8191.875, "j1939_unavailable"),
        (8128.0, "j1939_error"),
        (8032.0, "j1939_reserved"),
    ):
        res = client.post(
            "/api/vss/evaluate",
            json={"dbc_message": "EEC1", "signals": {"EngineSpeed": val}, "timestamp": 2.0},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["samples"] == []
        assert len(body["issues"]) == 1
        assert body["issues"][0]["code"] == expected_code

    res_missing = client.post(
        "/api/vss/evaluate",
        json={"dbc_message": "EEC1", "signals": {}, "timestamp": 2.1},
    )
    assert res_missing.status_code == 200
    assert res_missing.json()["samples"] == []
    assert res_missing.json()["issues"][0]["code"] == "missing_signal"

    # GET /api/vss/values must not return a stale valid sample after a newer invalid/unavailable frame
    eec1_id = build_j1939_id(pgn=61444, sa=0x00, priority=3)
    j1939_info = decode_j1939_id(eec1_id)

    def _eec1_frame(seq: int, ts: float, rpm: float | None, data_hex: str, dlc: int = 8) -> CanFrameRecord:
        sigs = (
            {
                "EngineSpeed": DecodedSignalValue(
                    raw=rpm,
                    value=rpm,
                    unit="rpm",
                    spn=190,
                )
            }
            if rpm is not None
            else {}
        )
        return CanFrameRecord(
            seq=seq,
            timestamp=ts,
            rel_time=ts,
            dt=0.02,
            channel="CAN1",
            direction="Rx",
            arbitration_id=eec1_id,
            id_hex=f"0x{eec1_id:08X}",
            frame_type="Ext",
            is_extended=True,
            dlc=dlc,
            data_hex=data_hex,
            data_ascii="........",
            message_name="EEC1",
            sender="Engine_ECU",
            signals=sigs,
            j1939=j1939_info,
        )

    # 1. Valid frame -> valid sample
    app.state.coordinator._recent_frames.append(
        _eec1_frame(1, 10.0, 1850.0, "00 00 00 D0 39 00 00 00")
    )
    val1 = client.get("/api/vss/values").json()
    assert len(val1["samples"]) == 1
    assert val1["samples"][0]["value"] == pytest.approx(1850.0)
    assert val1["issues"] == []

    # 2. Newer 0xFFFF unavailable frame -> stale 1850.0 sample MUST be evicted
    app.state.coordinator._recent_frames.append(
        _eec1_frame(2, 10.02, 8191.875, "00 00 00 FF FF 00 00 00")
    )
    val2 = client.get("/api/vss/values").json()
    assert val2["samples"] == []
    assert len(val2["issues"]) == 1
    assert val2["issues"][0]["code"] == "j1939_unavailable"

    # 3. Newer valid frame -> recovers cleanly
    app.state.coordinator._recent_frames.append(
        _eec1_frame(3, 10.04, 2100.0, "00 00 00 A0 41 00 00 00")
    )
    val3 = client.get("/api/vss/values").json()
    assert len(val3["samples"]) == 1
    assert val3["samples"][0]["value"] == pytest.approx(2100.0)
    assert val3["issues"] == []

    # 4. Newer truncated EEC1 frame (<5 bytes) -> evicts valid sample and reports missing_signal
    app.state.coordinator._recent_frames.append(
        _eec1_frame(4, 10.06, 0.0, "00 00 00 00", dlc=4)
    )
    val4 = client.get("/api/vss/values").json()
    assert val4["samples"] == []
    assert len(val4["issues"]) == 1
    assert val4["issues"][0]["code"] == "missing_signal"


def test_model_replacement_revalidates_mappings_and_preserves_on_failed_load() -> None:
    """Regression #1208: replacing VSS model drops stale mappings without 500; failed load preserves state."""
    app = create_app()
    client = TestClient(app)

    assert client.post("/api/vss/load-sample").status_code == 200
    assert (
        client.post(
            "/api/vss/mappings",
            json={
                "dbc_message": "CCVS1",
                "dbc_signal": "WheelBasedVehicleSpeed",
                "vss_path": "Vehicle.Speed",
                "source_unit": "km/h",
            },
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/vss/mappings",
            json={
                "dbc_message": "EEC1",
                "dbc_signal": "EngineSpeed",
                "vss_path": "Vehicle.Powertrain.CombustionEngine.Speed",
                "source_unit": "rpm",
            },
        ).status_code
        == 200
    )
    assert len(client.get("/api/vss/mappings").json()["mappings"]) == 2

    # Failed POST /api/vss/load must return 400 and preserve existing model and both mappings
    bad_load = client.post("/api/vss/load", json={"content": {"Vehicle": {"type": "invalid"}}})
    assert bad_load.status_code == 400
    assert len(client.get("/api/vss/mappings").json()["mappings"]) == 2
    assert client.get("/api/vss/model").json()["signal_count"] == 2

    # Valid POST /api/vss/load with Vehicle.Speed-only model drops stale CombustionEngine.Speed mapping
    speed_only_model = {
        "Vehicle": {
            "type": "branch",
            "description": "Vehicle root",
            "children": {
                "Speed": {
                    "type": "sensor",
                    "datatype": "float",
                    "unit": "km/h",
                    "description": "Vehicle speed.",
                }
            },
        }
    }
    ok_load = client.post("/api/vss/load", json={"content": speed_only_model})
    assert ok_load.status_code == 200
    remaining = client.get("/api/vss/mappings").json()["mappings"]
    assert len(remaining) == 1
    assert remaining[0]["vss_path"] == "Vehicle.Speed"

    # Both /api/vss/values and /api/vss/evaluate return 200 (never 500)
    vals_res = client.get("/api/vss/values")
    assert vals_res.status_code == 200
    assert vals_res.json()["mapping_count"] == 1

    eval_speed = client.post(
        "/api/vss/evaluate",
        json={"dbc_message": "CCVS1", "signals": {"WheelBasedVehicleSpeed": 72.5}},
    )
    assert eval_speed.status_code == 200
    assert eval_speed.json()["samples"][0]["value"] == pytest.approx(72.5)

    eval_stale = client.post(
        "/api/vss/evaluate",
        json={"dbc_message": "EEC1", "signals": {"EngineSpeed": 1500.0}},
    )
    assert eval_stale.status_code == 200
    assert eval_stale.json() == {"samples": [], "issues": []}


def test_suggestions_exclude_unsupported_units_and_datatypes() -> None:
    """Regression #1208: suggestions only offer unit/datatype conversions supported by converter/mapper."""
    vss = load_vss_dict(
        {
            "Vehicle": {
                "type": "branch",
                "children": {
                    "Speed": {
                        "type": "sensor",
                        "datatype": "float",
                        "unit": "km/h",
                        "description": "Vehicle speed.",
                    },
                    "SpeedHistory": {
                        "type": "sensor",
                        "datatype": "float[]",
                        "unit": "km/h",
                        "description": "Array datatype not supported by scalar converter.",
                    },
                    "EngineTemp": {
                        "type": "sensor",
                        "datatype": "float",
                        "unit": "celsius",
                        "description": "Temperature unit not supported by speed/RPM converter.",
                    },
                    "BrakeActive": {
                        "type": "sensor",
                        "datatype": "boolean",
                        "description": "Boolean datatype not supported by speed/RPM converter.",
                    },
                    "VIN": {
                        "type": "attribute",
                        "datatype": "string",
                        "description": "String datatype not supported by speed/RPM converter.",
                    },
                },
            }
        }
    )

    signals = [
        DbcSignalDescriptor(dbc_message="Chassis", dbc_signal="VehicleSpeed", unit="km/h"),
        DbcSignalDescriptor(dbc_message="Chassis", dbc_signal="SpeedHistory", unit="km/h"),
        DbcSignalDescriptor(dbc_message="ET1", dbc_signal="EngineTemp", unit="degC"),
        DbcSignalDescriptor(dbc_message="Brake", dbc_signal="BrakeActive", unit=""),
        DbcSignalDescriptor(dbc_message="Ident", dbc_signal="VIN", unit=""),
    ]
    report = suggest_mappings(vss, signals)

    suggested_paths = {s.vss_path for s in report.suggestions}
    assert suggested_paths == {"Vehicle.Speed"}
    assert "Vehicle.SpeedHistory" not in suggested_paths
    assert "Vehicle.EngineTemp" not in suggested_paths
    assert "Vehicle.BrakeActive" not in suggested_paths
    assert "Vehicle.VIN" not in suggested_paths


def test_evaluate_handles_invalid_nested_signal_payloads_and_nonfinite_timestamps() -> None:
    """Regression #1208: nested null/list signal payloads return explicit issues (never 500) and invalid timestamps return 400."""
    app = create_app()
    client = TestClient(app)

    assert client.post("/api/vss/load-sample").status_code == 200
    assert (
        client.post(
            "/api/vss/mappings",
            json={
                "dbc_message": "EEC1",
                "dbc_signal": "EngineSpeed",
                "vss_path": "Vehicle.Powertrain.CombustionEngine.Speed",
                "source_unit": "rpm",
            },
        ).status_code
        == 200
    )

    # Nested null value -> explicit missing_signal issue, no fabricated RPM, no 500
    for entry in ({"value": None}, {"value": None, "label": "1800"}):
        res_null = client.post(
            "/api/vss/evaluate",
            json={"dbc_message": "EEC1", "signals": {"EngineSpeed": entry}},
        )
        assert res_null.status_code == 200
        body_null = res_null.json()
        assert body_null["samples"] == []
        assert len(body_null["issues"]) == 1
        assert body_null["issues"][0]["code"] == "missing_signal"

    # Nested list / dict / bool values -> explicit invalid_type issue, no 500
    for bad_val in ([], {"nested": 1}, True):
        res_bad = client.post(
            "/api/vss/evaluate",
            json={"dbc_message": "EEC1", "signals": {"EngineSpeed": {"value": bad_val}}},
        )
        assert res_bad.status_code == 200
        body_bad = res_bad.json()
        assert body_bad["samples"] == []
        assert len(body_bad["issues"]) == 1
        assert body_bad["issues"][0]["code"] == "invalid_type"

    # Non-finite or non-numeric timestamps return 400 and preserve registered mappings
    for bad_ts in ("not-a-number", True, False, 10**400):
        res_ts = client.post(
            "/api/vss/evaluate",
            json={
                "dbc_message": "EEC1",
                "signals": {"EngineSpeed": 1500.0},
                "timestamp": bad_ts,
            },
        )
        assert res_ts.status_code == 400

    # Raw JSON with NaN / Infinity timestamp also returns 400
    for raw_json in (
        '{"dbc_message":"EEC1","signals":{"EngineSpeed":1500.0},"timestamp":NaN}',
        '{"dbc_message":"EEC1","signals":{"EngineSpeed":1500.0},"timestamp":Infinity}',
    ):
        res_nf = client.post(
            "/api/vss/evaluate",
            content=raw_json,
            headers={"Content-Type": "application/json"},
        )
        assert res_nf.status_code == 400

    # State preserved: mapping is still registered and valid evaluation still succeeds
    assert len(client.get("/api/vss/mappings").json()["mappings"]) == 1
    res_ok = client.post(
        "/api/vss/evaluate",
        json={"dbc_message": "EEC1", "signals": {"EngineSpeed": 1500.0}, "timestamp": 12.5},
    )
    assert res_ok.status_code == 200
    assert res_ok.json()["samples"][0]["value"] == pytest.approx(1500.0)
    assert res_ok.json()["samples"][0]["timestamp"] == pytest.approx(12.5)
