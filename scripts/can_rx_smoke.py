#!/usr/bin/env python3
"""Reproducible receive-only CAN hardware smoke check (100% simulated).

Exercises MacVector's full FastAPI + WorkspaceSessionCoordinator +
PythonCanChannelTransport + DbcEngine + J1939TransportReassembler + LiveBusMonitor
receive-only path using fake in-memory PCAN buses and deterministic fake CAN/J1939
frames. Never opens physical CAN hardware and hard-blocks any bus.send() attempt.

Usage:
    PYTHONPATH=backend backend/.venv/bin/python scripts/can_rx_smoke.py
    PYTHONPATH=backend backend/.venv/bin/python scripts/can_rx_smoke.py --json
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import time
from typing import Any
from unittest.mock import patch

import can
from fastapi.testclient import TestClient


REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from macvector.api.server import create_app  # noqa: E402
from macvector.can_bus.manager import _PCAN_ERROR_OK  # noqa: E402


class TransmitAttemptError(AssertionError):
    """Raised if any code path attempts to call bus.send() during a receive-only check."""


class FakeListenOnlyPcanBus(can.BusABC):
    """In-memory fake PCAN bus that enforces listen_only=True and forbids all TX."""

    def __init__(self, *, channel: str, bitrate: int, listen_only: bool = False, **kwargs: Any) -> None:
        if not listen_only:
            raise AssertionError(
                f"Receive-only smoke check requires listen_only=True, got listen_only={listen_only!r}"
            )
        self.channel_info = f"Simulated PCAN {channel} (listen-only)"
        self.channel_id = channel
        self.bitrate = bitrate
        self._listen_only = True
        self.open_kwargs: dict[str, Any] = {
            "channel": channel,
            "bitrate": bitrate,
            "listen_only": True,
            **kwargs,
        }
        self._rx_queue: queue.Queue[can.Message] = queue.Queue()
        self.send_attempts: list[can.Message] = []
        self.status_polls: int = 0
        self.status_code: int = _PCAN_ERROR_OK
        self.is_shutdown: bool = False
        super().__init__(channel=channel, bitrate=bitrate)

    @property
    def listen_only(self) -> bool:
        return self._listen_only

    def inject_rx(self, msg: can.Message) -> None:
        """Push a fake incoming CAN frame into the simulated hardware RX buffer."""
        self._rx_queue.put(msg)

    def _recv_internal(self, timeout: float | None) -> tuple[can.Message | None, bool]:
        if self.is_shutdown:
            return None, False
        wait = 0.05 if timeout is None else max(0.0, min(timeout, 0.05))
        try:
            msg = self._rx_queue.get(timeout=wait)
            return msg, False
        except queue.Empty:
            return None, False

    def send(self, msg: can.Message, timeout: float | None = None) -> None:
        self.send_attempts.append(msg)
        raise TransmitAttemptError(
            f"Forbidden bus.send() attempted on receive-only channel {self.channel_id}: "
            f"id=0x{msg.arbitration_id:X}"
        )

    def status(self) -> int:
        self.status_polls += 1
        return self.status_code

    def shutdown(self) -> None:
        self.is_shutdown = True
        super().shutdown()


@dataclass
class SmokeCheckResult:
    passed: bool
    mode: str = "simulation_only"
    physical_hardware_touched: bool = False
    tx_attempts: int = 0
    channels_opened: list[dict[str, Any]] = field(default_factory=list)
    injected_frames: int = 0
    received_frames: int = 0
    decoded_messages: list[str] = field(default_factory=list)
    decoded_signals: dict[str, dict[str, Any]] = field(default_factory=dict)
    j1939_tp_reassembled: bool = False
    tx_blocks_verified: dict[str, dict[str, Any]] = field(default_factory=dict)
    status_polls: dict[str, int] = field(default_factory=dict)
    shutdown_verified: bool = False
    errors: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "mode": self.mode,
            "physical_hardware_touched": self.physical_hardware_touched,
            "tx_attempts": self.tx_attempts,
            "channels_opened": self.channels_opened,
            "injected_frames": self.injected_frames,
            "received_frames": self.received_frames,
            "decoded_messages": self.decoded_messages,
            "decoded_signals": self.decoded_signals,
            "j1939_tp_reassembled": self.j1939_tp_reassembled,
            "tx_blocks_verified": self.tx_blocks_verified,
            "status_polls": self.status_polls,
            "shutdown_verified": self.shutdown_verified,
            "errors": self.errors,
        }


def build_fake_rx_frames(base_ts: float) -> dict[str, list[can.Message]]:
    """Build deterministic fake Classic CAN and SAE J1939 (single + BAM TP) RX frames."""
    # CAN1 (500 kbps, powertrain_ev.dbc):
    # 1) 0x100 VCU_DriveCommand: GearSelector=3 (Drive), DriveMode=1 (Normal),
    #    AccelPedalPos=50.0% (raw 125), TorqueRequestNm=120.0 Nm (raw 1200 = 0x04B0)
    vcu_data = bytes([0x13, 125, 0, 0xB0, 0x04, 0x00, 0x00, 0x00])
    # 2) 0x200 BMS_PackTelemetry: PackVoltageV=400.0V (raw 8000 = 0x1F40),
    #    PackCurrentA=-25.0A (raw -250 = 0xFF06), StateOfChargePct=80.0% (raw 160),
    #    MaxCellTempC=32 degC (raw 72), MinCellTempC=28 degC (raw 68),
    #    ContactorState=2 (Closed), IsolationOk=1 (Normal) -> byte7 = 0x12
    bms_data = bytes([0x40, 0x1F, 0x06, 0xFF, 160, 72, 68, 0x12])

    can1_frames = [
        can.Message(
            timestamp=base_ts + 0.01,
            arbitration_id=0x100,
            is_extended_id=False,
            data=vcu_data,
        ),
        can.Message(
            timestamp=base_ts + 0.02,
            arbitration_id=0x200,
            is_extended_id=False,
            data=bms_data,
        ),
    ]

    # CAN2 (250 kbps, j1939_heavy_duty.dbc):
    # 1) EEC1 (PGN 61444 / 0xF004, SA 0x00 -> CAN ID 0x0CF00400):
    #    EngineSpeed = 1500.0 rpm (raw 12000 = 0x2EE0 at bytes 3..4)
    eec1_data = bytes([0xF3, 0x8F, 0x91, 0xE0, 0x2E, 0x00, 0xF0, 0x91])

    # 2) Multi-packet J1939 BAM TP for VI_FleetIdent (PGN 65260 / 0xFEEC, 17 bytes, 3 packets):
    #    TP.CM_BAM (PGN 0xEC00 -> 0x18ECFF21, SA=0x21): ctrl=32, total_bytes=17, packets=3, PGN=0x00FEEC
    tp_cm_bam = bytes([32, 17, 0, 3, 0xFF, 0xEC, 0xFE, 0x00])
    #    17-byte VI_FleetIdent payload:
    #      VIN_ManufacturerCode = 0x010203 (bytes 0..2 LE)
    #      FleetUnitNumber = 4200 = 0x1068 (bytes 3..4 LE)
    #      ModelYear = 2026 = 0x07EA (bytes 5..6 LE)
    #      ChassisSerialNumber = 900100 = 0x000DBC04 (bytes 7..10 LE)
    #      GrossCombinationWeightKg = 36000 kg -> raw 3600 = 0x0E10 (bytes 11..12 LE)
    #      EngineRatedPowerKw = 450.0 kW -> raw 900 = 0x0384 (bytes 13..14 LE)
    #      padding bytes 15..16 = 0x00, 0x00
    vi_payload = bytes([
        0x03, 0x02, 0x01,
        0x68, 0x10,
        0xEA, 0x07,
        0x04, 0xBC, 0x0D, 0x00,
        0x10, 0x0E,
        0x84, 0x03,
        0x00, 0x00,
    ])
    tp_dt_1 = bytes([1]) + vi_payload[0:7]
    tp_dt_2 = bytes([2]) + vi_payload[7:14]
    tp_dt_3 = bytes([3]) + vi_payload[14:17] + b"\xFF\xFF\xFF\xFF"

    can2_frames = [
        can.Message(
            timestamp=base_ts + 0.03,
            arbitration_id=0x0CF00400,
            is_extended_id=True,
            data=eec1_data,
        ),
        can.Message(
            timestamp=base_ts + 0.04,
            arbitration_id=0x18ECFF21,
            is_extended_id=True,
            data=tp_cm_bam,
        ),
        can.Message(
            timestamp=base_ts + 0.05,
            arbitration_id=0x18EBFF21,
            is_extended_id=True,
            data=tp_dt_1,
        ),
        can.Message(
            timestamp=base_ts + 0.06,
            arbitration_id=0x18EBFF21,
            is_extended_id=True,
            data=tp_dt_2,
        ),
        can.Message(
            timestamp=base_ts + 0.07,
            arbitration_id=0x18EBFF21,
            is_extended_id=True,
            data=tp_dt_3,
        ),
    ]

    return {
        "PCAN_USBBUS1": can1_frames,
        "PCAN_USBBUS2": can2_frames,
    }


def _wait_until(predicate: Any, timeout_s: float = 3.0, poll_s: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(poll_s)
    return bool(predicate())


def run_simulated_rx_smoke(
    *,
    sample_dbc_dir: Path = SAMPLE_DBC_DIR,
    recordings_dir: Path | None = None,
) -> SmokeCheckResult:
    """Run the end-to-end simulated receive-only CAN hardware smoke check."""
    result = SmokeCheckResult(passed=False)
    buses_by_hw_channel: dict[str, FakeListenOnlyPcanBus] = {}

    def fake_bus_factory(*args: Any, **kwargs: Any) -> FakeListenOnlyPcanBus:
        iface = kwargs.get("interface")
        if iface != "pcan":
            raise AssertionError(
                f"Smoke check only permits simulated 'pcan' interface, got {iface!r}"
            )
        if kwargs.get("listen_only") is not True:
            raise AssertionError(
                f"Smoke check requires listen_only=True on {kwargs.get('channel')!r}"
            )
        hw_ch = str(kwargs["channel"])
        bitrate = int(kwargs.get("bitrate", 500000))
        extra = {k: v for k, v in kwargs.items() if k not in {"interface", "channel", "bitrate", "listen_only"}}
        bus = FakeListenOnlyPcanBus(channel=hw_ch, bitrate=bitrate, listen_only=True, **extra)
        buses_by_hw_channel[hw_ch] = bus
        return bus

    temp_ctx = tempfile.TemporaryDirectory(prefix="macvector_rx_smoke_") if recordings_dir is None else None
    rec_dir = Path(temp_ctx.name) if temp_ctx is not None else recordings_dir
    assert rec_dir is not None

    try:
        # Patch can.Bus and disable MACVECTOR_AUTOSTART so no real hardware or default virtual bus can ever open.
        with (
            patch.dict(os.environ, {"MACVECTOR_AUTOSTART": "0"}, clear=False),
            patch("can.Bus", side_effect=fake_bus_factory),
            patch("macvector.can_bus.manager._ensure_pcan_listen_only_supported", return_value=None),
        ):
            app = create_app(
                sample_dbc_dir=sample_dbc_dir,
                recordings_dir=rec_dir,
                auto_start_measurement=False,
                allowed_hosts=("testserver",),  # The TestClient host name.
            )

            with TestClient(app) as client:
                # 1. Configure CAN1 (Classic EV) and CAN2 (SAE J1939) as PCAN listen-only channels.
                can1_cfg = {
                    "id": "CAN1",
                    "enabled": True,
                    "interface": "pcan",
                    "hardware_channel": "PCAN_USBBUS1",
                    "bitrate": 500000,
                    "fd": False,
                    "protocol_hint": "can",
                    "listen_only": True,
                    "dbc_ids": ["dbc_powertrain_ev"],
                    "simulator_profile": "none",
                }
                can2_cfg = {
                    "id": "CAN2",
                    "enabled": True,
                    "interface": "pcan",
                    "hardware_channel": "PCAN_USBBUS2",
                    "bitrate": 250000,
                    "fd": False,
                    "protocol_hint": "j1939",
                    "listen_only": True,
                    "dbc_ids": ["dbc_j1939_heavy_duty"],
                    "simulator_profile": "none",
                }
                for cfg in (can1_cfg, can2_cfg):
                    resp = client.post("/api/channels", json=cfg)
                    if resp.status_code != 200:
                        result.errors.append(f"Failed to configure {cfg['id']}: {resp.status_code} {resp.text}")
                        return result

                # 2. Start measurement in listen-only mode.
                start_resp = client.post("/api/measurement/start")
                if start_resp.status_code != 200:
                    result.errors.append(f"Measurement start failed: {start_resp.status_code} {start_resp.text}")
                    return result
                start_snap = start_resp.json()
                for ch_id in ("CAN1", "CAN2"):
                    status = start_snap["channels"][ch_id]["status"]
                    if status != "connected":
                        result.errors.append(
                            f"Channel {ch_id} failed to connect in listen-only mode: {start_snap['channels'][ch_id]}"
                        )
                        return result

                result.channels_opened = [
                    {
                        "hardware_channel": hw_ch,
                        "bitrate": bus.bitrate,
                        "listen_only": bus.listen_only,
                    }
                    for hw_ch, bus in buses_by_hw_channel.items()
                ]
                if len(result.channels_opened) != 2:
                    result.errors.append(
                        f"Expected 2 listen-only channels opened, got {len(result.channels_opened)}"
                    )

                # 3. Inject deterministic fake RX frames directly into the simulated bus RX buffers.
                fake_frames = build_fake_rx_frames(time.time())
                total_injected = 0
                for hw_ch, frames in fake_frames.items():
                    bus = buses_by_hw_channel[hw_ch]
                    for frame in frames:
                        bus.inject_rx(frame)
                        total_injected += 1
                result.injected_frames = total_injected
                if result.injected_frames != 7:
                    result.errors.append(f"Expected 7 injected fake RX frames, got {result.injected_frames}")

                # Expect 7 raw frames + 1 synthetic reassembled J1939 TP frame = 8 records in recent frames.
                expected_records = total_injected + 1

                def _frames_ready() -> bool:
                    recent = client.get("/api/frames/recent?limit=100").json()
                    return len(recent) >= expected_records

                if not _wait_until(_frames_ready, timeout_s=3.0):
                    recent = client.get("/api/frames/recent?limit=100").json()
                    result.errors.append(
                        f"Timed out waiting for simulated RX frames: got {len(recent)}, expected {expected_records}"
                    )
                    return result

                recent_frames = client.get("/api/frames/recent?limit=100").json()
                result.received_frames = len(recent_frames)
                if result.received_frames != expected_records:
                    result.errors.append(
                        f"Expected exactly {expected_records} observed frame records, got {result.received_frames}"
                    )

                # Verify every observed frame is strictly Rx.
                non_rx = [f for f in recent_frames if f.get("direction") != "Rx"]
                if non_rx:
                    result.errors.append(f"Observed non-Rx frame(s) during receive-only smoke check: {non_rx}")

                # Collect decoded messages & key signals.
                by_name: dict[str, dict[str, Any]] = {}
                for frame in recent_frames:
                    mname = frame.get("message_name")
                    if mname:
                        by_name[mname] = frame
                        if mname not in result.decoded_messages:
                            result.decoded_messages.append(mname)
                    j1939 = frame.get("j1939")
                    if j1939 and j1939.get("is_tp_reassembled") and frame.get("dlc", 0) > 8:
                        result.j1939_tp_reassembled = True

                for expected_msg in ("VCU_DriveCommand", "BMS_PackTelemetry", "EEC1", "VI_FleetIdent"):
                    if expected_msg not in by_name:
                        result.errors.append(f"Expected decoded message '{expected_msg}' not observed")
                    else:
                        sigs = by_name[expected_msg].get("signals", {})
                        result.decoded_signals[expected_msg] = {
                            k: v.get("value") for k, v in sigs.items()
                        }

                if not result.j1939_tp_reassembled:
                    result.errors.append("Expected reassembled multi-packet J1939 TP frame (VI_FleetIdent)")

                # Spot-check exact decoded physical values from fake inputs.
                if "VCU_DriveCommand" in result.decoded_signals:
                    vcu_sigs = result.decoded_signals["VCU_DriveCommand"]
                    if abs(float(vcu_sigs.get("TorqueRequestNm", -999)) - 120.0) > 0.2:
                        result.errors.append(f"Unexpected VCU_DriveCommand.TorqueRequestNm: {vcu_sigs}")
                if "BMS_PackTelemetry" in result.decoded_signals:
                    bms_sigs = result.decoded_signals["BMS_PackTelemetry"]
                    if abs(float(bms_sigs.get("PackVoltageV", -999)) - 400.0) > 0.1:
                        result.errors.append(f"Unexpected BMS_PackTelemetry.PackVoltageV: {bms_sigs}")
                if "EEC1" in result.decoded_signals:
                    eec1_sigs = result.decoded_signals["EEC1"]
                    if abs(float(eec1_sigs.get("EngineSpeed", -999)) - 1500.0) > 0.5:
                        result.errors.append(f"Unexpected EEC1.EngineSpeed: {eec1_sigs}")
                if "VI_FleetIdent" in result.decoded_signals:
                    vi_sigs = result.decoded_signals["VI_FleetIdent"]
                    if int(vi_sigs.get("ModelYear", -1)) != 2026:
                        result.errors.append(f"Unexpected VI_FleetIdent.ModelYear: {vi_sigs}")

                # 4. Verify all transmit APIs are strictly blocked in listen-only mode.
                single_tx = client.post(
                    "/api/transmit/send",
                    json={
                        "channel": "CAN1",
                        "arbitration_id": 0x123,
                        "periodic": False,
                        "mode": "raw",
                        "data_hex": "11 22 33 44",
                    },
                )
                result.tx_blocks_verified["single_shot"] = {
                    "status_code": single_tx.status_code,
                    "detail": single_tx.json().get("detail", ""),
                }
                if single_tx.status_code != 400 or "listen-only" not in single_tx.json().get("detail", "").lower():
                    result.errors.append(f"Single-shot TX was not blocked as expected: {single_tx.status_code} {single_tx.text}")

                periodic_tx = client.post(
                    "/api/transmit/send",
                    json={
                        "channel": "CAN2",
                        "arbitration_id": 0x18FF0001,
                        "is_extended": True,
                        "periodic": True,
                        "period_ms": 50,
                        "mode": "raw",
                        "data_hex": "AA BB CC DD",
                    },
                )
                result.tx_blocks_verified["periodic"] = {
                    "status_code": periodic_tx.status_code,
                    "detail": periodic_tx.json().get("detail", ""),
                }
                if periodic_tx.status_code != 400 or "listen-only" not in periodic_tx.json().get("detail", "").lower():
                    result.errors.append(f"Periodic TX was not blocked as expected: {periodic_tx.status_code} {periodic_tx.text}")

                saved_msg = client.post(
                    "/api/transmit/messages",
                    json={
                        "name": "BlockedSmokeTx",
                        "channel": "CAN1",
                        "arbitration_id": 0x124,
                        "periodic": False,
                        "mode": "raw",
                        "data_hex": "DE AD BE EF",
                    },
                )
                if saved_msg.status_code != 200:
                    result.errors.append(f"Failed to save TX draft for negative check: {saved_msg.status_code} {saved_msg.text}")
                else:
                    msg_id = saved_msg.json()["id"]
                    saved_start = client.post(f"/api/transmit/messages/{msg_id}/start")
                    result.tx_blocks_verified["saved_message_start"] = {
                        "status_code": saved_start.status_code,
                        "detail": saved_start.json().get("detail", ""),
                    }
                    if saved_start.status_code != 409 or "listen-only" not in saved_start.json().get("detail", "").lower():
                        result.errors.append(
                            f"Saved TX start was not blocked as expected: {saved_start.status_code} {saved_start.text}"
                        )

                tx_jobs = client.get("/api/transmit/jobs").json()
                if tx_jobs:
                    result.errors.append(f"Unexpected active TX jobs in listen-only mode: {tx_jobs}")

                # 5. Verify health & statistics counters show RX > 0 and TX == 0.
                health = client.get("/api/health").json()
                for ch_id, expected_rx in (("CAN1", 2), ("CAN2", 5)):
                    ch_stats = health["channels"][ch_id]
                    if ch_stats["rx_count"] != expected_rx:
                        result.errors.append(
                            f"Channel {ch_id} rx_count={ch_stats['rx_count']}, expected {expected_rx}"
                        )
                    for tx_field in ("tx_count", "tx_attempt_count", "tx_failed_count"):
                        if ch_stats[tx_field] != 0:
                            result.errors.append(f"Channel {ch_id} {tx_field}={ch_stats[tx_field]} (expected 0)")

                stats_snap = client.get("/api/statistics").json()
                mon_messages = stats_snap.get("messages", [])
                tx_mon_entries = [m for m in mon_messages if m.get("direction") == "Tx"]
                if tx_mon_entries:
                    result.errors.append(f"LiveBusMonitor recorded Tx message entries: {tx_mon_entries}")
                if not mon_messages:
                    result.errors.append("LiveBusMonitor recorded zero Rx message entries")
                if stats_snap.get("errors"):
                    result.errors.append(f"Unexpected LiveBusMonitor errors: {stats_snap['errors']}")

                # 6. Stop measurement and confirm clean bus shutdown.
                stop_snap = client.post("/api/measurement/stop").json()
                if stop_snap["running"] is not False:
                    result.errors.append("Measurement did not report running=False after stop")

                result.status_polls = {hw_ch: bus.status_polls for hw_ch, bus in buses_by_hw_channel.items()}
                for hw_ch in ("PCAN_USBBUS1", "PCAN_USBBUS2"):
                    if result.status_polls.get(hw_ch, 0) < 1:
                        result.errors.append(
                            f"Expected >= 1 PCAN status() poll on {hw_ch}, got {result.status_polls.get(hw_ch, 0)}"
                        )
                result.tx_attempts = sum(len(bus.send_attempts) for bus in buses_by_hw_channel.values())
                result.shutdown_verified = all(bus.is_shutdown for bus in buses_by_hw_channel.values())

                if result.tx_attempts != 0:
                    result.errors.append(f"Detected {result.tx_attempts} bus.send() attempt(s)")
                if not result.shutdown_verified:
                    result.errors.append("One or more simulated buses did not shut down cleanly")

        result.passed = len(result.errors) == 0
        return result
    finally:
        if temp_ctx is not None:
            temp_ctx.cleanup()


def _print_human_report(res: SmokeCheckResult) -> None:
    print("=== MacVector Receive-Only CAN Hardware Smoke Check ===")
    print("MODE: SIMULATION ONLY (no physical hardware access, zero bus transmission)")
    print(f"Status: {'PASS' if res.passed else 'FAIL'}")
    print(f"Physical hardware touched: {res.physical_hardware_touched}")
    print(f"Bus TX attempts: {res.tx_attempts}")
    print(f"Channels opened (listen_only=True): {len(res.channels_opened)}")
    for ch in res.channels_opened:
        print(f"  - {ch['hardware_channel']} @ {ch['bitrate']} bps (listen_only={ch['listen_only']})")
    print(f"Injected fake RX frames: {res.injected_frames} | Observed frame records: {res.received_frames}")
    print(f"Decoded messages: {', '.join(res.decoded_messages)}")
    print(f"J1939 multi-packet BAM TP reassembled: {res.j1939_tp_reassembled}")
    print(f"PCAN status() polls: {res.status_polls}")
    print("TX block checks:")
    for name, info in res.tx_blocks_verified.items():
        print(f"  - {name}: HTTP {info['status_code']} ({info['detail']})")
    print(f"Clean shutdown verified: {res.shutdown_verified}")
    if res.errors:
        print("Errors:")
        for err in res.errors:
            print(f"  - {err}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run MacVector's simulated receive-only CAN hardware smoke check (never accesses real hardware)."
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON report to stdout.",
    )
    args = parser.parse_args(argv)

    res = run_simulated_rx_smoke()
    if args.json:
        print(json.dumps(res.to_dict(), indent=2))
    else:
        _print_human_report(res)
    return 0 if res.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
