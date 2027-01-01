#!/usr/bin/env python3
"""Reproducible PCAN receive-only load and regression check.

Exercises MacVector's full FastAPI + WorkspaceSessionCoordinator +
PythonCanChannelTransport + can.Notifier + DbcEngine + J1939TransportReassembler +
LiveBusMonitor + /ws/stream pipeline under sustained multi-channel mixed
11-bit standard and 29-bit extended/SAE J1939 (single-frame + BAM TP) traffic.

Safety guarantees:
- Simulated load path patches ``can.Bus`` and forces ``MACVECTOR_AUTOSTART=0`` so no
  real hardware adapter or default virtual bus is ever opened.
- ``FakeListenOnlyPcanBus`` enforces ``interface == "pcan"`` and ``listen_only=True``
  on every open and raises ``TransmitAttemptError`` on any ``bus.send()`` call.
- Optional ``--probe-hardware`` performs strictly read-only driver/channel discovery
  via ``discover_hardware_interfaces()`` and ``PCANBasic.GetValue()`` without ever
  initializing a hardware channel, changing settings, transmitting, or running
  negative TX tests against physical hardware.

Usage:
    PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py
    PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py --json
    PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py --probe-hardware --json
"""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import platform
import queue
import struct
import sys
import tempfile
import threading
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
from macvector.can_bus.hardware import discover_hardware_interfaces  # noqa: E402
from macvector.can_bus.pcan_driver import PCAN_DRIVER  # noqa: E402
from macvector.can_bus.manager import _PCAN_ERROR_OK  # noqa: E402


class TransmitAttemptError(AssertionError):
    """Raised if any code path attempts bus.send() during a receive-only check."""


class FakeListenOnlyPcanBus(can.BusABC):
    """In-memory fake PCAN bus enforcing listen_only=True and zero TX."""

    def __init__(
        self,
        *,
        channel: str,
        bitrate: int,
        listen_only: bool = False,
        open_index: int = 0,
        **kwargs: Any,
    ) -> None:
        if not listen_only:
            raise AssertionError(
                f"Receive-only load check requires listen_only=True, got listen_only={listen_only!r}"
            )
        self.channel_info = f"Simulated PCAN {channel} (listen-only #{open_index})"
        self.channel_id = channel
        self.bitrate = bitrate
        self.open_index = open_index
        self._listen_only = True
        self.open_kwargs: dict[str, Any] = {
            "channel": channel,
            "bitrate": bitrate,
            "listen_only": True,
            **kwargs,
        }
        self._rx_queue: queue.Queue[can.Message] = queue.Queue()
        self.injected_count: int = 0
        self.delivered_count: int = 0
        self.post_stop_injected_count: int = 0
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
        if self.is_shutdown:
            self.post_stop_injected_count += 1
        else:
            self.injected_count += 1
        self._rx_queue.put(msg)

    def _recv_internal(self, timeout: float | None) -> tuple[can.Message | None, bool]:
        if self.is_shutdown:
            return None, False
        wait = 0.01 if timeout is None else max(0.0, min(timeout, 0.02))
        try:
            msg = self._rx_queue.get(timeout=wait)
            if self.is_shutdown:
                return None, False
            self.delivered_count += 1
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


@dataclass(frozen=True)
class PlannedFrame:
    hw_channel: str
    logical_channel: str
    arbitration_id: int
    is_extended: bool
    data: bytes
    cycle: int
    batch_index: int
    category: str

    @property
    def fingerprint(self) -> tuple[str, int, bool, str]:
        return (
            self.logical_channel,
            self.arbitration_id,
            self.is_extended,
            self.data.hex(" ").upper(),
        )


@dataclass
class PlannedCycleWorkload:
    cycle: int
    batches: list[list[PlannedFrame]]
    expected_raw_keys: list[tuple[str, int, bool, str]]
    expected_tp_keys: list[tuple[str, int, bool, str]]
    expected_counts_by_channel: dict[str, int]
    standard_frame_count: int
    extended_frame_count: int
    j1939_tp_sequences: int
    incomplete_tp_frames: list[PlannedFrame] = field(default_factory=list)


def _encode_vcu_drive_command(cycle: int, batch_index: int) -> bytes:
    """Build deterministic valid 0x100 VCU_DriveCommand frame unique per (cycle, batch_index)."""
    # GearSelector=3 (Drive), DriveMode=1 (Normal), CruiseActive=0 -> byte0 = 0x13
    accel_raw = (batch_index * 3 + cycle * 7) % 250
    brake_raw = (batch_index + cycle) % 20
    # TorqueRequestNm: signed 16-bit LE, scale 0.1 Nm, range [-350, 450]
    torque_raw = 500 + ((batch_index * 5 + cycle * 17) % 2500)
    alive_and_regen = ((cycle & 0x03) << 4) | (batch_index & 0x0F)
    tag = ((cycle & 0x0F) << 12) | (batch_index & 0x0FFF)
    return struct.pack("<BBBhBH", 0x13, accel_raw, brake_raw, torque_raw, alive_and_regen, tag)


def _encode_bms_pack_telemetry(cycle: int, batch_index: int) -> bytes:
    """Build deterministic valid 0x200 BMS_PackTelemetry frame unique per (cycle, batch_index)."""
    # PackVoltageV: uint16 LE scale 0.05 V (around 400.0V -> raw 8000)
    voltage_raw = 7800 + ((batch_index * 3 + cycle * 11) % 1000)
    # PackCurrentA: int16 LE scale 0.1 A
    current_raw = -300 + ((batch_index * 2 + cycle * 5) % 600)
    soc_raw = 140 + ((batch_index + cycle) % 40)
    max_temp = 70 + (batch_index % 15)
    min_temp = 62 + (cycle % 8)
    # ContactorState=2 (Closed), IsolationOk=1 (Normal) -> 0x12
    return struct.pack("<HhBBBB", voltage_raw, current_raw, soc_raw, max_temp, min_temp, 0x12)


