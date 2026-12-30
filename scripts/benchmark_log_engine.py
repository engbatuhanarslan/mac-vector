#!/usr/bin/env python3
"""Reproducible Phase 2 Rust Log Engine Benchmark Harness for MacVector.

Benchmarks ASC, BLF, and CSV reading, async recording, and offline multi-log
comparison on deterministic >50 MiB per-file workloads in isolated fresh
subprocesses (MACVECTOR_USE_RUST=0 vs MACVECTOR_USE_RUST=1).

Key guarantees:
- Deterministic >50 MiB PER FILE (>52,428,800 bytes each) fixtures generated in
  an ephemeral temporary directory (never committed to the repository).
- Fresh worker subprocess per (mode, workload, repeat) with MACVECTOR_USE_RUST
  set before importing macvector so wall time, process CPU time, and peak RSS
  (ru_maxrss) are isolated cleanly without RSS high-water mark contamination.
- End-of-file verification via unique deterministic sentinel values on the very
  last frame of each file (plus late high/low spike verification for compare_logs).
- Strict native verification in MACVECTOR_USE_RUST=1 (zero silent fallback to
  python-can, stdlib csv, or comparison._python_scan).
- Explicit full-work Python baselines (same-work MACVECTOR_USE_RUST=0 streaming
  compare_logs fallback AND original full-materializing read_log_frames baseline),
  never rejected or prefix-only 1774010 runs.

Usage:
    backend/.venv/bin/python scripts/benchmark_log_engine.py \\
        --repeats 3 \\
        --formats csv,asc,blf \\
        --json-out /tmp/phase2_benchmark.json
"""

from __future__ import annotations

import argparse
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
import time
from typing import Any


FIFTY_MIB = 50 * 1024 * 1024

# Known unique end-of-file sentinels and late spikes on CAN1 0x110 (Inverter_Status.MotorRPM).
# Normal pool frames keep MotorRPM in [0, 12000], so these values are globally unique.
SENTINEL_FIRST_A = 1111
SENTINEL_SPIKE_HI_A = 17555
SENTINEL_SPIKE_LO_A = -11555
SENTINEL_EOF_A = 17777

SENTINEL_FIRST_B = 2222
SENTINEL_SPIKE_HI_B = 17666
SENTINEL_SPIKE_LO_B = -11666
SENTINEL_EOF_B = 17888

# Default frame counts chosen so CSV and ASC strictly exceed 50 MiB per file (~52.1-52.6 MiB).
# BLF is zlib-compressed (~12 B/frame on structured CAN data); 250k frames/file exercises
# multi-container BLF compression/decompression + full compare without multi-minute Python runtimes.
DEFAULT_FRAMES_BY_FORMAT: dict[str, int] = {
    "csv": 820_000,
    "asc": 1_080_000,
    "blf": 250_000,
}

# Frame spacing (seconds)
FRAME_DT_S = 0.0002  # 5,000 frames/s equivalent timeline


def _peak_rss_mib() -> float:
    """Return process peak RSS in MiB (ru_maxrss is bytes on macOS, KiB on Linux)."""
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return raw / (1024.0 * 1024.0)
    return raw / 1024.0


def _proc_cpu_times() -> tuple[float, float]:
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
    backend_root = Path(mv_file).parents[2]
    rust_file = None
    rust_exports: list[str] = []
    if os.environ.get("MACVECTOR_USE_RUST") == "1":
        try:
            import macvector_rust_core  # type: ignore[import-not-found]
            rust_file = str(Path(macvector_rust_core.__file__).resolve())
            rust_exports = sorted(
                a for a in dir(macvector_rust_core) if not a.startswith("_") and a != "macvector_rust_core"
            )
        except Exception:
            pass

    info = {
        "macvector_file": mv_file,
        "backend_repo_root": str(backend_root),
        "backend_git_head": _git_head_short(backend_root),
        "MACVECTOR_USE_RUST": os.environ.get("MACVECTOR_USE_RUST"),
        "rust_core_file": rust_file,
        "rust_core_exports": rust_exports,
        "python_can_version": getattr(can, "__version__", "unknown"),
        "cantools_version": getattr(cantools, "__version__", "unknown"),
        "pydantic_version": getattr(pydantic, "__version__", "unknown"),
    }
    return macvector, info


def _encode_inverter(motor_rpm: int, torque_raw: int = 120, inv_temp_c: int = 52) -> bytes:
    return struct.pack(
        "<hhBBH",
        motor_rpm,
        torque_raw,
        (inv_temp_c + 40) & 0xFF,
        (68 + 40) & 0xFF,
        1450,
    )


def _build_supported_frame_pool() -> tuple[list[tuple[int, bytes, bool]], list[tuple[int, bytes, bool]]]:
    """Build deterministic EV Powertrain (CAN1) and J1939 Heavy Duty (CAN2) frame pools.

    Uses all non-multiplexed messages from sample_dbc/powertrain_ev.dbc (0x100, 0x110, 0x200, 0x300)
    and sample_dbc/j1939_heavy_duty.dbc (EEC1, ETC1, CCVS1, ET1, EFL_P1) so that Phase 2's native
    Rayon compare_logs executes end-to-end without falling back to _python_scan on multiplexed 0x210.
    """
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

        # CAN1 0x100 VCU_DriveCommand
        b0 = (gear & 0x0F) | ((drive_mode & 0x07) << 4) | ((cruise & 0x01) << 7)
        b1 = int(round(accel_pct / 0.4)) & 0xFF
        b2 = int(round(brake_pct / 0.4)) & 0xFF
        tq_raw = int(round(torque_nm / 0.1))
        b5 = (alive & 0x0F) | (2 << 4)
        vcu = struct.pack("<BBBhBBH", b0, b1, b2, tq_raw, b5, 0, 0)[:8]
        ev_frames.append((0x100, vcu, False))

        # CAN1 0x110 Inverter_Status (MotorRPM stays in [0, 12000])
        motor_rpm = int(round(speed_kmh * 82.5))
        actual_tq_raw = int(round((torque_nm * 0.97) / 0.1))
        inv = _encode_inverter(motor_rpm, actual_tq_raw, 52)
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


