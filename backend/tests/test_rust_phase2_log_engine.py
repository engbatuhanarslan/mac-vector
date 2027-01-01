"""Phase 2 regression and parity tests for MacVector Rust log I/O, async recording, and compare_logs.

Covers:
- Optional extension safety (MACVECTOR_USE_RUST unset, 0, or blocked native import)
- Strict native execution verification under MACVECTOR_USE_RUST=1 (no silent Python fallback)
- Bidirectional ASC / BLF / CSV interoperability between Rust and Python (python-can / csv)
- CAN FD (up to 64 bytes, BRS/ESI), 11-bit / 29-bit extended IDs, RTR, Rx/Tx, channel & time edge cases
- Bounded reads (max_frames boundaries), empty/header-only logs, and malformed/corrupt file rejection
- Async recorder drain, FIFO ordering, bounded-queue drops, restart/reopen, idempotent stop, and errors
- Offline compare_logs determinism, independent J1939 TP (BAM & RTS/CTS), no live state mutation,
  and Phase 2 full-scan downsampling (<=2000 pts/series, endpoints, late spike/trough, >50k frames)
"""

from __future__ import annotations

import csv
import importlib.util
import json
import os
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import can
import pytest

from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_RTS,
    build_j1939_id,
)
from macvector.logging_io.recorder import BusSessionLogger

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"

_PHASE1_EXPORTS = frozenset({"DbcDecoder", "TransportReassembler", "extract_pgn"})
_PHASE2_IO_EXPORTS = frozenset({"LogReader", "LogWriter"})


def _get_native_exports() -> set[str]:
    if importlib.util.find_spec("macvector_rust_core") is None:
        return set()
    try:
        import macvector_rust_core  # type: ignore[import-not-found]
    except Exception:
        return set()
    return {
        name
        for name in dir(macvector_rust_core)
        if not name.startswith("_") and name != "macvector_rust_core"
    }


def _has_phase2_log_io_native() -> bool:
    return _PHASE2_IO_EXPORTS.issubset(_get_native_exports())


def _has_phase2_compare_native() -> bool:
    exports = _get_native_exports()
    return bool(exports - _PHASE1_EXPORTS - _PHASE2_IO_EXPORTS)


def _require_phase2_log_io_or_skip() -> None:
    if _has_phase2_log_io_native():
        return
    if os.environ.get("MACVECTOR_REQUIRE_PHASE2_RUST") == "1":
        pytest.fail("MACVECTOR_REQUIRE_PHASE2_RUST=1 set, but LogReader/LogWriter not installed")
    pytest.skip("Phase 2 LogReader/LogWriter native bindings not installed in macvector_rust_core")


def _require_phase2_compare_or_skip() -> None:
    if _has_phase2_compare_native():
        return
    if os.environ.get("MACVECTOR_REQUIRE_PHASE2_COMPARE") == "1":
        pytest.fail("MACVECTOR_REQUIRE_PHASE2_COMPARE=1 set, but native compare binding not installed")
    pytest.skip(
        "Phase 2 native Rayon compare_logs binding not yet installed in macvector_rust_core; "
        "set MACVECTOR_REQUIRE_PHASE2_COMPARE=1 to enforce"
    )


def _run_fresh_python(script: str, *, use_rust: str | None) -> dict[str, Any]:
    """Run a self-contained script in a fresh subprocess with MACVECTOR_USE_RUST set before imports."""
    env = os.environ.copy()
    if use_rust is None:
        env.pop("MACVECTOR_USE_RUST", None)
    else:
        env["MACVECTOR_USE_RUST"] = use_rust
    existing_py_path = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{BACKEND_DIR}{os.pathsep}{existing_py_path}" if existing_py_path else str(BACKEND_DIR)
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"Subprocess failed (MACVECTOR_USE_RUST={use_rust!r}, rc={proc.returncode}):\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            return json.loads(line)
    raise AssertionError(f"Subprocess emitted no JSON payload:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")


def _encode_ev_inverter(motor_rpm: int, inv_temp_c: int = 50, torque_raw: int = 100) -> bytes:
    """Encode CAN1 0x110 Inverter_Status without needing cantools overhead in tight loops."""
    return struct.pack(
        "<hhBBH",
        motor_rpm,
        torque_raw,
        (inv_temp_c + 40) & 0xFF,
        (65 + 40) & 0xFF,
        1500,
    )


def _encode_j1939_eec1(rpm: float) -> bytes:
    rpm_raw = int(round(rpm / 0.125)) & 0xFFFF
    return struct.pack("<BBBHBBB", 0x21, 175, 170, rpm_raw, 0, 0, 175)