def _encode_eec1(cycle: int, batch_index: int) -> bytes:
    """Build deterministic valid J1939 EEC1 (0x0CF00400) frame unique per (cycle, batch_index)."""
    # EngineSpeed: bytes 3..4 LE, scale 0.125 rpm -> 1000..3000 rpm
    rpm_raw = 8000 + ((batch_index * 40 + cycle * 16) % 16000)
    src_ctrl = (cycle & 0x0F) | ((batch_index & 0x0F) << 4)
    starter_mode = (batch_index >> 4) & 0x0F
    demand_torque = 125 + ((batch_index + cycle) % 80)
    return struct.pack("<BBBHBBB", 0xF3, 0x8F, 0x91, rpm_raw, src_ctrl, starter_mode, demand_torque)


def _encode_ccvs1(cycle: int, batch_index: int) -> bytes:
    """Build deterministic valid J1939 CCVS1 (0x18FEF100) frame unique per (cycle, batch_index)."""
    # WheelBasedVehicleSpeed: bytes 1..2 LE, scale 1/256 km/h
    speed_raw = 5120 + ((batch_index * 64 + cycle * 19) % 20000)
    set_speed = 60 + ((batch_index + cycle) % 40)
    return struct.pack("<BHBBBB", 0x00, speed_raw, 0x04, cycle & 0xFF, set_speed, batch_index & 0xFF)


def _encode_vi_fleet_ident_tp(cycle: int, tp_index: int) -> tuple[list[bytes], bytes]:
    """Build 17-byte VI_FleetIdent (PGN 0xFEEC) payload + 4 BAM TP frames (TP.CM + 3x TP.DT)."""
    fleet_unit = 4000 + cycle * 500 + tp_index
    model_year = 2026
    chassis_serial = 900000 + cycle * 10000 + tp_index
    gcw_raw = 3600 + (tp_index % 100)
    rated_power_raw = 900 + (cycle * 10)
    vi_payload = (
        bytes([0x03, 0x02, 0x01])
        + struct.pack("<HHIHH", fleet_unit, model_year, chassis_serial, gcw_raw, rated_power_raw)
        + bytes([cycle & 0xFF, tp_index & 0xFF])
    )
    assert len(vi_payload) == 17
    tp_cm_bam = bytes([32, 17, 0, 3, 0xFF, 0xEC, 0xFE, 0x00])
    tp_dt_1 = bytes([1]) + vi_payload[0:7]
    tp_dt_2 = bytes([2]) + vi_payload[7:14]
    tp_dt_3 = bytes([3]) + vi_payload[14:17] + b"\xFF\xFF\xFF\xFF"
    return [tp_cm_bam, tp_dt_1, tp_dt_2, tp_dt_3], vi_payload


def build_cycle_workload(
    *,
    cycle: int,
    batches_per_cycle: int = 40,
    tp_every_n_batches: int = 5,
    include_incomplete_tp_tail: bool = False,
) -> PlannedCycleWorkload:
    """Build a deterministic mixed standard + extended/J1939 RX workload for one cycle."""
    batches: list[list[PlannedFrame]] = []
    expected_raw_keys: list[tuple[str, int, bool, str]] = []
    expected_tp_keys: list[tuple[str, int, bool, str]] = []
    counts_by_ch: dict[str, int] = {"CAN1": 0, "CAN2": 0}
    std_count = 0
    ext_count = 0
    tp_seq_count = 0

    for b in range(batches_per_cycle):
        batch_frames: list[PlannedFrame] = [
            # CAN1: 11-bit Standard EV DBC frames + 11-bit unmapped + 29-bit Extended
            PlannedFrame(
                hw_channel="PCAN_USBBUS1",
                logical_channel="CAN1",
                arbitration_id=0x100,
                is_extended=False,
                data=_encode_vcu_drive_command(cycle, b),
                cycle=cycle,
                batch_index=b,
                category="std_dbc",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS1",
                logical_channel="CAN1",
                arbitration_id=0x200,
                is_extended=False,
                data=_encode_bms_pack_telemetry(cycle, b),
                cycle=cycle,
                batch_index=b,
                category="std_dbc",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS1",
                logical_channel="CAN1",
                arbitration_id=0x311,
                is_extended=False,
                data=struct.pack("<BBH4s", cycle & 0xFF, 1, b & 0xFFFF, b"STD1"),
                cycle=cycle,
                batch_index=b,
                category="std_raw",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS1",
                logical_channel="CAN1",
                arbitration_id=0x18F0010B,
                is_extended=True,
                data=struct.pack("<BBH4s", cycle & 0xFF, 1, b & 0xFFFF, b"EXT1"),
                cycle=cycle,
                batch_index=b,
                category="ext_raw",
            ),
            # CAN2: 29-bit J1939 single-frame DBC + 11-bit Standard mixed traffic
            PlannedFrame(
                hw_channel="PCAN_USBBUS2",
                logical_channel="CAN2",
                arbitration_id=0x0CF00400,
                is_extended=True,
                data=_encode_eec1(cycle, b),
                cycle=cycle,
                batch_index=b,
                category="j1939_single",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS2",
                logical_channel="CAN2",
                arbitration_id=0x18FEF100,
                is_extended=True,
                data=_encode_ccvs1(cycle, b),
                cycle=cycle,
                batch_index=b,
                category="j1939_single",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS2",
                logical_channel="CAN2",
                arbitration_id=0x412,
                is_extended=False,
                data=struct.pack("<BBH4s", cycle & 0xFF, 2, b & 0xFFFF, b"STD2"),
                cycle=cycle,
                batch_index=b,
                category="std_raw",
            ),
        ]

        if tp_every_n_batches > 0 and (b % tp_every_n_batches == 0):
            tp_frames_bytes, vi_payload = _encode_vi_fleet_ident_tp(cycle, tp_seq_count)
            tp_seq_count += 1
            batch_frames.append(
                PlannedFrame(
                    hw_channel="PCAN_USBBUS2",
                    logical_channel="CAN2",
                    arbitration_id=0x18ECFF21,
                    is_extended=True,
                    data=tp_frames_bytes[0],
                    cycle=cycle,
                    batch_index=b,
                    category="j1939_tp_cm",
                )
            )
            for dt_bytes in tp_frames_bytes[1:]:
                batch_frames.append(
                    PlannedFrame(
                        hw_channel="PCAN_USBBUS2",
                        logical_channel="CAN2",
                        arbitration_id=0x18EBFF21,
                        is_extended=True,
                        data=dt_bytes,
                        cycle=cycle,
                        batch_index=b,
                        category="j1939_tp_dt",
                    )
                )
            # Reassembled synthetic ID for PGN 0xFEEC from SA=0x21 (priority 6): 0x18FEEC21
            expected_tp_keys.append(
                ("CAN2", 0x18FEEC21, True, vi_payload.hex(" ").upper())
            )

        for pf in batch_frames:
            expected_raw_keys.append(pf.fingerprint)
            counts_by_ch[pf.logical_channel] += 1
            if pf.is_extended:
                ext_count += 1
            else:
                std_count += 1
        batches.append(batch_frames)

    incomplete_tp: list[PlannedFrame] = []
    if include_incomplete_tp_tail:
        # Incomplete BAM TP from SA=0x22 right before stop: must NOT complete and must NOT leak across restart.
        tp_cm_partial = bytes([32, 17, 0, 3, 0xFF, 0xEC, 0xFE, 0x00])
        tp_dt_partial = bytes([1, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0x01, cycle & 0xFF])
        incomplete_tp = [
            PlannedFrame(
                hw_channel="PCAN_USBBUS2",
                logical_channel="CAN2",
                arbitration_id=0x18ECFF22,
                is_extended=True,
                data=tp_cm_partial,
                cycle=cycle,
                batch_index=batches_per_cycle,
                category="j1939_tp_incomplete_cm",
            ),
            PlannedFrame(
                hw_channel="PCAN_USBBUS2",
                logical_channel="CAN2",
                arbitration_id=0x18EBFF22,
                is_extended=True,
                data=tp_dt_partial,
                cycle=cycle,
                batch_index=batches_per_cycle,
                category="j1939_tp_incomplete_dt",
            ),
        ]
        batches.append(incomplete_tp)
        for pf in incomplete_tp:
            expected_raw_keys.append(pf.fingerprint)
            counts_by_ch[pf.logical_channel] += 1
            ext_count += 1

    return PlannedCycleWorkload(
        cycle=cycle,
        batches=batches,
        expected_raw_keys=expected_raw_keys,
        expected_tp_keys=expected_tp_keys,
        expected_counts_by_channel=counts_by_ch,
        standard_frame_count=std_count,
        extended_frame_count=ext_count,
        j1939_tp_sequences=tp_seq_count,
        incomplete_tp_frames=incomplete_tp,
    )


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = int(round((pct / 100.0) * (len(sorted_vals) - 1)))
    idx = max(0, min(idx, len(sorted_vals) - 1))
    return sorted_vals[idx]


