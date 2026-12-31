#!/usr/bin/env python3
"""Start an installed MacVector app, wait until its page is connected to the engine, then quit it.

Usage: check_app_start.py APP [ARGUMENT...]
Needs a display (Xvfb is enough). This proves that the app starts and stops, not how it looks.
"""

from __future__ import annotations

from queue import Empty, Queue
import signal
import subprocess
import sys
from threading import Thread
import time

WINDOWS = sys.platform == "win32"


def engine_running() -> bool:
    if WINDOWS:
        command = ["tasklist", "/FI", "IMAGENAME eq macvector-engine.exe", "/NH"]
        return "macvector-engine" in subprocess.run(command, capture_output=True, text=True).stdout
    # Process names are cut to 15 characters on Linux.
    return subprocess.run(["pgrep", "-x", "macvector-engin"], stdout=subprocess.DEVNULL).returncode == 0


def main() -> None:
    app = subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    lines: Queue[str] = Queue()

    def read() -> None:
        for raw in app.stdout:
            line = raw.decode("utf-8", "replace").rstrip()
            print(line, flush=True)
            lines.put(line)

    Thread(target=read, daemon=True).start()

    def wait_for(text: str, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                if text in lines.get(timeout=0.5):
                    print(f"ok: found {text!r}", flush=True)
                    return
            except Empty:
                if app.poll() is not None:
                    raise SystemExit(f"FAILED: the app ended early (exit code {app.returncode})")
        raise SystemExit(f"FAILED: no {text!r} after {seconds:.0f} s")

    try:
        # Only the page opens this socket, and only with the token that Electron adds.
        wait_for('/ws/stream" [accepted]', 90)
        time.sleep(3)
        if app.poll() is not None or not engine_running():
            raise SystemExit("FAILED: the app or its engine stopped after the start")
        if WINDOWS:
            # Without /F this closes the window, as a user does.
            subprocess.run(["taskkill", "/PID", str(app.pid)], check=True)
        else:
            app.send_signal(signal.SIGTERM)
        wait_for("Application shutdown complete", 30)
        app.wait(timeout=30)
        if engine_running():
            raise SystemExit("FAILED: the engine is still running after quit")
        print("ok: the app quit and left no engine running")
    finally:
        if app.poll() is None:
            app.kill()


if __name__ == "__main__":
    main()