def _make_bam_frames(
    *,
    channel: str,
    base_ts: float,
    sa: int,
    target_pgn: int,
    payload: bytes,
) -> list[tuple[float, str, int, bytes]]:
    """Build J1939 BAM TP.CM + TP.DT frames for a multi-packet payload (>8 bytes)."""
    total_bytes = len(payload)
    total_packets = (total_bytes + 6) // 7
    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa, priority=7, da=0xFF)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa, priority=7, da=0xFF)
    cm_data = bytes(
        [
            TP_CTRL_BAM,
            total_bytes & 0xFF,
            (total_bytes >> 8) & 0xFF,
            total_packets,
            0xFF,
            target_pgn & 0xFF,
            (target_pgn >> 8) & 0xFF,
            (target_pgn >> 16) & 0xFF,
        ]
    )
    out: list[tuple[float, str, int, bytes]] = [(base_ts, channel, cm_id, cm_data)]
    for seq in range(1, total_packets + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        out.append((base_ts + seq * 0.01, channel, dt_id, bytes([seq]) + chunk))
    return out


def _make_rts_frames(
    *,
    channel: str,
    base_ts: float,
    sa: int,
    da: int,
    target_pgn: int,
    payload: bytes,
) -> list[tuple[float, str, int, bytes]]:
    """Build J1939 RTS/CTS TP.CM (RTS) + TP.DT frames for a multi-packet payload (>8 bytes)."""
    total_bytes = len(payload)
    total_packets = (total_bytes + 6) // 7
    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa, priority=7, da=da)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa, priority=7, da=da)
    cm_data = bytes(
        [
            TP_CTRL_RTS,
            total_bytes & 0xFF,
            (total_bytes >> 8) & 0xFF,
            total_packets,
            0xFF,
            target_pgn & 0xFF,
            (target_pgn >> 8) & 0xFF,
            (target_pgn >> 16) & 0xFF,
        ]
    )
    out: list[tuple[float, str, int, bytes]] = [(base_ts, channel, cm_id, cm_data)]
    for seq in range(1, total_packets + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        out.append((base_ts + seq * 0.01, channel, dt_id, bytes([seq]) + chunk))
    return out


def _assert_frame_lists_equivalent(
    actual: list[dict[str, Any]],
    expected: list[dict[str, Any]],
    *,
    ts_tol: float = 1e-3,
    relative_ts: bool = False,
    check_direction: bool = True,
) -> None:
    assert len(actual) == len(expected), f"Frame count mismatch: {len(actual)} != {len(expected)}"
    if not actual:
        return
    base_actual = actual[0]["timestamp"]
    base_expected = expected[0]["timestamp"]
    for idx, (got, exp) in enumerate(zip(actual, expected, strict=True)):
        assert got["arbitration_id"] == exp["arbitration_id"], f"Frame {idx} arb_id mismatch"
        assert got["is_extended"] == exp["is_extended"], f"Frame {idx} is_extended mismatch"
        assert got["is_fd"] == exp["is_fd"], f"Frame {idx} is_fd mismatch"
        assert got["channel"] == exp["channel"], f"Frame {idx} channel mismatch"
        assert got["data"] == exp["data"], f"Frame {idx} data mismatch: {got['data']!r} != {exp['data']!r}"
        if check_direction:
            assert got["direction"] == exp["direction"], f"Frame {idx} direction mismatch"
        if "bitrate_switch" in exp:
            assert got.get("bitrate_switch", False) == exp["bitrate_switch"], f"Frame {idx} BRS mismatch"
        if "error_state_indicator" in exp:
            assert got.get("error_state_indicator", False) == exp["error_state_indicator"], f"Frame {idx} ESI mismatch"
        if "is_remote" in exp:
            assert got.get("is_remote", False) == exp["is_remote"], f"Frame {idx} RTR mismatch"
        if relative_ts:
            got_t = got["timestamp"] - base_actual
            exp_t = exp["timestamp"] - base_expected
        else:
            got_t = got["timestamp"]
            exp_t = exp["timestamp"]
        assert abs(got_t - exp_t) <= ts_tol, (
            f"Frame {idx} timestamp mismatch (relative={relative_ts}): {got_t} vs {exp_t} (tol={ts_tol})"
        )


# ---------------------------------------------------------------------------
# 1. Optional Extension Safety & Actual Native Execution Verification
# ---------------------------------------------------------------------------


def test_optional_extension_works_when_disabled_unset_or_blocked(tmp_path: Path) -> None:
    """Logging, reading, and compare_logs must work identically without macvector_rust_core."""
    p1200 = repr(_encode_ev_inverter(1200))
    p1500 = repr(_encode_ev_inverter(1500))
    p2400 = repr(_encode_ev_inverter(2400))
    p3100 = repr(_encode_ev_inverter(3100))

    def _make_script(subdir: str, block_native: bool) -> str:
        blocker = (
            "class _BlockRust:\n"
            "    def find_spec(self, fullname, path, target=None):\n"
            "        if fullname == 'macvector_rust_core':\n"
            "            raise ModuleNotFoundError('blocked for test')\n"
            "        return None\n"
            "sys.meta_path.insert(0, _BlockRust())\n"
            if block_native
            else ""
        )
        return (
            "import json, sys\n"
            "from pathlib import Path\n"
            f"{blocker}"
            "from macvector.can_bus.manager import WorkspaceSessionCoordinator\n"
            "from macvector.logging_io.recorder import BusSessionLogger\n"
            f"rec_dir = Path({str(tmp_path)!r}) / {subdir!r}\n"
            "rec_dir.mkdir(parents=True, exist_ok=True)\n"
            "logger = BusSessionLogger(rec_dir)\n"
            f"for fname, base_ts, pa, pb in (('a.csv', 1000.0, {p1200}, {p2400}), ('b.asc', 5000.0, {p1500}, {p3100})):\n"
            "    fmt = fname.rsplit('.', 1)[1]\n"
            "    logger.start(fmt=fmt, filename=fname)\n"
            "    logger.record_frame(base_ts, 'CAN1', 'Rx', 0x110, pa)\n"
            "    logger.record_frame(base_ts + 0.5, 'CAN1', 'Rx', 0x110, pb)\n"
            "    logger.stop()\n"
            f"coord = WorkspaceSessionCoordinator(sample_dbc_dir={str(SAMPLE_DBC_DIR)!r}, recordings_dir=rec_dir)\n"
            "cmp_res = coord.compare_logs(['a.csv', 'b.asc'])\n"
            "parsed_csv = BusSessionLogger.read_log_frames(rec_dir / 'a.csv')\n"
            "parsed_asc = BusSessionLogger.read_log_frames(rec_dir / 'b.asc')\n"
            "print(json.dumps({'compare': cmp_res, 'csv_ids': [f['arbitration_id'] for f in parsed_csv], "
            "'asc_ids': [f['arbitration_id'] for f in parsed_asc]}, sort_keys=True))\n"
        )

    out_zero = _run_fresh_python(_make_script("zero", False), use_rust="0")
    out_unset = _run_fresh_python(_make_script("unset", False), use_rust=None)
    out_blocked = _run_fresh_python(_make_script("blocked", True), use_rust="1")

    assert out_zero == out_unset
    assert out_zero == out_blocked
    assert out_zero["csv_ids"] == [0x110, 0x110]
    assert out_zero["asc_ids"] == [0x110, 0x110]


def test_native_log_readers_and_writers_execute_without_python_fallback(tmp_path: Path) -> None:
    """Prove real native LogReader/LogWriter execution under MACVECTOR_USE_RUST=1 (no silent Python fallback)."""
    _require_phase2_log_io_or_skip()

    pa = repr(_encode_ev_inverter(1800))
    pb = repr(_encode_ev_inverter(3200))
    script = f"""
import csv, json
from pathlib import Path
import can
import macvector_rust_core as core

native_calls = {{}}
def _bump(name):
    native_calls[name] = native_calls.get(name, 0) + 1

def _wrap_class(name, cls):
    class _Proxy:
        def __init__(self, *args, **kwargs):
            self._inner = cls(*args, **kwargs)
            _bump(f"{{name}}.__init__")
        def __getattr__(self, attr):
            val = getattr(self._inner, attr)
            if callable(val):
                def _method(*a, **kw):
                    r = val(*a, **kw)
                    _bump(f"{{name}}.{{attr}}")
                    return r
                return _method
            return val
    return _Proxy

core.LogReader = _wrap_class("LogReader", core.LogReader)
core.LogWriter = _wrap_class("LogWriter", core.LogWriter)

def _forbidden(label):
    def _fail(*args, **kwargs):
        raise AssertionError(f"Silent Python fallback invoked under MACVECTOR_USE_RUST=1: {{label}}")
    return _fail

can.ASCWriter = _forbidden("can.ASCWriter")
can.BLFWriter = _forbidden("can.BLFWriter")
can.ASCReader = _forbidden("can.ASCReader")
can.BLFReader = _forbidden("can.BLFReader")
csv.writer = _forbidden("csv.writer")
csv.DictReader = _forbidden("csv.DictReader")

from macvector.logging_io.recorder import BusSessionLogger

rec_dir = Path({str(tmp_path)!r}) / "native_io"
rec_dir.mkdir(parents=True, exist_ok=True)
logger = BusSessionLogger(rec_dir)

for fmt in ("asc", "blf", "csv"):
    logger.start(fmt=fmt, filename=f"native_test.{{fmt}}")
    logger.record_frame(1000.0, "CAN1", "Rx", 0x110, {pa}, is_extended=False)
    logger.record_frame(1000.5, "CAN1", "Rx", 0x110, {pb}, is_extended=False)
    stopped = logger.stop()
    assert stopped.active is False
    assert stopped.error is None
    assert stopped.frame_count == 2
    assert stopped.written_frames == 2
    assert stopped.dropped_frames == 0
    p = Path(stopped.filepath)
    assert p.exists() and p.stat().st_size > 0
    frames, trunc = BusSessionLogger.read_log_frames_bounded(p, max_frames=None)
    assert len(frames) == 2 and trunc is False

print(json.dumps({{"native_calls": native_calls}}, sort_keys=True))
"""
    res = _run_fresh_python(script, use_rust="1")
    calls = res["native_calls"]
    assert calls.get("LogWriter.__init__", 0) == 3
    assert calls.get("LogWriter.write", 0) == 6
    assert calls.get("LogWriter.stop", 0) == 3
    assert calls.get("LogReader.__init__", 0) == 3
    assert calls.get("LogReader.read_batch", 0) >= 3


# ---------------------------------------------------------------------------
# 2. Bidirectional Interoperability (ASC / BLF / CSV) with Python
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_interop_with_python_can_and_stdlib_csv(tmp_path: Path, fmt: str) -> None:
    """Verify BusSessionLogger output is readable by python-can/csv and vice versa."""
    sample_frames = [
        {
            "timestamp": 1000.100,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x110,
            "is_extended": False,
            "is_fd": False,
            "bitrate_switch": False,
            "error_state_indicator": False,
            "data": _encode_ev_inverter(1500),
        },
        {
            "timestamp": 1000.250,
            "channel": "CAN2",
            "direction": "Tx",
            "arbitration_id": 0x0CF00400,
            "is_extended": True,
            "is_fd": False,
            "bitrate_switch": False,
            "error_state_indicator": False,
            "data": _encode_j1939_eec1(1850.0),
        },
        {
            "timestamp": 1000.400,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x321,
            "is_extended": False,
            "is_fd": True,
            "bitrate_switch": True,
            "error_state_indicator": True,
            "data": bytes(range(16)),
        },
    ]

    # Direction 1: BusSessionLogger -> raw python-can / stdlib csv.DictReader
    logger = BusSessionLogger(tmp_path)
    logger.start(fmt=fmt, filename=f"from_logger.{fmt}")  # type: ignore[arg-type]
    for f in sample_frames:
        logger.record_frame(
            timestamp=f["timestamp"],
            channel=f["channel"],
            direction=f["direction"],
            arbitration_id=f["arbitration_id"],
            data=f["data"],
            is_extended=f["is_extended"],
            is_fd=f["is_fd"],
            bitrate_switch=f["bitrate_switch"],
            error_state_indicator=f["error_state_indicator"],
        )
    stopped = logger.stop()
    assert stopped.filepath is not None
    assert stopped.frame_count == len(sample_frames)
    assert stopped.written_frames == len(sample_frames)
    assert stopped.error is None

    if fmt == "csv":
        with Path(stopped.filepath).open("r", encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        assert len(rows) == len(sample_frames)
        assert int(rows[0]["arbitration_id_hex"], 16) == 0x110
        assert int(rows[1]["arbitration_id_hex"], 16) == 0x0CF00400
        assert rows[2]["is_fd"] == "1"
        assert bytes.fromhex(rows[2]["data_hex"]) == bytes(range(16))
    else:
        reader = can.ASCReader(stopped.filepath) if fmt == "asc" else can.BLFReader(stopped.filepath)
        try:
            msgs = list(reader)
        finally:
            reader.stop()
        assert len(msgs) == len(sample_frames)
        assert msgs[0].arbitration_id == 0x110 and not msgs[0].is_extended_id
        assert msgs[1].arbitration_id == 0x0CF00400 and msgs[1].is_extended_id
        assert (
            msgs[2].arbitration_id == 0x321
            and msgs[2].is_fd
            and msgs[2].bitrate_switch
            and msgs[2].error_state_indicator
            and bytes(msgs[2].data) == bytes(range(16))
        )

    # Direction 2: raw python-can / stdlib csv.writer -> BusSessionLogger.read_log_frames
    raw_path = tmp_path / f"from_raw_python.{fmt}"
    if fmt == "csv":
        with raw_path.open("w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow([
                "timestamp", "channel", "direction", "arbitration_id_hex",
                "is_extended", "is_fd", "dlc", "data_hex",
                "is_remote", "is_error", "bitrate_switch", "error_state_indicator",
            ])
            for f in sample_frames:
                w.writerow([
                    f"{f['timestamp']:.6f}",
                    f["channel"],
                    f["direction"],
                    f"0x{f['arbitration_id']:08X}" if f["is_extended"] else f"0x{f['arbitration_id']:03X}",
                    "1" if f["is_extended"] else "0",
                    "1" if f["is_fd"] else "0",
                    len(f["data"]),
                    f["data"].hex(" ").upper(),
                    "0",
                    "0",
                    "1" if f["bitrate_switch"] else "0",
                    "1" if f["error_state_indicator"] else "0",
                ])
    else:
        writer = can.ASCWriter(str(raw_path)) if fmt == "asc" else can.BLFWriter(str(raw_path))
        for f in sample_frames:
            ch_num = int(f["channel"][3:]) - 1
            writer.on_message_received(
                can.Message(
                    timestamp=f["timestamp"],
                    arbitration_id=f["arbitration_id"],
                    is_extended_id=f["is_extended"],
                    is_fd=f["is_fd"],
                    bitrate_switch=f["bitrate_switch"],
                    error_state_indicator=f["error_state_indicator"],
                    dlc=len(f["data"]),
                    data=f["data"],
                    channel=ch_num,
                    is_rx=(f["direction"] != "Tx"),
                )
            )
        writer.stop()

    parsed = BusSessionLogger.read_log_frames(raw_path)
    _assert_frame_lists_equivalent(parsed, sample_frames, ts_tol=1e-3, relative_ts=(fmt != "csv"))


def test_rust_python_bidirectional_interop_all_formats(tmp_path: Path) -> None:
    """Rust-written ASC/BLF/CSV must be readable by Python and Python-written by Rust."""
    _require_phase2_log_io_or_skip()

    rust_dir = tmp_path / "rust_written"
    py_dir = tmp_path / "py_written"
    rust_dir.mkdir()
    py_dir.mkdir()

    def _make_write_script(out_dir: Path) -> str:
        return (
            "import json\n"
            "from pathlib import Path\n"
            "from macvector.logging_io.recorder import BusSessionLogger\n"
            f"out_dir = Path({str(out_dir)!r})\n"
            "frames = [\n"
            "    (1000.000125, 'CAN1', 'Rx', 0x100, bytes.fromhex('03 7D 00 40 08 11 00 00'), False, False, False, False, False),\n"
            "    (1000.015500, 'CAN2', 'Tx', 0x0CF00400, bytes.fromhex('02 B9 B4 00 32 00 00 B9'), True, False, False, False, False),\n"
            "    (1000.050000, 'CAN3', 'Rx', 0x7FF, b'', False, False, False, False, False),\n"
            "    (1000.080000, 'CAN1', 'Rx', 0x201, b'', False, False, True, False, False),\n"
            "    (1000.125750, 'CAN1', 'Rx', 0x456, bytes(range(64)), False, True, False, True, False),\n"
            "    (1000.250000, 'CAN4', 'Tx', 0x1FFFFFFF, bytes(range(24)), True, True, False, True, True),\n"
            "]\n"
            "logger = BusSessionLogger(out_dir)\n"
            "for fmt in ('asc', 'blf', 'csv'):\n"
            "    logger.start(fmt=fmt, filename=f'interop.{fmt}')\n"
            "    for ts, ch, d, aid, data, ext, fd, rtr, brs, esi in frames:\n"
            "        logger.record_frame(ts, ch, d, aid, data, is_extended=ext, is_fd=fd, is_remote=rtr, bitrate_switch=brs, error_state_indicator=esi)\n"
            "    st = logger.stop()\n"
            "    assert st.frame_count == len(frames) and st.written_frames == len(frames) and st.error is None\n"
            "print(json.dumps({'ok': True}))\n"
        )

    def _make_read_script(in_dir: Path) -> str:
        return (
            "import json\n"
            "from pathlib import Path\n"
            "from macvector.logging_io.recorder import BusSessionLogger\n"
            f"in_dir = Path({str(in_dir)!r})\n"
            "result = {}\n"
            "for fmt in ('asc', 'blf', 'csv'):\n"
            "    frames = BusSessionLogger.read_log_frames(in_dir / f'interop.{fmt}')\n"
            "    result[fmt] = [{\n"
            "        'timestamp': f['timestamp'], 'channel': f['channel'], 'direction': f['direction'],\n"
            "        'arbitration_id': f['arbitration_id'], 'is_extended': f['is_extended'], 'is_fd': f['is_fd'],\n"
            "        'is_remote': f.get('is_remote', False), 'bitrate_switch': f.get('bitrate_switch', False),\n"
            "        'error_state_indicator': f.get('error_state_indicator', False), 'data_hex': f['data'].hex(),\n"
            "    } for f in frames]\n"
            "print(json.dumps(result, sort_keys=True))\n"
        )

    _run_fresh_python(_make_write_script(rust_dir), use_rust="1")
    _run_fresh_python(_make_write_script(py_dir), use_rust="0")

    py_reads_rust = _run_fresh_python(_make_read_script(rust_dir), use_rust="0")
    rust_reads_py = _run_fresh_python(_make_read_script(py_dir), use_rust="1")
    py_reads_py = _run_fresh_python(_make_read_script(py_dir), use_rust="0")
    rust_reads_rust = _run_fresh_python(_make_read_script(rust_dir), use_rust="1")

    for fmt in ("asc", "blf", "csv"):
        expected = py_reads_py[fmt]
        for label, actual in (
            ("py_reads_rust", py_reads_rust[fmt]),
            ("rust_reads_py", rust_reads_py[fmt]),
            ("rust_reads_rust", rust_reads_rust[fmt]),
        ):
            assert len(actual) == len(expected), f"{fmt} {label} count mismatch"
            for idx, (got, exp) in enumerate(zip(actual, expected, strict=True)):
                for field in (
                    "arbitration_id", "is_extended", "is_fd", "is_remote",
                    "bitrate_switch", "error_state_indicator", "channel", "direction", "data_hex",
                ):
                    assert got[field] == exp[field], f"{fmt} {label}[{idx}] {field}: {got[field]} != {exp[field]}"
                rel_got = got["timestamp"] - actual[0]["timestamp"]
                rel_exp = exp["timestamp"] - expected[0]["timestamp"]
                assert abs(rel_got - rel_exp) <= 1e-3, f"{fmt} {label}[{idx}] rel_ts: {rel_got} vs {rel_exp}"


# ---------------------------------------------------------------------------
# 3. CAN FD, Extended IDs, Channel & Timestamp Edge Cases
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_can_fd_extended_and_payload_length_edge_cases(tmp_path: Path, fmt: str) -> None:
    """Exercise 11-bit/29-bit boundary IDs, RTR, empty payloads, and all valid CAN FD lengths up to 64B."""
    cases = [
        {"timestamp": 100.000, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x000, "is_extended": False, "is_fd": False, "is_remote": False, "bitrate_switch": False, "error_state_indicator": False, "data": b""},
        {"timestamp": 100.010, "channel": "CAN1", "direction": "Tx", "arbitration_id": 0x7FF, "is_extended": False, "is_fd": False, "is_remote": False, "bitrate_switch": False, "error_state_indicator": False, "data": bytes([0xAA, 0x55, 0x01])},
        {"timestamp": 100.015, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x222, "is_extended": False, "is_fd": False, "is_remote": True, "bitrate_switch": False, "error_state_indicator": False, "data": b""},
        {"timestamp": 100.020, "channel": "CAN2", "direction": "Rx", "arbitration_id": 0x00000000, "is_extended": True, "is_fd": False, "is_remote": False, "bitrate_switch": False, "error_state_indicator": False, "data": bytes([0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03, 0x04])},
        {"timestamp": 100.025, "channel": "CAN2", "direction": "Rx", "arbitration_id": 0x00000000, "is_extended": True, "is_fd": True, "is_remote": False, "bitrate_switch": False, "error_state_indicator": False, "data": b""},
        {"timestamp": 100.030, "channel": "CAN2", "direction": "Tx", "arbitration_id": 0x1FFFFFFF, "is_extended": True, "is_fd": False, "is_remote": False, "bitrate_switch": False, "error_state_indicator": False, "data": bytes([0xFF] * 8)},
        {"timestamp": 100.040, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x123, "is_extended": False, "is_fd": True, "is_remote": False, "bitrate_switch": True, "error_state_indicator": False, "data": bytes(range(12))},
        {"timestamp": 100.045, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x124, "is_extended": False, "is_fd": True, "is_remote": False, "bitrate_switch": False, "error_state_indicator": True, "data": bytes(range(20))},
        {"timestamp": 100.050, "channel": "CAN1", "direction": "Tx", "arbitration_id": 0x456, "is_extended": False, "is_fd": True, "is_remote": False, "bitrate_switch": True, "error_state_indicator": True, "data": bytes(range(32))},
        {"timestamp": 100.055, "channel": "CAN2", "direction": "Tx", "arbitration_id": 0x18DAF100, "is_extended": True, "is_fd": True, "is_remote": False, "bitrate_switch": True, "error_state_indicator": False, "data": bytes(range(48))},
        {"timestamp": 100.060, "channel": "CAN2", "direction": "Rx", "arbitration_id": 0x18DAF110, "is_extended": True, "is_fd": True, "is_remote": False, "bitrate_switch": True, "error_state_indicator": True, "data": bytes(range(64))},
    ]

    logger = BusSessionLogger(tmp_path)
    logger.start(fmt=fmt, filename=f"edge_fd.{fmt}")  # type: ignore[arg-type]
    for c in cases:
        logger.record_frame(
            timestamp=c["timestamp"],
            channel=c["channel"],
            direction=c["direction"],
            arbitration_id=c["arbitration_id"],
            data=c["data"],
            is_extended=c["is_extended"],
            is_fd=c["is_fd"],
            is_remote=c["is_remote"],
            bitrate_switch=c["bitrate_switch"],
            error_state_indicator=c["error_state_indicator"],
        )
    stopped = logger.stop()
    assert stopped.filepath is not None
    assert stopped.error is None
    parsed = BusSessionLogger.read_log_frames(stopped.filepath)
    _assert_frame_lists_equivalent(parsed, cases, ts_tol=1e-3, relative_ts=(fmt != "csv"))


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_channel_and_timestamp_edge_cases(tmp_path: Path, fmt: str) -> None:
    """Exercise multi-channel mapping, fractional timestamps, equal timestamps, and large epoch gaps."""
    base = 1767123456.123456
    cases = [
        {"timestamp": base, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x101, "is_extended": False, "is_fd": False, "data": b"\x01\x02"},
        {"timestamp": base, "channel": "CAN2", "direction": "Rx", "arbitration_id": 0x102, "is_extended": False, "is_fd": False, "data": b"\x03\x04"},
        {"timestamp": base + 0.000500, "channel": "CAN4", "direction": "Tx", "arbitration_id": 0x104, "is_extended": False, "is_fd": False, "data": b"\x05\x06"},
        {"timestamp": base + 1.250000, "channel": "CAN8", "direction": "Rx", "arbitration_id": 0x108, "is_extended": False, "is_fd": False, "data": b"\x07\x08"},
        {"timestamp": base + 5044.530865, "channel": "CAN16", "direction": "Tx", "arbitration_id": 0x116, "is_extended": False, "is_fd": False, "data": b"\x09\x0A"},
    ]
    logger = BusSessionLogger(tmp_path)
    logger.start(fmt=fmt, filename=f"ch_ts.{fmt}")  # type: ignore[arg-type]
    for c in cases:
        logger.record_frame(
            timestamp=c["timestamp"],
            channel=c["channel"],
            direction=c["direction"],
            arbitration_id=c["arbitration_id"],
            data=c["data"],
            is_extended=c["is_extended"],
            is_fd=c["is_fd"],
        )
    stopped = logger.stop()
    assert stopped.filepath is not None
    parsed = BusSessionLogger.read_log_frames(stopped.filepath)
    _assert_frame_lists_equivalent(parsed, cases, ts_tol=1e-2, relative_ts=(fmt != "csv"))


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_asc_blf_keep_error_frames_without_an_id(tmp_path: Path, fmt: str) -> None:
    """Error frames without an ID are bus errors and count towards max_frames."""
    path = tmp_path / f"with_err.{fmt}"
    writer = can.ASCWriter(str(path)) if fmt == "asc" else can.BLFWriter(str(path))
    writer.on_message_received(can.Message(timestamp=10.0, arbitration_id=0x110, data=b"\x01\x02", channel=0))
    writer.on_message_received(can.Message(timestamp=10.1, arbitration_id=0, data=b"", is_error_frame=True, channel=0))
    writer.on_message_received(can.Message(timestamp=10.2, arbitration_id=0x111, data=b"\x03\x04", channel=0))
    writer.on_message_received(can.Message(timestamp=10.3, arbitration_id=0x112, data=b"\x05\x06", channel=0))
    writer.stop()

    frames, truncated = BusSessionLogger.read_log_frames_bounded(path, max_frames=3)
    assert truncated is True
    assert [(f["arbitration_id"], f["is_error"]) for f in frames] == [
        (0x110, False), (0, True), (0x111, False),
    ]


def test_uncompressed_and_multi_container_blf_plus_bom_csv_and_dec_asc(tmp_path: Path) -> None:
    """Verify uncompressed python-can BLF, multi-container BLF, UTF-8 BOM CSV, and base-dec ASC."""
    # Uncompressed BLF (compression_level=0) written by python-can
    uncomp = tmp_path / "uncomp.blf"
    w = can.BLFWriter(str(uncomp), compression_level=0)
    w.on_message_received(can.Message(timestamp=1700000000.5, arbitration_id=0x123, data=b"\x11\x22\x33\x44", channel=0))
    w.on_message_received(can.Message(timestamp=1700000001.5, arbitration_id=0x18F00400, is_extended_id=True, data=b"\x55" * 8, channel=1))
    w.stop()
    uncomp_frames = BusSessionLogger.read_log_frames(uncomp)
    assert [f["arbitration_id"] for f in uncomp_frames] == [0x123, 0x18F00400]
    assert [f["channel"] for f in uncomp_frames] == ["CAN1", "CAN2"]

    # Multi-container BLF (6,000 frames) readable by both BusSessionLogger and python-can
    logger = BusSessionLogger(tmp_path)
    st = logger.start(fmt="blf", filename="multi_container.blf")
    for i in range(6_000):
        logger.record_frame(1000.0 + i * 0.001, "CAN1", "Rx", 0x110, struct.pack("<II", i, i ^ 0xA5A5A5A5))
    stopped = logger.stop()
    assert stopped.written_frames == 6_000 and stopped.error is None
    assert st.filepath is not None
    blf_frames = BusSessionLogger.read_log_frames(st.filepath)
    assert len(blf_frames) == 6_000
    assert struct.unpack("<II", blf_frames[-1]["data"]) == (5_999, 5_999 ^ 0xA5A5A5A5)
    py_reader = can.BLFReader(st.filepath)
    try:
        assert sum(1 for _ in py_reader) == 6_000
    finally:
        py_reader.stop()

    # UTF-8 BOM + CRLF legacy 8-column CSV
    bom_csv = tmp_path / "bom_legacy.csv"
    bom_csv.write_bytes(
        b"\xef\xbb\xbftimestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\r\n"
        b"1.5,CAN1,Rx,0x110,0,0,2,AA BB\r\n"
    )
    csv_frames = BusSessionLogger.read_log_frames(bom_csv)
    assert len(csv_frames) == 1
    assert csv_frames[0]["arbitration_id"] == 0x110 and csv_frames[0]["data"] == b"\xAA\xBB"

    # ASC base dec
    dec_asc = tmp_path / "base_dec.asc"
    dec_asc.write_text(
        "date Wed Dec 30 08:00:00.000 pm 2026\n"
        "base dec  timestamps absolute\n"
        "no internal events logged\n"
        "   0.100000 1  272             Rx   d 4 10 20 30 40\n"
        "   0.250000 2  217056256x      Tx   d 4 1 2 3 4\n",
        encoding="utf-8",
    )
    dec_frames = BusSessionLogger.read_log_frames(dec_asc)
    assert len(dec_frames) == 2
    assert dec_frames[0]["arbitration_id"] == 272 and dec_frames[0]["data"] == bytes([10, 20, 30, 40])
    assert dec_frames[1]["arbitration_id"] == 217056256 and dec_frames[1]["is_extended"] is True


# ---------------------------------------------------------------------------
# 4. Bounded Reads, Empty Logs & Malformed File Handling
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_bounded_reads_exact_boundaries(tmp_path: Path, fmt: str) -> None:
    """Verify max_frames=0, <N, ==N (truncated=False), >N, and None."""
    logger = BusSessionLogger(tmp_path)
    st = logger.start(fmt=fmt, filename=f"bounded.{fmt}")  # type: ignore[arg-type]
    for i in range(5):
        logger.record_frame(100.0 + i * 0.01, "CAN1", "Rx", 0x100 + i, bytes([i] * 8))
    logger.stop()
    assert st.filepath is not None

    f0, t0 = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=0)
    assert f0 == [] and t0 is True

    f1, t1 = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=1)
    assert [f["arbitration_id"] for f in f1] == [0x100] and t1 is True

    f4, t4 = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=4)
    assert len(f4) == 4 and t4 is True

    f5, t5 = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=5)
    assert len(f5) == 5 and t5 is False

    f6, t6 = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=6)
    assert len(f6) == 5 and t6 is False

    fall, tall = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=None)
    assert len(fall) == 5 and tall is False


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_empty_recorded_log_reads_cleanly(tmp_path: Path, fmt: str) -> None:
    logger = BusSessionLogger(tmp_path)
    st = logger.start(fmt=fmt, filename=f"empty.{fmt}")  # type: ignore[arg-type]
    stopped = logger.stop()
    assert stopped.frame_count == 0
    assert st.filepath is not None
    frames, truncated = BusSessionLogger.read_log_frames_bounded(st.filepath, max_frames=10)
    assert frames == []
    assert truncated is False


