"""A physical bus only transmits what the user has confirmed. Every bus here is a mock."""

from pathlib import Path
from unittest.mock import Mock

import can
from can.interfaces.pcan.basic import PCAN_ERROR_OK
from can.interfaces.virtual import VirtualBus
from fastapi.testclient import TestClient
import pytest

from _tx_confirm import confirm, send_confirmed
from macvector.api.server import create_app
from macvector.can_bus import tx_confirmation
from macvector.can_bus.tx_confirmation import TxConfirmationError, TxConfirmations


FRAME = {"channel": "CAN1", "arbitration_id": 0x123, "data_hex": "AA 42"}
CYCLIC = {**FRAME, "periodic": True, "period_ms": 1000}


@pytest.fixture
def make_bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)
    opened: list[TestClient] = []
    bus = Mock()  # Every connection opens a new device and records its writes here.

    def open_bus(**_kwargs: object) -> VirtualBus:
        device = VirtualBus(channel=str(tmp_path))
        device.status = Mock(return_value=PCAN_ERROR_OK)
        device.send = bus.send
        return device

    monkeypatch.setattr(can, "Bus", open_bus)

    def make(interface: str = "pcan", **channel: object):
        app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
        client = TestClient(app, raise_server_exceptions=False)
        client.__enter__()
        opened.append(client)
        client.post("/api/channels", json={"id": "CAN2", "enabled": False}).raise_for_status()
        client.post("/api/channels", json={
            "id": "CAN1", "interface": interface, "hardware_channel": "MOCK1",
            "bitrate": 500000, "simulator_profile": "none", **channel,
        }).raise_for_status()
        started = client.post("/api/measurement/start").json()
        assert started["channels"]["CAN1"]["status"] == "connected"
        return client, bus

    yield make
    for client in opened:
        client.__exit__(None, None, None)


@pytest.fixture
def bench(make_bench):
    return make_bench()


def send(client, payload, token=None):
    return client.post("/api/transmit/send", json={**payload, "confirmation_token": token})


def assert_refused(response, bus):
    assert response.status_code == 409, response.text
    assert "confirm" in response.json()["detail"].lower()
    bus.send.assert_not_called()


@pytest.mark.parametrize("payload", [FRAME, CYCLIC])
@pytest.mark.parametrize("token", [None, "", "guessed"])
def test_send_without_a_confirmation_is_refused(bench, payload, token):
    client, bus = bench
    assert_refused(send(client, payload, token), bus)
    assert client.get("/api/transmit/jobs").json() == []


@pytest.mark.parametrize("interface", ["pcan", "slcan", "socketcan", "kvaser", "vector"])
def test_every_hardware_interface_needs_a_confirmation(make_bench, interface):
    client, bus = make_bench(interface)
    assert_refused(send(client, FRAME), bus)
    assert send_confirmed(client, FRAME).status_code == 200
    bus.send.assert_called_once()


@pytest.mark.parametrize("interface", ["virtual", "udp_multicast"])
def test_simulated_buses_need_no_confirmation(make_bench, interface):
    client, bus = make_bench(interface)
    assert send(client, FRAME).status_code == 200
    bus.send.assert_called_once()
    assert client.post("/api/transmit/confirm", json=FRAME).is_client_error


def test_confirming_sends_nothing_and_works_once(bench):
    client, bus = bench
    token = confirm(client, FRAME)
    bus.send.assert_not_called()
    assert send(client, FRAME, token).status_code == 200
    assert send(client, FRAME, token).status_code == 409
    bus.send.assert_called_once()


@pytest.mark.parametrize("change", [
    {"data_hex": "AA 43"},
    {"arbitration_id": 0x124},
    {"is_extended": True},
    {"periodic": True, "period_ms": 1000},
])
def test_confirmation_covers_the_exact_message(bench, change):
    client, bus = bench
    token = confirm(client, FRAME)
    assert_refused(send(client, {**FRAME, **change}, token), bus)
    # The failed attempt used it up.
    assert_refused(send(client, FRAME, token), bus)


def test_confirmation_covers_the_period(bench):
    client, bus = bench
    token = confirm(client, CYCLIC)
    assert_refused(send(client, {**CYCLIC, "period_ms": 10}, token), bus)


def test_confirmation_does_not_survive_a_restart(bench):
    client, bus = bench
    token = confirm(client, FRAME)
    client.post("/api/measurement/stop").raise_for_status()
    client.post("/api/measurement/start").raise_for_status()
    assert_refused(send(client, FRAME, token), bus)


def test_confirmation_does_not_survive_a_reconnect(bench):
    client, bus = bench
    token = confirm(client, FRAME)
    client.post("/api/channels/CAN1/reconnect").raise_for_status()
    assert_refused(send(client, FRAME, token), bus)


def test_confirmation_expires(bench, monkeypatch):
    client, bus = bench
    monkeypatch.setattr(tx_confirmation, "CONFIRMATION_TTL_S", 0.0)
    assert_refused(send(client, FRAME, confirm(client, FRAME)), bus)


def test_saved_message_needs_its_own_confirmation(bench):
    client, bus = bench
    row = client.post("/api/transmit/messages", json={**FRAME, "name": "Lamp"}).json()
    url = f"/api/transmit/messages/{row['id']}"
    assert_refused(client.post(f"{url}/start"), bus)
    # A quick send confirmation does not start the saved message.
    quick = {"confirmation_token": confirm(client, FRAME)}
    assert_refused(client.post(f"{url}/start", json=quick), bus)
    grant = client.post(f"{url}/confirm").json()
    assert grant["expires_in_s"] > 0
    assert client.post(f"{url}/start", json=grant).status_code == 200
    bus.send.assert_called_once()


def test_editing_a_saved_message_cancels_its_confirmation(bench):
    client, bus = bench
    draft = {**FRAME, "name": "Lamp"}
    row = client.post("/api/transmit/messages", json=draft).json()
    url = f"/api/transmit/messages/{row['id']}"
    grant = client.post(f"{url}/confirm").json()
    client.put(url, json={**draft, "data_hex": "FF FF"}).raise_for_status()
    assert_refused(client.post(f"{url}/start", json=grant), bus)


def test_confirmation_does_not_open_a_listen_only_or_stopped_channel(make_bench):
    client, bus = make_bench(listen_only=True)
    response = client.post("/api/transmit/confirm", json=FRAME)
    assert response.is_client_error and "listen-only" in response.json()["detail"]
    client.post("/api/measurement/stop").raise_for_status()
    client.post("/api/channels", json={
        "id": "CAN1", "interface": "pcan", "hardware_channel": "MOCK1", "bitrate": 500000,
    }).raise_for_status()
    response = client.post("/api/transmit/confirm", json=FRAME)
    assert response.is_client_error and "not connected" in response.json()["detail"]
    bus.send.assert_not_called()


def test_pending_confirmations_are_bounded():
    pending, transport = TxConfirmations(), object()
    first = pending.issue(transport, (1,))
    newest = ""
    for _ in range(tx_confirmation.MAX_PENDING_CONFIRMATIONS):
        newest = pending.issue(transport, (1,))
    with pytest.raises(TxConfirmationError):
        pending.consume(first, transport, (1,))
    pending.consume(newest, transport, (1,))
