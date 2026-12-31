"""Verify the compiled ETS2 bridge harness against backend/macvector/ets2/receiver.py."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "backend"))

from macvector.ets2.receiver import Ets2TelemetryReceiver  # noqa: E402


def main() -> int:
    harness = Path(__file__).resolve().parent / "test_harness"
    if not harness.exists():
        raise FileNotFoundError(f"Harness binary not found: {harness}")

    with tempfile.TemporaryDirectory(prefix="macvector-ets2-verify-") as tmpdir:
        receiver = Ets2TelemetryReceiver(socket_dir=Path(tmpdir), stale_timeout_s=5.0)
        receiver.start()
        try:
            env = os.environ.copy()
            env["MACVECTOR_ETS2_SOCKET"] = str(receiver.socket_path)
            proc = subprocess.run([str(harness)], env=env, check=True, capture_output=True, text=True)
            print(proc.stdout.strip())
            time.sleep(0.1)
            snap = receiver.snapshot()
        finally:
            receiver.stop()

    history = snap["history"]
    assert snap["dropped_count"] == 0, f"Unexpected drops: {snap['dropped_count']}"
    assert len(history) == 8, f"Expected 8 samples, got {len(history)}: {history}"

    # 1. Drive
    assert history[0]["rpm"] == 1250.0 and history[0]["speed_mps"] == 10.0
    assert history[0]["speed_kmh"] == 36.0 and history[0]["paused"] is False
    # 2. Reverse (negative speed)
    assert history[1]["rpm"] == 900.0 and history[1]["speed_mps"] == -2.5
    assert history[1]["speed_kmh"] == -9.0
    # 3. Zero
    assert history[2]["rpm"] == 0.0 and history[2]["speed_mps"] == 0.0
    # 4. Missing / null values (never coerced to 0)
    assert history[3]["rpm"] is None and history[3]["speed_mps"] is None
    assert history[3]["speed_kmh"] is None
    # 5. Pause & resume
    assert history[4]["paused"] is True
    assert history[5]["paused"] is False and history[5]["rpm"] == 1400.0
    # 6. timer_restart
    assert history[6]["timer_restart"] is True
    assert history[6]["segment_id"] == history[5]["segment_id"] + 1
    # 7. Reinit (sequence reset to 1 with timer_restart)
    assert history[7]["sequence"] == 1 and history[7]["timer_restart"] is True
    assert history[7]["rpm"] == 1100.0 and history[7]["speed_mps"] == 12.0
    assert history[7]["segment_id"] == history[6]["segment_id"] + 1

    print(f"Verified {len(history)} real AF_UNIX datagrams accepted by Ets2TelemetryReceiver (0 dropped).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
