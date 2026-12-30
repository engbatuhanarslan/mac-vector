#!/usr/bin/env python3
"""Reproducible Phase 3 WebSocket Serialization, Periodic TX Jitter & Frontend FPS Benchmark.

Compares MACVECTOR_USE_RUST=0 (pure Python fallback) against MACVECTOR_USE_RUST=1
(Rust serde_json WS frame/batch packaging + PeriodicTxJob high-priority OS thread)
in isolated fresh subprocesses with strict native verification (zero silent fallback).

Workloads:
1. ws_batch_250:
   250-frame batch serialization latency & throughput (EV + J1939 + BAM/RTS-CTS TP):
   - Python: CanFrameRecord.model_dump() + json.dumps()
   - Rust: pack_ws_batch(records), serialize_ws_frame*250 + pack_ws_batch(pre-serialized),
     and pre-serialized pack_ws_batch hot path (/ws/stream per-client send loop).
2. ws_live_5000fps:
   Live 5,000 fps virtual-bus WorkspaceSessionCoordinator + 33 Hz /ws/stream consumer
   (CPU, RSS, actual processed fps, engine/WS drops, and batch pack latency).
3. tx_jitter:
   Periodic TX wire-level interval error & drift across 5 ms, 10 ms, and 20 ms periods
   under both 0 fps (idle) and 5,000 fps (virtual RX + 33 Hz WS consumer load),
   reporting median/p95/p99/max abs interval error, mean drift/tick, and cumulative drift.
4. frontend_fps:
   Full graphicsPerformanceBenchmark.mjs metrics + 33 Hz x 250-frame real Rust WS
   streamIngestion.ts batch latency + combined GraphicsWindow 60 FPS (<16.67 ms) margin.

Usage:
    backend/.venv/bin/python scripts/benchmark_phase3_ws_tx.py \\
        --repeats 3 \\
        --json-out /tmp/phase3_benchmark.json
"""

from __future__ import annotations

import argparse
import asyncio
import gc
import json
import math
import os
from pathlib import Path
import platform
import resource
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any


REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
FRONTEND_DIR = REPO_ROOT / "frontend"
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"


def _peak_rss_mib() -> float:
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return raw / (1024.0 * 1024.0)
    return raw / 1024.0


def _proc_cpu_times() -> tuple[float, float]:
    ru = resource.getrusage(resource.RUSAGE_SELF)
    return float(ru.ru_utime), float(ru.ru_stime)


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = (pct / 100.0) * (len(s) - 1)
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return s[lo]
    frac = idx - lo
    return s[lo] * (1.0 - frac) + s[hi] * frac


def _git_head_short(repo_dir: Path) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(repo_dir), "rev-parse", "--short", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return out or None
    except Exception:
        return None


def _host_metadata() -> dict[str, Any]:
    meta: dict[str, Any] = {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "python_version": platform.python_version(),
        "python_executable": sys.executable,
        "cpu_count": os.cpu_count(),
    }
    if sys.platform == "darwin":
        for key, sysctl_key in (
            ("cpu_brand", "machdep.cpu.brand_string"),
            ("mem_bytes", "hw.memsize"),
        ):
            try:
                val = subprocess.check_output(
                    ["sysctl", "-n", sysctl_key],
                    stderr=subprocess.DEVNULL,
                    text=True,
                ).strip()
                meta[key] = int(val) if key == "mem_bytes" else val
            except Exception:
                pass
        try:
            meta["macos_version"] = subprocess.check_output(
                ["sw_vers", "-productVersion"],
                stderr=subprocess.DEVNULL,
                text=True,
            ).strip()
            meta["macos_build"] = subprocess.check_output(
                ["sw_vers", "-buildVersion"],
                stderr=subprocess.DEVNULL,
                text=True,
            ).strip()
        except Exception:
            pass
    try:
        meta["node_version"] = subprocess.check_output(
            ["node", "--version"], stderr=subprocess.DEVNULL, text=True
        ).strip()
    except Exception:
        pass
    return meta


def _import_macvector() -> dict[str, Any]:
    resolved_backend = str(BACKEND_DIR.resolve())
    if resolved_backend not in sys.path:
        sys.path.insert(0, resolved_backend)

    import can  # type: ignore[import-untyped]
    import cantools  # type: ignore[import-untyped]
    import macvector  # type: ignore[import-untyped]
    import pydantic  # type: ignore[import-untyped]
    from macvector.j1939 import decoder as j1939  # type: ignore[import-untyped]

    rust_mod = j1939._rust_core
    rust_exports: list[str] = []
    rust_file = None
    if rust_mod is not None:
        rust_file = getattr(rust_mod, "__file__", None)
        rust_exports = sorted(
            a for a in dir(rust_mod) if not a.startswith("_") and a != "macvector_rust_core"
        )

    return {
        "macvector_file": str(Path(macvector.__file__).resolve()),
        "backend_git_head": _git_head_short(REPO_ROOT),
        "MACVECTOR_USE_RUST": os.environ.get("MACVECTOR_USE_RUST"),
        "rust_core_active": rust_mod is not None,
        "rust_core_file": rust_file,
        "rust_core_exports": rust_exports,
        "python_can_version": getattr(can, "__version__", "unknown"),
        "cantools_version": getattr(cantools, "__version__", "unknown"),
        "pydantic_version": getattr(pydantic, "__version__", "unknown"),
    }