def test_malformed_logs_and_unsupported_extensions_fail_cleanly(tmp_path: Path) -> None:
    # Unsupported extension
    txt_file = tmp_path / "notes.txt"
    txt_file.write_text("hello", encoding="utf-8")
    with pytest.raises(ValueError):
        BusSessionLogger.read_log_frames(txt_file)

    # Missing file
    with pytest.raises((FileNotFoundError, OSError, ValueError)):
        BusSessionLogger.read_log_frames(tmp_path / "missing.csv")

    # Malformed CSV variants
    bad_csv_cases = [
        ("bad_ts.csv", "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\nnot_a_float,CAN1,Rx,0x100,0,0,8,00 01\n"),
        ("bad_hex.csv", "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\n1.0,CAN1,Rx,0x100,0,0,2,ZZ GG\n"),
        ("odd_hex.csv", "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\n1.0,CAN1,Rx,0x100,0,0,2,ABC\n"),
        ("bad_id.csv", "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex\n1.0,CAN1,Rx,NOTANID,0,0,2,01 02\n"),
        ("missing_cols.csv", "foo,bar\n1,2\n"),
    ]
    for name, body in bad_csv_cases:
        p = tmp_path / name
        p.write_text(body, encoding="utf-8")
        with pytest.raises(ValueError):
            BusSessionLogger.read_log_frames(p)

    # Malformed BLF (bad magic, truncated header, corrupted zlib payload)
    bad_blf = tmp_path / "corrupt.blf"
    bad_blf.write_bytes(b"NOT_A_VALID_BLF_HEADER_1234567890")
    with pytest.raises(Exception):
        BusSessionLogger.read_log_frames(bad_blf)

    trunc_blf = tmp_path / "truncated.blf"
    trunc_blf.write_bytes(b"LOGG\x00\x00")
    with pytest.raises(Exception):
        BusSessionLogger.read_log_frames(trunc_blf)

    valid_blf = tmp_path / "valid_for_corrupt.blf"
    w = can.BLFWriter(str(valid_blf))
    for i in range(5):
        w.on_message_received(can.Message(timestamp=100.0 + i * 0.01, arbitration_id=0x100, data=bytes([i] * 8), channel=0))
    w.stop()
    raw = bytearray(valid_blf.read_bytes())
    for idx in range(len(raw) - 20, len(raw) - 2):
        raw[idx] ^= 0xFF
    corrupt_zlib = tmp_path / "corrupt_zlib.blf"
    corrupt_zlib.write_bytes(bytes(raw))
    with pytest.raises(Exception):
        BusSessionLogger.read_log_frames(corrupt_zlib)

    # ASC with comments/header/footer parses valid frame lines cleanly
    commented_asc = tmp_path / "comments.asc"
    commented_asc.write_text(
        "date Wed Dec 30 08:00:00.000 pm 2026\n"
        "base hex  timestamps absolute\n"
        "internal events logged\n"
        "// comment line should be ignored\n"
        "Begin Triggerblock Wed Dec 30 08:00:00.000 pm 2026\n"
        "   0.001000 1  110             Rx   d 8 10 20 30 40 50 60 70 80\n"
        "\n"
        "   0.002000 2  0CF00400x       Rx   d 8 01 02 03 04 05 06 07 08\n"
        "End TriggerBlock\n",
        encoding="utf-8",
    )
    asc_frames = BusSessionLogger.read_log_frames(commented_asc)
    assert len(asc_frames) == 2
    assert asc_frames[0]["arbitration_id"] == 0x110 and asc_frames[0]["channel"] == "CAN1"
    assert asc_frames[1]["arbitration_id"] == 0x0CF00400 and asc_frames[1]["is_extended"] is True


