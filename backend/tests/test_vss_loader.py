"""Tests for the minimal local COVESA VSS model loader (#1202)."""

from __future__ import annotations

from pathlib import Path
import json

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.vss import (
    VSS_LICENSE,
    VSS_PINNED_VERSION,
    VssModel,
    VssModelError,
    load_default_sample_vss,
    load_vss_dict,
    load_vss_file,
    load_vss_json,
)


def test_load_default_sample_vss_validates_both_sample_paths() -> None:
    model = load_default_sample_vss()
    assert model.loaded is True
    assert model.is_empty is False
    assert model.version == VSS_PINNED_VERSION == "v6.1"
    assert model.license == VSS_LICENSE == "MPL-2.0"

    # 1. Vehicle.Speed
    speed = model.require_signal("Vehicle.Speed")
    assert speed.path == "Vehicle.Speed"
    assert speed.name == "Speed"
    assert speed.type == "sensor"
    assert speed.datatype == "float"
    assert speed.unit == "km/h"
    assert speed.description == "Vehicle speed."
    assert speed.parent_path == "Vehicle"

    # 2. Vehicle.Powertrain.CombustionEngine.Speed
    rpm = model.require_signal("Vehicle.Powertrain.CombustionEngine.Speed")
    assert rpm.path == "Vehicle.Powertrain.CombustionEngine.Speed"
    assert rpm.name == "Speed"
    assert rpm.type == "sensor"
    assert rpm.datatype == "float"
    assert rpm.unit == "rpm"
    assert rpm.description == "Engine speed measured as rotations per minute."
    assert rpm.parent_path == "Vehicle.Powertrain.CombustionEngine"

    # Tree and snapshot checks
    snapshot = model.to_snapshot()
    assert snapshot.loaded is True
    assert snapshot.node_count == 5  # Vehicle, Speed, Powertrain, CombustionEngine, Speed
    assert snapshot.signal_count == 2
    assert [r.path for r in snapshot.roots] == ["Vehicle"]
    assert {s.path for s in snapshot.signals} == {
        "Vehicle.Speed",
        "Vehicle.Powertrain.CombustionEngine.Speed",
    }

    # Search helper
    speed_matches = model.search("rpm")
    assert [n.path for n in speed_matches] == ["Vehicle.Powertrain.CombustionEngine.Speed"]


def test_empty_model_state() -> None:
    model = VssModel.empty()
    assert model.loaded is False
    assert model.is_empty is True
    assert model.has_path("Vehicle.Speed") is False
    assert model.get_node("Vehicle.Speed") is None
    assert model.list_nodes() == []
    assert model.list_signals() == []
    assert model.to_tree() == []

    snapshot = model.to_snapshot()
    assert snapshot.loaded is False
    assert snapshot.node_count == 0
    assert snapshot.signal_count == 0
    assert snapshot.roots == []
    assert snapshot.signals == []

    with pytest.raises(KeyError):
        model.require_signal("Vehicle.Speed")


def test_require_signal_rejects_branch() -> None:
    model = load_default_sample_vss()
    with pytest.raises(VssModelError, match="branch"):
        model.require_signal("Vehicle.Powertrain")


@pytest.mark.parametrize(
    ("payload", "match"),
    [
        ({}, "non-empty JSON object"),
        ([], "non-empty JSON object"),
        ("not-an-object", "non-empty JSON object"),
        ({"Vehicle": "not-a-dict"}, "must be a JSON object"),
        ({"Vehicle": {"description": "missing type"}}, "missing or invalid type"),
        ({"Vehicle": {"type": "unknown"}}, "missing or invalid type"),
        ({"Vehicle": {"type": "branch", "datatype": "float"}}, "must not define a datatype"),
        ({"Vehicle": {"type": "branch", "children": []}}, "JSON object for 'children'"),
        (
            {"Vehicle": {"type": "branch", "children": {"Speed": {"type": "sensor"}}}},
            "missing or unsupported datatype",
        ),
        (
            {
                "Vehicle": {
                    "type": "branch",
                    "children": {"Speed": {"type": "sensor", "datatype": "decimal128"}},
                }
            },
            "missing or unsupported datatype",
        ),
        (
            {
                "Vehicle": {
                    "type": "branch",
                    "children": {
                        "Speed": {
                            "type": "sensor",
                            "datatype": "float",
                            "children": {},
                        }
                    },
                }
            },
            "must not define 'children'",
        ),
        (
            {
                "Vehicle": {
                    "type": "branch",
                    "children": {
                        "Speed": {
                            "type": "sensor",
                            "datatype": "float",
                            "unit": 123,
                        }
                    },
                }
            },
            "invalid unit",
        ),
        (
            {
                "Vehicle": {
                    "type": "branch",
                    "children": {
                        "Speed": {
                            "type": "sensor",
                            "datatype": "float",
                            "min": 100,
                            "max": 10,
                        }
                    },
                }
            },
            "min .* > max",
        ),
        (
            {"Bad.Name": {"type": "branch", "children": {}}},
            "must not contain '.'",
        ),
        (
            {"Bad Name": {"type": "branch", "children": {}}},
            "must not contain '.' or whitespace",
        ),
    ],
)
def test_load_vss_dict_rejects_malformed_inputs(payload: object, match: str) -> None:
    with pytest.raises(VssModelError, match=match):
        load_vss_dict(payload)


def test_load_vss_json_and_file_errors(tmp_path: Path) -> None:
    with pytest.raises(VssModelError, match="non-empty string"):
        load_vss_json("   ")

    with pytest.raises(VssModelError, match="Malformed VSS JSON"):
        load_vss_json("{not valid json")

    missing = tmp_path / "does_not_exist.json"
    with pytest.raises(VssModelError, match="not found"):
        load_vss_file(missing)

    bad_file = tmp_path / "bad.json"
    bad_file.write_text(json.dumps({"Vehicle": {"type": "sensor"}}), encoding="utf-8")
    with pytest.raises(VssModelError, match="missing or unsupported datatype"):
        load_vss_file(bad_file)


def test_vss_rest_api_endpoints(tmp_path: Path) -> None:
    app = create_app(recordings_dir=tmp_path)
    with TestClient(app) as client:
        # Initial explicit empty state
        res = client.get("/api/vss/model")
        assert res.status_code == 200
        body = res.json()
        assert body["loaded"] is False
        assert body["node_count"] == 0
        assert body["roots"] == []

        # Missing node returns 404
        res = client.get("/api/vss/nodes/Vehicle.Speed")
        assert res.status_code == 404

        # Load bundled sample
        res = client.post("/api/vss/load-sample")
        assert res.status_code == 200
        sample = res.json()
        assert sample["loaded"] is True
        assert sample["version"] == "v6.1"
        assert sample["signal_count"] == 2

        # Query both sample paths via REST
        res = client.get("/api/vss/nodes/Vehicle.Speed")
        assert res.status_code == 200
        assert res.json()["unit"] == "km/h"
        assert res.json()["datatype"] == "float"

        res = client.get("/api/vss/nodes/Vehicle.Powertrain.CombustionEngine.Speed")
        assert res.status_code == 200
        assert res.json()["unit"] == "rpm"
        assert res.json()["datatype"] == "float"

        # Malformed custom load returns 400 and preserves previously loaded model
        res = client.post("/api/vss/load", json={"content": "{broken"})
        assert res.status_code == 400
        assert client.get("/api/vss/model").json()["loaded"] is True

        # Clear back to empty state
        res = client.delete("/api/vss/model")
        assert res.status_code == 200
        assert res.json()["loaded"] is False
        assert res.json()["roots"] == []
