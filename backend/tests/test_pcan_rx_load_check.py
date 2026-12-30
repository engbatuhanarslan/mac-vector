"""Deterministic CI tests for the PCAN receive-only load & regression check.

Strictly runs in simulation mode with in-memory FakeListenOnlyPcanBus instances —
never opens physical CAN hardware or transmits.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import can
import pytest


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
SAMPLE_DIR = REPO_ROOT / "sample_dbc"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import pcan_rx_load_check  # noqa: E402


@pytest.fixture(autouse=True)
def _isolate_autostart_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)


def test_pcan_rx_load_check_multi_channel_sustained_and_restart_isolated(
    tmp_path: Path,
) -> None:
    """Sustained mixed standard + extended/J1939 RX across 2 stop/restart cycles with zero loss/dup/TX."""
    report = pcan_rx_load_check.run_simulated_pcan_rx_load_check(
        cycles=2,
        batches_per_cycle=40,
        batch_interval_ms=10.0,
        tp_every_n_batches=5,
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
        probe_hardware=False,
    )

    assert report.passed is True, f"PCAN RX load check failed: {report.errors}"
    assert report.errors == []

    sim = report.simulated
    assert sim["mode"] == "simulation_only"
    assert sim["physical_hardware_touched"] is False
    assert sim["cycles_completed"] == 2
    assert sim["total_buses_opened"] == 4  # 2 channels x 2 fresh cycles
    assert sim["total_tx_attempts"] == 0
    assert sim["total_dropped_raw"] == 0
    assert sim["total_dropped_ws_records"] == 0
    assert sim["total_duplicates_or_unexpected"] == 0
    assert sim["total_cross_cycle_leaks"] == 0
    assert sim["total_post_stop_leaks"] == 0

    # Explicit per-cycle assertions for counters, timings, integrity, and TX safety.
    c1, c2 = sim["cycles"]
    assert c1["passed"] is True
    assert c2["passed"] is True

    # Cycle 1 includes 2 incomplete BAM TP frames before stop; Cycle 2 does not.
    assert c1["counters"]["input_by_channel"] == {"CAN1": 160, "CAN2": 154}
    assert c2["counters"]["input_by_channel"] == {"CAN1": 160, "CAN2": 152}
    assert c1["counters"]["standard_11bit_frames"] == 160
    assert c1["counters"]["extended_29bit_frames"] == 154
    assert c1["counters"]["j1939_tp_sequences"] == 8
    assert c1["counters"]["reassembled_tp_observed"] == 8
    assert c2["counters"]["reassembled_tp_observed"] == 8

    for c in (c1, c2):
        assert c["counters"]["health_rx_total"] == c["counters"]["input_raw_frames"]
        assert c["counters"]["statistics_rx_total"] == c["counters"]["input_raw_frames"]
        assert c["counters"]["ws_stream_received_records"] == c["counters"]["expected_total_records"]
        assert c["drop_counters"] == {
            "pipeline_dropped_raw": 0,
            "ws_stream_dropped_records": 0,
            "recording_dropped": 0,
        }
        assert c["integrity"]["missing_raw_frames"] == 0
        assert c["integrity"]["missing_reassembled_tp_frames"] == 0
        assert c["integrity"]["duplicate_or_unexpected_records"] == 0
        assert c["integrity"]["seq_min"] == 1
        assert c["integrity"]["seq_max"] == c["counters"]["expected_total_records"]
        assert c["integrity"]["seq_gaps"] == 0
        assert c["integrity"]["seq_duplicates"] == 0
        assert c["integrity"]["cross_cycle_leaks"] == 0
        assert c["integrity"]["non_rx_records"] == 0
        assert c["integrity"]["initial_ws_snapshot_frames"] == 0
        assert c["integrity"]["post_stop_leaked_frames"] == 0
        assert c["integrity"]["shutdown_verified"] is True

        assert c["tx_safety"]["bus_tx_attempts"] == 0
        assert c["tx_safety"]["health_tx_count"] == 0
        assert c["tx_safety"]["health_tx_attempt_count"] == 0
        assert c["tx_safety"]["health_tx_failed_count"] == 0
        assert c["tx_safety"]["stats_tx_entries"] == 0
        assert c["tx_safety"]["active_tx_jobs"] == 0
        assert c["tx_safety"]["tx_blocks_verified"]["single_shot"]["status_code"] == 400
        assert c["tx_safety"]["tx_blocks_verified"]["periodic"]["status_code"] == 400
        assert c["tx_safety"]["status_polls"]["PCAN_USBBUS1"] >= 1
        assert c["tx_safety"]["status_polls"]["PCAN_USBBUS2"] >= 1

        assert c["timings"]["effective_input_fps"] > 0.0
        assert c["timings"]["effective_rx_fps"] > 0.0
        assert c["timings"]["ws_delivery_latency_ms"]["count"] == c["counters"]["input_raw_frames"]

    # Physical sections stay cleanly separated and unverified in CI.
    assert report.physical_discovery["status"] == "not_run"
    assert report.physical_discovery["hardware_opened"] is False
    assert report.physical_passive_rx["status"] == "unverified"
    assert report.physical_passive_rx["hardware_opened"] is False


def test_pcan_rx_load_check_cli_json_under_autostart_env() -> None:
    """CLI --json exits 0 with explicit structured results even when MACVECTOR_AUTOSTART=1."""
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT / "backend")
    env["MACVECTOR_AUTOSTART"] = "1"
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "pcan_rx_load_check.py"),
            "--cycles",
            "2",
            "--batches",
            "25",
            "--batch-interval-ms",
            "8",
            "--json",
        ],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=45,
    )
    assert proc.returncode == 0, (
        f"CLI failed (rc={proc.returncode}):\nstdout={proc.stdout}\nstderr={proc.stderr}"
    )
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True
    assert payload["simulated"]["mode"] == "simulation_only"
    assert payload["simulated"]["physical_hardware_touched"] is False
    assert payload["simulated"]["total_tx_attempts"] == 0
    assert payload["simulated"]["total_dropped_raw"] == 0
    assert payload["simulated"]["total_dropped_ws_records"] == 0
    assert payload["simulated"]["total_duplicates_or_unexpected"] == 0
    assert payload["simulated"]["total_cross_cycle_leaks"] == 0
    assert payload["simulated"]["total_post_stop_leaks"] == 0
    assert payload["physical_discovery"]["status"] == "not_run"
    assert payload["physical_passive_rx"]["status"] == "unverified"


def test_fake_pcan_bus_blocks_tx_and_rejects_non_listen_only() -> None:
    """Guardrails: fake PCAN bus refuses non-silent open and raises on bus.send()."""
    with pytest.raises(AssertionError, match="listen_only=True"):
        pcan_rx_load_check.FakeListenOnlyPcanBus(
            channel="PCAN_USBBUS1",
            bitrate=500000,
            listen_only=False,
        )

    bus = pcan_rx_load_check.FakeListenOnlyPcanBus(
        channel="PCAN_USBBUS1",
        bitrate=500000,
        listen_only=True,
    )
    try:
        with pytest.raises(pcan_rx_load_check.TransmitAttemptError):
            bus.send(can.Message(arbitration_id=0x100, data=b"\x01\x02", is_extended_id=False))
        assert len(bus.send_attempts) == 1
    finally:
        bus.shutdown()