# ---------------------------------------------------------------------------
# 5. Async Recorder Drain, Ordering, Restart, Backpressure & Error Recovery
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_recorder_burst_drain_strict_order_and_immediate_read(tmp_path: Path, fmt: str) -> None:
    """High-volume burst must drain completely on stop() in strict FIFO order."""
    count = 2_500
    logger = BusSessionLogger(tmp_path)
    st = logger.start(fmt=fmt, filename=f"burst_{fmt}.{fmt}")  # type: ignore[arg-type]
    assert st.active is True

    for i in range(count):
        payload = struct.pack("<II", i, (~i) & 0xFFFFFFFF)
        logger.record_frame(
            timestamp=1000.0 + i * 0.0005,
            channel="CAN1" if (i & 1) == 0 else "CAN2",
            direction="Rx" if (i % 3) else "Tx",
            arbitration_id=0x110 if (i & 1) == 0 else 0x0CF00400,
            data=payload,
            is_extended=bool(i & 1),
        )

    stopped = logger.stop()
    assert stopped.active is False
    assert stopped.error is None
    assert stopped.frame_count == count
    assert stopped.written_frames == count
    assert stopped.dropped_frames == 0
    assert stopped.filepath is not None

    parsed = BusSessionLogger.read_log_frames(stopped.filepath)
    assert len(parsed) == count
    for i, item in enumerate(parsed):
        seq, inv = struct.unpack("<II", item["data"])
        assert seq == i and inv == ((~i) & 0xFFFFFFFF), f"Order/corruption at frame {i}: got seq={seq}"


