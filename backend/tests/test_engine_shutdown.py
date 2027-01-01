"""The real engine process must finish an active recording when the desktop app quits."""

from __future__ import annotations

from contextlib import ExitStack
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time
from typing import Any
from unittest.mock import MagicMock
import urllib.request

import can
import pytest
from websockets.exceptions import ConnectionClosed, InvalidState
from websockets.protocol import State
from websockets.sync.client import ClientConnection, connect

from macvector.api.ws_shutdown import quit_safe_ws_protocol

SERVER = Path(__file__).resolve().parents[1] / "macvector_server.py"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _request(port: int, path: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


def _start_engine(command: list[str], log_path: Path) -> subprocess.Popen[bytes]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("MACVECTOR_")}
    with log_path.open("wb") as log:
        return subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log, env=env)


def _record_on_the_virtual_bus(engine: subprocess.Popen[bytes], port: int, filename: str) -> None:
    """Wait for the engine, then record until the simulator has produced at least 20 frames."""
    deadline = time.monotonic() + 60
    while True:
        try:
            _request(port, "/api/health")
            break
        except OSError:
            assert engine.poll() is None and time.monotonic() < deadline, "engine did not start"
            time.sleep(0.1)
    channels = _request(port, "/api/channels")["configs"].values()
    assert {channel["interface"] for channel in channels} == {"virtual"}
    _request(port, "/api/logging/start", {"format": filename[-3:], "filename": filename})
    _request(port, "/api/measurement/start", {})
    while _request(port, "/api/health")["recording_frames"] < 20:
        assert time.monotonic() < deadline, "the simulator produced no frames"
        time.sleep(0.05)


@pytest.mark.parametrize(
    "stop",
    [
        "stdin",
        pytest.param(
            "sigterm",
            marks=pytest.mark.skipif(sys.platform == "win32", reason="Windows has no SIGTERM"),
        ),
    ],
)
def test_quit_finishes_the_active_recording(stop: str, tmp_path: Path) -> None:
    port = _free_port()
    command = [sys.executable, str(SERVER), "--port", str(port), "--recordings-dir", str(tmp_path)]
    if stop == "stdin":
        command.append("--stop-on-stdin-close")
    engine = _start_engine(command, tmp_path / "engine.log")
    try:
        _record_on_the_virtual_bus(engine, port, "quit.blf")
        assert engine.stdin is not None
        if stop == "stdin":
            engine.stdin.close()
        else:
            engine.send_signal(signal.SIGTERM)
        engine.wait(timeout=30)
    finally:
        if engine.poll() is None:
            engine.kill()
            engine.wait()

    with can.BLFReader(str(tmp_path / "quit.blf")) as reader:
        assert sum(1 for _ in reader) >= 20


# Runs the real entry point. Just before uvicorn stops, one connected client's close frame arrives.
_CLOSE_JUST_BEFORE_SHUTDOWN = """
import runpy, sys
import uvicorn
from websockets.frames import Close, Frame, Opcode

stop = uvicorn.Server.shutdown

async def shutdown(self, *args, **kwargs):
    sockets = [c for c in self.server_state.connections if hasattr(c, "conn") and hasattr(c, "handshake_complete")]
    assert len(sockets) == 4, sockets
    close = Frame(Opcode.CLOSE, Close(1001, "").serialize())
    sockets[0].data_received(close.serialize(mask=True, extensions=[]))
    print("CLOSING", sockets[0].client[1], flush=True)
    await stop(self, *args, **kwargs)

uvicorn.Server.shutdown = shutdown
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""


@pytest.mark.parametrize("fmt", ["blf", "asc"])
def test_quit_while_a_client_closes_its_websocket(fmt: str, tmp_path: Path) -> None:
    """The engine ends normally, closes the other clients and finishes the recording."""
    port = _free_port()
    log_path = tmp_path / "engine.log"
    engine = _start_engine(
        [sys.executable, "-c", _CLOSE_JUST_BEFORE_SHUTDOWN, str(SERVER), "--port", str(port),
         "--recordings-dir", str(tmp_path), "--stop-on-stdin-close"],
        log_path,
    )
    codes: dict[int, int | None] = {}

    def read_until_closed(client: ClientConnection) -> None:
        own_port = client.socket.getsockname()[1]
        try:
            while True:
                client.recv()
        except ConnectionClosed as exc:
            codes[own_port] = exc.rcvd.code if exc.rcvd else None

    with ExitStack() as sockets:
        try:
            _record_on_the_virtual_bus(engine, port, f"quit.{fmt}")
            url = f"ws://127.0.0.1:{port}/ws/stream"
            clients = [sockets.enter_context(connect(url, max_size=None)) for _ in range(4)]
            readers = [threading.Thread(target=read_until_closed, args=(c,), daemon=True) for c in clients]
            for reader in readers:
                reader.start()
            recorded = _request(port, "/api/health")["recording_frames"]

            assert engine.stdin is not None
            engine.stdin.close()
            exit_code = engine.wait(timeout=30)
            for reader in readers:
                reader.join(timeout=10)
        finally:
            if engine.poll() is None:
                engine.kill()
                engine.wait()

    # Checked first: the recording matters more than the way the process ended.
    path = tmp_path / f"quit.{fmt}"
    with can.LogReader(str(path)) as messages:
        assert sum(1 for _ in messages) >= recorded
    if fmt == "asc":
        assert path.read_text().rstrip().endswith("End TriggerBlock")

    log = log_path.read_text()
    closing = int(log.split("CLOSING ")[1].split()[0])
    assert exit_code == 0, log
    assert "Traceback" not in log
    assert "Application shutdown complete." in log
    assert {code for client, code in codes.items() if client != closing} == {1012}
    assert len(codes) == 4


# Runs the real entry point with a PCAN driver that never answers, and with waits longer than the test.
_HANGING_PCAN_DRIVER = """
import runpy, sys, threading
from can.interfaces.pcan import basic, pcan
from macvector.can_bus import hardware, hardware_scan

