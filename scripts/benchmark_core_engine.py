#!/usr/bin/env python3
"""Reproducible Phase 0 / Rust Core Engine Benchmark Harness for MacVector.

Runs isolated worker subprocesses per workload repeat so that wall time,
process CPU time (user + system), and peak RSS (ru_maxrss) are measured cleanly
per workload without cross-workload RSS high-water mark contamination.

Workloads:
1. engine_sim_5000fps:
   Real WorkspaceSessionCoordinator live pipeline (python-can virtual bus ->
   AsyncBufferedReader -> Notifier -> _handle_raw_event -> LiveBusMonitor ->
   J1939TransportReassembler -> DbcEngine.decode_frame -> CanFrameRecord ->
   WebSocket subscriber queue) driven by a paced producer thread at a target
   of 5,000 frames/s across CAN1 (EV Powertrain) and CAN2 (J1939 Heavy Duty).
   Measures target vs sent vs actual processed frames/s, engine backlog/drops,
   WebSocket subscriber delivery/drops, wall time, CPU time, and peak RSS.

2. compare_logs_50k_csv / compare_logs_50k_asc:
   Real WorkspaceSessionCoordinator.compare_logs([log_a, log_b]) on two
   50,000-frame recordings (100,000 frames total) generated via BusSessionLogger.
   Measures wall time, frames/s, CPU time, peak RSS, and decoded output stats.

Usage:
    MACVECTOR_USE_RUST=0 backend/.venv/bin/python \\
        scripts/benchmark_core_engine.py \\
        --backend-dir backend \\
        --repeats 3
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


def _peak_rss_mib() -> float:
    """Return process peak RSS in MiB (ru_maxrss is bytes on macOS, KiB on Linux)."""
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return raw / (1024.0 * 1024.0)
    return raw / 1024.0


def _proc_cpu_times() -> tuple[float, float]:
    """Return (user_s, sys_s) for the current process."""
    ru = resource.getrusage(resource.RUSAGE_SELF)
    return float(ru.ru_utime), float(ru.ru_stime)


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
    return meta


def _import_macvector(backend_dir: str | None) -> tuple[Any, dict[str, Any]]:
    if backend_dir:
        resolved_backend = str(Path(backend_dir).resolve())
        if resolved_backend not in sys.path:
            sys.path.insert(0, resolved_backend)

    import can  # type: ignore[import-untyped]
    import cantools  # type: ignore[import-untyped]
    import macvector  # type: ignore[import-untyped]
    import pydantic  # type: ignore[import-untyped]

    mv_file = str(Path(macvector.__file__).resolve())
    if backend_dir:
        expected_prefix = str(Path(backend_dir).resolve())
        if not Path(mv_file).is_relative_to(expected_prefix):
            raise RuntimeError(
                f"Import path verification failed: macvector imported from {mv_file}, "
                f"expected under {expected_prefix}"
            )

    backend_root = Path(mv_file).parents[2]
    info = {
        "macvector_file": mv_file,
        "backend_repo_root": str(backend_root),
        "backend_git_head": _git_head_short(backend_root),
        "MACVECTOR_USE_RUST": os.environ.get("MACVECTOR_USE_RUST"),
        "python_can_version": getattr(can, "__version__", "unknown"),
        "cantools_version": getattr(cantools, "__version__", "unknown"),
        "pydantic_version": getattr(pydantic, "__version__", "unknown"),
    }
    return macvector, info


def _build_realistic_frame_pool() -> tuple[list[tuple[int, bytes, bool]], list[tuple[int, bytes, bool]]]:
    """Pre-build realistic EV Powertrain (CAN1) and J1939 Heavy Duty (CAN2) frames.

    Matches the exact DBC message IDs and signal encodings used by
    AutomotiveTrafficSimulator in macvector/sim/traffic.py.
    """
    ev_frames: list[tuple[int, bytes, bool]] = []
    j1939_frames: list[tuple[int, bytes, bool]] = []

    for i in range(100):
        phase = (i / 100.0)
        speed_kmh = max(0.0, min(145.0, 68.0 + 55.0 * math.sin(2.0 * math.pi * phase - 0.8)))
        accel_pct = max(0.0, min(100.0, 45.0 + 42.0 * math.cos(2.0 * math.pi * phase)))
        brake_pct = max(0.0, min(65.0, -38.0 * math.cos(2.0 * math.pi * phase)))
        torque_nm = max(-220.0, min(410.0, (accel_pct * 3.8) - (brake_pct * 3.2)))
        gear = 3 if speed_kmh > 1.0 else 0
        drive_mode = 2 if torque_nm > 260 else 1
        cruise = 1 if (75.0 <= speed_kmh <= 115.0 and brake_pct < 1.0) else 0
        alive = i & 0x0F

        # CAN1 0x100 VCU_DriveCommand
        b0 = (gear & 0x0F) | ((drive_mode & 0x07) << 4) | ((cruise & 0x01) << 7)
        b1 = int(round(accel_pct / 0.4)) & 0xFF
        b2 = int(round(brake_pct / 0.4)) & 0xFF
        tq_raw = int(round(torque_nm / 0.1))
        b5 = (alive & 0x0F) | (2 << 4)
        vcu = struct.pack("<BBBhBBH", b0, b1, b2, tq_raw, b5, 0, 0)[:8]
        ev_frames.append((0x100, vcu, False))

        # CAN1 0x110 Inverter_Status
        motor_rpm = int(round(speed_kmh * 82.5))
        actual_tq_raw = int(round((torque_nm * 0.97) / 0.1))
        inv_temp_raw = int(round(52.0 + 40)) & 0xFF
        mot_temp_raw = int(round(68.0 + 40)) & 0xFF
        phase_curr_raw = int(round(min(700.0, abs(torque_nm) * 1.35 + 12.0) / 0.1)) & 0xFFFF
        inv = struct.pack("<hhBBH", motor_rpm, actual_tq_raw, inv_temp_raw, mot_temp_raw, phase_curr_raw)
        ev_frames.append((0x110, inv, False))

        # CAN1 0x300 ABS_WheelSpeeds (Motorola Big-Endian)
        fl = int(round(speed_kmh / 0.01))
        abs_p = struct.pack(">HHHH", fl, fl, fl, fl)
        ev_frames.append((0x300, abs_p, False))

        # CAN1 0x200 BMS_PackTelemetry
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

        # CAN1 0x210 BMS_CellMuxDiag
        mux_bank = i & 1
        mux = struct.pack("<BHHHB", mux_bank, 3980, 3978, 3982, 0)
        ev_frames.append((0x210, mux, False))

        # CAN2 0x0CF00400 J1939 EEC1
        rpm = max(650.0, min(2250.0, 1380.0 + 520.0 * math.sin(phase * 6.28)))
        demand_tq = int(round(58.0 + 34.0 * math.sin(phase * 6.28) + 125)) & 0xFF
        actual_tq = int(round(55.0 + 33.0 * math.sin(phase * 6.28) + 125)) & 0xFF
        rpm_raw = int(round(rpm / 0.125)) & 0xFFFF
        eec1 = struct.pack("<BBBHBBB", (1 & 0x0F) | (2 << 4), demand_tq, actual_tq, rpm_raw, 0, 0, demand_tq)
        j1939_frames.append((0x0CF00400, eec1, True))

        # CAN2 0x0CF00303 J1939 ETC1
        out_raw = int(round((rpm * 0.72) / 0.125)) & 0xFFFF
        in_raw = int(round((rpm * 0.99) / 0.125)) & 0xFFFF
        etc1 = struct.pack("<BHBHB", 0b00000101, out_raw, 4, in_raw, 0xFF)
        j1939_frames.append((0x0CF00303, etc1, True))

        # CAN2 0x18FEF100 J1939 CCVS1
        veh_spd = max(0.0, min(115.0, (rpm - 550.0) * 0.062))
        spd_raw = int(round(veh_spd / 0.00390625)) & 0xFFFF
        ccvs1 = struct.pack("<BHBBBBB", 0x00, spd_raw, 0x05, 0x00, 88, 0xFF, 0xFF)
        j1939_frames.append((0x18FEF100, ccvs1, True))

        # CAN2 0x18FEEE00 J1939 ET1
        et1 = struct.pack("<BBHHBB", 128, 82, 11856, 13376, 78, 0xFF)
        j1939_frames.append((0x18FEEE00, et1, True))

        # CAN2 0x18FEEF00 J1939 EFL_P1
        efl = struct.pack("<BHBBBBB", 105, 32154, 230, 90, 0xFF, 59, 240)
        j1939_frames.append((0x18FEEF00, efl, True))

    return ev_frames, j1939_frames


def _generate_compare_fixtures(
    recordings_dir: Path,
    fmt: str,
    frames_per_log: int,
    backend_dir: str | None,
) -> tuple[str, str]:
    """Generate two distinct deterministic recordings of `frames_per_log` frames each."""
    _import_macvector(backend_dir)
    from macvector.logging_io.recorder import BusSessionLogger  # type: ignore[import-untyped]

    ev_frames, j1939_frames = _build_realistic_frame_pool()
    logger = BusSessionLogger(recordings_dir=recordings_dir)
    names = (f"bench_run_a_{frames_per_log}.{fmt}", f"bench_run_b_{frames_per_log}.{fmt}")

    for idx, fname in enumerate(names):
        base_ts = 1000.0 + idx * 5000.0
        offset = idx * 17
        logger.start(fmt=fmt, filename=fname)  # type: ignore[arg-type]
        for i in range(frames_per_log):
            ts = base_ts + i * 0.0002  # 5,000 frames/s spacing
            if (i & 1) == 0:
                arb_id, data, is_ext = ev_frames[(i // 2 + offset) % len(ev_frames)]
                ch = "CAN1"
            else:
                arb_id, data, is_ext = j1939_frames[(i // 2 + offset) % len(j1939_frames)]
                ch = "CAN2"
            logger.record_frame(
                timestamp=ts,
                channel=ch,
                direction="Rx",
                arbitration_id=arb_id,
                data=data,
                is_extended=is_ext,
                is_fd=False,
            )
        logger.stop()

    return names


async def _run_engine_sim_worker(
    sample_dbc_dir: Path,
    target_rate_fps: int,
    duration_s: float,
) -> dict[str, Any]:
    """Run real WorkspaceSessionCoordinator under a paced 5,000 fps virtual bus load."""
    import can  # type: ignore[import-untyped]
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]

    ev_frames, j1939_frames = _build_realistic_frame_pool()
    with tempfile.TemporaryDirectory(prefix="mv_bench_sim_") as tmp:
        coord = WorkspaceSessionCoordinator(
            sample_dbc_dir=sample_dbc_dir,
            recordings_dir=Path(tmp),
        )
        # Use unique virtual channel names per run and disable built-in low-rate sim
        # so the producer thread controls the exact target frame rate.
        ch1_vcan = f"vcan_bench_ev_{os.getpid()}"
        ch2_vcan = f"vcan_bench_j1939_{os.getpid()}"
        coord.channels["CAN1"].hardware_channel = ch1_vcan
        coord.channels["CAN1"].simulator_profile = "none"
        coord.channels["CAN2"].hardware_channel = ch2_vcan
        coord.channels["CAN2"].simulator_profile = "none"

        ws_queue = coord.subscribe()
        ws_delivered = 0
        ws_batches = 0
        ws_stop = False

        async def _ws_consumer() -> None:
            nonlocal ws_delivered, ws_batches
            while not ws_stop:
                await asyncio.sleep(0.030)  # Mirrors server.py /ws/stream 33 Hz cadence
                batch_count = 0
                while not ws_queue.empty() and batch_count < 250:
                    try:
                        rec = ws_queue.get_nowait()
                        _ = rec.model_dump()
                        batch_count += 1
                    except asyncio.QueueEmpty:
                        break
                ws_delivered += batch_count
                ws_batches += 1

        await coord.start_measurement()
        ws_task = asyncio.create_task(_ws_consumer())

        # Separate virtual bus producers (same mechanism as AutomotiveTrafficSimulator)
        bus_can1 = can.Bus(interface="virtual", channel=ch1_vcan, receive_own_messages=False)
        bus_can2 = can.Bus(interface="virtual", channel=ch2_vcan, receive_own_messages=False)

        # Pre-allocate Message objects for minimal producer overhead
        ev_msgs = [
            can.Message(arbitration_id=aid, data=data, is_extended_id=is_ext)
            for aid, data, is_ext in ev_frames
        ]
        j1939_msgs = [
            can.Message(arbitration_id=aid, data=data, is_extended_id=is_ext)
            for aid, data, is_ext in j1939_frames
        ]

        target_frames = int(round(target_rate_fps * duration_s))
        sent_frames = 0
        producer_errors = 0
        stop_event = threading.Event()

        def _producer() -> None:
            nonlocal sent_frames, producer_errors
            t_start = time.perf_counter()
            ev_len = len(ev_msgs)
            j_len = len(j1939_msgs)
            burst = 10  # 10 frames per 2ms tick at 5,000 fps
            idx = 0
            while idx < target_frames and not stop_event.is_set():
                end_idx = min(target_frames, idx + burst)
                now_ts = time.time()
                for k in range(idx, end_idx):
                    try:
                        if (k & 1) == 0:
                            m = ev_msgs[(k >> 1) % ev_len]
                            m.timestamp = now_ts
                            bus_can1.send(m)
                        else:
                            m = j1939_msgs[(k >> 1) % j_len]
                            m.timestamp = now_ts
                            bus_can2.send(m)
                        sent_frames += 1
                    except Exception:
                        producer_errors += 1
                idx = end_idx
                # Pace to target_rate_fps
                expected_elapsed = idx / float(target_rate_fps)
                remaining = (t_start + expected_elapsed) - time.perf_counter()
                if remaining > 0.0005:
                    time.sleep(remaining)

        gc.collect()
        u0, s0 = _proc_cpu_times()
        wall_t0 = time.perf_counter()

        prod_thread = threading.Thread(target=_producer, name="bench-can-producer", daemon=True)
        prod_thread.start()

        # Run measurement window for exactly duration_s
        await asyncio.sleep(duration_s)
        stop_event.set()
        prod_thread.join(timeout=2.0)

        # Capture end-of-window processed counts immediately (real-time budget)
        wall_s = time.perf_counter() - wall_t0
        u1, s1 = _proc_cpu_times()

        can1_rx = coord.stats["CAN1"].rx_count
        can2_rx = coord.stats["CAN2"].rx_count
        processed_frames = can1_rx + can2_rx
        ws_queued_at_end = ws_queue.qsize()
        ws_delivered_at_end = ws_delivered
        ws_batches_at_end = ws_batches
        recent_len = len(coord._recent_frames)

        # Clean shutdown
        ws_stop = True
        await asyncio.gather(ws_task, return_exceptions=True)
        coord.unsubscribe(ws_queue)
        await coord.stop_measurement()
        bus_can1.shutdown()
        bus_can2.shutdown()

        engine_dropped = max(0, sent_frames - processed_frames)
        # Frames processed by engine that were evicted from the 4096-slot WS queue before delivery
        ws_dropped = max(0, processed_frames - ws_delivered_at_end - ws_queued_at_end)

        cpu_user_s = max(0.0, u1 - u0)
        cpu_sys_s = max(0.0, s1 - s0)
        cpu_total_s = cpu_user_s + cpu_sys_s

        return {
            "workload": f"engine_sim_{target_rate_fps}fps",
            "target_fps": float(target_rate_fps),
            "duration_target_s": float(duration_s),
            "wall_s": round(wall_s, 4),
            "target_frames": target_frames,
            "sent_frames": sent_frames,
            "sent_fps": round(sent_frames / wall_s, 2) if wall_s > 0 else 0.0,
            "processed_frames": processed_frames,
            "processed_can1": can1_rx,
            "processed_can2": can2_rx,
            "actual_fps": round(processed_frames / wall_s, 2) if wall_s > 0 else 0.0,
            "engine_dropped_frames": engine_dropped,
            "engine_drop_pct": round((engine_dropped / sent_frames) * 100.0, 2) if sent_frames > 0 else 0.0,
            "ws_delivered_frames": ws_delivered_at_end,
            "ws_queued_at_end": ws_queued_at_end,
            "ws_dropped_frames": ws_dropped,
            "ws_batches": ws_batches_at_end,
            "recent_buffer_len": recent_len,
            "producer_errors": producer_errors,
            "cpu_user_s": round(cpu_user_s, 4),
            "cpu_sys_s": round(cpu_sys_s, 4),
            "cpu_total_s": round(cpu_total_s, 4),
            "cpu_pct": round((cpu_total_s / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
            "peak_rss_mib": round(_peak_rss_mib(), 2),
        }


def _run_compare_logs_worker(
    sample_dbc_dir: Path,
    recordings_dir: Path,
    file_a: str,
    file_b: str,
    fmt: str,
    frames_per_log: int,
) -> dict[str, Any]:
    """Run real WorkspaceSessionCoordinator.compare_logs on two 50k-frame logs."""
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]

    coord = WorkspaceSessionCoordinator(
        sample_dbc_dir=sample_dbc_dir,
        recordings_dir=recordings_dir,
    )
    file_a_bytes = (recordings_dir / file_a).stat().st_size
    file_b_bytes = (recordings_dir / file_b).stat().st_size

    gc.collect()
    u0, s0 = _proc_cpu_times()
    wall_t0 = time.perf_counter()

    result = coord.compare_logs([file_a, file_b])

    wall_s = time.perf_counter() - wall_t0
    u1, s1 = _proc_cpu_times()

    logs = result.get("logs", [])
    if len(logs) != 2:
        raise RuntimeError(f"Expected 2 logs from compare_logs, got {len(logs)}")

    series_counts = [len(log["series"]) for log in logs]
    total_points = sum(sum(len(s["points"]) for s in log["series"]) for log in logs)
    truncated_flags = [bool(log["truncated"]) for log in logs]

    total_frames = frames_per_log * 2
    cpu_user_s = max(0.0, u1 - u0)
    cpu_sys_s = max(0.0, s1 - s0)
    cpu_total_s = cpu_user_s + cpu_sys_s

    return {
        "workload": f"compare_logs_{frames_per_log}_{fmt}",
        "format": fmt,
        "frames_per_log": frames_per_log,
        "total_frames": total_frames,
        "file_a_bytes": file_a_bytes,
        "file_b_bytes": file_b_bytes,
        "wall_s": round(wall_s, 4),
        "frames_per_s": round(total_frames / wall_s, 2) if wall_s > 0 else 0.0,
        "series_counts": series_counts,
        "total_points": total_points,
        "truncated": truncated_flags,
        "cpu_user_s": round(cpu_user_s, 4),
        "cpu_sys_s": round(cpu_sys_s, 4),
        "cpu_total_s": round(cpu_total_s, 4),
        "cpu_pct": round((cpu_total_s / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
        "peak_rss_mib": round(_peak_rss_mib(), 2),
    }


def _summarize_repeats(runs: list[dict[str, Any]], numeric_keys: list[str]) -> dict[str, Any]:
    summary: dict[str, Any] = {"repeats": len(runs)}
    for k in numeric_keys:
        vals = [float(r[k]) for r in runs if k in r]
        if not vals:
            continue
        summary[k] = {
            "median": round(statistics.median(vals), 4),
            "mean": round(statistics.mean(vals), 4),
            "min": round(min(vals), 4),
            "max": round(max(vals), 4),
            "stdev": round(statistics.stdev(vals), 4) if len(vals) > 1 else 0.0,
        }
    return summary


def _invoke_worker(worker_args: list[str], env: dict[str, str]) -> dict[str, Any]:
    cmd = [sys.executable, str(Path(__file__).resolve()), "--worker", *worker_args]
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Worker failed (rc={proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    # Parse last JSON line from stdout
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            return json.loads(line)
    raise RuntimeError(f"Worker produced no JSON output:\n{proc.stdout}\n{proc.stderr}")


def main() -> int:
    parser = argparse.ArgumentParser(description="MacVector Phase 0 Python Core Engine Benchmark")
    parser.add_argument("--backend-dir", type=str, default=None, help="Path to backend directory to import macvector from")
    parser.add_argument("--sample-dbc-dir", type=str, default=None, help="Path to sample_dbc directory")
    parser.add_argument("--repeats", type=int, default=3, help="Number of isolated repeats per workload")
    parser.add_argument("--sim-rate", type=int, default=5000, help="Target frames/s for live engine simulation")
    parser.add_argument("--sim-duration", type=float, default=5.0, help="Duration (seconds) per live engine repeat")
    parser.add_argument("--compare-frames", type=int, default=50000, help="Frames per log for compare_logs")
    parser.add_argument(
        "--compare-formats",
        type=str,
        default="csv,asc",
        help="Comma-separated formats to benchmark for compare_logs (csv,asc,blf)",
    )
    parser.add_argument("--json-out", type=str, default=None, help="Optional path to save full JSON results")

    # Internal worker flags
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--worker-workload", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-rec-dir", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-file-a", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-file-b", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-fmt", type=str, default=None, help=argparse.SUPPRESS)

    args = parser.parse_args()

    if args.repeats < 1 or args.sim_rate < 1 or not math.isfinite(args.sim_duration) or args.sim_duration <= 0:
        parser.error("Repeats, rate and duration must be positive")
    if not 1 <= args.compare_frames <= 50_000:
        parser.error("compare_logs accepts at most 50,000 frames per file")
    if not all(fmt.strip().lower() in {"asc", "csv", "blf"} for fmt in args.compare_formats.split(",")):
        parser.error("Use csv, asc or blf")
    if args.worker:
        _, import_info = _import_macvector(args.backend_dir)
        sample_dbc_dir = (
            Path(args.sample_dbc_dir).resolve()
            if args.sample_dbc_dir
            else Path(import_info["backend_repo_root"]) / "sample_dbc"
        )
        if args.worker_workload == "engine_sim_5000fps":
            res = asyncio.run(
                _run_engine_sim_worker(
                    sample_dbc_dir=sample_dbc_dir,
                    target_rate_fps=args.sim_rate,
                    duration_s=args.sim_duration,
                )
            )
        elif args.worker_workload == "compare_logs":
            assert args.worker_rec_dir and args.worker_file_a and args.worker_file_b and args.worker_fmt
            res = _run_compare_logs_worker(
                sample_dbc_dir=sample_dbc_dir,
                recordings_dir=Path(args.worker_rec_dir),
                file_a=args.worker_file_a,
                file_b=args.worker_file_b,
                fmt=args.worker_fmt,
                frames_per_log=args.compare_frames,
            )
        else:
            raise ValueError(f"Unknown worker workload: {args.worker_workload}")
        res["import_info"] = import_info
        print(json.dumps(res))
        return 0

    # Parent coordinator
    _, import_info = _import_macvector(args.backend_dir)
    sample_dbc_dir = (
        Path(args.sample_dbc_dir).resolve()
        if args.sample_dbc_dir
        else Path(import_info["backend_repo_root"]) / "sample_dbc"
    )
    if not sample_dbc_dir.exists():
        raise FileNotFoundError(f"sample_dbc directory not found: {sample_dbc_dir}")

    env = dict(os.environ)
    env.setdefault("MACVECTOR_USE_RUST", "0")

    common_worker_args: list[str] = ["--sample-dbc-dir", str(sample_dbc_dir)]
    if args.backend_dir:
        common_worker_args.extend(["--backend-dir", str(Path(args.backend_dir).resolve())])

    report: dict[str, Any] = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "host": _host_metadata(),
        "import_verification": import_info,
        "config": {
            "repeats": args.repeats,
            "sim_rate_fps": args.sim_rate,
            "sim_duration_s": args.sim_duration,
            "compare_frames_per_log": args.compare_frames,
            "compare_formats": [f.strip().lower() for f in args.compare_formats.split(",") if f.strip()],
            "sample_dbc_dir": str(sample_dbc_dir),
        },
        "workloads": {},
    }

    print("=== MacVector Core Engine Benchmark ===", flush=True)
    print(f"Python:      {sys.executable} ({platform.python_version()})", flush=True)
    print(f"macvector:   {import_info['macvector_file']}", flush=True)
    print(f"Backend git: {import_info['backend_git_head']}", flush=True)
    print(f"USE_RUST:    {env.get('MACVECTOR_USE_RUST')}", flush=True)
    print(f"Repeats:     {args.repeats}", flush=True)
    print(flush=True)

    # 1) Live simulated engine @ 5,000 frames/s
    sim_runs: list[dict[str, Any]] = []
    print(f"[1/2] Running engine_sim_{args.sim_rate}fps ({args.sim_rate} fps x {args.sim_duration}s, {args.repeats} repeats)...", flush=True)
    for r in range(1, args.repeats + 1):
        run_res = _invoke_worker(
            [
                *common_worker_args,
                "--worker-workload", "engine_sim_5000fps",
                "--sim-rate", str(args.sim_rate),
                "--sim-duration", str(args.sim_duration),
            ],
            env=env,
        )
        run_res["repeat"] = r
        sim_runs.append(run_res)
        print(
            f"  repeat {r}/{args.repeats}: sent={run_res['sent_frames']} ({run_res['sent_fps']} fps) "
            f"processed={run_res['processed_frames']} ({run_res['actual_fps']} fps) "
            f"engine_drops={run_res['engine_dropped_frames']} ({run_res['engine_drop_pct']}%) "
            f"ws_delivered={run_res['ws_delivered_frames']} ws_drops={run_res['ws_dropped_frames']} "
            f"wall={run_res['wall_s']}s cpu={run_res['cpu_total_s']}s ({run_res['cpu_pct']}%) "
            f"rss={run_res['peak_rss_mib']} MiB",
            flush=True,
        )

    report["workloads"][f"engine_sim_{args.sim_rate}fps"] = {
        "runs": sim_runs,
        "summary": _summarize_repeats(
            sim_runs,
            [
                "wall_s",
                "sent_frames",
                "sent_fps",
                "processed_frames",
                "actual_fps",
                "engine_dropped_frames",
                "engine_drop_pct",
                "ws_delivered_frames",
                "ws_queued_at_end",
                "ws_dropped_frames",
                "cpu_user_s",
                "cpu_sys_s",
                "cpu_total_s",
                "cpu_pct",
                "peak_rss_mib",
            ],
        ),
    }

    # 2) Offline compare_logs on 50,000 frames per log
    formats = [f.strip().lower() for f in args.compare_formats.split(",") if f.strip()]
    with tempfile.TemporaryDirectory(prefix="mv_bench_cmp_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        for fmt in formats:
            wname = f"compare_logs_{args.compare_frames}_{fmt}"
            print(
                f"\n[2/2] Generating {args.compare_frames} frames/log x 2 ({fmt}) fixtures...",
                flush=True,
            )
            file_a, file_b = _generate_compare_fixtures(
                recordings_dir=tmp_path,
                fmt=fmt,
                frames_per_log=args.compare_frames,
                backend_dir=args.backend_dir,
            )
            cmp_runs: list[dict[str, Any]] = []
            print(f"Running {wname} ({args.repeats} repeats)...", flush=True)
            for r in range(1, args.repeats + 1):
                run_res = _invoke_worker(
                    [
                        *common_worker_args,
                        "--worker-workload", "compare_logs",
                        "--worker-rec-dir", str(tmp_path),
                        "--worker-file-a", file_a,
                        "--worker-file-b", file_b,
                        "--worker-fmt", fmt,
                        "--compare-frames", str(args.compare_frames),
                    ],
                    env=env,
                )
                run_res["repeat"] = r
                cmp_runs.append(run_res)
                print(
                    f"  repeat {r}/{args.repeats}: wall={run_res['wall_s']}s "
                    f"({run_res['frames_per_s']} frames/s) "
                    f"cpu={run_res['cpu_total_s']}s ({run_res['cpu_pct']}%) "
                    f"rss={run_res['peak_rss_mib']} MiB "
                    f"series={run_res['series_counts']} pts={run_res['total_points']} "
                    f"truncated={run_res['truncated']}",
                    flush=True,
                )
            report["workloads"][wname] = {
                "runs": cmp_runs,
                "summary": _summarize_repeats(
                    cmp_runs,
                    [
                        "wall_s",
                        "frames_per_s",
                        "cpu_user_s",
                        "cpu_sys_s",
                        "cpu_total_s",
                        "cpu_pct",
                        "peak_rss_mib",
                        "total_points",
                    ],
                ),
            }

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"\nSaved JSON report to: {out_path}", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