def test_recorder_restart_reopen_idempotent_stop_and_post_stop_noop(tmp_path: Path) -> None:
    logger = BusSessionLogger(tmp_path)

    # Inactive record_frame is a no-op
    logger.record_frame(1.0, "CAN1", "Rx", 0x100, b"\x01\x02")
    assert logger.status.active is False
    assert logger.status.frame_count == 0

    # Start session 1, record 10 frames, then call start() directly (auto-stops & drains session 1)
    s1 = logger.start(fmt="csv", filename="session1.csv")
    for i in range(10):
        logger.record_frame(10.0 + i * 0.01, "CAN1", "Rx", 0x110, struct.pack("<Q", i))

    s2 = logger.start(fmt="asc", filename="session2.asc")
    assert s2.active is True
    assert s2.frame_count == 0
    assert s1.filepath is not None
    assert len(BusSessionLogger.read_log_frames(s1.filepath)) == 10

    for i in range(7):
        logger.record_frame(20.0 + i * 0.01, "CAN2", "Rx", 0x0CF00400, struct.pack("<Q", 100 + i), is_extended=True)

    stopped2 = logger.stop()
    assert stopped2.active is False
    assert stopped2.frame_count == 7
    assert stopped2.written_frames == 7
    assert stopped2.filepath is not None

    # Idempotent second stop
    stopped2_again = logger.stop()
    assert stopped2_again.active is False
    assert stopped2_again.frame_count == 7

    # Post-stop record_frame is ignored
    logger.record_frame(25.0, "CAN2", "Rx", 0x0CF00400, b"\x99" * 8, is_extended=True)
    assert logger.status.frame_count == 7
    assert len(BusSessionLogger.read_log_frames(stopped2.filepath)) == 7

    # Restart with BLF
    s3 = logger.start(fmt="blf", filename="session3.blf")
    for i in range(5):
        logger.record_frame(30.0 + i * 0.01, "CAN1", "Tx", 0x200, struct.pack("<Q", 200 + i))
    stopped3 = logger.stop()
    assert stopped3.frame_count == 5
    assert stopped3.written_frames == 5
    assert s3.filepath is not None
    assert len(BusSessionLogger.read_log_frames(s3.filepath)) == 5


