"""Run as a script to supply actual FastAPI GET responses to the Node contract test."""

import json
import socket
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from fastapi.testclient import TestClient

from macvector.api.server import create_app
from _platform import REQUIRES_ETS2_UNIX_SOCKET

ROOT = Path(__file__).resolve().parents[2]
SPEED = "Vehicle.Speed"
RPM = "Vehicle.Powertrain.CombustionEngine.Speed"


@contextmanager
def session():
    # Keep sun_path short even when macOS TMPDIR is deeply nested.
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        root = Path(directory)
        app = create_app(sample_dbc_dir=ROOT / "sample_dbc", recordings_dir=root / "logs",
                         ets2_socket_dir=root / "receiver", allowed_hosts=("testserver",))
        with TestClient(app) as client, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as tx:
            # macOS defaults to a send buffer smaller than the oversized test packet.
            tx.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 16384)
            tx.settimeout(2)
            yield client, tx, root / "receiver" / "telemetry.sock"


def status(client, **expected):
    deadline = time.monotonic() + 4
    while True:
        response = client.get("/api/ets2/status")
        response.raise_for_status()
        data = response.json()
        if all(data[key] == value for key, value in expected.items()):
            return data
        if time.monotonic() >= deadline:
            raise AssertionError(f"Expected {expected}, received {data}")
        time.sleep(0.01)


def packet(sequence, **changes):
    return json.dumps({
        "source": "eut2", "version": 1, "sequence": sequence,
        "paused_simulation_us": 2_000_000 + sequence * 50_000,
        "paused": False, "timer_restart": False, "fixture": False,
        "speed_mps": 10.0, "rpm": 1450.5, **changes,
    }).encode()


def assert_can_idle(client):
    assert client.get("/api/health").json()["running"] is False
    assert client.get("/api/frames/recent").json() == []
    assert client.get("/api/transmit/jobs").json() == []


def capture_lifecycle():
    with session() as (client, tx, path):
        snapshots = {"stopped": status(client, state="stopped")}
        assert_can_idle(client)
        start = client.post("/api/ets2/start", json={"stale_timeout_s": 1})
        assert start.json()["state"] == "waiting"
        snapshots["waiting"] = status(client, state="waiting")
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
        assert path.is_socket() and stat.S_IMODE(path.stat().st_mode) == 0o600

        subprocess.run([
            sys.executable, str(ROOT / "scripts/ets2_fixture_sender.py"),
            "--socket", str(path), "--scenario", "drive", "--interval-ms", "0",
        ], check=True, stdout=subprocess.PIPE, timeout=10)
        drive = snapshots["drive"] = status(client, state="live", sample_count=4)
        assert drive["is_fixture_data"] is True
        assert all(row["is_fixture_data"] for row in drive["history"])
        assert_can_idle(client)

        def deliver(name, sequence, state="live", **changes):
            tx.sendto(packet(sequence, **changes), str(path))
            snapshots[name] = status(client, sequence=sequence, state=state)

        deliver("paused", 5, "paused", paused=True)
        deliver("reverse", 6, speed_mps=-2.5)
        deliver("zero", 7, speed_mps=0.0, rpm=0.0)
        deliver("missing", 8, speed_mps=None, rpm=None)
        deliver("resumed", 9)
        assert_can_idle(client)
        snapshots["stale"] = status(client, state="disconnected")
        deliver("reconnected", 1)
        assert_can_idle(client)
        assert client.post("/api/ets2/reset").json()["state"] == "waiting"
        snapshots["reset"] = status(client, state="waiting", sample_count=0)
        assert client.post("/api/ets2/stop").json()["running"] is False
        snapshots["ended"] = status(client, state="stopped")
        assert not path.exists()
        return snapshots


@REQUIRES_ETS2_UNIX_SOCKET
def test_lifecycle_and_vss():
    samples = capture_lifecycle()
    for name, speed, rpm in [
        ("drive", 22.222, 1400), ("reverse", -2.5, 1450.5),
        ("zero", 0.0, 0.0), ("missing", None, None), ("reconnected", 10, 1450.5),
    ]:
        signals = samples[name]["signals"]
        assert signals[SPEED] == {
            "path": SPEED, "value": None if speed is None else speed * 3.6,
            "unit": "km/h", "available": speed is not None, "raw_mps": speed,
        }
        assert signals[RPM] == {
            "path": RPM, "value": rpm, "unit": "rpm", "available": rpm is not None,
        }
    assert samples["reverse"]["is_fixture_data"] is False
    assert samples["stale"]["segment_id"] == samples["drive"]["segment_id"]
    assert samples["reconnected"]["segment_id"] == samples["stale"]["segment_id"] + 1
    assert samples["reconnected"]["sample_interval_ms"] is None
    assert samples["reset"]["history"] == []
    assert samples["reset"]["running"] is True


@REQUIRES_ETS2_UNIX_SOCKET
def test_invalid_input_preserves_last_good_sample():
    with session() as (client, tx, path):
        other = path.parent.parent / "other.sock"
        assert client.post("/api/ets2/start", json={"socket_path": str(other)}).status_code == 422
        assert not other.exists() and not path.exists()
        assert status(client)["state"] == "stopped"
        client.post("/api/ets2/start", json={"stale_timeout_s": 30}).raise_for_status()
        # Let the oversized datagram reach the parser even on macOS.
        client.app.state.ets2_receiver._sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 16384)
        tx.sendto(packet(10), str(path))
        before = status(client, sample_count=1, state="live")
        invalid = [
            b"{", packet(11, version=2), packet(11, source="other"),
            packet(11, speed_mps=float("nan")), packet(11, rpm=float("inf")),
            packet(11, rpm=True), packet(11, speed_mps=False), packet(9),
            packet(11).ljust(4097, b" "),
        ]
        for count, raw in enumerate(invalid, 1):
            tx.sendto(raw, str(path))
            after = status(client, dropped_count=count)
            for key in before.keys() - {"dropped_count", "last_received_age_ms"}:
                assert after[key] == before[key], (count, key)
        tx.sendto(packet(11, rpm=950), str(path))
        assert status(client, sample_count=2)["signals"][RPM]["value"] == 950
        assert_can_idle(client)


if __name__ == "__main__":
    print(json.dumps(capture_lifecycle(), allow_nan=False))
