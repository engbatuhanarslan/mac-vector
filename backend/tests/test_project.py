"""Portable project round trips never touch the CAN driver."""
from copy import deepcopy
from unittest.mock import Mock

import can
import pytest
from fastapi.testclient import TestClient
from macvector.api.server import create_app


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)
    factory = Mock(side_effect=AssertionError("Project handling must not open hardware"))
    monkeypatch.setattr(can, "Bus", factory)
    app = create_app(recordings_dir=tmp_path)
    with TestClient(app) as client:
        yield client, app.state.coordinator
    factory.assert_not_called()


def test_roundtrip_with_custom_dbc_and_tx(workspace):
    client, coordinator = workspace
    dbc = client.post("/api/dbc/upload-text", json={
        "filename": "rpm.dbc", "bind_channel": "CAN1",
        "content": 'VERSION ""\nNS_ :\nBS_:\nBU_: ECU\nBO_ 520 Motor: 8 ECU\n'
                   ' SG_ Speed : 0|16@1+ (1,0) [0|65535] "rpm" Vector__XXX\n',
    }).json()
    message = client.post("/api/transmit/messages", json={
        "channel": "CAN1", "mode": "signals", "dbc_id": dbc["dbc_id"], "arbitration_id": 520,
        "signal_values": {"Speed": 321}, "periodic": True, "period_ms": 200,
    }).json()
    project = client.get("/api/project").json()
    assert project["version"] == 2
    assert len(project["databases"]) == 3
    assert project["tx_messages"] == [message]
    assert "active" not in message
    assert client.delete("/api/transmit/messages/" + message["id"]).is_success
    coordinator.remove_dbc(dbc["dbc_id"])
    project["channels"][0].update(interface="pcan", hardware_channel="PCAN_USBBUS1", bitrate=250000)
    restored = client.post("/api/project", json=project)
    assert restored.is_success, restored.text
    state = restored.json()
    assert not state["status"]["running"]
    assert state["configs"]["CAN1"]["bitrate"] == 250000
    assert dbc["dbc_id"] in state["configs"]["CAN1"]["dbc_ids"]
    assert state["details"][dbc["dbc_id"]]["messages"][0]["name"] == "Motor"
    assert client.get("/api/transmit/messages").json() == [message]
    assert client.get("/api/transmit/jobs").json() == []


def test_invalid_import_is_atomic(workspace):
    client, _ = workspace
    original = client.get("/api/project").json()
    for modify in (
        lambda p: p.update(version=999),
        lambda p: p["databases"][0].update(content="malformed"),
        lambda p: p["channels"][0].update(dbc_ids=["missing"]),
        lambda p: p["channels"].append(p["channels"][0]),
        lambda p: p.update(tx_messages=[{"id": "unknown", "arbitration_id": 99999}]),
    ):
        changed = deepcopy(original)
        changed["channels"][0]["bitrate"] = 125000
        modify(changed)
        assert client.post("/api/project", json=changed).is_client_error
        assert client.get("/api/project").json() == original


def test_block_active_workspace(workspace):
    client, coordinator = workspace
    project = client.get("/api/project").json()
    for target, flag in [(coordinator, "running"), (coordinator.logger.status, "active"),
                         (coordinator.replayer.status, "active")]:
        setattr(target, flag, True)
        try:
            assert client.post("/api/project", json=project).status_code == 409
        finally:
            setattr(target, flag, False)


def test_version_1_project_still_opens_without_starting_jobs(workspace):
    client, _ = workspace
    project = client.get("/api/project").json()
    v1_project = deepcopy(project)
    v1_project["version"] = 1
    v1_project["channels"][0]["bitrate"] = 125000

    res = client.post("/api/project", json=v1_project)
    assert res.is_success, res.text
    state = res.json()
    assert state["configs"]["CAN1"]["bitrate"] == 125000
    assert state["status"]["running"] is False
    assert state["status"]["recording"] is False
    assert state["status"]["replaying"] is False
    assert client.get("/api/transmit/jobs").json() == []