def test_recorder_async_queue_backpressure_and_write_error_no_deadlock(tmp_path: Path) -> None:
    """Bounded async queue must count drops without blocking and recover cleanly from mid-stream write errors."""
    with pytest.raises(ValueError):
        BusSessionLogger(tmp_path, queue_size=0)

    # 1) Backpressure: tiny queue + slow writer must drop excess frames without blocking or deadlocking stop()
    logger = BusSessionLogger(tmp_path, queue_size=2)
    release = threading.Event()
    entered = threading.Event()
    written_rows: list[Any] = []

    class _SlowWriter:
        def write(self, row: Any) -> None:
            entered.set()
            release.wait(timeout=2.0)
            written_rows.append(row)

        def stop(self) -> None:
            pass

    logger.start(fmt="csv", filename="bp.csv")
    # Swap writer before enqueueing while worker is blocked on queue.get()
    old_writer = logger._writer
    logger._writer = _SlowWriter()
    try:
        logger.record_frame(1.0, "CAN1", "Rx", 0x100, b"\x00" * 8)
        assert entered.wait(timeout=1.0)
        for i in range(1, 20):
            logger.record_frame(1.0 + i * 0.01, "CAN1", "Rx", 0x100 + i, b"\x01" * 8)
        release.set()
        st = logger.stop()
    finally:
        if old_writer is not None:
            old_writer.stop()

    assert st.active is False
    assert st.dropped_frames > 0
    assert st.written_frames == len(written_rows)
    assert st.written_frames + st.dropped_frames == 20

    # 2) Mid-stream async write error must set status.error, stop recording, drain without deadlock, and recover
    err_logger = BusSessionLogger(tmp_path, queue_size=4)
    err_entered = threading.Event()
    err_release = threading.Event()

    class _FailingWriter:
        def __init__(self) -> None:
            self.calls = 0

        def write(self, row: Any) -> None:
            self.calls += 1
            if self.calls == 1:
                err_entered.set()
                err_release.wait(timeout=2.0)
                return
            raise OSError("simulated disk full")

        def stop(self) -> None:
            pass

    err_logger.start(fmt="csv", filename="err_mid.csv")
    orig_w = err_logger._writer
    err_logger._writer = _FailingWriter()
    try:
        err_logger.record_frame(1.0, "CAN1", "Rx", 0x100, b"\x01" * 8)
        assert err_entered.wait(timeout=1.0)
        for i in range(1, 6):
            err_logger.record_frame(1.0 + i * 0.01, "CAN1", "Rx", 0x100 + i, b"\x02" * 8)
        err_release.set()
        t0 = time.monotonic()
        st_err = err_logger.stop()
        assert (time.monotonic() - t0) < 3.0
    finally:
        if orig_w is not None:
            orig_w.stop()

    assert st_err.active is False
    assert st_err.error is not None and "simulated disk full" in st_err.error
    assert st_err.written_frames == 1
    assert st_err.dropped_frames >= 1

    # Clean recovery on next start()
    st_ok = err_logger.start(fmt="csv", filename="recovered_after_async_err.csv")
    err_logger.record_frame(5.0, "CAN1", "Rx", 0x110, _encode_ev_inverter(1234))
    stopped_ok = err_logger.stop()
    assert stopped_ok.error is None
    assert stopped_ok.written_frames == 1
    assert st_ok.filepath is not None
    assert len(BusSessionLogger.read_log_frames(st_ok.filepath)) == 1


def test_recorder_error_handling_and_clean_recovery(tmp_path: Path) -> None:
    logger = BusSessionLogger(tmp_path)

    with pytest.raises(ValueError):
        logger.start(fmt="parquet", filename="bad.parquet")  # type: ignore[arg-type]
    assert logger.status.active is False

    colliding_dir = tmp_path / "is_a_dir.csv"
    colliding_dir.mkdir()
    with pytest.raises((OSError, IsADirectoryError, PermissionError, ValueError, RuntimeError)):
        logger.start(fmt="csv", filename="is_a_dir.csv")

    st = logger.start(fmt="csv", filename="recovered.csv")
    logger.record_frame(2.0, "CAN1", "Rx", 0x110, _encode_ev_inverter(1234))
    stopped = logger.stop()
    assert stopped.active is False
    assert stopped.frame_count == 1
    assert stopped.written_frames == 1
    assert st.filepath is not None
    assert len(BusSessionLogger.read_log_frames(st.filepath)) == 1


# ---------------------------------------------------------------------------
# 6. Compare Determinism, Independent J1939 TP, Downsampling & State Isolation
# ---------------------------------------------------------------------------


def test_compare_determinism_across_mixed_formats(tmp_path: Path) -> None:
    """Repeated compare_logs calls across ASC/BLF/CSV must be deterministic and order-preserving."""
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=tmp_path)
    logger = BusSessionLogger(tmp_path)

    for fmt, base_ts, rpm_base in (("csv", 100.0, 1000), ("asc", 2000.0, 1500), ("blf", 5000.0, 2000)):
        logger.start(fmt=fmt, filename=f"det.{fmt}")  # type: ignore[arg-type]
        for i in range(40):
            ts = base_ts + i * 0.05
            logger.record_frame(ts, "CAN1", "Rx", 0x110, _encode_ev_inverter(rpm_base + i * 25))
            logger.record_frame(ts + 0.01, "CAN2", "Rx", 0x0CF00400, _encode_j1939_eec1(900.0 + i * 10.0), is_extended=True)
        logger.stop()

    for pair in (["det.csv", "det.asc"], ["det.asc", "det.blf"], ["det.csv", "det.blf"]):
        run1 = coord.compare_logs(pair)
        run2 = coord.compare_logs(pair)
        run3 = coord.compare_logs(pair)
        assert run1 == run2 == run3
        assert [item["filename"] for item in run1["logs"]] == pair
        for log in run1["logs"]:
            assert log["truncated"] is False
            keys = [s["key"] for s in log["series"]]
            assert keys == sorted(keys)

        rev = coord.compare_logs([pair[1], pair[0]])
        assert rev["logs"] == [run1["logs"][1], run1["logs"][0]]


def test_compare_independent_j1939_tp_and_no_live_state_mutation(tmp_path: Path) -> None:
    """Compare must isolate TP reassembly per file and never mutate live coordinator state."""
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=tmp_path)
    logger = BusSessionLogger(tmp_path)

    vi_payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty",
        2566843392,
        {"VIN_ManufacturerCode": 123456, "FleetUnitNumber": 42, "ModelYear": 2026, "GrossCombinationWeightKg": 36000, "EngineRatedPowerKw": 400.0},
    )
    assert len(vi_payload) == 17

    ec1_payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty",
        2566841088,
        {"EngineSpeedAtIdlePoint1": 700.0, "ReferenceEngineTorque": 2500},
    )
    assert len(ec1_payload) == 24

    bam_frames = _make_bam_frames(channel="CAN2", base_ts=100.0, sa=0x33, target_pgn=65260, payload=vi_payload)
    leaked_bam = _make_bam_frames(channel="CAN2", base_ts=101.0, sa=0x44, target_pgn=65260, payload=vi_payload)
    rts_frames = _make_rts_frames(channel="CAN2", base_ts=200.0, sa=0x00, da=0x03, target_pgn=65251, payload=ec1_payload)

    logger.start(fmt="csv", filename="tp_a.csv")
    for ts, ch, aid, data in bam_frames + leaked_bam[:2]:
        logger.record_frame(ts, ch, "Rx", aid, data, is_extended=True)
    logger.stop()

    logger.start(fmt="asc", filename="tp_b.asc")
    for ts, ch, aid, data in leaked_bam[2:]:
        logger.record_frame(ts + 50.0, ch, "Rx", aid, data, is_extended=True)
    for ts, ch, aid, data in rts_frames:
        logger.record_frame(ts, ch, "Rx", aid, data, is_extended=True)
    logger.stop()

    # Prime an in-progress live BAM session on coord.tp_reassembler BEFORE calling compare_logs
    live_bam = _make_bam_frames(channel="CAN2", base_ts=500.0, sa=0x33, target_pgn=65260, payload=vi_payload)
    for ts, ch, aid, data in live_bam[:2]:
        _info, reassembled = coord.tp_reassembler.feed(ch, ts, aid, data)
        assert reassembled is None

    status_before = coord.get_status_snapshot()
    stats_before = coord.get_statistics_snapshot()
    recent_before = len(coord.get_recent_frames())
    ws_queue = coord.subscribe()
    try:
        res = coord.compare_logs(["tp_a.csv", "tp_b.asc"])
        log_a, log_b = res["logs"]
        keys_a = {s["key"]: s for s in log_a["series"]}
        keys_b = {s["key"]: s for s in log_b["series"]}

        assert "CAN2.VI_FleetIdent.FleetUnitNumber" in keys_a
        assert keys_a["CAN2.VI_FleetIdent.FleetUnitNumber"]["points"][0]["v"] == 42.0
        assert "CAN2.EC1_EngineConfig.ReferenceEngineTorque" not in keys_a

        assert "CAN2.EC1_EngineConfig.ReferenceEngineTorque" in keys_b
        assert keys_b["CAN2.EC1_EngineConfig.ReferenceEngineTorque"]["points"][0]["v"] == 2500.0
        assert "CAN2.VI_FleetIdent.FleetUnitNumber" not in keys_b

        assert coord.get_status_snapshot() == status_before
        assert coord.get_statistics_snapshot() == stats_before
        assert len(coord.get_recent_frames()) == recent_before
        assert ws_queue.empty()

        # Live in-progress TP session still finishes cleanly after compare_logs
        completed_live = None
        for ts, ch, aid, data in live_bam[2:]:
            _info, completed_live = coord.tp_reassembler.feed(ch, ts, aid, data)
        assert completed_live is not None
        assert completed_live.payload == vi_payload
    finally:
        coord.unsubscribe(ws_queue)