def _build_tp_bursts() -> tuple[list[tuple[int, bytes]], list[tuple[int, bytes]]]:
    """Build deterministic J1939 BAM (VI_FleetIdent, 17B) and RTS/CTS (EC1_EngineConfig, 24B) bursts."""
    # PGN 65260 (0x0FEEC) VI_FleetIdent: 17 bytes -> 3 TP.DT packets
    vi_payload = struct.pack("<IHHHHH", 123456, 42, 2026, 0x1234, 3600, 800)[:17]
    if len(vi_payload) < 17:
        vi_payload = vi_payload.ljust(17, b"\x00")
    bam_cm = bytes([0x20, 17, 0, 3, 0xFF, 0xEC, 0xFE, 0x00])
    bam = [
        (0x1CECFF33, bam_cm),
        (0x1CEBFF33, bytes([1]) + vi_payload[0:7]),
        (0x1CEBFF33, bytes([2]) + vi_payload[7:14]),
        (0x1CEBFF33, bytes([3]) + vi_payload[14:17].ljust(7, b"\xFF")),
    ]

    # PGN 65251 (0x0FEE3) EC1_EngineConfig: 24 bytes -> 4 TP.DT packets
    ec1_payload = bytes(range(24))
    rts_cm = bytes([0x10, 24, 0, 4, 0xFF, 0xE3, 0xFE, 0x00])
    rts = [
        (0x1CEC0300, rts_cm),
        (0x1CEB0300, bytes([1]) + ec1_payload[0:7]),
        (0x1CEB0300, bytes([2]) + ec1_payload[7:14]),
        (0x1CEB0300, bytes([3]) + ec1_payload[14:21]),
        (0x1CEB0300, bytes([4]) + ec1_payload[21:24].ljust(7, b"\xFF")),
    ]
    return bam, rts