def _build_realistic_frame_pool() -> tuple[list[tuple[int, bytes, bool]], list[tuple[int, bytes, bool]]]:
    """Deterministic EV Powertrain (CAN1) and J1939 Heavy Duty (CAN2) frame pools."""
    ev_frames: list[tuple[int, bytes, bool]] = []
    j1939_frames: list[tuple[int, bytes, bool]] = []

    for i in range(100):
        phase = i / 100.0
        speed_kmh = max(0.0, min(145.0, 68.0 + 55.0 * math.sin(2.0 * math.pi * phase - 0.8)))
        accel_pct = max(0.0, min(100.0, 45.0 + 42.0 * math.cos(2.0 * math.pi * phase)))
        brake_pct = max(0.0, min(65.0, -38.0 * math.cos(2.0 * math.pi * phase)))
        torque_nm = max(-220.0, min(410.0, (accel_pct * 3.8) - (brake_pct * 3.2)))
        gear = 3 if speed_kmh > 1.0 else 0
        drive_mode = 2 if torque_nm > 260 else 1
        cruise = 1 if (75.0 <= speed_kmh <= 115.0 and brake_pct < 1.0) else 0
        alive = i & 0x0F

        b0 = (gear & 0x0F) | ((drive_mode & 0x07) << 4) | ((cruise & 0x01) << 7)
        b1 = int(round(accel_pct / 0.4)) & 0xFF
        b2 = int(round(brake_pct / 0.4)) & 0xFF
        tq_raw = int(round(torque_nm / 0.1))
        b5 = (alive & 0x0F) | (2 << 4)
        vcu = struct.pack("<BBBhBBH", b0, b1, b2, tq_raw, b5, 0, 0)[:8]
        ev_frames.append((0x100, vcu, False))

        motor_rpm = int(round(speed_kmh * 82.5))
        actual_tq_raw = int(round((torque_nm * 0.97) / 0.1))
        inv = struct.pack(
            "<hhBBH",
            motor_rpm,
            actual_tq_raw,
            (52 + 40) & 0xFF,
            (68 + 40) & 0xFF,
            int(round(min(700.0, abs(torque_nm) * 1.35 + 12.0) / 0.1)) & 0xFFFF,
        )
        ev_frames.append((0x110, inv, False))

        fl = int(round(speed_kmh / 0.01))
        ev_frames.append((0x300, struct.pack(">HHHH", fl, fl, fl, fl), False))

        pack_curr_a = 140.0 * math.sin(phase * 6.28) + 35.0
        pack_volt_v = 792.0 - 0.06 * pack_curr_a
        bms = struct.pack(
            "<HhBBBB",
            int(round(pack_volt_v / 0.05)),
            int(round(pack_curr_a / 0.1)),
            int(round(75.0 / 0.5)) & 0xFF,
            74,
            71,
            0x12,
        )
        ev_frames.append((0x200, bms, False))

        rpm = max(650.0, min(2250.0, 1380.0 + 520.0 * math.sin(phase * 6.28)))
        demand_tq = int(round(58.0 + 34.0 * math.sin(phase * 6.28) + 125)) & 0xFF
        actual_tq = int(round(55.0 + 33.0 * math.sin(phase * 6.28) + 125)) & 0xFF
        rpm_raw = int(round(rpm / 0.125)) & 0xFFFF
        eec1 = struct.pack("<BBBHBBB", (1 & 0x0F) | (2 << 4), demand_tq, actual_tq, rpm_raw, 0, 0, demand_tq)
        j1939_frames.append((0x0CF00400, eec1, True))

        out_raw = int(round((rpm * 0.72) / 0.125)) & 0xFFFF
        in_raw = int(round((rpm * 0.99) / 0.125)) & 0xFFFF
        j1939_frames.append((0x0CF00303, struct.pack("<BHBHB", 0b00000101, out_raw, 4, in_raw, 0xFF), True))

        veh_spd = max(0.0, min(115.0, (rpm - 550.0) * 0.062))
        spd_raw = int(round(veh_spd / 0.00390625)) & 0xFFFF
        j1939_frames.append((0x18FEF100, struct.pack("<BHBBBBB", 0x00, spd_raw, 0x05, 0x00, 88, 0xFF, 0xFF), True))

        j1939_frames.append((0x18FEEE00, struct.pack("<BBHHBB", 128, 82, 11856, 13376, 78, 0xFF), True))
        j1939_frames.append((0x18FEEF00, struct.pack("<BHBBBBB", 105, 32154, 230, 90, 0xFF, 59, 240), True))

    return ev_frames, j1939_frames


