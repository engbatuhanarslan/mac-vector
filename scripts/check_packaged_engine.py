#!/usr/bin/env python3
"""Start the packaged engine and check what a build machine can get wrong.

Usage: check_packaged_engine.py RESOURCES_DIR
Run with the Python from backend/.venv. Uses the virtual bus and the built-in simulator only.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import can

WINDOWS = sys.platform == "win32"


def check(condition: object, message: str) -> None:
    if not condition:
        raise SystemExit(f"FAILED: {message}")
    print(f"ok: {message}")


def main() -> None:
    resources = Path(sys.argv[1]).resolve()
    engine_dir = resources / "backend" / "macvector-engine"
    binary = engine_dir / ("macvector-engine.exe" if WINDOWS else "macvector-engine")
    check(binary.is_file(), f"engine is packaged at {binary}")
    libusb = list((engine_dir / "_internal").glob("libusb-1.0.dll" if WINDOWS else "libusb-1.0.so*"))
    check(libusb, f"libusb is packaged: {[path.name for path in libusb]}")
    check(not list((engine_dir / "_internal").rglob("*readline*")), "GNU readline (GPL-3) is not packaged")
    licence = resources / "third_party_licenses" / "libusb-LGPL-2.1.txt"
    check(licence.is_file() and licence.stat().st_size, "the libusb licence is packaged")

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    token = secrets.token_hex(32)

    def request(path: str, body: dict | None = None, sent_token: str | None = token) -> tuple[int, bytes]:
        headers = {"Content-Type": "application/json"}
        if sent_token:
            headers["X-MacVector-Token"] = sent_token
        call = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=None if body is None else json.dumps(body).encode(),
            headers=headers,
        )
        try:
            with urllib.request.urlopen(call, timeout=30) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    with tempfile.TemporaryDirectory() as temp:
        command = [
            str(binary), "--host", "127.0.0.1", "--port", str(port),
            "--sample-dbc-dir", str(resources / "sample_dbc"),
            "--recordings-dir", str(Path(temp) / "Recordings"),
            "--static-dir", str(resources / "frontend_dist"),
        ]
        if WINDOWS:
            command.append("--stop-on-stdin-close")
        engine = subprocess.Popen(
            command, stdin=subprocess.PIPE, env={**os.environ, "MACVECTOR_API_TOKEN": token}
        )
        try:
            deadline = time.monotonic() + 60
            while True:
                try:
                    status, _ = request("/api/health")
                    break
                except OSError:
                    if engine.poll() is not None or time.monotonic() > deadline:
                        raise SystemExit(f"FAILED: engine did not start (exit code {engine.poll()})")
                    time.sleep(0.2)
            check(status == 200, "engine answers on 127.0.0.1 with its token")
            check(request("/api/health", sent_token=None)[0] == 401, "a request without the token is refused")
            check(request("/api/health", sent_token="0" * 64)[0] == 401, "a wrong token is refused")
            status, page = request("/")
            check(status == 200 and b'id="root"' in page, "the packaged interface is served")

            interfaces = {item["interface"]: item for item in json.loads(request("/api/hardware/interfaces")[1])}
            for name in ("gs_usb", "canalystii"):
                # The packaged engine only looks for libusb inside its own folder.
                check(interfaces[name]["driver_available"], f"{name} loads the packaged libusb: {interfaces[name]['notes']}")

            result = json.loads(request("/api/scripts/run", {"code": "print(1)"})[1])
            check(
                result["status"] != "ok" and "sandbox" in str(result["error"]),
                f"scripts are refused without a sandbox: {result['error']}",
            )

            configs = json.loads(request("/api/channels")[1])["configs"].values()
            check({item["interface"] for item in configs} == {"virtual"}, "only virtual channels are enabled")
            check(request("/api/logging/start", {"format": "blf", "filename": "quit.blf"})[0] == 200, "recording starts")
            request("/api/measurement/start", {})
            while json.loads(request("/api/health")[1])["recording_frames"] < 20:
                if time.monotonic() > deadline:
                    raise SystemExit("FAILED: the simulator produced no frames")
                time.sleep(0.1)

            if WINDOWS:
                engine.stdin.close()
            else:
                engine.send_signal(signal.SIGTERM)
            engine.wait(timeout=20)
        finally:
            if engine.poll() is None:
                engine.kill()
                engine.wait()
        with can.BLFReader(str(Path(temp) / "Recordings" / "quit.blf")) as reader:
            frames = sum(1 for _ in reader)
        check(frames >= 20, f"quitting during a recording keeps it readable ({frames} frames)")


if __name__ == "__main__":
    main()