class HangingDriver:
    def GetValue(self, *args):
        print("SCANNING", flush=True)
        threading.Event().wait()

basic.PCANBasic = pcan.PCANBasic = HangingDriver
hardware.PCAN_SCAN_TIMEOUT_S = hardware_scan.HARDWARE_SCAN_TIMEOUT_S = 600
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""


def test_quit_during_a_hanging_hardware_scan(tmp_path: Path) -> None:
    port = _free_port()
    log_path = tmp_path / "engine.log"
    engine = _start_engine(
        [sys.executable, "-c", _HANGING_PCAN_DRIVER, str(SERVER), "--port", str(port),
         "--recordings-dir", str(tmp_path), "--stop-on-stdin-close"],
        log_path,
    )

    def scan() -> None:
        try:
            _request(port, "/api/hardware/interfaces")
        except OSError:
            pass

    try:
        _record_on_the_virtual_bus(engine, port, "quit.blf")
        threading.Thread(target=scan, daemon=True).start()
        deadline = time.monotonic() + 30
        while "SCANNING" not in log_path.read_text():
            assert time.monotonic() < deadline, "the scan did not reach the driver"
            time.sleep(0.05)
        assert engine.stdin is not None
        engine.stdin.close()
        exit_code = engine.wait(timeout=30)
    finally:
        if engine.poll() is None:
            engine.kill()
            engine.wait()

    log = log_path.read_text()
    assert exit_code == 0, log
    assert "Application shutdown complete." in log
    with can.BLFReader(str(tmp_path / "quit.blf")) as reader:
        assert sum(1 for _ in reader) >= 20


def _protocol(error: Exception | None, state: State) -> Any:
    class Base:
        def __init__(self) -> None:
            self.transport = MagicMock()
            self.conn = MagicMock(state=state)

        def shutdown(self) -> None:
            if error is not None:
                raise error

    protocol_class = quit_safe_ws_protocol(Base)
    assert isinstance(protocol_class, type)
    return protocol_class()


def test_only_the_closing_race_is_handled() -> None:
    for state in (State.CLOSING, State.CLOSED):
        racing = _protocol(InvalidState("connection is closing"), state)
        racing.shutdown()
        racing.transport.abort.assert_called_once_with()

    with pytest.raises(InvalidState):
        _protocol(InvalidState("connection is connecting"), State.CONNECTING).shutdown()
    with pytest.raises(RuntimeError, match="other"):
        _protocol(RuntimeError("other"), State.CLOSING).shutdown()

    fixed_upstream = _protocol(None, State.CLOSING)
    fixed_upstream.shutdown()
    fixed_upstream.transport.abort.assert_not_called()


def test_unknown_uvicorn_protocol_keeps_the_uvicorn_default() -> None:
    assert quit_safe_ws_protocol(None) == "auto"
    assert quit_safe_ws_protocol(lambda *args: None) == "auto"
    assert quit_safe_ws_protocol(type("Changed", (), {})) == "auto"