def test_damaged_tp_transfers_give_no_values_in_live_decoding_or_compare(tmp_path: Path) -> None:
    """A wrong packet count or a short packet must not become a decoded message."""
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=tmp_path)
    payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty", 2566843392, {"FleetUnitNumber": 42, "ModelYear": 2026}
    )
    good = _make_bam_frames(channel="CAN2", base_ts=100.0, sa=0x33, target_pgn=65260, payload=payload)

    wrong_count = list(good[:3])  # 17 bytes announced in 2 packets, and only 2 sent
    ts, ch, aid, data = wrong_count[0]
    wrong_count[0] = (ts, ch, aid, data[:3] + b"\x02" + data[4:])
    short_packet = list(good)
    ts, ch, aid, data = short_packet[1]
    short_packet[1] = (ts, ch, aid, data[:5])

    key = "CAN2.VI_FleetIdent.FleetUnitNumber"
    logger = BusSessionLogger(tmp_path)
    for name, frames, expected in (
        ("good", good, True), ("wrong_count", wrong_count, False), ("short_packet", short_packet, False)
    ):
        logger.start(fmt="csv", filename=f"{name}.csv")
        for ts, ch, aid, data in frames:
            logger.record_frame(ts, ch, "Rx", aid, data, is_extended=True)
        logger.stop()
        for log in coord.compare_logs([f"{name}.csv", f"{name}.csv"])["logs"]:
            assert (key in {s["key"] for s in log["series"]}) is expected, name

        coord.tp_reassembler.reset()
        live = [coord.tp_reassembler.feed(ch, ts, aid, data)[1] for ts, ch, aid, data in frames]
        assert [m.payload for m in live if m is not None] == ([payload] if expected else []), name


def test_addressed_tp_data_is_not_part_of_a_bam_in_live_decoding_or_compare(tmp_path: Path) -> None:
    """Data packets sent to one unit must not complete or corrupt a broadcast transfer."""
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=tmp_path)
    payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty", 2566843392, {"FleetUnitNumber": 42, "ModelYear": 2026}
    )
    good = _make_bam_frames(channel="CAN2", base_ts=100.0, sa=0x33, target_pgn=65260, payload=payload)
    addressed_id = (good[1][2] & 0xFFFF00FF) | (0x03 << 8)

    # A stray packet with other bytes arrives first, then the real broadcast data.
    ts, ch, _aid, data = good[1]
    stray = [good[0], (ts - 0.001, ch, addressed_id, data[:1] + bytes(7)), *good[1:]]
    # All the data goes to one unit, so the broadcast has none.
    only_addressed = [good[0]] + [(ts, ch, addressed_id, data) for ts, ch, _aid, data in good[1:]]

    key = "CAN2.VI_FleetIdent.FleetUnitNumber"
    logger = BusSessionLogger(tmp_path)
    for name, frames, expected in (("stray", stray, [42.0]), ("only_addressed", only_addressed, [])):
        logger.start(fmt="csv", filename=f"{name}.csv")
        for ts, ch, aid, data in frames:
            logger.record_frame(ts, ch, "Rx", aid, data, is_extended=True)
        logger.stop()
        for log in coord.compare_logs([f"{name}.csv", f"{name}.csv"])["logs"]:
            values = [p["v"] for s in log["series"] if s["key"] == key for p in s["points"]]
            assert values == expected, name

        coord.tp_reassembler.reset()
        live = [coord.tp_reassembler.feed(ch, ts, aid, data)[1] for ts, ch, aid, data in frames]
        assert [m.payload for m in live if m is not None] == ([payload] if expected else []), name


def test_compare_point_cap_and_truncation_flag(tmp_path: Path) -> None:
    """Series exceeding 2,000 points must stay <= 2,000 points and set truncated=True."""
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DBC_DIR, recordings_dir=tmp_path)
    logger = BusSessionLogger(tmp_path)

    for fname, count in (("short.csv", 100), ("long.csv", 2_500)):
        logger.start(fmt="csv", filename=fname)
        for i in range(count):
            logger.record_frame(1000.0 + i * 0.001, "CAN1", "Rx", 0x110, _encode_ev_inverter(1000 + (i % 500)))
        logger.stop()

    res = coord.compare_logs(["short.csv", "long.csv"])
    short_log, long_log = res["logs"]
    assert short_log["truncated"] is False
    assert long_log["truncated"] is True
    for s in long_log["series"]:
        assert len(s["points"]) <= 2_000


def test_compare_phase2_native_rayon_full_scan_downsampling_late_spike_and_endpoints(tmp_path: Path) -> None:
    """Phase 2 native compare_logs must scan past 50k frames, downsample to <=2000 pts, preserve endpoints & late spikes, match Python fallback, and avoid Python fallback."""
    _require_phase2_compare_or_skip()

    script = f"""
import csv, json, struct
from pathlib import Path
import can
import macvector_rust_core as core

native_compare_calls = 0
native_non_none_results = 0
orig_compare = core.compare_logs

def _wrap_compare(*a, **kw):
    global native_compare_calls, native_non_none_results
    res = orig_compare(*a, **kw)
    native_compare_calls += 1
    native_non_none_results += sum(1 for x in res if x is not None)
    return res

core.compare_logs = _wrap_compare

from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.logging_io import comparison
from macvector.logging_io.recorder import BusSessionLogger

def enc_inv(rpm):
    return struct.pack("<hhBBH", rpm, 100, 90, 105, 1500)

rec_dir = Path({str(tmp_path)!r}) / "phase2_downsample"
rec_dir.mkdir(parents=True, exist_ok=True)
logger = BusSessionLogger(rec_dir)

N = 60_000  # Exceeds old 50,000-frame cap
dt = 0.001
configs = [
    ("full_a.csv", "csv", 1000.0, 17500, -11500, 9876),
    ("full_b.asc", "asc", 8000.0, 16800, -10800, 8765),
]
for fname, fmt, base_ts, spike_hi, spike_lo, end_rpm in configs:
    if not (rec_dir / fname).exists():
        logger.start(fmt=fmt, filename=fname)
        for i in range(N):
            if i == 0:
                rpm = 1234
            elif i == 52_000:
                rpm = spike_hi
            elif i == 54_000:
                rpm = spike_lo
            elif i == N - 1:
                rpm = end_rpm
            else:
                rpm = 2000 + (i % 800)
            logger.record_frame(base_ts + i * dt, "CAN1", "Rx", 0x110, enc_inv(rpm))
        st = logger.stop()
        assert st.written_frames == N and st.dropped_frames == 0

use_rust = __import__("os").environ.get("MACVECTOR_USE_RUST") == "1"
py_scan_calls = 0
orig_py_scan = comparison._python_scan

def _spy_py_scan(*a, **kw):
    global py_scan_calls
    py_scan_calls += 1
    if use_rust:
        raise AssertionError("Silent fallback to comparison._python_scan under MACVECTOR_USE_RUST=1")
    return orig_py_scan(*a, **kw)

comparison._python_scan = _spy_py_scan

if use_rust:
    def _forbid(label):
        def _f(*a, **kw):
            raise AssertionError(f"Silent Python fallback during compare_logs: {{label}}")
        return _f
    can.ASCReader = _forbid("can.ASCReader")
    can.BLFReader = _forbid("can.BLFReader")
    csv.DictReader = _forbid("csv.DictReader")

coord = WorkspaceSessionCoordinator(sample_dbc_dir={str(SAMPLE_DBC_DIR)!r}, recordings_dir=rec_dir)
status_before = coord.get_status_snapshot()
stats_before = coord.get_statistics_snapshot()
r1 = coord.compare_logs(["full_a.csv", "full_b.asc"])
r2 = coord.compare_logs(["full_a.csv", "full_b.asc"])
assert r1 == r2, "Non-deterministic Phase 2 compare_logs output"
assert coord.get_status_snapshot() == status_before
assert coord.get_statistics_snapshot() == stats_before

summary = []
for log, (_fname, _fmt, _base_ts, spike_hi, spike_lo, end_rpm) in zip(r1["logs"], configs, strict=True):
    rpm_series = next(s for s in log["series"] if s["key"] == "CAN1.Inverter_Status.MotorRPM")
    pts = rpm_series["points"]
    ts_vals = [p["t"] for p in pts]
    v_vals = [p["v"] for p in pts]
    summary.append({{
        "filename": log["filename"],
        "truncated": log["truncated"],
        "num_points": len(pts),
        "max_series_points": max(len(s["points"]) for s in log["series"]),
        "monotonic_t": all(ts_vals[k] <= ts_vals[k + 1] for k in range(len(ts_vals) - 1)),
        "first_pt": pts[0],
        "last_pt": pts[-1],
        "has_spike_hi": float(spike_hi) in v_vals,
        "has_spike_lo": float(spike_lo) in v_vals,
        "expected_end_t": round((N - 1) * dt, 6),
        "expected_end_v": float(end_rpm),
    }})

print(json.dumps({{
    "logs": summary,
    "raw": r1,
    "native_compare_calls": native_compare_calls,
    "native_non_none_results": native_non_none_results,
    "py_scan_calls": py_scan_calls,
}}, sort_keys=True))
"""
    rust_out = _run_fresh_python(script, use_rust="1")
    py_out = _run_fresh_python(script, use_rust="0")

    assert rust_out["native_compare_calls"] == 2
    assert rust_out["native_non_none_results"] == 4
    assert rust_out["py_scan_calls"] == 0
    assert py_out["py_scan_calls"] == 4
    assert rust_out["raw"] == py_out["raw"], "Rust vs Python compare_logs mismatch on 60k downsampled workload"

    for item in rust_out["logs"]:
        assert item["max_series_points"] <= 2_000, f"Exceeded 2000 pts/series: {item}"
        assert item["truncated"] is True, f"Expected truncated=True when downsampling 60k frames: {item}"
        assert item["monotonic_t"] is True, f"Non-monotonic timestamps after downsampling: {item}"
        assert item["first_pt"] == {"t": 0.0, "v": 1234.0}, f"First endpoint lost: {item['first_pt']}"
        assert abs(item["last_pt"]["t"] - item["expected_end_t"]) <= 1e-3, (
            f"End-of-file timestamp not reached (truncated early?): {item['last_pt']} vs {item['expected_end_t']}"
        )
        assert item["last_pt"]["v"] == item["expected_end_v"], f"Last endpoint value mismatch: {item['last_pt']}"
        assert item["has_spike_hi"] is True, f"Late high spike lost during downsampling: {item}"
        assert item["has_spike_lo"] is True, f"Late low trough lost during downsampling: {item}"