def _latency_summary_ms(samples_ms: list[float]) -> dict[str, float]:
    if not samples_ms:
        return {"count": 0, "min": 0.0, "p50": 0.0, "p95": 0.0, "max": 0.0}
    ordered = sorted(samples_ms)
    return {
        "count": len(ordered),
        "min": round(ordered[0], 3),
        "p50": round(_percentile(ordered, 50.0), 3),
        "p95": round(_percentile(ordered, 95.0), 3),
        "max": round(ordered[-1], 3),
    }


def _frame_key(frame: dict[str, Any]) -> tuple[str, int, bool, str]:
    return (
        str(frame["channel"]),
        int(frame["arbitration_id"]),
        bool(frame["is_extended"]),
        str(frame["data_hex"]).upper(),
    )


def probe_physical_pcan_readonly() -> dict[str, Any]:
    """Strictly read-only non-invasive check for local PCAN driver and adapter presence.

    Never calls PCANBasic.Initialize, never opens can.Bus, never changes hardware
    settings, and never transmits.
    """
    report: dict[str, Any] = {
        "status": "probed_readonly",
        "hardware_opened": False,
        "tx_attempts": 0,
        "platform": {
            "system": platform.system(),
            "macos_version": platform.mac_ver()[0] if platform.system() == "Darwin" else "",
            "machine": platform.machine(),
        },
        "driver_available": False,
        "detected_channels": [],
        "notes": "",
        "channel_details": {},
    }

    interfaces = discover_hardware_interfaces()
    pcan_info = next((item for item in interfaces if item.interface == "pcan"), None)
    if pcan_info is None:
        report["notes"] = "PCAN interface entry not returned by discover_hardware_interfaces()"
        return report

    report["driver_available"] = bool(pcan_info.driver_available)
    report["detected_channels"] = list(pcan_info.detected_channels)
    report["notes"] = pcan_info.notes

    if not pcan_info.driver_available:
        return report

    def read_details() -> None:
        from can.interfaces.pcan import basic as pcan_basic

        pb = pcan_basic.PCANBasic()
        api_err, api_ver = pb.GetValue(pcan_basic.PCAN_NONEBUS, pcan_basic.PCAN_API_VERSION)
        if api_err == pcan_basic.PCAN_ERROR_OK:
            report["api_version"] = (
                api_ver.decode("latin-1", errors="replace").strip("\x00")
                if isinstance(api_ver, (bytes, bytearray))
                else str(api_ver)
            )

        cond_names = {
            pcan_basic.PCAN_CHANNEL_UNAVAILABLE: "UNAVAILABLE",
            pcan_basic.PCAN_CHANNEL_AVAILABLE: "AVAILABLE_IDLE",
            pcan_basic.PCAN_CHANNEL_OCCUPIED: "OCCUPIED",
            pcan_basic.PCAN_CHANNEL_PCANVIEW: "PCANVIEW_SHARED",
        }
        for ch_name in pcan_info.detected_channels:
            handle = pcan_basic.PCAN_CHANNEL_NAMES.get(ch_name)
            if handle is None:
                continue
            detail: dict[str, Any] = {}
            err, cond = pb.GetValue(handle, pcan_basic.PCAN_CHANNEL_CONDITION)
            if err == pcan_basic.PCAN_ERROR_OK:
                detail["condition_code"] = int(cond)
                detail["condition"] = cond_names.get(int(cond), f"UNKNOWN({cond})")
            for attr, key in (
                ("PCAN_HARDWARE_NAME", "hardware_name"),
                ("PCAN_DEVICE_PART_NUMBER", "part_number"),
                ("PCAN_CHANNEL_VERSION", "driver_version"),
            ):
                param = getattr(pcan_basic, attr, None)
                if param is None:
                    continue
                e2, val = pb.GetValue(handle, param)
                if e2 == pcan_basic.PCAN_ERROR_OK:
                    detail[key] = (
                        val.decode("latin-1", errors="replace").strip("\x00")
                        if isinstance(val, (bytes, bytearray))
                        else str(val)
                    )
            report["channel_details"][ch_name] = detail

    try:
        # On the driver thread, like every other call that can start the PCAN driver.
        PCAN_DRIVER.submit(read_details).result()
    except Exception as exc:
        report["readonly_query_warning"] = str(exc)

    return report


