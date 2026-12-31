"""Other sites and programs cannot use the local API, over HTTP or WebSocket."""

import os
from pathlib import Path
import subprocess
import sys

from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from macvector.api.server import create_app

SERVER = Path(__file__).resolve().parents[1] / "macvector_server.py"
BASE = "http://127.0.0.1:8765"
DEV_ORIGIN = "http://127.0.0.1:5173"
TOKEN = "launch-token"
DBC = {"filename": "x.dbc", "content": 'VERSION ""\n', "bind_channel": "CAN1"}


@pytest.fixture
def make_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)
    monkeypatch.delenv("MACVECTOR_ALLOWED_HOSTS")

    def make(*, token: str = "", origins: str = "", hosts: str = "", static: Path | None = None):
        monkeypatch.setenv("MACVECTOR_API_TOKEN", token)
        monkeypatch.setenv("MACVECTOR_ALLOWED_ORIGINS", origins)
        monkeypatch.setenv("MACVECTOR_ALLOWED_HOSTS", hosts)
        app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path / "rec", static_dir=static)
        return TestClient(app, base_url=BASE)

    return make


def ws_opens(client: TestClient, headers: dict[str, str]) -> bool:
    try:
        with client.websocket_connect("ws://127.0.0.1:8765/ws/stream", headers=headers) as ws:
            ws.receive_json()
            return True
    except WebSocketDisconnect as exc:
        assert exc.code == 1008
        return False


@pytest.mark.parametrize("headers", [
    {},
    {"host": "localhost:8765"},
    {"host": "[::1]:8765"},
    {"origin": BASE, "sec-fetch-site": "same-origin"},
    {"sec-fetch-site": "none"},
])
def test_the_own_workspace_is_accepted(make_client, headers):
    client = make_client()
    assert client.get("/api/health", headers=headers).status_code == 200
    assert ws_opens(client, headers)


@pytest.mark.parametrize("headers", [
    {"host": "attacker.example:8765"},
    {"host": "127.0.0.1.attacker.example"},
    {"host": "127.0.0.1@attacker.example"},
    {"host": "attacker.example", "origin": "http://attacker.example"},
    {"host": ""},
    {"origin": "https://attacker.example"},
    {"origin": "null"},
    {"origin": "http://127.0.0.1:3000"},
    {"origin": "http://localhost:8765"},  # Not the host that was asked for.
    {"sec-fetch-site": "cross-site"},
    {"sec-fetch-site": "same-site"},
])
def test_other_sites_are_refused(make_client, headers):
    client = make_client()
    assert client.get("/api/health", headers=headers).status_code == 403
    assert client.post("/api/measurement/start", headers=headers).status_code == 403
    assert not client.app.state.coordinator.running
    assert not ws_opens(client, headers)


def test_repeated_security_headers_are_refused(make_client):
    client = make_client()
    for name, good, bad in [
        ("host", "127.0.0.1:8765", "attacker.example"),
        ("origin", BASE, "https://attacker.example"),
    ]:
        assert client.get("/api/health", headers=[(name, good), (name, bad)]).status_code == 403


def test_a_refused_request_gets_no_cors_headers(make_client):
    for origins in ("", DEV_ORIGIN):
        response = make_client(origins=origins).get(
            "/api/health", headers={"origin": "https://attacker.example"}
        )
        assert response.status_code == 403
        assert not [name for name in response.headers if name.startswith("access-control")]


def test_a_simple_cross_site_post_changes_nothing(make_client):
    client = make_client()
    before = client.get("/api/dbc").json()
    response = client.post(
        "/api/dbc/upload-text", json=DBC, headers={"origin": "https://attacker.example"}
    )
    assert response.status_code == 403
    assert client.get("/api/dbc").json() == before
    assert client.post("/api/dbc/upload-text", json=DBC).status_code == 200
    assert client.get("/api/dbc").json() != before


@pytest.mark.parametrize("sent", [None, "", "wrong", TOKEN + "x"])
def test_the_launch_token_is_required_everywhere(make_client, tmp_path, sent):
    static = tmp_path / "static"
    static.mkdir()
    (static / "index.html").write_text("workspace")
    client = make_client(token=TOKEN, static=static)
    headers = {} if sent is None else {"x-macvector-token": sent}
    for path in ("/", "/api/health", "/openapi.json", "/missing"):
        assert client.get(path, headers=headers).status_code == 401
    assert not ws_opens(client, headers)

    allowed = {"x-macvector-token": TOKEN}
    assert client.get("/", headers=allowed).text == "workspace"
    assert client.get("/api/health", headers=allowed).status_code == 200
    assert ws_opens(client, allowed)
    # The token does not open the API to other sites.
    foreign = {**allowed, "origin": "https://attacker.example"}
    assert client.get("/api/health", headers=foreign).status_code == 403


def test_the_dev_server_origin_can_be_allowed(make_client):
    client = make_client(token=TOKEN, origins=DEV_ORIGIN)
    dev = {"origin": DEV_ORIGIN, "sec-fetch-site": "same-site"}
    preflight = {
        **dev,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
    }
    answer = client.options("/api/transmit/send", headers=preflight)
    assert answer.status_code == 200
    assert answer.headers["access-control-allow-origin"] == DEV_ORIGIN
    assert client.get("/api/health", headers=dev).status_code == 401
    accepted = client.get("/api/health", headers={**dev, "x-macvector-token": TOKEN})
    assert accepted.status_code == 200
    assert accepted.headers["access-control-allow-origin"] == DEV_ORIGIN
    assert ws_opens(client, {**dev, "x-macvector-token": TOKEN})


def test_extra_hosts_can_be_allowed(make_client):
    client = make_client(hosts="bench.local")
    assert client.get("/api/health", headers={"host": "bench.local:9000"}).status_code == 200
    assert client.get("/api/health", headers={"host": "other.local"}).status_code == 403


@pytest.mark.parametrize("host", ["0.0.0.0", "", "192.0.2.1"])
def test_the_server_does_not_listen_on_the_network_without_a_token(host):
    env = {key: value for key, value in os.environ.items() if key != "MACVECTOR_API_TOKEN"}
    result = subprocess.run(
        [sys.executable, str(SERVER), "--host", host, "--port", "0"],
        env=env, capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 2
    assert "MACVECTOR_API_TOKEN" in result.stderr