def test_compare_rust_vs_python_differential_parity_tp_series_cap_and_partial_mux(tmp_path: Path) -> None:
    """Differential parity across J1939 TP, empty logs, >200 series cap, short payloads, and partial mux fallback."""
    _require_phase2_compare_or_skip()

    # Build a synthetic DBC with 210 1-bit signals across 4 messages to test the 200-series cap
    dbc_lines = ['VERSION "1.0"\n', "BS_:\n", "BU_: ECU\n"]
    sig_idx = 0
    for msg_idx in range(4):
        dbc_lines.append(f"BO_ {0x400 + msg_idx} ManySigs_{msg_idx}: 8 ECU\n")
        for bit in range(55):
            if sig_idx >= 210:
                break
            dbc_lines.append(f' SG_ S{sig_idx:03d} : {bit}|1@1+ (1,0) [0|1] "" ECU\n')
            sig_idx += 1
    many_dbc_path = tmp_path / "many_sigs.dbc"
    many_dbc_path.write_text("".join(dbc_lines), encoding="utf-8")

    script = f"""
import json, os, struct
from pathlib import Path
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939.decoder import PGN_TP_CM, PGN_TP_DT, TP_CTRL_BAM, TP_CTRL_RTS, build_j1939_id
from macvector.logging_io import comparison
from macvector.logging_io.recorder import BusSessionLogger

rec_dir = Path({str(tmp_path)!r}) / "diff_parity"
rec_dir.mkdir(parents=True, exist_ok=True)
coord = WorkspaceSessionCoordinator(sample_dbc_dir={str(SAMPLE_DBC_DIR)!r}, recordings_dir=rec_dir)
loaded_many = coord.dbc_engine.load_dbc_file(Path({str(many_dbc_path)!r}), dbc_id="dbc_many")
coord.channels["CAN1"].dbc_ids.append(loaded_many.dbc_id)

def make_tp(ctrl, sa, da, pgn, payload, base_ts):
    n = len(payload)
    pkts = (n + 6) // 7
    cm_id = build_j1939_id(PGN_TP_CM, sa, 7, da)
    dt_id = build_j1939_id(PGN_TP_DT, sa, 7, da)
    cm = bytes([ctrl, n & 0xFF, n >> 8, pkts, 0xFF, pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])
    out = [(base_ts, cm_id, cm)]
    for seq in range(1, pkts + 1):
        out.append((base_ts + seq * 0.01, dt_id, bytes([seq]) + payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\\xFF")))
    return out

if not (rec_dir / "tp_pure_a.blf").exists():
    logger = BusSessionLogger(rec_dir)
    vi_payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty", 2566843392,
        {{"VIN_ManufacturerCode": 111222, "FleetUnitNumber": 77, "ModelYear": 2026, "GrossCombinationWeightKg": 40000, "EngineRatedPowerKw": 420.0}},
    )
    ec1_payload, _ = coord.dbc_engine.encode_frame(
        "dbc_j1939_heavy_duty", 2566841088,
        {{"EngineSpeedAtIdlePoint1": 650.0, "ReferenceEngineTorque": 2400}},
    )
    # 1) Pure native pair (BLF + ASC) with BAM, RTS/CTS, short payload, out-of-order ts, unknown ID
    logger.start(fmt="blf", filename="tp_pure_a.blf")
    logger.record_frame(1000.5, "CAN1", "Rx", 0x110, struct.pack("<hhBBH", 2200, 100, 90, 105, 1500))
    logger.record_frame(1000.2, "CAN1", "Rx", 0x110, b"\\x34\\x12")  # earlier ts + short payload
    logger.record_frame(1000.8, "CAN1", "Rx", 0x777, b"\\xDE\\xAD")  # unknown ID
    for ts, aid, data in make_tp(TP_CTRL_BAM, 0x33, 0xFF, 65260, vi_payload, 1001.0):
        logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=True)
    logger.stop()

    logger.start(fmt="asc", filename="tp_pure_b.asc")
    for ts, aid, data in make_tp(TP_CTRL_RTS, 0x00, 0x03, 65251, ec1_payload, 2000.0):
        logger.record_frame(ts, "CAN2", "Rx", aid, data, is_extended=True)
    logger.record_frame(2001.0, "CAN1", "Rx", 0x110, struct.pack("<hhBBH", 3300, 150, 95, 110, 1600))
    logger.stop()

    # 2) Partial mux fallback (Log A pure, Log B includes 0x210 mux)
    logger.start(fmt="csv", filename="mux_b.csv")
    logger.record_frame(3000.0, "CAN1", "Rx", 0x110, struct.pack("<hhBBH", 1500, 50, 80, 95, 500))
    logger.record_frame(3000.1, "CAN1", "Rx", 0x210, struct.pack("<BHHHB", 0, 3980, 3978, 3982, 0))
    logger.record_frame(3000.2, "CAN1", "Rx", 0x210, struct.pack("<BHHHB", 1, 3975, 3972, 3979, 0))
    logger.stop()

    # 3) Empty log
    logger.start(fmt="csv", filename="empty_log.csv")
    logger.stop()

    # 4) >200 series cap log
    logger.start(fmt="csv", filename="cap200.csv")
    for msg_idx in range(4):
        logger.record_frame(4000.0 + msg_idx * 0.1, "CAN1", "Rx", 0x400 + msg_idx, b"\\xFF" * 8)
    logger.stop()

py_calls = 0
orig_py = comparison._python_scan
def spy_py(*a, **kw):
    global py_calls
    py_calls += 1
    return orig_py(*a, **kw)
comparison._python_scan = spy_py

py_calls = 0
res_tp = coord.compare_logs(["tp_pure_a.blf", "tp_pure_b.asc"])
tp_py_calls = py_calls

py_calls = 0
res_partial = coord.compare_logs(["tp_pure_a.blf", "mux_b.csv"])
partial_py_calls = py_calls

py_calls = 0
res_empty = coord.compare_logs(["empty_log.csv", "cap200.csv"])
empty_py_calls = py_calls

print(json.dumps({{
    "tp_py_calls": tp_py_calls,
    "partial_py_calls": partial_py_calls,
    "empty_py_calls": empty_py_calls,
    "res_tp": res_tp,
    "res_partial": res_partial,
    "res_empty": res_empty,
}}, sort_keys=True))
"""
    rust_out = _run_fresh_python(script, use_rust="1")
    py_out = _run_fresh_python(script, use_rust="0")

    # Verify native execution counts
    assert rust_out["tp_py_calls"] == 0, "Expected pure native Rayon scan for BLF+ASC+TP"
    assert rust_out["partial_py_calls"] == 1, "Expected ONLY the mux file to fall back to _python_scan"
    assert rust_out["empty_py_calls"] == 0, "Expected pure native Rayon scan for empty + 200-cap pair"

    # Verify exact Rust == Python parity across all 3 pairs
    assert rust_out["res_tp"] == py_out["res_tp"]
    assert rust_out["res_partial"] == py_out["res_partial"]
    assert rust_out["res_empty"] == py_out["res_empty"]

    # Verify >200 series cap accuracy
    empty_log, cap_log = rust_out["res_empty"]["logs"]
    assert empty_log["series"] == [] and empty_log["truncated"] is False
    assert len(cap_log["series"]) == 200 and cap_log["truncated"] is True