def _enforce_native_ws_guard(strict_rust: bool) -> dict[str, int]:
    """Wrap native WS symbols to count invocations and poison CanFrameRecord.model_dump under Rust=1."""
    from macvector.j1939 import decoder as j1939  # type: ignore[import-untyped]
    from macvector.models import CanFrameRecord  # type: ignore[import-untyped]

    counts = {"serialize_ws_frame": 0, "pack_ws_batch": 0, "PeriodicTxJob": 0}
    if not strict_rust:
        return counts

    rust = j1939._rust_core
    if rust is None:
        raise RuntimeError("MACVECTOR_USE_RUST=1 set, but macvector_rust_core is inactive")

    orig_ser = rust.serialize_ws_frame
    orig_pack = rust.pack_ws_batch
    orig_tx = rust.PeriodicTxJob

    def spy_ser(*args: Any, **kwargs: Any) -> str:
        counts["serialize_ws_frame"] += 1
        return orig_ser(*args, **kwargs)

    def spy_pack(*args: Any, **kwargs: Any) -> str:
        counts["pack_ws_batch"] += 1
        return orig_pack(*args, **kwargs)

    def spy_tx(*args: Any, **kwargs: Any) -> Any:
        counts["PeriodicTxJob"] += 1
        return orig_tx(*args, **kwargs)

    def forbid_model_dump(self: Any, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("Silent fallback: CanFrameRecord.model_dump() called under MACVECTOR_USE_RUST=1")

    rust.serialize_ws_frame = spy_ser
    rust.pack_ws_batch = spy_pack
    rust.PeriodicTxJob = spy_tx
    CanFrameRecord.model_dump = forbid_model_dump  # type: ignore[method-assign]
    return counts


# ---------------------------------------------------------------------------
# Worker 1: WebSocket 250-frame batch serialization microbenchmark
# ---------------------------------------------------------------------------


def _run_ws_batch_250_worker(iterations: int = 200, warmup: int = 20) -> dict[str, Any]:
    env_info = _import_macvector()
    strict_rust = os.environ.get("MACVECTOR_USE_RUST") == "1"
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]
    from macvector.j1939 import decoder as j1939  # type: ignore[import-untyped]
    from macvector.j1939.decoder import (  # type: ignore[import-untyped]
        PGN_TP_CM,
        PGN_TP_DT,
        TP_CTRL_BAM,
        build_j1939_id,
    )
    from macvector.protocol_base import BusProtocolFamily, RawBusEvent  # type: ignore[import-untyped]

    counts = _enforce_native_ws_guard(strict_rust)
    ev_frames, j1939_frames = _build_realistic_frame_pool()

    with tempfile.TemporaryDirectory(prefix="mv_p3_ws_batch_") as td:
        coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=Path(td))
        coord._measurement_t0 = 1730000000.0
        q = coord.subscribe_ws()

        # Build a realistic 250-frame mix (EV Std + J1939 Ext + BAM TP reassembled)
        ts = 1730000001.0
        for i in range(123):
            aid, data, is_ext = ev_frames[i % len(ev_frames)]
            coord._handle_raw_event(
                RawBusEvent(
                    protocol=BusProtocolFamily.CAN,
                    channel="CAN1",
                    timestamp=ts + i * 0.0002,
                    direction="Rx",
                    identifier=aid,
                    payload=data,
                    is_extended=is_ext,
                    is_fd=False,
                    is_remote=False,
                    is_error=False,
                )
            )
            aid2, data2, is_ext2 = j1939_frames[i % len(j1939_frames)]
            coord._handle_raw_event(
                RawBusEvent(
                    protocol=BusProtocolFamily.J1939,
                    channel="CAN2",
                    timestamp=ts + i * 0.0002 + 0.0001,
                    direction="Rx",
                    identifier=aid2,
                    payload=data2,
                    is_extended=is_ext2,
                    is_fd=False,
                    is_remote=False,
                    is_error=False,
                )
            )

        # Add one complete BAM TP sequence (4 raw frames -> 5 emitted including reassembled 17B VI_FleetIdent)
        bam_payload = b"1MVECTORTRUCK001*"
        pgn_bam = 65260
        cm_bam = bytes([TP_CTRL_BAM, 17, 0, 3, 0xFF, pgn_bam & 0xFF, (pgn_bam >> 8) & 0xFF, (pgn_bam >> 16) & 0xFF])
        coord._handle_raw_event(
            RawBusEvent(
                protocol=BusProtocolFamily.J1939,
                channel="CAN2",
                timestamp=ts + 0.05,
                direction="Rx",
                identifier=build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0, da=0xFF),
                payload=cm_bam,
                is_extended=True,
                is_fd=False,
                is_remote=False,
                is_error=False,
            )
        )
        for seq in range(1, 4):
            chunk = bam_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
            coord._handle_raw_event(
                RawBusEvent(
                    protocol=BusProtocolFamily.J1939,
                    channel="CAN2",
                    timestamp=ts + 0.05 + seq * 0.001,
                    direction="Rx",
                    identifier=build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=0, da=0xFF),
                    payload=bytes([seq]) + chunk,
                    is_extended=True,
                    is_fd=False,
                    is_remote=False,
                    is_error=False,
                )
            )

        records = coord.get_recent_frames(limit=250)[-250:]
        assert len(records) == 250, f"Expected 250 records, got {len(records)}"

        pre_serialized: list[str] = []
        while not q.empty():
            item = q.get_nowait()
            if isinstance(item, str):
                pre_serialized.append(item)
        pre_serialized = pre_serialized[-250:]
        coord.unsubscribe_ws(q)

        def _measure(fn: Any) -> dict[str, Any]:
            for _ in range(warmup):
                out = fn()
            gc.collect()
            u0, s0 = _proc_cpu_times()
            lat_ms: list[float] = []
            payload_bytes = 0
            t_all0 = time.perf_counter()
            for _ in range(iterations):
                t0 = time.perf_counter()
                out = fn()
                lat_ms.append((time.perf_counter() - t0) * 1000.0)
                payload_bytes = len(out.encode("utf-8"))
            wall_s = time.perf_counter() - t_all0
            u1, s1 = _proc_cpu_times()
            med = statistics.median(lat_ms)
            total_frames = iterations * 250
            return {
                "iterations": iterations,
                "batch_size": 250,
                "payload_bytes": payload_bytes,
                "wall_s": round(wall_s, 4),
                "median_ms": round(med, 4),
                "mean_ms": round(statistics.mean(lat_ms), 4),
                "p95_ms": round(_percentile(lat_ms, 95), 4),
                "p99_ms": round(_percentile(lat_ms, 99), 4),
                "max_ms": round(max(lat_ms), 4),
                "batches_per_sec": round(iterations / wall_s, 1),
                "frames_per_sec": round(total_frames / wall_s, 1),
                "cpu_total_s": round((u1 - u0) + (s1 - s0), 4),
            }

        results: dict[str, Any] = {}
        # 1) Direct pack of 250 CanFrameRecords (Python: model_dump+json.dumps; Rust: pack_ws_batch(records))
        results["pack_records"] = _measure(
            lambda: coord.build_ws_packet_json("frame_batch", records, server_time=1730000010.0)
        )

        if strict_rust:
            assert len(pre_serialized) == 250
            ser_fn = j1939._rust_core.serialize_ws_frame

            def _rust_e2e() -> str:
                ser_items = [
                    ser_fn(
                        r.seq, r.timestamp, r.rel_time, r.dt, r.channel, r.direction,
                        r.arbitration_id, r.id_hex, r.frame_type, r.is_extended, r.is_fd,
                        r.is_remote, r.is_error, r.dlc, r.data_hex, r.data_ascii,
                        r.message_name, r.sender, r.signals, r.j1939,
                    )
                    for r in records
                ]
                return coord.build_ws_packet_json("frame_batch", ser_items, server_time=1730000010.0)

            results["serialize_plus_pack"] = _measure(_rust_e2e)
            results["preserialized_hot_path"] = _measure(
                lambda: coord.build_ws_packet_json("frame_batch", pre_serialized, server_time=1730000010.0)
            )
            assert counts["serialize_ws_frame"] > 0
            assert counts["pack_ws_batch"] >= 3 * (warmup + iterations)

        return {
            "workload": "ws_batch_250",
            "env": env_info,
            "native_counts": counts,
            "peak_rss_mib": round(_peak_rss_mib(), 2),
            "paths": results,
        }


# ---------------------------------------------------------------------------
# Worker 2: Live 5,000 fps virtual-bus engine + /ws/stream consumer
# ---------------------------------------------------------------------------