@dataclass
class LoadCheckReport:
    passed: bool
    simulated: dict[str, Any] = field(default_factory=dict)
    physical_discovery: dict[str, Any] = field(default_factory=dict)
    physical_passive_rx: dict[str, Any] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "simulated": self.simulated,
            "physical_discovery": self.physical_discovery,
            "physical_passive_rx": self.physical_passive_rx,
            "errors": self.errors,
        }


def run_simulated_pcan_rx_load_check(
    *,
    cycles: int = 2,
    batches_per_cycle: int = 40,
    batch_interval_ms: float = 15.0,
    tp_every_n_batches: int = 5,
    drain_timeout_s: float = 5.0,
    sample_dbc_dir: Path = SAMPLE_DBC_DIR,
    recordings_dir: Path | None = None,
    probe_hardware: bool = False,
) -> LoadCheckReport:
    """Run the deterministic simulated multi-channel PCAN receive-only load/regression check."""
    if cycles < 1:
        raise ValueError("cycles must be >= 1")
    if batches_per_cycle < 1:
        raise ValueError("batches_per_cycle must be >= 1")

    errors: list[str] = []
    all_opened_buses: list[FakeListenOnlyPcanBus] = []
    active_buses_by_hw: dict[str, FakeListenOnlyPcanBus] = {}
    cycle_reports: list[dict[str, Any]] = []
    previous_cycle_keys: set[tuple[str, int, bool, str]] = set()
    previous_cycle_bus_ids: set[int] = set()

    def fake_bus_factory(*args: Any, **kwargs: Any) -> FakeListenOnlyPcanBus:
        iface = kwargs.get("interface")
        if iface != "pcan":
            raise AssertionError(
                f"Load check only permits simulated 'pcan' interface, got {iface!r}"
            )
        if kwargs.get("listen_only") is not True:
            raise AssertionError(
                f"Load check requires listen_only=True on {kwargs.get('channel')!r}"
            )
        hw_ch = str(kwargs["channel"])
        bitrate = int(kwargs.get("bitrate", 500000))
        extra = {
            k: v
            for k, v in kwargs.items()
            if k not in {"interface", "channel", "bitrate", "listen_only"}
        }
        bus = FakeListenOnlyPcanBus(
            channel=hw_ch,
            bitrate=bitrate,
            listen_only=True,
            open_index=len(all_opened_buses) + 1,
            **extra,
        )
        all_opened_buses.append(bus)
        active_buses_by_hw[hw_ch] = bus
        return bus

    temp_ctx = (
        tempfile.TemporaryDirectory(prefix="macvector_pcan_rx_load_")
        if recordings_dir is None
        else None
    )
    rec_dir = Path(temp_ctx.name) if temp_ctx is not None else recordings_dir
    assert rec_dir is not None

    try:
        with (
            patch.dict(os.environ, {"MACVECTOR_AUTOSTART": "0"}, clear=False),
            patch("can.Bus", side_effect=fake_bus_factory),
            patch(
                "macvector.can_bus.manager._ensure_pcan_listen_only_supported",
                return_value=None,
            ),
        ):
            app = create_app(
                sample_dbc_dir=sample_dbc_dir,
                recordings_dir=rec_dir,
                auto_start_measurement=False,
                allowed_hosts=("testserver",),  # The TestClient host name.
            )

            with TestClient(app) as client:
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
                        errors.append(
                            f"Failed to configure {cfg['id']}: {resp.status_code} {resp.text}"
                        )
                        return LoadCheckReport(
                            passed=False,
                            simulated={"mode": "simulation_only", "physical_hardware_touched": False},
                            errors=errors,
                        )

                for cycle in range(1, cycles + 1):
                    active_buses_by_hw.clear()
                    cycle_errors: list[str] = []

                    workload = build_cycle_workload(
                        cycle=cycle,
                        batches_per_cycle=batches_per_cycle,
                        tp_every_n_batches=tp_every_n_batches,
                        include_incomplete_tp_tail=(cycle == 1 and cycles > 1),
                    )
                    expected_raw_counter = Counter(workload.expected_raw_keys)
                    expected_tp_counter = Counter(workload.expected_tp_keys)
                    expected_all_counter = expected_raw_counter + expected_tp_counter
                    expected_total_records = (
                        len(workload.expected_raw_keys) + len(workload.expected_tp_keys)
                    )

                    # 1. Start measurement for this cycle.
                    t_start_0 = time.monotonic()
                    start_resp = client.post("/api/measurement/start")
                    start_duration_s = time.monotonic() - t_start_0
                    if start_resp.status_code != 200:
                        cycle_errors.append(
                            f"Cycle {cycle} start failed: {start_resp.status_code} {start_resp.text}"
                        )
                        errors.extend(cycle_errors)
                        break

                    start_snap = start_resp.json()
                    for ch_id in ("CAN1", "CAN2"):
                        if start_snap["channels"][ch_id]["status"] != "connected":
                            cycle_errors.append(
                                f"Cycle {cycle} {ch_id} not connected: {start_snap['channels'][ch_id]}"
                            )

                    cycle_buses = dict(active_buses_by_hw)
                    if set(cycle_buses.keys()) != {"PCAN_USBBUS1", "PCAN_USBBUS2"}:
                        cycle_errors.append(
                            f"Cycle {cycle} unexpected opened buses: {sorted(cycle_buses.keys())}"
                        )

                    # Verify restart created fresh bus instances (no stale bus reuse).
                    current_bus_ids = {id(b) for b in cycle_buses.values()}
                    reused_buses = current_bus_ids & previous_cycle_bus_ids
                    if reused_buses:
                        cycle_errors.append(
                            f"Cycle {cycle} reused bus instance(s) from prior cycle"
                        )
                    previous_cycle_bus_ids.update(current_bus_ids)

                    # Verify clean counter reset on start/restart.
                    for ch_id in ("CAN1", "CAN2"):
                        if start_snap["channels"][ch_id]["rx_count"] != 0:
                            cycle_errors.append(
                                f"Cycle {cycle} {ch_id} rx_count did not reset to 0 on start: "
                                f"{start_snap['channels'][ch_id]['rx_count']}"
                            )

                    # 2. Stream via /ws/stream while injecting paced mixed frames from background thread.
                    inject_ts_by_key: dict[tuple[str, int, bool, str], float] = {}
                    inject_lock = threading.Lock()
                    inject_done = threading.Event()
                    inject_timing: dict[str, float] = {}
                    interval_s = max(0.0, batch_interval_ms / 1000.0)

                    def _inject_worker() -> None:
                        t_inj_0 = time.monotonic()
                        base_wall = time.time()
                        frame_offset = 0
                        for b_idx, batch in enumerate(workload.batches):
                            if b_idx > 0 and interval_s > 0.0:
                                target = t_inj_0 + b_idx * interval_s
                                remaining = target - time.monotonic()
                                if remaining > 0:
                                    time.sleep(remaining)
                            for pf in batch:
                                frame_offset += 1
                                msg = can.Message(
                                    timestamp=base_wall + frame_offset * 0.0001,
                                    arbitration_id=pf.arbitration_id,
                                    is_extended_id=pf.is_extended,
                                    data=pf.data,
                                )
                                now_mono = time.monotonic()
                                with inject_lock:
                                    inject_ts_by_key[pf.fingerprint] = now_mono
                                cycle_buses[pf.hw_channel].inject_rx(msg)
                        inject_timing["start"] = t_inj_0
                        inject_timing["end"] = time.monotonic()
                        inject_done.set()

                    observed_frames: list[dict[str, Any]] = []
                    latency_samples_ms: list[float] = []
                    snapshot_frame_count = 0

                    with client.websocket_connect("/ws/stream") as ws:
                        init_msg = ws.receive_json()
                        if init_msg.get("type") != "snapshot":
                            cycle_errors.append(
                                f"Cycle {cycle} expected initial WS snapshot, got {init_msg.get('type')!r}"
                            )
                        init_frames = init_msg.get("frames", [])
                        snapshot_frame_count = len(init_frames)
                        if snapshot_frame_count != 0:
                            cycle_errors.append(
                                f"Cycle {cycle} initial WS snapshot was not empty after start/restart: "
                                f"{snapshot_frame_count} stale frame(s)"
                            )

                        injector = threading.Thread(target=_inject_worker, daemon=True)
                        injector.start()

                        drain_start: float | None = None
                        while True:
                            payload = ws.receive_json()
                            recv_mono = time.monotonic()
                            batch_frames = payload.get("frames", [])
                            for fr in batch_frames:
                                observed_frames.append(fr)
                                fk = _frame_key(fr)
                                with inject_lock:
                                    t_sent = inject_ts_by_key.get(fk)
                                if t_sent is not None:
                                    latency_samples_ms.append(max(0.0, (recv_mono - t_sent) * 1000.0))

                            if len(observed_frames) >= expected_total_records and inject_done.is_set():
                                # Read one extra quiet tick to catch any late duplicates or spurious TP completions.
                                extra = ws.receive_json()
                                extra_frames = extra.get("frames", [])
                                if extra_frames:
                                    observed_frames.extend(extra_frames)
                                break

                            if inject_done.is_set():
                                if drain_start is None:
                                    drain_start = time.monotonic()
                                elif (time.monotonic() - drain_start) >= drain_timeout_s:
                                    break

                        injector.join(timeout=2.0)

                    t_all_done = time.monotonic()
                    inj_start = inject_timing.get("start", t_start_0)
                    inj_end = inject_timing.get("end", t_all_done)
                    injection_duration_s = max(0.0, inj_end - inj_start)
                    drain_duration_s = max(0.0, t_all_done - inj_end)
                    total_rx_duration_s = max(1e-6, t_all_done - inj_start)

                    # 3. Verify simulated-only TX blocking while active (never on real hardware).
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
                    tx_blocks = {
                        "single_shot": {
                            "status_code": single_tx.status_code,
                            "detail": single_tx.json().get("detail", ""),
                        },
                        "periodic": {
                            "status_code": periodic_tx.status_code,
                            "detail": periodic_tx.json().get("detail", ""),
                        },
                    }
                    if single_tx.status_code != 400 or "listen-only" not in tx_blocks["single_shot"]["detail"].lower():
                        cycle_errors.append(f"Cycle {cycle} single-shot TX block failed: {tx_blocks['single_shot']}")
                    if periodic_tx.status_code != 400 or "listen-only" not in tx_blocks["periodic"]["detail"].lower():
                        cycle_errors.append(f"Cycle {cycle} periodic TX block failed: {tx_blocks['periodic']}")

                    tx_jobs = client.get("/api/transmit/jobs").json()
                    if tx_jobs:
                        cycle_errors.append(f"Cycle {cycle} unexpected active TX jobs: {tx_jobs}")

                    # 4. Collect health & statistics counters before stopping.
                    health = client.get("/api/health").json()
                    stats_snap = client.get("/api/statistics").json()

                    health_rx_by_ch = {
                        ch_id: int(health["channels"][ch_id]["rx_count"])
                        for ch_id in ("CAN1", "CAN2")
                    }
                    health_rx_total = sum(health_rx_by_ch.values())
                    health_tx_total = sum(
                        int(health["channels"][ch_id]["tx_count"]) for ch_id in ("CAN1", "CAN2")
                    )
                    health_tx_attempt_total = sum(
                        int(health["channels"][ch_id]["tx_attempt_count"]) for ch_id in ("CAN1", "CAN2")
                    )
                    health_tx_failed_total = sum(
                        int(health["channels"][ch_id]["tx_failed_count"]) for ch_id in ("CAN1", "CAN2")
                    )
                    recording_dropped = int(health.get("recording_dropped", 0))

                    mon_messages = stats_snap.get("messages", [])
                    stats_tx_entries = [m for m in mon_messages if m.get("direction") == "Tx"]
                    stats_rx_total = sum(
                        int(m.get("count", 0)) for m in mon_messages if m.get("direction") == "Rx"
                    )
                    stats_errors = list(stats_snap.get("errors", []))

                    if health_tx_total != 0 or health_tx_attempt_total != 0 or health_tx_failed_total != 0:
                        cycle_errors.append(
                            f"Cycle {cycle} non-zero TX health counters: "
                            f"tx={health_tx_total}, attempts={health_tx_attempt_total}, failed={health_tx_failed_total}"
                        )
                    if stats_tx_entries:
                        cycle_errors.append(f"Cycle {cycle} LiveBusMonitor recorded Tx entries: {stats_tx_entries}")
                    if stats_errors:
                        cycle_errors.append(f"Cycle {cycle} LiveBusMonitor errors: {stats_errors}")

                    for ch_id, expected_ch_cnt in workload.expected_counts_by_channel.items():
                        if health_rx_by_ch[ch_id] != expected_ch_cnt:
                            cycle_errors.append(
                                f"Cycle {cycle} {ch_id} health rx_count={health_rx_by_ch[ch_id]}, "
                                f"expected {expected_ch_cnt}"
                            )
                    if stats_rx_total != len(workload.expected_raw_keys):
                        cycle_errors.append(
                            f"Cycle {cycle} statistics rx_count={stats_rx_total}, "
                            f"expected {len(workload.expected_raw_keys)}"
                        )

                    # 5. Exact loss, duplication, sequence continuity, cross-cycle leak, and decoding verification.
                    observed_counter: Counter[tuple[str, int, bool, str]] = Counter()
                    previous_only_keys = previous_cycle_keys - set(expected_all_counter.keys())
                    non_rx_count = 0
                    seqs: list[int] = []
                    decoded_msg_counts: Counter[str] = Counter()
                    reassembled_tp_observed = 0
                    cross_cycle_leaks = 0

                    for fr in observed_frames:
                        if fr.get("direction") != "Rx":
                            non_rx_count += 1
                        fk = _frame_key(fr)
                        observed_counter[fk] += 1
                        if fk in previous_only_keys:
                            cross_cycle_leaks += 1
                        seqs.append(int(fr["seq"]))
                        mname = fr.get("message_name")
                        if mname:
                            decoded_msg_counts[str(mname)] += 1
                        j1939 = fr.get("j1939")
                        if j1939 and j1939.get("is_tp_reassembled") and int(fr.get("dlc", 0)) > 8:
                            reassembled_tp_observed += 1

                    missing_raw = expected_raw_counter - observed_counter
                    missing_tp = expected_tp_counter - observed_counter
                    unexpected_or_dup = observed_counter - expected_all_counter
                    missing_raw_count = sum(missing_raw.values())
                    missing_tp_count = sum(missing_tp.values())
                    duplicate_or_unexpected_count = sum(unexpected_or_dup.values())

                    seq_gaps = 0
                    seq_duplicates = 0
                    if seqs:
                        if seqs[0] != 1:
                            cycle_errors.append(
                                f"Cycle {cycle} sequence did not start at 1 (got {seqs[0]})"
                            )
                        for prev_s, curr_s in zip(seqs, seqs[1:]):
                            if curr_s == prev_s:
                                seq_duplicates += 1
                            elif curr_s > prev_s + 1:
                                seq_gaps += curr_s - prev_s - 1
                            elif curr_s < prev_s:
                                cycle_errors.append(
                                    f"Cycle {cycle} out-of-order seq: {prev_s} -> {curr_s}"
                                )

                    if non_rx_count > 0:
                        cycle_errors.append(f"Cycle {cycle} observed {non_rx_count} non-Rx frame(s)")
                    if missing_raw_count > 0:
                        cycle_errors.append(f"Cycle {cycle} missing {missing_raw_count} raw RX frame(s)")
                    if missing_tp_count > 0:
                        cycle_errors.append(
                            f"Cycle {cycle} missing {missing_tp_count} reassembled J1939 TP frame(s)"
                        )
                    if duplicate_or_unexpected_count > 0:
                        cycle_errors.append(
                            f"Cycle {cycle} observed {duplicate_or_unexpected_count} duplicate/unexpected frame(s)"
                        )
                    if seq_gaps > 0 or seq_duplicates > 0:
                        cycle_errors.append(
                            f"Cycle {cycle} seq anomalies: gaps={seq_gaps}, duplicates={seq_duplicates}"
                        )
                    if cross_cycle_leaks > 0:
                        cycle_errors.append(
                            f"Cycle {cycle} leaked {cross_cycle_leaks} frame(s) from previous cycle"
                        )
                    if reassembled_tp_observed != len(workload.expected_tp_keys):
                        cycle_errors.append(
                            f"Cycle {cycle} reassembled TP count={reassembled_tp_observed}, "
                            f"expected {len(workload.expected_tp_keys)}"
                        )
                    for expected_msg in ("VCU_DriveCommand", "BMS_PackTelemetry", "EEC1", "CCVS1", "VI_FleetIdent"):
                        if decoded_msg_counts.get(expected_msg, 0) < 1:
                            cycle_errors.append(f"Cycle {cycle} missing decoded message '{expected_msg}'")

                    # 6. Stop measurement and test post-stop isolation (inject stale frames into shut-down buses).
                    t_stop_0 = time.monotonic()
                    stop_snap = client.post("/api/measurement/stop").json()
                    stop_duration_s = time.monotonic() - t_stop_0

                    if stop_snap["running"] is not False:
                        cycle_errors.append(f"Cycle {cycle} running != False after stop")
                    for ch_id in ("CAN1", "CAN2"):
                        if stop_snap["channels"][ch_id]["status"] != "disconnected":
                            cycle_errors.append(
                                f"Cycle {cycle} {ch_id} status={stop_snap['channels'][ch_id]['status']} after stop"
                            )

                    shutdown_ok = all(b.is_shutdown for b in cycle_buses.values())
                    if not shutdown_ok:
                        cycle_errors.append(f"Cycle {cycle} one or more fake buses did not shut down")

                    # Inject post-stop stale frames into the shut-down buses and confirm zero ingestion.
                    for hw_ch, stale_id in (("PCAN_USBBUS1", 0x7E0), ("PCAN_USBBUS2", 0x18FFAA55)):
                        cycle_buses[hw_ch].inject_rx(
                            can.Message(
                                timestamp=time.time(),
                                arbitration_id=stale_id,
                                is_extended_id=(hw_ch == "PCAN_USBBUS2"),
                                data=bytes([0xDE, 0xAD, cycle & 0xFF, 0x00, 0x57, 0x50, 0x00, 0x01]),
                            )
                        )
                    time.sleep(0.08)
                    post_stop_health = client.get("/api/health").json()
                    post_stop_rx_total = sum(
                        int(post_stop_health["channels"][ch_id]["rx_count"])
                        for ch_id in ("CAN1", "CAN2")
                    )
                    post_stop_leaked_frames = max(0, post_stop_rx_total - health_rx_total)
                    if post_stop_leaked_frames > 0:
                        cycle_errors.append(
                            f"Cycle {cycle} ingested {post_stop_leaked_frames} frame(s) after stop"
                        )

                    status_polls = {hw_ch: bus.status_polls for hw_ch, bus in cycle_buses.items()}
                    for hw_ch in ("PCAN_USBBUS1", "PCAN_USBBUS2"):
                        if status_polls.get(hw_ch, 0) < 1:
                            cycle_errors.append(
                                f"Cycle {cycle} expected >= 1 PCAN status() poll on {hw_ch}"
                            )

                    bus_tx_attempts = sum(len(bus.send_attempts) for bus in cycle_buses.values())
                    if bus_tx_attempts != 0:
                        cycle_errors.append(
                            f"Cycle {cycle} detected {bus_tx_attempts} bus.send() attempt(s)"
                        )

                    input_raw_total = len(workload.expected_raw_keys)
                    pipeline_dropped_raw = max(0, input_raw_total - health_rx_total)
                    ws_stream_dropped_records = missing_raw_count + missing_tp_count

                    cycle_report = {
                        "cycle": cycle,
                        "passed": len(cycle_errors) == 0,
                        "channels_opened": [
                            {
                                "hardware_channel": hw_ch,
                                "bitrate": bus.bitrate,
                                "listen_only": bus.listen_only,
                                "open_index": bus.open_index,
                            }
                            for hw_ch, bus in sorted(cycle_buses.items())
                        ],
                        "counters": {
                            "input_raw_frames": input_raw_total,
                            "input_by_channel": workload.expected_counts_by_channel,
                            "standard_11bit_frames": workload.standard_frame_count,
                            "extended_29bit_frames": workload.extended_frame_count,
                            "j1939_tp_sequences": workload.j1939_tp_sequences,
                            "incomplete_tp_frames_before_stop": len(workload.incomplete_tp_frames),
                            "expected_reassembled_tp_frames": len(workload.expected_tp_keys),
                            "expected_total_records": expected_total_records,
                            "health_rx_total": health_rx_total,
                            "health_rx_by_channel": health_rx_by_ch,
                            "statistics_rx_total": stats_rx_total,
                            "ws_stream_received_records": len(observed_frames),
                            "reassembled_tp_observed": reassembled_tp_observed,
                            "decoded_message_counts": dict(sorted(decoded_msg_counts.items())),
                        },
                        "drop_counters": {
                            "pipeline_dropped_raw": pipeline_dropped_raw,
                            "ws_stream_dropped_records": ws_stream_dropped_records,
                            "recording_dropped": recording_dropped,
                        },
                        "integrity": {
                            "missing_raw_frames": missing_raw_count,
                            "missing_reassembled_tp_frames": missing_tp_count,
                            "duplicate_or_unexpected_records": duplicate_or_unexpected_count,
                            "seq_min": min(seqs) if seqs else 0,
                            "seq_max": max(seqs) if seqs else 0,
                            "seq_gaps": seq_gaps,
                            "seq_duplicates": seq_duplicates,
                            "cross_cycle_leaks": cross_cycle_leaks,
                            "non_rx_records": non_rx_count,
                            "initial_ws_snapshot_frames": snapshot_frame_count,
                            "post_stop_leaked_frames": post_stop_leaked_frames,
                            "shutdown_verified": shutdown_ok,
                        },
                        "tx_safety": {
                            "bus_tx_attempts": bus_tx_attempts,
                            "health_tx_count": health_tx_total,
                            "health_tx_attempt_count": health_tx_attempt_total,
                            "health_tx_failed_count": health_tx_failed_total,
                            "stats_tx_entries": len(stats_tx_entries),
                            "active_tx_jobs": len(tx_jobs),
                            "tx_blocks_verified": tx_blocks,
                            "status_polls": status_polls,
                        },
                        "timings": {
                            "start_duration_s": round(start_duration_s, 4),
                            "injection_duration_s": round(injection_duration_s, 4),
                            "drain_duration_s": round(drain_duration_s, 4),
                            "total_rx_duration_s": round(total_rx_duration_s, 4),
                            "stop_duration_s": round(stop_duration_s, 4),
                            "effective_input_fps": round(
                                input_raw_total / max(1e-6, injection_duration_s), 1
                            ),
                            "effective_rx_fps": round(
                                len(observed_frames) / total_rx_duration_s, 1
                            ),
                            "ws_delivery_latency_ms": _latency_summary_ms(latency_samples_ms),
                        },
                        "errors": cycle_errors,
                    }
                    cycle_reports.append(cycle_report)
                    errors.extend(cycle_errors)
                    previous_cycle_keys.update(workload.expected_raw_keys)
                    previous_cycle_keys.update(workload.expected_tp_keys)

        total_tx_attempts = sum(len(b.send_attempts) for b in all_opened_buses)
        if total_tx_attempts != 0:
            errors.append(f"Total bus.send() attempts across all cycles: {total_tx_attempts}")

        simulated_section: dict[str, Any] = {
            "mode": "simulation_only",
            "physical_hardware_touched": False,
            "cycles_requested": cycles,
            "cycles_completed": len(cycle_reports),
            "batches_per_cycle": batches_per_cycle,
            "batch_interval_ms": batch_interval_ms,
            "total_buses_opened": len(all_opened_buses),
            "total_tx_attempts": total_tx_attempts,
            "total_input_raw_frames": sum(c["counters"]["input_raw_frames"] for c in cycle_reports),
            "total_received_records": sum(
                c["counters"]["ws_stream_received_records"] for c in cycle_reports
            ),
            "total_dropped_raw": sum(c["drop_counters"]["pipeline_dropped_raw"] for c in cycle_reports),
            "total_dropped_ws_records": sum(
                c["drop_counters"]["ws_stream_dropped_records"] for c in cycle_reports
            ),
            "total_duplicates_or_unexpected": sum(
                c["integrity"]["duplicate_or_unexpected_records"] for c in cycle_reports
            ),
            "total_cross_cycle_leaks": sum(
                c["integrity"]["cross_cycle_leaks"] for c in cycle_reports
            ),
            "total_post_stop_leaks": sum(
                c["integrity"]["post_stop_leaked_frames"] for c in cycle_reports
            ),
            "cycles": cycle_reports,
        }

        physical_discovery = (
            probe_physical_pcan_readonly()
            if probe_hardware
            else {
                "status": "not_run",
                "hardware_opened": False,
                "tx_attempts": 0,
                "notes": "Skipped unless --probe-hardware is passed (CI remains 100% deterministic simulation).",
            }
        )

        physical_passive_rx = {
            "status": "unverified",
            "hardware_opened": False,
            "tx_attempts": 0,
            "reason": (
                "Physical passive RX is never run automatically. Requires explicit user authorization, "
                "an identified isolated bench with known bitrate and 120-ohm termination, and verified "
                "electrical listen-only (no TX/ACK bits)."
            ),
        }

        return LoadCheckReport(
            passed=(len(errors) == 0 and len(cycle_reports) == cycles),
            simulated=simulated_section,
            physical_discovery=physical_discovery,
            physical_passive_rx=physical_passive_rx,
            errors=errors,
        )
    finally:
        if temp_ctx is not None:
            temp_ctx.cleanup()


