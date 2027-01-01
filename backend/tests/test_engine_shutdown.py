"""The real engine process must finish an active recording when the desktop app quits."""

from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import time
import urllib.request

import can
import pytest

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
    env = {k: v for k, v in os.environ.items() if not k.startswith("MACVECTOR_")}
    command = [sys.executable, str(SERVER), "--port", str(port), "--recordings-dir", str(tmp_path)]
    if stop == "stdin":
        command.append("--stop-on-stdin-close")
    with (tmp_path / "engine.log").open("wb") as log:
        engine = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log, env=env)
    try:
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
        _request(port, "/api/logging/start", {"format": "blf", "filename": "quit.blf"})
        _request(port, "/api/measurement/start", {})
        while _request(port, "/api/health")["recording_frames"] < 20:
            assert time.monotonic() < deadline, "the simulator produced no frames"
            time.sleep(0.05)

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