async def _run_ws_live_5000fps_worker(target_fps: int = 5000, duration_s: float = 4.0) -> dict[str, Any]:
    env_info = _import_macvector()
    strict_rust = os.environ.get("MACVECTOR_USE_RUST") == "1"
    import can  # type: ignore[import-untyped]
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]

    counts = _enforce_native_ws_guard(strict_rust)
    ev_frames, j1939_frames = _build_realistic_frame_pool()

    with tempfile.TemporaryDirectory(prefix="mv_p3_live_") as td:
        coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=Path(td))
        ch1_vcan = f"vcan_p3_ev_{os.getpid()}"
        ch2_vcan = f"vcan_p3_j1939_{os.getpid()}"
        coord.channels["CAN1"].hardware_channel = ch1_vcan
        coord.channels["CAN1"].simulator_profile = "none"
        coord.channels["CAN2"].hardware_channel = ch2_vcan
        coord.channels["CAN2"].simulator_profile = "none"

        ws_queue = coord.subscribe_ws()
        ws_delivered = 0
        ws_batches = 0
        ws_bytes = 0
        ws_pack_ms: list[float] = []
        ws_stop = False

        async def _ws_consumer() -> None:
            nonlocal ws_delivered, ws_batches, ws_bytes
            while not ws_stop:
                await asyncio.sleep(0.030)
                batch: list[Any] = []
                while not ws_queue.empty() and len(batch) < 250:
                    try:
                        batch.append(ws_queue.get_nowait())
                    except asyncio.QueueEmpty:
                        break
                t0 = time.perf_counter()
                payload_str = coord.build_ws_packet_json("frame_batch", batch)
                ws_pack_ms.append((time.perf_counter() - t0) * 1000.0)
                ws_delivered += len(batch)
                ws_batches += 1
                ws_bytes += len(payload_str)

        await coord.start_measurement()
        ws_task = asyncio.create_task(_ws_consumer())

        bus_can1 = can.Bus(interface="virtual", channel=ch1_vcan, receive_own_messages=False)
        bus_can2 = can.Bus(interface="virtual", channel=ch2_vcan, receive_own_messages=False)
        ev_msgs = [can.Message(arbitration_id=aid, data=d, is_extended_id=ext) for aid, d, ext in ev_frames]
        j1939_msgs = [can.Message(arbitration_id=aid, data=d, is_extended_id=ext) for aid, d, ext in j1939_frames]

        target_frames = int(round(target_fps * duration_s))
        sent_frames = 0
        stop_event = threading.Event()

        def _producer() -> None:
            nonlocal sent_frames
            t_start = time.perf_counter()
            ev_len = len(ev_msgs)
            j_len = len(j1939_msgs)
            burst = 10
            idx = 0
            while idx < target_frames and not stop_event.is_set():
                end_idx = min(target_frames, idx + burst)
                now_ts = time.time()
                for k in range(idx, end_idx):
                    if (k & 1) == 0:
                        m = ev_msgs[(k >> 1) % ev_len]
                        m.timestamp = now_ts
                        bus_can1.send(m)
                    else:
                        m = j1939_msgs[(k >> 1) % j_len]
                        m.timestamp = now_ts
                        bus_can2.send(m)
                    sent_frames += 1
                idx = end_idx
                remaining = (t_start + idx / float(target_fps)) - time.perf_counter()
                if remaining > 0.0005:
                    time.sleep(remaining)

        gc.collect()
        u0, s0 = _proc_cpu_times()
        wall_t0 = time.perf_counter()

        prod = threading.Thread(target=_producer, name="bench-p3-producer", daemon=True)
        prod.start()
        await asyncio.sleep(duration_s)
        stop_event.set()
        prod.join(timeout=2.0)

        wall_s = time.perf_counter() - wall_t0
        u1, s1 = _proc_cpu_times()

        processed_frames = coord.stats["CAN1"].rx_count + coord.stats["CAN2"].rx_count
        ws_queued_end = ws_queue.qsize()
        ws_delivered_end = ws_delivered
        ws_batches_end = ws_batches
        ws_bytes_end = ws_bytes
        pack_snapshot = list(ws_pack_ms)

        ws_stop = True
        await asyncio.gather(ws_task, return_exceptions=True)
        coord.unsubscribe_ws(ws_queue)
        await coord.stop_measurement()
        bus_can1.shutdown()
        bus_can2.shutdown()

        if strict_rust:
            assert counts["serialize_ws_frame"] > 0
            assert counts["pack_ws_batch"] > 0

        engine_dropped = max(0, sent_frames - processed_frames)
        ws_dropped = max(0, processed_frames - ws_delivered_end - ws_queued_end)
        cpu_total = max(0.0, (u1 - u0) + (s1 - s0))

        return {
            "workload": "ws_live_5000fps",
            "env": env_info,
            "native_counts": counts,
            "target_fps": target_fps,
            "duration_target_s": duration_s,
            "wall_s": round(wall_s, 4),
            "sent_frames": sent_frames,
            "sent_fps": round(sent_frames / wall_s, 1),
            "processed_frames": processed_frames,
            "actual_fps": round(processed_frames / wall_s, 1),
            "engine_dropped_frames": engine_dropped,
            "engine_drop_pct": round((engine_dropped / sent_frames) * 100.0, 2) if sent_frames else 0.0,
            "ws_delivered_frames": ws_delivered_end,
            "ws_queued_at_end": ws_queued_end,
            "ws_dropped_frames": ws_dropped,
            "ws_batches": ws_batches_end,
            "ws_total_mib": round(ws_bytes_end / (1024.0 * 1024.0), 2),
            "ws_pack_median_ms": round(statistics.median(pack_snapshot), 4) if pack_snapshot else 0.0,
            "ws_pack_p95_ms": round(_percentile(pack_snapshot, 95), 4) if pack_snapshot else 0.0,
            "cpu_total_s": round(cpu_total, 4),
            "cpu_pct": round((cpu_total / wall_s) * 100.0, 2),
            "peak_rss_mib": round(_peak_rss_mib(), 2),
        }


# ---------------------------------------------------------------------------
# Worker 3: Periodic TX jitter & drift (5 / 10 / 20 ms x idle / 5000 fps load)
# ---------------------------------------------------------------------------