def _print_human_report(report: LoadCheckReport) -> None:
    sim = report.simulated
    print("=== MacVector PCAN Receive-Only Load & Regression Check ===")
    print(f"Overall Status: {'PASS' if report.passed else 'FAIL'}")
    print(
        f"Simulated Section: mode={sim.get('mode')} | "
        f"physical_hardware_touched={sim.get('physical_hardware_touched')} | "
        f"total_tx_attempts={sim.get('total_tx_attempts')}"
    )
    print(
        f"Totals: cycles={sim.get('cycles_completed')}/{sim.get('cycles_requested')} | "
        f"input_raw={sim.get('total_input_raw_frames')} | "
        f"ws_records={sim.get('total_received_records')} | "
        f"drops(raw={sim.get('total_dropped_raw')}, ws={sim.get('total_dropped_ws_records')}) | "
        f"dups={sim.get('total_duplicates_or_unexpected')} | "
        f"cross_cycle_leaks={sim.get('total_cross_cycle_leaks')} | "
        f"post_stop_leaks={sim.get('total_post_stop_leaks')}"
    )
    for c in sim.get("cycles", []):
        cnt = c["counters"]
        drp = c["drop_counters"]
        tmg = c["timings"]
        lat = tmg["ws_delivery_latency_ms"]
        print(
            f"  Cycle {c['cycle']} [{'PASS' if c['passed'] else 'FAIL'}]: "
            f"raw={cnt['input_raw_frames']} (std={cnt['standard_11bit_frames']}, "
            f"ext={cnt['extended_29bit_frames']}, tp_seq={cnt['j1939_tp_sequences']}), "
            f"health_rx={cnt['health_rx_total']}, ws_records={cnt['ws_stream_received_records']}, "
            f"drops=(raw:{drp['pipeline_dropped_raw']}, ws:{drp['ws_stream_dropped_records']}, "
            f"rec:{drp['recording_dropped']}), "
            f"in={tmg['effective_input_fps']} fps, rx={tmg['effective_rx_fps']} fps, "
            f"ws_lat_ms=(p50:{lat['p50']}, p95:{lat['p95']}, max:{lat['max']}), "
            f"tx_attempts={c['tx_safety']['bus_tx_attempts']}"
        )
    print(
        f"Physical Discovery (Read-Only): status={report.physical_discovery.get('status')} | "
        f"driver_available={report.physical_discovery.get('driver_available', 'n/a')} | "
        f"channels={report.physical_discovery.get('detected_channels', [])}"
    )
    print(
        f"Physical Passive RX: status={report.physical_passive_rx.get('status')} "
        f"(hardware_opened={report.physical_passive_rx.get('hardware_opened')})"
    )
    if report.errors:
        print("Errors:")
        for err in report.errors:
            print(f"  - {err}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Run MacVector's reproducible simulated PCAN receive-only load/regression check "
            "(optional read-only hardware discovery via --probe-hardware)."
        )
    )
    parser.add_argument("--cycles", type=int, default=2, help="Number of start/load/stop cycles (default: 2).")
    parser.add_argument("--batches", type=int, default=40, help="Mixed frame batches per cycle (default: 40).")
    parser.add_argument(
        "--batch-interval-ms",
        type=float,
        default=15.0,
        help="Target pacing interval between batches in ms (default: 15.0).",
    )
    parser.add_argument(
        "--tp-every",
        type=int,
        default=5,
        help="Inject a multi-packet J1939 BAM TP sequence every N batches (default: 5).",
    )
    parser.add_argument(
        "--probe-hardware",
        action="store_true",
        help="Also run strictly read-only PCAN driver/channel discovery (never opens hardware).",
    )
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON report to stdout.")
    args = parser.parse_args(argv)

    report = run_simulated_pcan_rx_load_check(
        cycles=args.cycles,
        batches_per_cycle=args.batches,
        batch_interval_ms=args.batch_interval_ms,
        tp_every_n_batches=args.tp_every,
        probe_hardware=args.probe_hardware,
    )
    if args.json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        _print_human_report(report)
    return 0 if report.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
