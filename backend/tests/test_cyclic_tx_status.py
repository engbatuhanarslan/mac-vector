"""Exercise PCAN status and TX failure paths via the API, with no physical bus."""

from itertools import chain, repeat
from pathlib import Path
import time
from unittest.mock import Mock

import can
from can.interfaces.pcan.basic import PCAN_ERROR_BUSHEAVY, PCAN_ERROR_BUSOFF, PCAN_ERROR_OK
from can.interfaces.virtual import VirtualBus
from fastapi.testclient import TestClient
import pytest

from _tx_confirm import send_confirmed
from macvector.api.server import create_app


FRAME = dict(channel="CAN1", arbitration_id=0x123456, is_extended=True, data_hex="AA 42")
QUEUE_FULL = "Failed to send: The transmit queue is full"


@pytest.fixture
def bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Exercise the real notifier and scheduler but replace the entire driver factory.
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)
    with VirtualBus(channel=str(tmp_path)) as bus:
        bus.status = Mock(return_value=PCAN_ERROR_OK)
        bus.send = Mock(wraps=bus.send)
        factory = Mock(return_value=bus)
        monkeypatch.setattr(can, "Bus", factory)
        app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
        with TestClient(app, raise_server_exceptions=False) as client:
            client.post("/api/channels", json={"id": "CAN2", "enabled": False}).raise_for_status()
            client.post("/api/channels", json={
                "id": "CAN1", "interface": "pcan", "hardware_channel": "PCAN_USBBUS1",
                "bitrate": 500000, "simulator_profile": "none",
            }).raise_for_status()
            result = client.post("/api/measurement/start").json()
            assert result["channels"]["CAN1"]["status"] == "connected"
            factory.assert_called_once()
            yield client, bus


def channel(client):
    return client.get("/api/health").json()["channels"]["CAN1"]


def start_job(client, period_ms=20):
    response = send_confirmed(client, {**FRAME, "periodic": True, "period_ms": period_ms})
    response.raise_for_status()
    return response.json()["job_id"]


def wait_for(read, ready, timeout=3.0):
    deadline = time.monotonic() + timeout
    while True:
        value = read()
        if ready(value):
            return value
        assert time.monotonic() < deadline, value
        time.sleep(0.01)


def test_bus_warning_without_rx_is_counted_once_and_clears(bench):
    client, bus = bench
    bus.status.return_value = PCAN_ERROR_BUSHEAVY
    stats = wait_for(lambda: channel(client), lambda s: s["bus_warning"])
    assert "BUSHEAVY" in stats["bus_warning"].upper()
    assert stats["rx_count"] == stats["tx_count"] == 0
    assert stats["error_count"] == 1
    polls = bus.status.call_count
    wait_for(lambda: channel(client), lambda _: bus.status.call_count > polls)
    assert channel(client)["error_count"] == 1
    bus.status.return_value = PCAN_ERROR_OK
    wait_for(lambda: channel(client), lambda s: not s["bus_warning"])
    bus.status.return_value = PCAN_ERROR_BUSHEAVY
    wait_for(lambda: channel(client), lambda s: s["error_count"] == 2)
    bus.send.assert_not_called()


def test_one_queue_failure_recovers_and_stop_prevents_more_writes(bench):
    client, bus = bench
    bus.send.side_effect = chain([can.CanOperationError(QUEUE_FULL)], repeat(None))
    job_id = start_job(client)
    job = wait_for(lambda: client.get("/api/transmit/jobs").json()[0],
                   lambda j: j["sent_count"] >= 1 or not j["active"])
    assert job["active"] and job["sent_count"] >= 1
    assert job["attempt_count"] == job["sent_count"] + 1
    assert job["failed_count"] == 1
    assert client.delete(f"/api/transmit/jobs/{job_id}").json()["stopped"]
    calls = bus.send.call_count
    time.sleep(0.08)
    assert bus.send.call_count == calls
    stats = channel(client)
    assert stats["tx_attempt_count"] == calls
    assert stats["tx_failed_count"] == 1
    assert stats["tx_count"] == calls - 1