async def _run_tx_jitter_worker(period_ms: int, load_fps: int) -> dict[str, Any]:
    env_info = _import_macvector()
    strict_rust = os.environ.get("MACVECTOR_USE_RUST") == "1"
    import can  # type: ignore[import-untyped]
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]
    from macvector.models import TransmitRequest  # type: ignore[import-untyped]

    counts = _enforce_native_ws_guard(strict_rust)
    if strict_rust:
        async def forbid_py_loop(self: Any, *args: Any, **kwargs: Any) -> None:
            raise RuntimeError("Silent fallback: _periodic_tx_loop called under MACVECTOR_USE_RUST=1")

        WorkspaceSessionCoordinator._periodic_tx_loop = forbid_py_loop  # type: ignore[method-assign]

    warmup_ticks = 10 if period_ms <= 10 else 5
    measured_intervals = 250 if period_ms == 5 else (150 if period_ms == 10 else 100)
    target_ticks = warmup_ticks + measured_intervals + 1

    ev_frames, j1939_frames = _build_realistic_frame_pool()

    with tempfile.TemporaryDirectory(prefix="mv_p3_tx_") as td:
        coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=Path(td))
        ch1_vcan = f"vcan_p3_tx1_{os.getpid()}"
        ch2_vcan = f"vcan_p3_tx2_{os.getpid()}"
        coord.channels["CAN1"].hardware_channel = ch1_vcan
        coord.channels["CAN1"].simulator_profile = "none"
        coord.channels["CAN2"].hardware_channel = ch2_vcan
        coord.channels["CAN2"].simulator_profile = "none"
        coord.channels["CAN2"].enabled = load_fps > 0

        ws_queue = coord.subscribe_ws() if load_fps > 0 else None
        ws_stop = False

        async def _ws_consumer() -> None:
            assert ws_queue is not None
            while not ws_stop:
                await asyncio.sleep(0.030)
                batch: list[Any] = []
                while not ws_queue.empty() and len(batch) < 250:
                    try:
                        batch.append(ws_queue.get_nowait())
                    except asyncio.QueueEmpty:
                        break
                _ = coord.build_ws_packet_json("frame_batch", batch)

        await coord.start_measurement()

        # Wrap CAN1 wire bus.send to capture exact monotonic send timestamps (ns)
        tx_transport = coord._transports["CAN1"]
        orig_bus = tx_transport._bus
        assert orig_bus is not None
        orig_send = orig_bus.send
        tx_timestamps_ns: list[int] = []

        def _timed_send(msg: Any, *args: Any, **kwargs: Any) -> Any:
            if msg.arbitration_id == 0x555:
                tx_timestamps_ns.append(time.perf_counter_ns())
            return orig_send(msg, *args, **kwargs)

        orig_bus.send = _timed_send  # type: ignore[method-assign]

        ws_task: asyncio.Task[None] | None = None
        prod_thread: threading.Thread | None = None
        stop_event = threading.Event()
        bus_can1_load = None
        bus_can2_load = None

        if load_fps > 0:
            ws_task = asyncio.create_task(_ws_consumer())
            bus_can1_load = can.Bus(interface="virtual", channel=ch1_vcan, receive_own_messages=False)
            bus_can2_load = can.Bus(interface="virtual", channel=ch2_vcan, receive_own_messages=False)
            ev_msgs = [can.Message(arbitration_id=aid, data=d, is_extended_id=ext) for aid, d, ext in ev_frames]
            j_msgs = [can.Message(arbitration_id=aid, data=d, is_extended_id=ext) for aid, d, ext in j1939_frames]

            def _rx_load_producer() -> None:
                t_start = time.perf_counter()
                ev_len = len(ev_msgs)
                j_len = len(j_msgs)
                idx = 0
                burst = 10
                while not stop_event.is_set():
                    now_ts = time.time()
                    for k in range(idx, idx + burst):
                        if (k & 1) == 0:
                            m = ev_msgs[(k >> 1) % ev_len]
                            m.timestamp = now_ts
                            bus_can1_load.send(m)
                        else:
                            m = j_msgs[(k >> 1) % j_len]
                            m.timestamp = now_ts
                            bus_can2_load.send(m)
                    idx += burst
                    rem = (t_start + idx / float(load_fps)) - time.perf_counter()
                    if rem > 0.0005:
                        time.sleep(rem)

            prod_thread = threading.Thread(target=_rx_load_producer, name="bench-tx-rxload", daemon=True)
            prod_thread.start()
            # Let RX + WS pipeline reach steady state before starting TX job
            await asyncio.sleep(0.25)

        gc.collect()
        rx_before = coord.stats["CAN1"].rx_count + (coord.stats["CAN2"].rx_count if load_fps > 0 else 0)
        u0, s0 = _proc_cpu_times()
        wall_t0 = time.perf_counter()

        info = await coord.transmit(
            TransmitRequest(
                channel="CAN1",
                arbitration_id=0x555,
                periodic=True,
                period_ms=period_ms,
                data_hex="11 22 33 44 55 66 77 88",
            )
        )
        job = coord._tx_jobs[info.job_id]
        if strict_rust:
            assert job.rust_job is not None and job.task is None
        else:
            assert job.rust_job is None and job.task is not None

        deadline = time.monotonic() + max(5.0, (target_ticks * period_ms / 1000.0) * 3.0)
        while len(tx_timestamps_ns) < target_ticks and time.monotonic() < deadline:
            await asyncio.sleep(0.01)

        await coord.stop_transmit_job(info.job_id)
        wall_s = time.perf_counter() - wall_t0
        u1, s1 = _proc_cpu_times()
        rx_after = coord.stats["CAN1"].rx_count + (coord.stats["CAN2"].rx_count if load_fps > 0 else 0)

        stop_event.set()
        if prod_thread is not None:
            prod_thread.join(timeout=2.0)
        ws_stop = True
        if ws_task is not None:
            await asyncio.gather(ws_task, return_exceptions=True)
        if ws_queue is not None:
            coord.unsubscribe_ws(ws_queue)
        await coord.stop_measurement()
        if bus_can1_load is not None:
            bus_can1_load.shutdown()
        if bus_can2_load is not None:
            bus_can2_load.shutdown()

        if strict_rust:
            assert counts["PeriodicTxJob"] == 1
            if load_fps > 0:
                assert counts["serialize_ws_frame"] > 0
                assert counts["pack_ws_batch"] > 0

        samples = tx_timestamps_ns[warmup_ticks : warmup_ticks + measured_intervals + 1]
        if len(samples) < measured_intervals + 1:
            raise RuntimeError(
                f"Insufficient TX samples for period={period_ms}ms load={load_fps}: "
                f"got {len(samples)}, expected {measured_intervals + 1}"
            )

        intervals_ms = [(samples[i] - samples[i - 1]) / 1e6 for i in range(1, len(samples))]
        abs_errors_ms = [abs(dt - period_ms) for dt in intervals_ms]
        mean_interval_ms = statistics.mean(intervals_ms)
        mean_drift_ms = mean_interval_ms - period_ms
        cumulative_drift_ms = ((samples[-1] - samples[0]) / 1e6) - (measured_intervals * period_ms)
        cpu_total = max(0.0, (u1 - u0) + (s1 - s0))

        return {
            "workload": f"tx_jitter_{period_ms}ms_{load_fps}fps",
            "period_ms": period_ms,
            "load_fps": load_fps,
            "measured_intervals": measured_intervals,
            "env": env_info,
            "native_counts": counts,
            "actual_rx_fps": round((rx_after - rx_before) / wall_s, 1) if wall_s > 0 else 0.0,
            "mean_interval_ms": round(mean_interval_ms, 4),
            "median_abs_err_ms": round(statistics.median(abs_errors_ms), 4),
            "p95_abs_err_ms": round(_percentile(abs_errors_ms, 95), 4),
            "p99_abs_err_ms": round(_percentile(abs_errors_ms, 99), 4),
            "max_abs_err_ms": round(max(abs_errors_ms), 4),
            "mean_drift_ms_per_tick": round(mean_drift_ms, 4),
            "cumulative_drift_ms": round(cumulative_drift_ms, 3),
            "wall_s": round(wall_s, 4),
            "cpu_pct": round((cpu_total / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
            "peak_rss_mib": round(_peak_rss_mib(), 2),
        }


# ---------------------------------------------------------------------------
# Worker 4: Frontend high-traffic FPS benchmark (Node.js)
# ---------------------------------------------------------------------------


def _run_frontend_fps_benchmark(repeats: int = 3) -> dict[str, Any]:
    # 1. Full graphicsPerformanceBenchmark.mjs --json
    gfx_raw = subprocess.check_output(
        ["node", str(FRONTEND_DIR / "tests" / "graphicsPerformanceBenchmark.mjs"), "--json"],
        cwd=str(FRONTEND_DIR),
        text=True,
    )
    gfx_json = json.loads(gfx_raw)

    # 2. 33 Hz x 250-frame real Rust-serialized WS ingestion + combined GraphicsWindow render
    node_script = f"""
import {{ execFileSync }} from 'node:child_process';
import {{ performance }} from 'node:perf_hooks';
import {{ loadTsModule }} from './tests/loadTsModule.mjs';
import {{
  generateDeterministicDataset,
  mountRealGraphicsWindow,
}} from './tests/graphicsBenchmarkHarness.mjs';

const {{
  MAX_SCROLL_BUFFER,
  MAX_SIGNAL_SAMPLES,
  parseStreamWsPacket,
  appendScrollFramesBuffer,
  updateOverwriteMapBatch,
  ingestFrameBatchSignals,
}} = await loadTsModule('src/utils/streamIngestion.ts');
const {{ ingestActiveSignalsFromBatch }} = await loadTsModule('src/utils/activeSignalCatalog.ts');

const pyGen = `
import json, tempfile
from pathlib import Path
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939 import decoder as j1939

rust = j1939._rust_core
assert rust is not None
with tempfile.TemporaryDirectory() as td:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=Path({str(SAMPLE_DBC_DIR)!r}), recordings_dir=Path(td))
    bursts = []
    seq = 1000
    for b in range(70):
        raw = []
        for i in range(250):
            seq += 1
            t_rel = round(36.0 + (b * 250 + i) * 0.00012, 6)
            ts = 1730000000.0 + t_rel
            slot = i % 8
            specs = [
                ("CAN1", 0x110, "0x110", "Inverter_Status", {{"MotorRPM": {{"raw": 2500 + (i%500), "value": 2500.0 + (i%500), "unit": "rpm", "label": None, "spn": None}}}}),
                ("CAN1", 0x200, "0x200", "BMS_Pack", {{"PackVoltageV": {{"raw": 380, "value": 380.0, "unit": "V", "label": None, "spn": None}}, "PackCurrentA": {{"raw": 120, "value": 120.0 + (i%40), "unit": "A", "label": None, "spn": None}}}}),
                ("CAN1", 0x100, "0x100", "VCU_DriveCommand", {{"TorqueRequestNm": {{"raw": 180, "value": 180.0 + (i%20), "unit": "Nm", "label": None, "spn": None}}}}),
                ("CAN1", 0x220, "0x220", "Thermal", {{"InverterTempC": {{"raw": 62, "value": 62.0, "unit": "degC", "label": None, "spn": None}}}}),
                ("CAN2", 0x300, "0x300", "Chassis", {{"VehicleSpeedKph": {{"raw": 80, "value": 80.0 + (i%30), "unit": "kph", "label": None, "spn": None}}}}),
                ("CAN2", 0x310, "0x310", "Steering", {{"SteeringAngleDeg": {{"raw": 15, "value": float((i%60)-30), "unit": "deg", "label": None, "spn": None}}}}),
                ("CAN2", 0x320, "0x320", "Suspension", {{"WheelAccelG": {{"raw": 1, "value": ((i%20)-10)*0.1, "unit": "g", "label": None, "spn": None}}}}),
                ("CAN2", 0x0CF00400, "0x0CF00400", "EEC1", {{"EngineSpeed": {{"raw": 12000, "value": 1500.0 + (i%200), "unit": "rpm", "label": None, "spn": 190}}}}),
            ]
            ch, aid, id_hex, msg, sigs = specs[slot]
            dhex = f"01 02 {{(i & 0xFF):02X}} {{(b & 0xFF):02X}} 05 06 07 08"
            raw.append(rust.serialize_ws_frame(seq, ts, t_rel, 0.00012, ch, "Rx", aid, id_hex, "Ext" if aid > 0x7FF else "Std", aid > 0x7FF, False, False, False, 8, dhex, "........", msg, "SIM", sigs, None))
        bursts.append(coord.build_ws_packet_json("frame_batch", raw, server_time=1730000040.0 + b * 0.030))
    print(json.dumps(bursts))
`;

const bursts = JSON.parse(execFileSync({json.dumps(sys.executable)}, ['-c', pyGen], {{
  cwd: {json.dumps(str(BACKEND_DIR))},
  env: {{ ...process.env, MACVECTOR_USE_RUST: '1', PYTHONPATH: {json.dumps(str(BACKEND_DIR))} }},
  encoding: 'utf-8',
  maxBuffer: 64 * 1024 * 1024,
}}));

const channels = {{
  CAN1: {{ id: 'CAN1', enabled: true, interface: 'virtual', hardware_channel: 'vcan0', bitrate: 500000, fd: false, data_bitrate: 2000000, protocol_hint: 'can', dbc_ids: [], simulator_profile: 'ev_powertrain' }},
  CAN2: {{ id: 'CAN2', enabled: true, interface: 'virtual', hardware_channel: 'vcan1', bitrate: 500000, fd: false, data_bitrate: 2000000, protocol_hint: 'j1939', dbc_ids: [], simulator_profile: 'j1939_heavy_duty' }},
}};

const pct = (arr, p) => {{
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * (s.length - 1)))];
}};

const rounds = [];
for (let r = 0; r < {repeats}; r++) {{
  const dataset = generateDeterministicDataset();
  const mounted = await mountRealGraphicsWindow({{ layoutMode: 'separate', dataset }});
  try {{
    const {{ env, ctx }} = mounted;
    ctx.setCaptureGeometry(false);
    let scroll = [];
    let ow = new Map();
    const active = new Map();
    const ingestMs = [];
    const renderMs = [];
    const combinedMs = [];
    for (let i = 0; i < bursts.length; i++) {{
      const t0 = performance.now();
      const pkt = parseStreamWsPacket(bursts[i]);
      scroll = appendScrollFramesBuffer(scroll, pkt.frames, MAX_SCROLL_BUFFER);
      ow = updateOverwriteMapBatch(ow, pkt.frames);
      ingestFrameBatchSignals({{ incoming: pkt.frames, signalBuffers: dataset.buffers, packetType: pkt.type, maxSignalSamples: MAX_SIGNAL_SAMPLES }});
      ingestActiveSignalsFromBatch(active, pkt.frames, t0, {{ packetType: pkt.type, running: true, replaying: false, channels }});
      const dtIngest = performance.now() - t0;
      ctx.resetFrameMetrics();
      const {{ elapsedMs: dtRender }} = env.stepAnimationFrame();
      if (i >= 10) {{
        ingestMs.push(dtIngest);
        renderMs.push(dtRender);
        combinedMs.push(dtIngest + dtRender);
      }}
    }}
    rounds.push({{
      repeat: r + 1,
      measured_batches: ingestMs.length,
      ingest_median_ms: Number(pct(ingestMs, 50).toFixed(4)),
      ingest_p95_ms: Number(pct(ingestMs, 95).toFixed(4)),
      ingest_max_ms: Number(Math.max(...ingestMs).toFixed(4)),
      render_median_ms: Number(pct(renderMs, 50).toFixed(4)),
      render_p95_ms: Number(pct(renderMs, 95).toFixed(4)),
      combined_median_ms: Number(pct(combinedMs, 50).toFixed(4)),
      combined_p95_ms: Number(pct(combinedMs, 95).toFixed(4)),
      combined_max_ms: Number(Math.max(...combinedMs).toFixed(4)),
      budget_margin_median_ms: Number((16.67 - pct(combinedMs, 50)).toFixed(4)),
      budget_margin_p95_ms: Number((16.67 - pct(combinedMs, 95)).toFixed(4)),
    }});
  }} finally {{
    await mounted.unmount();
  }}
}}

console.log(JSON.stringify({{
  payload_avg_bytes: Math.round(bursts.reduce((a, b) => a + Buffer.byteLength(b), 0) / bursts.length),
  rounds,
}}));
"""
    ing_raw = subprocess.check_output(
        ["node", "--input-type=module", "-e", node_script],
        cwd=str(FRONTEND_DIR),
        text=True,
    )
    ing_json = json.loads(ing_raw)

    return {
        "graphics_benchmark": gfx_json,
        "stream_ingestion_33hz_250frames": ing_json,
    }


# ---------------------------------------------------------------------------
# Subprocess Orchestrator & Summary Aggregation
# ---------------------------------------------------------------------------


def _spawn_worker(worker_args: list[str], *, use_rust: int) -> dict[str, Any]:
    env = os.environ.copy()
    env["MACVECTOR_USE_RUST"] = str(use_rust)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{BACKEND_DIR}{os.pathsep}{existing}" if existing else str(BACKEND_DIR)
    proc = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), *worker_args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Worker {worker_args} (MACVECTOR_USE_RUST={use_rust}) failed (rc={proc.returncode}):\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            return json.loads(line)
    raise RuntimeError(f"Worker emitted no JSON:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")


def _median_field(items: list[dict[str, Any]], key: str) -> float:
    return round(statistics.median(float(it[key]) for it in items), 4)


def run_suite(repeats: int, live_duration_s: float) -> dict[str, Any]:
    report: dict[str, Any] = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "git_head": _git_head_short(REPO_ROOT),
        "host": _host_metadata(),
        "repeats": repeats,
        "ws_batch_250": {"python": [], "rust": []},
        "ws_live_5000fps": {"python": [], "rust": []},
        "tx_jitter": {},
        "frontend_fps": {},
    }

    print(f"[Phase 3 Benchmark] repeats={repeats}, live_duration={live_duration_s}s", file=sys.stderr)

    # 1. WS 250-frame batch serialization
    for r in range(1, repeats + 1):
        for label, flag in (("python", 0), ("rust", 1)):
            print(f"  -> ws_batch_250 ({label}, repeat {r}/{repeats})", file=sys.stderr)
            out = _spawn_worker(["--worker", "ws_batch_250"], use_rust=flag)
            out["repeat"] = r
            report["ws_batch_250"][label].append(out)

    # 2. Live 5,000 fps virtual-bus engine + /ws/stream consumer
    for r in range(1, repeats + 1):
        for label, flag in (("python", 0), ("rust", 1)):
            print(f"  -> ws_live_5000fps ({label}, repeat {r}/{repeats})", file=sys.stderr)
            out = _spawn_worker(
                ["--worker", "ws_live_5000fps", "--duration", str(live_duration_s)],
                use_rust=flag,
            )
            out["repeat"] = r
            report["ws_live_5000fps"][label].append(out)

    # 3. Periodic TX jitter & drift (5, 10, 20 ms x idle 0 fps and loaded 5000 fps)
    for load_fps in (0, 5000):
        for period_ms in (5, 10, 20):
            key = f"{period_ms}ms_{load_fps}fps"
            report["tx_jitter"][key] = {"python": [], "rust": []}
            for r in range(1, repeats + 1):
                for label, flag in (("python", 0), ("rust", 1)):
                    print(f"  -> tx_jitter {key} ({label}, repeat {r}/{repeats})", file=sys.stderr)
                    out = _spawn_worker(
                        [
                            "--worker",
                            "tx_jitter",
                            "--period-ms",
                            str(period_ms),
                            "--load-fps",
                            str(load_fps),
                        ],
                        use_rust=flag,
                    )
                    out["repeat"] = r
                    report["tx_jitter"][key][label].append(out)

    # 4. Frontend FPS + 33 Hz x 250-frame Rust WS ingestion
    print("  -> frontend_fps (graphicsPerformanceBenchmark + 33Hz x 250-frame Rust WS)", file=sys.stderr)
    report["frontend_fps"] = _run_frontend_fps_benchmark(repeats=repeats)

    # Aggregate headline medians
    py_pack = [x["paths"]["pack_records"] for x in report["ws_batch_250"]["python"]]
    rs_pack = [x["paths"]["pack_records"] for x in report["ws_batch_250"]["rust"]]
    rs_e2e = [x["paths"]["serialize_plus_pack"] for x in report["ws_batch_250"]["rust"]]
    rs_hot = [x["paths"]["preserialized_hot_path"] for x in report["ws_batch_250"]["rust"]]

    summary: dict[str, Any] = {
        "ws_batch_250": {
            "python_pack_records_median_ms": _median_field(py_pack, "median_ms"),
            "python_pack_records_fps": _median_field(py_pack, "frames_per_sec"),
            "rust_pack_records_median_ms": _median_field(rs_pack, "median_ms"),
            "rust_pack_records_fps": _median_field(rs_pack, "frames_per_sec"),
            "rust_serialize_plus_pack_median_ms": _median_field(rs_e2e, "median_ms"),
            "rust_serialize_plus_pack_fps": _median_field(rs_e2e, "frames_per_sec"),
            "rust_preserialized_hot_path_median_ms": _median_field(rs_hot, "median_ms"),
            "rust_preserialized_hot_path_fps": _median_field(rs_hot, "frames_per_sec"),
            "speedup_pack_records": round(
                _median_field(py_pack, "median_ms") / max(1e-9, _median_field(rs_pack, "median_ms")), 2
            ),
            "speedup_e2e": round(
                _median_field(py_pack, "median_ms") / max(1e-9, _median_field(rs_e2e, "median_ms")), 2
            ),
            "speedup_hot_path": round(
                _median_field(py_pack, "median_ms") / max(1e-9, _median_field(rs_hot, "median_ms")), 2
            ),
        },
        "ws_live_5000fps": {
            mode: {
                "actual_fps": _median_field(rows, "actual_fps"),
                "engine_dropped_frames": _median_field(rows, "engine_dropped_frames"),
                "ws_delivered_frames": _median_field(rows, "ws_delivered_frames"),
                "ws_dropped_frames": _median_field(rows, "ws_dropped_frames"),
                "ws_pack_median_ms": _median_field(rows, "ws_pack_median_ms"),
                "ws_pack_p95_ms": _median_field(rows, "ws_pack_p95_ms"),
                "cpu_pct": _median_field(rows, "cpu_pct"),
                "peak_rss_mib": _median_field(rows, "peak_rss_mib"),
            }
            for mode, rows in report["ws_live_5000fps"].items()
        },
        "tx_jitter": {
            key: {
                mode: {
                    "median_abs_err_ms": _median_field(rows, "median_abs_err_ms"),
                    "p95_abs_err_ms": _median_field(rows, "p95_abs_err_ms"),
                    "p99_abs_err_ms": _median_field(rows, "p99_abs_err_ms"),
                    "max_abs_err_ms": _median_field(rows, "max_abs_err_ms"),
                    "mean_drift_ms_per_tick": _median_field(rows, "mean_drift_ms_per_tick"),
                    "cumulative_drift_ms": _median_field(rows, "cumulative_drift_ms"),
                }
                for mode, rows in modes.items()
            }
            for key, modes in report["tx_jitter"].items()
        },
    }
    report["summary"] = summary
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="MacVector Phase 3 WS & Periodic TX Benchmark")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--duration", type=float, default=4.0, help="Live 5000fps window seconds")
    parser.add_argument("--json-out", type=Path, default=None)
    parser.add_argument("--worker", choices=["ws_batch_250", "ws_live_5000fps", "tx_jitter"], default=None)
    parser.add_argument("--period-ms", type=int, default=10)
    parser.add_argument("--load-fps", type=int, default=0)
    args = parser.parse_args()

    if args.worker == "ws_batch_250":
        print(json.dumps(_run_ws_batch_250_worker()))
        return
    if args.worker == "ws_live_5000fps":
        print(json.dumps(asyncio.run(_run_ws_live_5000fps_worker(duration_s=args.duration))))
        return
    if args.worker == "tx_jitter":
        print(json.dumps(asyncio.run(_run_tx_jitter_worker(period_ms=args.period_ms, load_fps=args.load_fps))))
        return

    report = run_suite(repeats=args.repeats, live_duration_s=args.duration)
    rendered = json.dumps(report, indent=2)
    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(rendered + "\n", encoding="utf-8")
        print(f"Wrote benchmark JSON to {args.json_out}", file=sys.stderr)
    print(json.dumps(report["summary"], indent=2))


if __name__ == "__main__":
    main()
