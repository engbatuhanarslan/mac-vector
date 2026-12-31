#!/usr/bin/env python3
"""Standalone CLI & PyInstaller sidecar entrypoint for MacVector.app."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

if __name__ == "__main__" and sys.argv[1:] == ["--script-worker"]:
    # The packaged engine starts itself as the sandboxed script process.
    # Exit before the server is imported.
    from macvector.automation.worker import main as script_worker_main

    raise SystemExit(script_worker_main())

import uvicorn

from macvector.api.guard import TOKEN_ENV, is_loopback_host
from macvector.api.server import create_app


def _bundle_root() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser(description="MacVector Automotive CAN & J1939 Engine")
    parser.add_argument("--host", default=os.environ.get("MACVECTOR_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("MACVECTOR_PORT", "8765")))
    parser.add_argument("--autostart", action="store_true", help="Automatically start CAN measurement on boot")
    parser.add_argument("--sample-dbc-dir", default=None)
    parser.add_argument("--recordings-dir", default=None)
    parser.add_argument("--static-dir", default=None)
    args = parser.parse_args()
    if not is_loopback_host(args.host) and not os.environ.get(TOKEN_ENV):
        parser.error(f"--host {args.host} is reachable from the network. Set {TOKEN_ENV} first.")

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
    uvicorn.run(fastapi_app, host=args.host, port=args.port, log_level="info", proxy_headers=False)


if __name__ == "__main__":
    main()
