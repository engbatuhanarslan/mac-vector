"""Tests for name- and unit-compatible DBC-to-VSS mapping suggestions (#1208)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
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