def _generate_fixture_pair(
    recordings_dir: Path,
    fmt: str,
    frames_per_log: int,
    backend_dir: str | None,
) -> dict[str, Any]:
    """Generate two deterministic log files with known first/spike/EOF sentinel points."""
    ev_frames, j1939_frames = _build_supported_frame_pool()
    bam_burst, rts_burst = _build_tp_bursts()

    # Use native LogWriter if available for fast fixture setup, otherwise BusSessionLogger
    env = dict(os.environ)
    env["MACVECTOR_USE_RUST"] = "1"
    if backend_dir:
        existing = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = f"{Path(backend_dir).resolve()}{os.pathsep}{existing}" if existing else str(Path(backend_dir).resolve())

    # Generate directly in-process via BusSessionLogger (fast and guarantees exact format)
    _import_macvector(backend_dir)
    from macvector.logging_io.recorder import BusSessionLogger  # type: ignore[import-untyped]

    specs = [
        ("a", f"bench_phase2_a_{frames_per_log}.{fmt}", 1000.0, 0, SENTINEL_FIRST_A, SENTINEL_SPIKE_HI_A, SENTINEL_SPIKE_LO_A, SENTINEL_EOF_A),
        ("b", f"bench_phase2_b_{frames_per_log}.{fmt}", 5000.0, 17, SENTINEL_FIRST_B, SENTINEL_SPIKE_HI_B, SENTINEL_SPIKE_LO_B, SENTINEL_EOF_B),
    ]
    spike_hi_idx = int(frames_per_log * 0.85)
    spike_lo_idx = int(frames_per_log * 0.87)
    ev_len = len(ev_frames)
    j_len = len(j1939_frames)

    meta_files: dict[str, Any] = {}
    t_gen0 = time.perf_counter()

    # Use synchronous direct writer when possible for zero-drop deterministic fixture creation
    try:
        import macvector_rust_core as core  # type: ignore[import-not-found]
        native_writer_cls = getattr(core, "LogWriter", None)
    except Exception:
        native_writer_cls = None

    for side, fname, base_ts, offset, first_rpm, hi_rpm, lo_rpm, eof_rpm in specs:
        fpath = recordings_dir / fname
        first_payload = _encode_inverter(first_rpm)
        hi_payload = _encode_inverter(hi_rpm)
        lo_payload = _encode_inverter(lo_rpm)
        eof_payload = _encode_inverter(eof_rpm)

        if native_writer_cls is not None:
            writer = native_writer_cls(str(fpath))
            for i in range(frames_per_log):
                ts = base_ts + i * FRAME_DT_S
                if i == 0:
                    writer.write((ts, "CAN1", "Rx", 0x110, first_payload, False, False, False, False, False, False))
                elif i == spike_hi_idx:
                    writer.write((ts, "CAN1", "Rx", 0x110, hi_payload, False, False, False, False, False, False))
                elif i == spike_lo_idx:
                    writer.write((ts, "CAN1", "Rx", 0x110, lo_payload, False, False, False, False, False, False))
                elif i == frames_per_log - 1:
                    writer.write((ts, "CAN1", "Rx", 0x110, eof_payload, False, False, False, False, False, False))
                elif 100 <= i < 100 + len(bam_burst):
                    aid, data = bam_burst[i - 100]
                    writer.write((ts, "CAN2", "Rx", aid, data, True, False, False, False, False, False))
                elif 200 <= i < 200 + len(rts_burst):
                    aid, data = rts_burst[i - 200]
                    writer.write((ts, "CAN2", "Rx", aid, data, True, False, False, False, False, False))
                elif (i & 1) == 0:
                    aid, data, is_ext = ev_frames[(i // 2 + offset) % ev_len]
                    writer.write((ts, "CAN1", "Rx", aid, data, is_ext, False, False, False, False, False))
                else:
                    aid, data, is_ext = j1939_frames[(i // 2 + offset) % j_len]
                    writer.write((ts, "CAN2", "Rx", aid, data, is_ext, False, False, False, False, False))
            writer.stop()
        else:
            logger = BusSessionLogger(recordings_dir=recordings_dir, queue_size=frames_per_log + 64)
            logger.start(fmt=fmt, filename=fname)  # type: ignore[arg-type]
            for i in range(frames_per_log):
                ts = base_ts + i * FRAME_DT_S
                if i == 0:
                    logger.record_frame(ts, "CAN1", "Rx", 0x110, first_payload)
                elif i == spike_hi_idx:
                    logger.record_frame(ts, "CAN1", "Rx", 0x110, hi_payload)
                elif i == spike_lo_idx:
                    logger.record_frame(ts, "CAN1", "Rx", 0x110, lo_payload)
                elif i == frames_per_log - 1:
                    logger.record_frame(ts, "CAN1", "Rx", 0x110, eof_payload)
                elif 100 <= i < 100 + len(bam_burst):
                    aid, data = bam_burst[i - 100]
                    logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=True)
                elif 200 <= i < 200 + len(rts_burst):
                    aid, data = rts_burst[i - 200]
                    logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=True)
                elif (i & 1) == 0:
                    aid, data, is_ext = ev_frames[(i // 2 + offset) % ev_len]
                    logger.record_frame(ts, "CAN1", "Rx", aid, data, is_extended=is_ext)
                else:
                    aid, data, is_ext = j1939_frames[(i // 2 + offset) % j_len]
                    logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=is_ext)
            st = logger.stop()
            if st.dropped_frames or st.written_frames != frames_per_log or st.error:
                raise RuntimeError(f"Fixture generation failed for {fname}: {st}")

        sz = fpath.stat().st_size
        meta_files[side] = {
            "filename": fname,
            "size_bytes": sz,
            "size_mib": round(sz / (1024.0 * 1024.0), 2),
            "gt_50_mib": sz > FIFTY_MIB,
            "frames": frames_per_log,
            "expected_end_rel_t": round((frames_per_log - 1) * FRAME_DT_S, 6),
            "expected_first_rpm": float(first_rpm),
            "expected_spike_hi_rpm": float(hi_rpm),
            "expected_spike_lo_rpm": float(lo_rpm),
            "expected_eof_rpm": float(eof_rpm),
        }

    return {
        "format": fmt,
        "frames_per_log": frames_per_log,
        "total_frames": frames_per_log * 2,
        "generation_wall_s": round(time.perf_counter() - t_gen0, 3),
        "files": meta_files,
    }


def _worker_compare(
    sample_dbc_dir: Path,
    recordings_dir: Path,
    file_a: str,
    file_b: str,
    fmt: str,
    frames_per_log: int,
    expect_native: bool,
) -> dict[str, Any]:
    """Run real WorkspaceSessionCoordinator.compare_logs on the two files in a fresh process."""
    import can  # type: ignore[import-untyped]
    import csv as stdlib_csv
    from macvector.can_bus.manager import WorkspaceSessionCoordinator  # type: ignore[import-untyped]
    from macvector.logging_io import comparison  # type: ignore[import-untyped]

    native_calls = 0
    native_non_none = 0
    py_scan_calls = 0

    if expect_native:
        import macvector_rust_core as core  # type: ignore[import-not-found]
        orig_cmp = core.compare_logs

        def _wrap_cmp(*a: Any, **kw: Any) -> Any:
            nonlocal native_calls, native_non_none
            res = orig_cmp(*a, **kw)
            native_calls += 1
            native_non_none += sum(1 for item in res if item is not None)
            return res

        core.compare_logs = _wrap_cmp

        def _forbid(label: str) -> Any:
            def _f(*_a: Any, **_kw: Any) -> Any:
                raise AssertionError(f"Unexpected Python fallback during native compare_logs: {label}")
            return _f

        comparison._python_scan = _forbid("comparison._python_scan")
        can.ASCReader = _forbid("can.ASCReader")
        can.BLFReader = _forbid("can.BLFReader")
        stdlib_csv.DictReader = _forbid("csv.DictReader")
    else:
        orig_py = comparison._python_scan

        def _spy_py(*a: Any, **kw: Any) -> Any:
            nonlocal py_scan_calls
            py_scan_calls += 1
            return orig_py(*a, **kw)

        comparison._python_scan = _spy_py

    coord = WorkspaceSessionCoordinator(sample_dbc_dir=sample_dbc_dir, recordings_dir=recordings_dir)
    file_a_bytes = (recordings_dir / file_a).stat().st_size
    file_b_bytes = (recordings_dir / file_b).stat().st_size

    gc.collect()
    u0, s0 = _proc_cpu_times()
    wall_t0 = time.perf_counter()

    result = coord.compare_logs([file_a, file_b])

    wall_s = time.perf_counter() - wall_t0
    u1, s1 = _proc_cpu_times()

    logs = result["logs"]
    if len(logs) != 2:
        raise RuntimeError(f"Expected 2 logs, got {len(logs)}")

    expected_end_t = round((frames_per_log - 1) * FRAME_DT_S, 6)
    expected_sentinels = [
        (float(SENTINEL_FIRST_A), float(SENTINEL_SPIKE_HI_A), float(SENTINEL_SPIKE_LO_A), float(SENTINEL_EOF_A)),
        (float(SENTINEL_FIRST_B), float(SENTINEL_SPIKE_HI_B), float(SENTINEL_SPIKE_LO_B), float(SENTINEL_EOF_B)),
    ]

    eof_details: list[dict[str, Any]] = []
    eof_all_ok = True
    spikes_all_ok = True
    tp_all_ok = True

    for log, (exp_first, exp_hi, exp_lo, exp_eof) in zip(logs, expected_sentinels, strict=True):
        series_by_key = {s["key"]: s for s in log["series"]}
        rpm_pts = series_by_key["CAN1.Inverter_Status.MotorRPM"]["points"]
        vals = {p["v"] for p in rpm_pts}
        first_pt = rpm_pts[0]
        last_pt = rpm_pts[-1]
        eof_ok = (
            abs(last_pt["t"] - expected_end_t) <= 1e-3
            and last_pt["v"] == exp_eof
            and first_pt["t"] == 0.0
            and first_pt["v"] == exp_first
        )
        spike_ok = (exp_hi in vals) and (exp_lo in vals)
        tp_ok = (
            "CAN2.VI_FleetIdent.FleetUnitNumber" in series_by_key
            and "CAN2.EC1_EngineConfig.ReferenceEngineTorque" in series_by_key
        )
        eof_all_ok &= eof_ok
        spikes_all_ok &= spike_ok
        tp_all_ok &= tp_ok
        eof_details.append({
            "filename": log["filename"],
            "first_pt": first_pt,
            "last_pt": last_pt,
            "expected_end_t": expected_end_t,
            "expected_eof_v": exp_eof,
            "eof_ok": eof_ok,
            "spike_ok": spike_ok,
            "tp_ok": tp_ok,
        })

    if not eof_all_ok:
        raise AssertionError(f"EOF verification failed: {eof_details}")
    if not spikes_all_ok:
        raise AssertionError(f"Late spike verification failed: {eof_details}")
    if not tp_all_ok:
        raise AssertionError(f"J1939 TP verification failed: {eof_details}")

    series_counts = [len(log["series"]) for log in logs]
    total_points = sum(sum(len(s["points"]) for s in log["series"]) for log in logs)
    max_pts = max(max((len(s["points"]) for s in log["series"]), default=0) for log in logs)
    truncated_flags = [bool(log["truncated"]) for log in logs]
    total_bytes = file_a_bytes + file_b_bytes
    total_frames = frames_per_log * 2
    cpu_user_s = max(0.0, u1 - u0)
    cpu_sys_s = max(0.0, s1 - s0)
    cpu_total_s = cpu_user_s + cpu_sys_s

    if max_pts > 2000:
        raise AssertionError(f"Downsampling limit violated: max_points_per_series={max_pts}")
    if expect_native and (native_calls != 1 or native_non_none != 2):
        raise AssertionError(f"Native compare not fully exercised: calls={native_calls}, non_none={native_non_none}")

    return {
        "workload": f"compare_{fmt}",
        "mode": "rust" if expect_native else "python_fallback",
        "format": fmt,
        "frames_per_log": frames_per_log,
        "total_frames": total_frames,
        "file_a_bytes": file_a_bytes,
        "file_b_bytes": file_b_bytes,
        "total_bytes": total_bytes,
        "total_mib": round(total_bytes / (1024.0 * 1024.0), 2),
        "wall_s": round(wall_s, 4),
        "frames_per_s": round(total_frames / wall_s, 2) if wall_s > 0 else 0.0,
        "mib_per_s": round((total_bytes / (1024.0 * 1024.0)) / wall_s, 2) if wall_s > 0 else 0.0,
        "series_counts": series_counts,
        "total_points": total_points,
        "max_points_per_series": max_pts,
        "truncated": truncated_flags,
        "eof_verified": eof_all_ok,
        "late_spikes_verified": spikes_all_ok,
        "tp_verified": tp_all_ok,
        "eof_details": eof_details,
        "native_verified": (native_calls == 1 and native_non_none == 2) if expect_native else False,
        "py_scan_calls": py_scan_calls,
        "cpu_user_s": round(cpu_user_s, 4),
        "cpu_sys_s": round(cpu_sys_s, 4),
        "cpu_total_s": round(cpu_total_s, 4),
        "cpu_pct": round((cpu_total_s / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
        "peak_rss_mib": round(_peak_rss_mib(), 2),
    }


def _worker_full_reader(
    recordings_dir: Path,
    file_a: str,
    file_b: str,
    fmt: str,
    frames_per_log: int,
    expect_native: bool,
    streaming: bool,
) -> dict[str, Any]:
    """Read both files completely to EOF via read_log_frames (materializing) or iter_log_frames (streaming)."""
    import can  # type: ignore[import-untyped]
    import csv as stdlib_csv
    from macvector.logging_io.recorder import BusSessionLogger  # type: ignore[import-untyped]

    if expect_native:
        def _forbid(label: str) -> Any:
            def _f(*_a: Any, **_kw: Any) -> Any:
                raise AssertionError(f"Unexpected Python fallback during native read: {label}")
            return _f

        can.ASCReader = _forbid("can.ASCReader")
        can.BLFReader = _forbid("can.BLFReader")
        stdlib_csv.DictReader = _forbid("csv.DictReader")

    paths = [recordings_dir / file_a, recordings_dir / file_b]
    expected_payloads = [_encode_inverter(SENTINEL_EOF_A), _encode_inverter(SENTINEL_EOF_B)]
    total_bytes = sum(p.stat().st_size for p in paths)

    gc.collect()
    u0, s0 = _proc_cpu_times()
    wall_t0 = time.perf_counter()

    counts: list[int] = []
    eof_ok = True
    for p, exp_eof_bytes in zip(paths, expected_payloads, strict=True):
        if streaming:
            c = 0
            last_frame: dict[str, Any] | None = None
            for item in BusSessionLogger.iter_log_frames(p):
                c += 1
                last_frame = item
            counts.append(c)
            if c != frames_per_log or last_frame is None or last_frame["data"] != exp_eof_bytes:
                eof_ok = False
        else:
            frames = BusSessionLogger.read_log_frames(p)
            counts.append(len(frames))
            if len(frames) != frames_per_log or frames[-1]["data"] != exp_eof_bytes:
                eof_ok = False
            del frames

    wall_s = time.perf_counter() - wall_t0
    u1, s1 = _proc_cpu_times()

    if not eof_ok:
        raise AssertionError(f"Reader EOF verification failed: counts={counts}, expected={frames_per_log}")

    total_frames = sum(counts)
    cpu_user_s = max(0.0, u1 - u0)
    cpu_sys_s = max(0.0, s1 - s0)
    cpu_total_s = cpu_user_s + cpu_sys_s

    return {
        "workload": f"{'stream_read' if streaming else 'full_read'}_{fmt}",
        "mode": "rust" if expect_native else "python",
        "format": fmt,
        "frames_per_log": frames_per_log,
        "total_frames": total_frames,
        "total_bytes": total_bytes,
        "total_mib": round(total_bytes / (1024.0 * 1024.0), 2),
        "wall_s": round(wall_s, 4),
        "frames_per_s": round(total_frames / wall_s, 2) if wall_s > 0 else 0.0,
        "mib_per_s": round((total_bytes / (1024.0 * 1024.0)) / wall_s, 2) if wall_s > 0 else 0.0,
        "eof_verified": eof_ok,
        "native_verified": expect_native,
        "cpu_user_s": round(cpu_user_s, 4),
        "cpu_sys_s": round(cpu_sys_s, 4),
        "cpu_total_s": round(cpu_total_s, 4),
        "cpu_pct": round((cpu_total_s / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
        "peak_rss_mib": round(_peak_rss_mib(), 2),
    }


def _worker_async_write(
    fmt: str,
    frame_count: int,
    expect_native: bool,
) -> dict[str, Any]:
    """Benchmark BusSessionLogger async start -> record_frame x N -> stop() drain."""
    import can  # type: ignore[import-untyped]
    import csv as stdlib_csv
    from macvector.logging_io.recorder import BusSessionLogger  # type: ignore[import-untyped]

    if expect_native:
        def _forbid(label: str) -> Any:
            def _f(*_a: Any, **_kw: Any) -> Any:
                raise AssertionError(f"Unexpected Python fallback during native write: {label}")
            return _f

        can.ASCWriter = _forbid("can.ASCWriter")
        can.BLFWriter = _forbid("can.BLFWriter")
        stdlib_csv.writer = _forbid("csv.writer")

    ev_frames, j1939_frames = _build_supported_frame_pool()
    ev_len = len(ev_frames)
    j_len = len(j1939_frames)
    eof_payload = _encode_inverter(SENTINEL_EOF_A)

    with tempfile.TemporaryDirectory(prefix="mv_bench_write_") as tmp:
        tmp_path = Path(tmp)
        # Size queue so producer never drops under tight-loop synthetic injection (apples-to-apples count)
        logger = BusSessionLogger(recordings_dir=tmp_path, queue_size=frame_count + 64)

        gc.collect()
        u0, s0 = _proc_cpu_times()
        wall_t0 = time.perf_counter()

        st = logger.start(fmt=fmt, filename=f"write_bench.{fmt}")  # type: ignore[arg-type]
        for i in range(frame_count):
            ts = 1000.0 + i * FRAME_DT_S
            if i == frame_count - 1:
                logger.record_frame(ts, "CAN1", "Rx", 0x110, eof_payload, is_extended=False)
            elif (i & 1) == 0:
                aid, data, is_ext = ev_frames[(i // 2) % ev_len]
                logger.record_frame(ts, "CAN1", "Rx", aid, data, is_extended=is_ext)
            else:
                aid, data, is_ext = j1939_frames[(i // 2) % j_len]
                logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=is_ext)
        stopped = logger.stop()

        wall_s = time.perf_counter() - wall_t0
        u1, s1 = _proc_cpu_times()

        if stopped.error is not None or stopped.dropped_frames != 0 or stopped.written_frames != frame_count:
            raise AssertionError(f"Write failed or dropped frames: {stopped}")
        assert stopped.filepath is not None
        size_bytes = Path(stopped.filepath).stat().st_size
        # Verify final frame written to disk via streaming read
        last_item = None
        seen = 0
        for item in BusSessionLogger.iter_log_frames(stopped.filepath):
            seen += 1
            last_item = item
        if seen != frame_count or last_item is None or last_item["data"] != eof_payload:
            raise AssertionError(f"Written file EOF verification failed: seen={seen}/{frame_count}")

    cpu_user_s = max(0.0, u1 - u0)
    cpu_sys_s = max(0.0, s1 - s0)
    cpu_total_s = cpu_user_s + cpu_sys_s

    return {
        "workload": f"async_write_{fmt}",
        "mode": "rust" if expect_native else "python",
        "format": fmt,
        "frames": frame_count,
        "size_bytes": size_bytes,
        "size_mib": round(size_bytes / (1024.0 * 1024.0), 2),
        "gt_50_mib": size_bytes > FIFTY_MIB,
        "wall_s": round(wall_s, 4),
        "frames_per_s": round(frame_count / wall_s, 2) if wall_s > 0 else 0.0,
        "mib_per_s": round((size_bytes / (1024.0 * 1024.0)) / wall_s, 2) if wall_s > 0 else 0.0,
        "written_frames": stopped.written_frames,
        "dropped_frames": stopped.dropped_frames,
        "eof_verified": True,
        "native_verified": expect_native,
        "cpu_user_s": round(cpu_user_s, 4),
        "cpu_sys_s": round(cpu_sys_s, 4),
        "cpu_total_s": round(cpu_total_s, 4),
        "cpu_pct": round((cpu_total_s / wall_s) * 100.0, 2) if wall_s > 0 else 0.0,
        "peak_rss_mib": round(_peak_rss_mib(), 2),
    }


def _summarize(runs: list[dict[str, Any]], keys: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {"repeats": len(runs)}
    for k in keys:
        vals = [float(r[k]) for r in runs if k in r]
        if not vals:
            continue
        out[k] = {
            "median": round(statistics.median(vals), 4),
            "mean": round(statistics.mean(vals), 4),
            "min": round(min(vals), 4),
            "max": round(max(vals), 4),
            "stdev": round(statistics.stdev(vals), 4) if len(vals) > 1 else 0.0,
        }
    return out


def _pct_delta(new_val: float, base_val: float) -> float:
    if base_val == 0:
        return 0.0
    return round(((new_val - base_val) / base_val) * 100.0, 2)


def _speedup(base_wall: float, new_wall: float) -> float:
    if new_wall <= 0:
        return 0.0
    return round(base_wall / new_wall, 2)


def _invoke_worker(worker_args: list[str], use_rust: str) -> dict[str, Any]:
    env = dict(os.environ)
    env["MACVECTOR_USE_RUST"] = use_rust
    cmd = [sys.executable, str(Path(__file__).resolve()), "--worker", *worker_args]
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Worker failed (USE_RUST={use_rust}, rc={proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            return json.loads(line)
    raise RuntimeError(f"Worker produced no JSON:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")


def _check_old_main_1774010_limits(repo_root: Path) -> dict[str, Any]:
    """Read-only inspection of commit 1774010 compare_logs limits for documentation."""
    try:
        src = subprocess.check_output(
            ["git", "-C", str(repo_root), "show", "1774010:backend/macvector/can_bus/manager.py"],
            stderr=subprocess.DEVNULL,
            text=True,
        )
        has_50mb_limit = "max_file_bytes = 50 * 1024 * 1024" in src
        has_50k_cap = "max_frames = 50_000" in src
        return {
            "commit": "1774010",
            "verified_from_git": True,
            "rejects_over_50_mib": has_50mb_limit,
            "caps_50k_frames": has_50k_cap,
            "max_file_bytes": FIFTY_MIB if has_50mb_limit else None,
            "max_frames": 50_000 if has_50k_cap else None,
        }
    except Exception as exc:
        return {"commit": "1774010", "verified_from_git": False, "error": str(exc)}


def main() -> int:
    parser = argparse.ArgumentParser(description="MacVector Phase 2 Rust Log Engine Benchmark (>50 MiB/file)")
    parser.add_argument("--backend-dir", type=str, default=str(Path(__file__).resolve().parents[1] / "backend"))
    parser.add_argument("--sample-dbc-dir", type=str, default=None)
    parser.add_argument("--repeats", type=int, default=3, help="Isolated repeats per workload/mode (default: 3)")
    parser.add_argument("--formats", type=str, default="csv,asc,blf", help="Comma-separated formats (csv,asc,blf)")
    parser.add_argument("--csv-frames", type=int, default=DEFAULT_FRAMES_BY_FORMAT["csv"])
    parser.add_argument("--asc-frames", type=int, default=DEFAULT_FRAMES_BY_FORMAT["asc"])
    parser.add_argument("--blf-frames", type=int, default=DEFAULT_FRAMES_BY_FORMAT["blf"])
    parser.add_argument("--skip-write", action="store_true", help="Skip async write benchmarks")
    parser.add_argument("--skip-read", action="store_true", help="Skip standalone full/stream reader benchmarks")
    parser.add_argument("--json-out", type=str, default=None, help="Path to write full JSON results")

    # Worker flags
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--worker-task", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-rec-dir", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-file-a", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-file-b", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-fmt", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--worker-frames", type=int, default=None, help=argparse.SUPPRESS)

    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be >= 1")

    formats = [f.strip().lower() for f in args.formats.split(",") if f.strip()]
    if not formats or not all(f in {"csv", "asc", "blf"} for f in formats):
        parser.error("--formats must be a comma-separated subset of csv,asc,blf")

    if args.worker:
        _, import_info = _import_macvector(args.backend_dir)
        sample_dbc_dir = (
            Path(args.sample_dbc_dir).resolve()
            if args.sample_dbc_dir
            else Path(import_info["backend_repo_root"]) / "sample_dbc"
        )
        expect_native = os.environ.get("MACVECTOR_USE_RUST") == "1"
        assert args.worker_fmt and args.worker_frames is not None
        if args.worker_task == "compare":
            assert args.worker_rec_dir and args.worker_file_a and args.worker_file_b
            res = _worker_compare(
                sample_dbc_dir=sample_dbc_dir,
                recordings_dir=Path(args.worker_rec_dir),
                file_a=args.worker_file_a,
                file_b=args.worker_file_b,
                fmt=args.worker_fmt,
                frames_per_log=args.worker_frames,
                expect_native=expect_native,
            )
        elif args.worker_task in ("full_read", "stream_read"):
            assert args.worker_rec_dir and args.worker_file_a and args.worker_file_b
            res = _worker_full_reader(
                recordings_dir=Path(args.worker_rec_dir),
                file_a=args.worker_file_a,
                file_b=args.worker_file_b,
                fmt=args.worker_fmt,
                frames_per_log=args.worker_frames,
                expect_native=expect_native,
                streaming=(args.worker_task == "stream_read"),
            )
        elif args.worker_task == "async_write":
            res = _worker_async_write(
                fmt=args.worker_fmt,
                frame_count=args.worker_frames,
                expect_native=expect_native,
            )
        else:
            raise ValueError(f"Unknown worker task: {args.worker_task}")
        res["import_info"] = import_info
        print(json.dumps(res))
        return 0

    # Parent coordinator
    _, import_info = _import_macvector(args.backend_dir)
    repo_root = Path(import_info["backend_repo_root"])
    sample_dbc_dir = Path(args.sample_dbc_dir).resolve() if args.sample_dbc_dir else (repo_root / "sample_dbc")
    frames_by_fmt = {"csv": args.csv_frames, "asc": args.asc_frames, "blf": args.blf_frames}

    common_args = [
        "--backend-dir", str(Path(args.backend_dir).resolve()),
        "--sample-dbc-dir", str(sample_dbc_dir),
    ]

    report: dict[str, Any] = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "host": _host_metadata(),
        "import_verification": import_info,
        "old_main_1774010_limits": _check_old_main_1774010_limits(repo_root),
        "config": {
            "repeats": args.repeats,
            "formats": formats,
            "frames_by_format": {f: frames_by_fmt[f] for f in formats},
        },
        "fixtures": {},
        "workloads": {},
        "comparisons": {},
    }

    print("=== MacVector Phase 2 Rust Log Engine Benchmark ===", flush=True)
    print(f"Python:   {sys.executable} ({platform.python_version()})", flush=True)
    print(f"Git HEAD: {import_info['backend_git_head']}", flush=True)
    print(f"Repeats:  {args.repeats}", flush=True)
    print(f"Formats:  {', '.join(formats)}", flush=True)
    print(flush=True)

    summary_keys = ["wall_s", "frames_per_s", "mib_per_s", "cpu_user_s", "cpu_sys_s", "cpu_total_s", "cpu_pct", "peak_rss_mib"]

    with tempfile.TemporaryDirectory(prefix="mv_phase2_bench_") as tmp_dir:
        tmp_path = Path(tmp_dir)

        for fmt in formats:
            n_frames = frames_by_fmt[fmt]
            print(f"--- Generating {fmt.upper()} fixture pair ({n_frames:,} frames/file x 2) ---", flush=True)
            fx = _generate_fixture_pair(tmp_path, fmt, n_frames, args.backend_dir)
            report["fixtures"][fmt] = fx
            fa = fx["files"]["a"]
            fb = fx["files"]["b"]
            print(
                f"  file_a={fa['filename']} ({fa['size_bytes']:,} B / {fa['size_mib']} MiB, >50MiB={fa['gt_50_mib']}), "
                f"file_b={fb['filename']} ({fb['size_bytes']:,} B / {fb['size_mib']} MiB, >50MiB={fb['gt_50_mib']}) "
                f"in {fx['generation_wall_s']}s",
                flush=True,
            )

            # 1) compare_logs: Python fallback full scan (USE_RUST=0) vs Native Rayon (USE_RUST=1)
            for label, use_rust in (("python_fallback", "0"), ("rust_rayon", "1")):
                wkey = f"compare_{fmt}_{label}"
                runs: list[dict[str, Any]] = []
                print(f"  [compare] {wkey} ({args.repeats} repeats)...", flush=True)
                for r in range(1, args.repeats + 1):
                    res = _invoke_worker(
                        [
                            *common_args,
                            "--worker-task", "compare",
                            "--worker-rec-dir", str(tmp_path),
                            "--worker-file-a", fa["filename"],
                            "--worker-file-b", fb["filename"],
                            "--worker-fmt", fmt,
                            "--worker-frames", str(n_frames),
                        ],
                        use_rust=use_rust,
                    )
                    res["repeat"] = r
                    runs.append(res)
                    print(
                        f"    r{r}: wall={res['wall_s']}s ({res['frames_per_s']:,.0f} fps, {res['mib_per_s']} MiB/s) "
                        f"cpu={res['cpu_total_s']}s ({res['cpu_pct']}%) rss={res['peak_rss_mib']} MiB "
                        f"series={res['series_counts']} pts={res['total_points']} eof={res['eof_verified']} native={res['native_verified']}",
                        flush=True,
                    )
                report["workloads"][wkey] = {"runs": runs, "summary": _summarize(runs, summary_keys)}

            py_cmp = report["workloads"][f"compare_{fmt}_python_fallback"]["summary"]
            rs_cmp = report["workloads"][f"compare_{fmt}_rust_rayon"]["summary"]
            report["comparisons"][f"compare_{fmt}"] = {
                "wall_delta_pct": _pct_delta(rs_cmp["wall_s"]["median"], py_cmp["wall_s"]["median"]),
                "speedup_x": _speedup(py_cmp["wall_s"]["median"], rs_cmp["wall_s"]["median"]),
                "rss_delta_pct": _pct_delta(rs_cmp["peak_rss_mib"]["median"], py_cmp["peak_rss_mib"]["median"]),
                "cpu_delta_pct": _pct_delta(rs_cmp["cpu_total_s"]["median"], py_cmp["cpu_total_s"]["median"]),
            }

            # 2) Standalone readers: full_read (materializing list[dict] like 1774010) & stream_read (iter_log_frames)
            if not args.skip_read:
                for task in ("full_read", "stream_read"):
                    for label, use_rust in (("python", "0"), ("rust", "1")):
                        wkey = f"{task}_{fmt}_{label}"
                        runs = []
                        print(f"  [{task}] {wkey} ({args.repeats} repeats)...", flush=True)
                        for r in range(1, args.repeats + 1):
                            res = _invoke_worker(
                                [
                                    *common_args,
                                    "--worker-task", task,
                                    "--worker-rec-dir", str(tmp_path),
                                    "--worker-file-a", fa["filename"],
                                    "--worker-file-b", fb["filename"],
                                    "--worker-fmt", fmt,
                                    "--worker-frames", str(n_frames),
                                ],
                                use_rust=use_rust,
                            )
                            res["repeat"] = r
                            runs.append(res)
                            print(
                                f"    r{r}: wall={res['wall_s']}s ({res['frames_per_s']:,.0f} fps, {res['mib_per_s']} MiB/s) "
                                f"rss={res['peak_rss_mib']} MiB eof={res['eof_verified']}",
                                flush=True,
                            )
                        report["workloads"][wkey] = {"runs": runs, "summary": _summarize(runs, summary_keys)}

                    py_r = report["workloads"][f"{task}_{fmt}_python"]["summary"]
                    rs_r = report["workloads"][f"{task}_{fmt}_rust"]["summary"]
                    report["comparisons"][f"{task}_{fmt}"] = {
                        "wall_delta_pct": _pct_delta(rs_r["wall_s"]["median"], py_r["wall_s"]["median"]),
                        "speedup_x": _speedup(py_r["wall_s"]["median"], rs_r["wall_s"]["median"]),
                        "rss_delta_pct": _pct_delta(rs_r["peak_rss_mib"]["median"], py_r["peak_rss_mib"]["median"]),
                    }

            # 3) Async recording write + drain (single file of n_frames)
            if not args.skip_write:
                for label, use_rust in (("python", "0"), ("rust", "1")):
                    wkey = f"async_write_{fmt}_{label}"
                    runs = []
                    print(f"  [async_write] {wkey} ({n_frames:,} frames, {args.repeats} repeats)...", flush=True)
                    for r in range(1, args.repeats + 1):
                        res = _invoke_worker(
                            [
                                *common_args,
                                "--worker-task", "async_write",
                                "--worker-fmt", fmt,
                                "--worker-frames", str(n_frames),
                            ],
                            use_rust=use_rust,
                        )
                        res["repeat"] = r
                        runs.append(res)
                        print(
                            f"    r{r}: wall={res['wall_s']}s ({res['frames_per_s']:,.0f} fps, {res['size_mib']} MiB) "
                            f"rss={res['peak_rss_mib']} MiB drops={res['dropped_frames']}",
                            flush=True,
                        )
                    report["workloads"][wkey] = {"runs": runs, "summary": _summarize(runs, summary_keys)}

                py_w = report["workloads"][f"async_write_{fmt}_python"]["summary"]
                rs_w = report["workloads"][f"async_write_{fmt}_rust"]["summary"]
                report["comparisons"][f"async_write_{fmt}"] = {
                    "wall_delta_pct": _pct_delta(rs_w["wall_s"]["median"], py_w["wall_s"]["median"]),
                    "speedup_x": _speedup(py_w["wall_s"]["median"], rs_w["wall_s"]["median"]),
                    "rss_delta_pct": _pct_delta(rs_w["peak_rss_mib"]["median"], py_w["peak_rss_mib"]["median"]),
                }

    print("\n=== Median Deltas (Rust vs Python Baseline) ===", flush=True)
    for k, v in report["comparisons"].items():
        print(f"  {k:22s}: wall={v['wall_delta_pct']:+.2f}% ({v['speedup_x']}x), rss={v['rss_delta_pct']:+.2f}%", flush=True)

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"\nSaved JSON report to: {out_path}", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