@pytest.mark.parametrize(("error", "limit"), [(QUEUE_FULL, 3), ("Device unplugged", 1)])
def test_repeated_failures_leave_visible_reason_and_no_false_tx(bench, error, limit):
    client, bus = bench
    bus.send.side_effect = can.CanOperationError(error)
    start_job(client)
    job = wait_for(lambda: client.get("/api/transmit/jobs").json()[0], lambda j: not j["active"])
    assert bus.send.call_count == limit
    assert job["attempt_count"] == job["failed_count"] == limit
    assert job["last_error"] and job["sent_count"] == 0
    stats = channel(client)
    assert stats["tx_failed_count"] == stats["tx_attempt_count"] == limit
    assert stats["tx_count"] == 0 and stats["last_tx_error"]


def test_single_shot_never_retries_or_returns_opaque_server_error(bench):
    client, bus = bench
    bus.send.side_effect = can.CanOperationError(QUEUE_FULL)
    response = send_confirmed(client, FRAME)
    assert 400 <= response.status_code < 500
    assert "queue" in response.json()["detail"].lower()
    bus.send.assert_called_once()
    assert client.get("/api/transmit/jobs").json() == []
    stats = channel(client)
    assert stats["tx_attempt_count"] == stats["tx_failed_count"] == 1
    assert stats["tx_count"] == 0


def test_measurement_stop_cancels_pending_retry(bench):
    client, bus = bench
    bus.send.side_effect = can.CanOperationError(QUEUE_FULL)
    start_job(client)
    wait_for(lambda: bus.send.call_count, lambda count: count > 0)
    assert not client.post("/api/measurement/stop").json()["running"]
    assert client.get("/api/transmit/jobs").json() == []
    count = bus.send.call_count
    time.sleep(0.3)
    assert bus.send.call_count == count


def test_bus_off_stops_sleeping_job_and_blocks_new_writes(bench):
    client, bus = bench
    start_job(client, period_ms=10000)
    wait_for(lambda: bus.send.call_count, lambda count: count == 1)
    bus.status.return_value = PCAN_ERROR_BUSOFF
    wait_for(lambda: channel(client), lambda s: "BUSOFF" in (s["bus_warning"] or ""))
    job = wait_for(lambda: client.get("/api/transmit/jobs").json()[0], lambda j: not j["active"])
    assert job["last_error"]
    for payload in (FRAME, {**FRAME, "periodic": True}):
        response = client.post("/api/transmit/send", json=payload)
        assert response.is_client_error and "BUSOFF" in response.json()["detail"]
    bus.send.assert_called_once()


def test_cyclic_retry_respects_requested_period(bench):
    client, bus = bench
    writes = []

    def send(msg):
        writes.append(time.monotonic())
        if len(writes) == 1:
            raise can.CanOperationError(QUEUE_FULL)

    bus.send.side_effect = send
    job_id = start_job(client, period_ms=400)
    wait_for(lambda: len(writes), lambda count: count >= 2)
    client.delete(f"/api/transmit/jobs/{job_id}").raise_for_status()
    # Windows monotonic clock advances in ~15.6 ms steps and asyncio may wake one step early.
    assert writes[1] - writes[0] >= 0.4 - max(0.01, time.get_clock_info("monotonic").resolution)


def test_busheavy_does_not_silently_stop_accepted_writes(bench):
    client, bus = bench
    bus.status.return_value = PCAN_ERROR_BUSHEAVY
    wait_for(lambda: channel(client), lambda s: s["bus_warning"])
    with VirtualBus(channel=bus.channel_id) as receiver:
        job_id = start_job(client, period_ms=50)
        for _ in range(3):
            frame = receiver.recv(timeout=1)
            assert frame is not None and frame.is_extended_id
            assert frame.arbitration_id == FRAME["arbitration_id"]
            assert bytes(frame.data) == bytes.fromhex(FRAME["data_hex"])
        client.delete(f"/api/transmit/jobs/{job_id}").raise_for_status()
    stats = channel(client)
    assert stats["tx_attempt_count"] == stats["tx_count"] >= 3
    assert stats["tx_failed_count"] == 0
    assert stats["bus_warning"] and stats["error_count"] == 1
