#!/usr/bin/env python3
"""Standalone CLI & PyInstaller sidecar entrypoint for MacVector.app."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import signal
import sys
import threading

if __name__ == "__main__" and sys.argv[1:] == ["--script-worker"]:
    # The packaged engine starts itself as the sandboxed script process.
    # Exit before the server is imported.
    from macvector.automation.worker import main as script_worker_main

    raise SystemExit(script_worker_main())

from macvector.api.engine_server import run_engine
from macvector.api.guard import TOKEN_ENV, is_loopback_host
from macvector.api.server import create_app
from macvector.api.ws_shutdown import quit_safe_ws_protocol


def _bundle_root() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parents[1]


def _stop_when_stdin_closes() -> None:
    """Stop the server when the desktop app closes our input or exits.

    Windows has no SIGTERM: ending the process from outside skips the shutdown that finishes a
    recording. Reads the descriptor directly, because a blocked sys.stdin breaks interpreter exit.
    """
    def watch() -> None:
        try:
            while os.read(0, 4096):
                pass
        except OSError:
            pass
        signal.raise_signal(signal.SIGINT)

    threading.Thread(target=watch, name="MacVector stdin watch", daemon=True).start()


def main() -> None:
    parser = argparse.ArgumentParser(description="MacVector Automotive CAN & J1939 Engine")
    parser.add_argument("--host", default=os.environ.get("MACVECTOR_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("MACVECTOR_PORT", "8765")))
    parser.add_argument("--autostart", action="store_true", help="Automatically start CAN measurement on boot")
    parser.add_argument("--sample-dbc-dir", default=None)
    parser.add_argument("--recordings-dir", default=None)
    parser.add_argument("--static-dir", default=None)
    parser.add_argument("--stop-on-stdin-close", action="store_true", help="Shut down cleanly when standard input closes")
    args = parser.parse_args()
    if not is_loopback_host(args.host) and not os.environ.get(TOKEN_ENV):
        parser.error(f"--host {args.host} is reachable from the network. Set {TOKEN_ENV} first.")

    if args.stop_on_stdin_close:
        _stop_when_stdin_closes()

    root = _bundle_root()
    sample_dir = Path(args.sample_dbc_dir) if args.sample_dbc_dir else (root / "sample_dbc")
    default_rec = Path.home() / "Documents" / "MacVector" / "Recordings" if getattr(sys, "frozen", False) else (root / "recordings")
    rec_dir = Path(args.recordings_dir) if args.recordings_dir else default_rec
    static_dir = Path(args.static_dir) if args.static_dir else (root / "frontend" / "dist")

    fastapi_app = create_app(
        sample_dbc_dir=sample_dir,
        recordings_dir=rec_dir,
        static_dir=static_dir if static_dir.exists() else None,
        auto_start_measurement=args.autostart,
    )
    run_engine(
        fastapi_app,
        before_shutdown=fastapi_app.state.release_driver_waits,
        host=args.host,
        port=args.port,
        log_level="info",
        proxy_headers=False,
        ws=quit_safe_ws_protocol(),
        # Outside macOS the desktop app waits for the engine and then ends it. An open request
        # must not use up that time, because the recording is finished after the requests.
        timeout_graceful_shutdown=None if sys.platform == "darwin" else 5,
    )


if __name__ == "__main__":
    main()
