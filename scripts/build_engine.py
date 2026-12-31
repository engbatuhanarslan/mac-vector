#!/usr/bin/env python3
"""Build the standalone Python engine for this computer's OS and architecture.

PyInstaller cannot cross-compile, so run this on the target OS with the Python from `backend/.venv`.
macOS, Linux and Windows share this list of options.
"""

from __future__ import annotations

from pathlib import Path
import sys

import PyInstaller.__main__

BACKEND = Path(__file__).resolve().parents[1] / "backend"

# python-can and uvicorn load these by name, so PyInstaller cannot see the imports.
HIDDEN_IMPORTS = (
    "can.interfaces.virtual",
    "can.interfaces.slcan",
    "can.interfaces.pcan",
    "can.interfaces.gs_usb",
    "can.interfaces.canalystii",
    "can.interfaces.udp_multicast",
    "can.interfaces.socketcan",
    "can.interfaces.iscan",
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on",
)


# The engine never reads from a terminal. On Linux this module brings in GNU readline, which is GPL-3.
EXCLUDED_MODULES = ("readline",) if sys.platform == "linux" else ()


def pyinstaller_args() -> list[str]:
    return [
        "--noconfirm",
        "--clean",
        "--onedir",
        "--name", "macvector-engine",
        "--distpath", str(BACKEND / "dist"),
        "--workpath", str(BACKEND / "build"),
        "--specpath", str(BACKEND),
        "--collect-data", "macvector.vss",
        *(f"--hidden-import={name}" for name in HIDDEN_IMPORTS),
        *(f"--exclude-module={name}" for name in EXCLUDED_MODULES),
        str(BACKEND / "macvector_server.py"),
    ]


if __name__ == "__main__":
    PyInstaller.__main__.run(pyinstaller_args())
