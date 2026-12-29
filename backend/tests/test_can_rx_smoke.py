"""Deterministic tests for the simulated receive-only CAN hardware smoke check (#1108).

Strictly uses in-memory fake buses — never opens physical CAN hardware or transmits.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import MagicMock, patch

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
SAMPLE_DIR = REPO_ROOT / "sample_dbc"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import can_rx_smoke  # noqa: E402


@pytest.fixture(autouse=True)
def _isolate_autostart_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)


def test_simulated_rx_smoke_passes_with_zero_tx_and_full_decoding(tmp_path: Path) -> None:
    """End-to-end simulated receive-only smoke check decodes EV + J1939 + TP frames with 0 TX attempts."""
    res = can_rx_smoke.run_simulated_rx_smoke(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
    )

    assert res.passed is True, f"Smoke check failed: {res.errors}"
    assert res.mode == "simulation_only"
    assert res.physical_hardware_touched is False
    assert res.tx_attempts == 0
    assert res.injected_frames == 7
    assert res.received_frames == 8  # 7 raw RX frames + 1 synthetic reassembled J1939 BAM TP frame
    assert res.j1939_tp_reassembled is True
    assert res.shutdown_verified is True

    assert len(res.channels_opened) == 2
    assert all(ch["listen_only"] is True for ch in res.channels_opened)
    assert {ch["hardware_channel"] for ch in res.channels_opened} == {"PCAN_USBBUS1", "PCAN_USBBUS2"}

    for msg_name in ("VCU_DriveCommand", "BMS_PackTelemetry", "EEC1", "VI_FleetIdent"):
        assert msg_name in res.decoded_messages

    assert res.decoded_signals["VCU_DriveCommand"]["TorqueRequestNm"] == pytest.approx(120.0, abs=0.2)
    assert res.decoded_signals["BMS_PackTelemetry"]["PackVoltageV"] == pytest.approx(400.0, abs=0.1)
    assert res.decoded_signals["BMS_PackTelemetry"]["StateOfChargePct"] == pytest.approx(80.0, abs=0.5)
    assert res.decoded_signals["EEC1"]["EngineSpeed"] == pytest.approx(1500.0, abs=0.5)
    assert int(res.decoded_signals["VI_FleetIdent"]["ModelYear"]) == 2026
    assert res.decoded_signals["VI_FleetIdent"]["EngineRatedPowerKw"] == pytest.approx(450.0, abs=0.5)

    assert res.tx_blocks_verified["single_shot"]["status_code"] == 400
    assert res.tx_blocks_verified["periodic"]["status_code"] == 400
    assert res.tx_blocks_verified["saved_message_start"]["status_code"] == 409
    assert all(count >= 1 for count in res.status_polls.values())


def test_simulated_rx_smoke_cli_json_output() -> None:
    """Running scripts/can_rx_smoke.py --json exits 0 even if MACVECTOR_AUTOSTART=1 is set in env."""
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT / "backend")
    env["MACVECTOR_AUTOSTART"] = "1"
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "can_rx_smoke.py"), "--json"],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert proc.returncode == 0, f"CLI failed (rc={proc.returncode}): stdout={proc.stdout}\nstderr={proc.stderr}"
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True
    assert payload["mode"] == "simulation_only"
    assert payload["physical_hardware_touched"] is False
    assert payload["tx_attempts"] == 0
    assert payload["injected_frames"] == 7
    assert payload["received_frames"] == 8
    assert payload["j1939_tp_reassembled"] is True
    assert payload["status_polls"]["PCAN_USBBUS1"] >= 1
    assert payload["status_polls"]["PCAN_USBBUS2"] >= 1
    assert payload["shutdown_verified"] is True


def test_simulated_rx_smoke_isolated_from_autostart_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """run_simulated_rx_smoke ignores MACVECTOR_AUTOSTART=1 and never opens default virtual buses."""
    monkeypatch.setenv("MACVECTOR_AUTOSTART", "1")
    res = can_rx_smoke.run_simulated_rx_smoke(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
    )
    assert res.passed is True, f"Smoke check failed under MACVECTOR_AUTOSTART=1: {res.errors}"
    assert res.tx_attempts == 0
    assert len(res.channels_opened) == 2


def test_fake_listen_only_bus_hard_blocks_send_and_records_attempt() -> None:
    """Prove the fake bus guard immediately raises and records any bus.send() attempt."""
    bus = can_rx_smoke.FakeListenOnlyPcanBus(channel="PCAN_USBBUS1", bitrate=500000, listen_only=True)
    try:
        with pytest.raises(can_rx_smoke.TransmitAttemptError):
            bus.send(can.Message(arbitration_id=0x123, data=b"\x01\x02", is_extended_id=False))
        assert len(bus.send_attempts) == 1
        assert bus.send_attempts[0].arbitration_id == 0x123
    finally:
        bus.shutdown()


def test_fake_listen_only_bus_rejects_non_silent_open() -> None:
    """Prove the fake bus refuses to open if listen_only is not True."""
    with pytest.raises(AssertionError, match="listen_only=True"):
        can_rx_smoke.FakeListenOnlyPcanBus(channel="PCAN_USBBUS1", bitrate=500000, listen_only=False)


def test_listen_only_fails_closed_when_pcan_driver_rejects_silent_mode(tmp_path: Path) -> None:
    """If the PCAN driver rejects listen_only=True, MacVector fails closed into error and never falls back."""
    bus_factory = MagicMock(side_effect=can.CanInitializationError("PCAN_LISTEN_ONLY unsupported"))
    with (
        patch("can.Bus", bus_factory),
        patch("macvector.can_bus.manager._ensure_pcan_listen_only_supported", return_value=None),
    ):
        app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
        with TestClient(app) as client:
            client.post("/api/channels", json={"id": "CAN2", "enabled": False}).raise_for_status()
            client.post(
                "/api/channels",
                json={
                    "id": "CAN1",
                    "enabled": True,
                    "interface": "pcan",
                    "hardware_channel": "PCAN_USBBUS1",
                    "bitrate": 500000,
                    "listen_only": True,
                    "simulator_profile": "none",
                },
            ).raise_for_status()
            snap = client.post("/api/measurement/start").json()
            assert snap["channels"]["CAN1"]["status"] == "error"
            assert "PCAN_LISTEN_ONLY unsupported" in (snap["channels"]["CAN1"]["error_message"] or "")
            # Must have attempted open exactly once with listen_only=True (no fallback to active mode)
            bus_factory.assert_called_once()
            assert bus_factory.call_args.kwargs.get("listen_only") is True


def test_listen_only_rejected_on_unsupported_hardware_interface(tmp_path: Path) -> None:
    """Unsupported hardware interfaces reject listen_only=True at config time before any bus open."""
    bus_factory = MagicMock(side_effect=AssertionError("Hardware open must not be attempted"))
    with patch("can.Bus", bus_factory):
        app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
        with TestClient(app) as client:
            resp = client.post(
                "/api/channels",
                json={
                    "id": "CAN1",
                    "enabled": True,
                    "interface": "slcan",
                    "hardware_channel": "/dev/cu.usbmodemCAN0",
                    "bitrate": 500000,
                    "listen_only": True,
                    "simulator_profile": "none",
                },
            )
            assert resp.status_code == 400
            assert "listen_only" in resp.json()["detail"]
            bus_factory.assert_not_called()
