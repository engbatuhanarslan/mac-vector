"""Shared platform skip markers for backend tests."""

from __future__ import annotations

import sys

import pytest

REQUIRES_MACOS_SCRIPT_SANDBOX = pytest.mark.skipif(
    sys.platform != "darwin",
    reason="Script execution requires the macOS sandbox (not yet available on Linux or Windows).",
)

REQUIRES_ETS2_UNIX_SOCKET = pytest.mark.skipif(
    sys.platform == "win32",
    reason="ETS2 AF_UNIX datagram receiver is not available on Windows yet.",
)
