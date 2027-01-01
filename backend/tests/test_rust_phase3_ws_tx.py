"""Phase 3 verification, parity, strict native enforcement & edge-case tests.

Covers both MACVECTOR_USE_RUST=0 (pure Python fallback) and MACVECTOR_USE_RUST=1 (Rust
serde_json WebSocket serialization/batching + PeriodicTxJob high-priority OS thread):
- Strict native enforcement gated by MACVECTOR_REQUIRE_PHASE3_RUST=1 (zero silent fallback)
- Exact wire parity across all frame types (Std, Ext, FD Std, FD Ext, RTR, ERR),
  J1939 BAM & RTS/CTS TP reassembly (>8 bytes), enum labels, SPNs, exact int vs float,
  empty batches, initial snapshot, non-finite floats (NaN/+Inf/-Inf), special chars/quotes/Unicode
- Cross-mode differential parity between isolated MACVECTOR_USE_RUST=0 and MACVECTOR_USE_RUST=1
- Multi-client /ws/stream fan-out, queue overflow/eviction (maxsize=4096), load_project() queue clearing
- Static AST verification that server.py /ws/stream contains no .model_dump() loop
- Periodic TX edge cases: concurrent multi-jobs, immediate cancel/stop on 10000 ms period with
  zero post-stop bus.send calls, bus-off stop, listen_only stop, transient failure retry backoff
  (max(interval_s, backoff_s)), 3-failure stop, and hard failure stop.
"""

from __future__ import annotations

import ast
import asyncio
import importlib.util
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import time
from typing import Any
from unittest.mock import Mock

import can
from can.interfaces.pcan.basic import PCAN_ERROR_BUSOFF, PCAN_ERROR_OK
from can.interfaces.virtual import VirtualBus
from fastapi.testclient import TestClient
import pytest

from _tx_confirm import send_confirmed
from macvector.api.server import create_app
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939 import decoder as j1939
from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_CTS,
    TP_CTRL_RTS,
    build_j1939_id,
)
from macvector.models import (
    CanFrameRecord,
    ChannelConfig,
    DecodedSignalValue,
    J1939FrameInfo,
    TransmitRequest,
)
from macvector.protocol_base import BusProtocolFamily, RawBusEvent


BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
SAMPLE_DIR = REPO_ROOT / "sample_dbc"
SERVER_PY = BACKEND_DIR / "macvector" / "api" / "server.py"

_PHASE3_EXPORTS = frozenset(
    {"serialize_ws_frame", "serialize_ws_frame_record", "pack_ws_batch", "PeriodicTxJob"}
)
_QUEUE_FULL_MSG = "Failed to send: The transmit queue is full"


def _installed_native_exports() -> set[str]:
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


def _has_phase3_native_installed() -> bool:
    return _PHASE3_EXPORTS.issubset(_installed_native_exports())


def _is_phase3_rust_active() -> bool:
    return j1939._rust_core is not None and all(
        callable(getattr(j1939._rust_core, sym, None)) for sym in _PHASE3_EXPORTS
    )


def _require_phase3_native_or_skip() -> None:
    if _has_phase3_native_installed():
        return
    if os.environ.get("MACVECTOR_REQUIRE_PHASE3_RUST") == "1":
        pytest.fail(
            "MACVECTOR_REQUIRE_PHASE3_RUST=1 set, but Phase 3 native symbols "
            f"{sorted(_PHASE3_EXPORTS)} are not installed in macvector_rust_core"
        )
    pytest.skip("Phase 3 macvector_rust_core symbols not installed")


def _tag_json_types(obj: Any) -> Any:
    """Recursively annotate exact Python types so int vs float vs bool parity is strict."""
    if obj is None:
        return {"t": "null", "v": None}
    if isinstance(obj, bool):
        return {"t": "bool", "v": obj}
    if isinstance(obj, int):
        return {"t": "int", "v": obj}
    if isinstance(obj, float):
        return {"t": "float", "v": obj}
    if isinstance(obj, str):
        return {"t": "str", "v": obj}
    if isinstance(obj, list):
        return {"t": "list", "v": [_tag_json_types(x) for x in obj]}
    if isinstance(obj, dict):
        return {
            "t": "dict",
            "keys": list(obj.keys()),
            "v": {k: _tag_json_types(v) for k, v in obj.items()},
        }
    raise TypeError(f"Unexpected JSON value type: {type(obj)!r}")


def _run_fresh_python(script: str, *, use_rust: str | None) -> dict[str, Any]:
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
    raise AssertionError(
        f"Subprocess emitted no JSON payload:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    )


def _all_frame_type_records() -> list[CanFrameRecord]:
    """Construct representative records across every frame type, J1939 TP, enum, SPN, and Unicode."""
    return [
        # 1. Std frame with enum label, int & float values
        CanFrameRecord(
            seq=1,
            timestamp=1700000000.123456,
            rel_time=0.0,
            dt=0.0,
            channel="CAN1",
            direction="Rx",
            arbitration_id=0x100,
            id_hex="0x100",
            frame_type="Std",
            is_extended=False,
            is_fd=False,
            is_remote=False,
            is_error=False,
            dlc=8,
            data_hex="01 02 03 04 05 06 07 08",
            data_ascii="........",
            message_name="VCU_DriveCommand",
            sender="VCU",
            signals={
                "GearSelector": DecodedSignalValue(raw=4, value=4, unit="", label="Drive", spn=None),
                "TorqueRequestNm": DecodedSignalValue(
                    raw=3100, value=310.0, unit="Nm", label=None, spn=None
                ),
            },
            j1939=None,
        ),
        # 2. Ext J1939 BAM reassembled (>8 bytes) with SPN
        CanFrameRecord(
            seq=2,
            timestamp=1700000000.133456,
            rel_time=0.01,
            dt=0.01,
            channel="CAN2",
            direction="Tx",
            arbitration_id=0x18FEEC00,
            id_hex="0x18FEEC00",
            frame_type="Ext",
            is_extended=True,
            is_fd=False,
            is_remote=False,
            is_error=False,
            dlc=17,
            data_hex="31 4D 56 45 43 54 4F 52 54 52 55 43 4B 30 30 31 2A",
            data_ascii="1MVECTORTRUCK001*",
            message_name="VI_FleetIdent",
            sender="Engine",
            signals={
                "EngineSpeed": DecodedSignalValue(
                    raw=8000, value=1000.0, unit="rpm", label=None, spn=190
                ),
                "ZeroInt": DecodedSignalValue(raw=0, value=0, unit="", label="Off", spn=512),
                "NegSigned": DecodedSignalValue(
                    raw=-1234567890123, value=-123.45, unit="deg", label=None, spn=None
                ),
            },
            j1939=J1939FrameInfo(
                priority=6,
                edp=0,
                dp=0,
                pf=254,
                ps=236,
                pdu_format="PDU2",
                pgn=65260,
                pgn_hex="0x0FEEC",
                pgn_label="VI (Vehicle Identification)",
                sa=0,
                sa_hex="0x00",
                da=255,
                da_hex="0xFF",
                is_tp_control=False,
                is_tp_data=False,
                is_tp_reassembled=True,
                tp_protocol="BAM",
                tp_total_bytes=17,
                tp_packets=3,
            ),
        ),
        # 3. FD Std (>8 bytes) with special characters, quotes, backslashes, newlines, and Unicode
        CanFrameRecord(
            seq=3,
            timestamp=1700000000.143456,
            rel_time=0.02,
            dt=0.01,
            channel='CAN "FD" \\ Türkçe 🚗',
            direction="Rx",
            arbitration_id=0x222,
            id_hex="0x222",
            frame_type="FD Std",
            is_extended=False,
            is_fd=True,
            is_remote=False,
            is_error=False,
            dlc=12,
            data_hex="AA BB CC DD EE FF 00 11 22 33 44 55",
            data_ascii=".........3DU",
            message_name='Msg "Quoted" \\ Line1\nLine2 日本語',
            sender='ECU_"ÜÖÇŞİĞ"',
            signals={
                'Sig "Alpha" \\ β': DecodedSignalValue(
                    raw=42,
                    value=42.5,
                    unit="°C/μs",
                    label='State "OK"\t✓',
                    spn=999,
                ),
            },
            j1939=None,
        ),
        # 4. FD Ext (64 bytes, RTS/CTS reassembled metadata)
        CanFrameRecord(
            seq=4,
            timestamp=1700000000.153456,
            rel_time=0.03,
            dt=0.01,
            channel="CAN2",
            direction="Rx",
            arbitration_id=0x18FEE300,
            id_hex="0x18FEE300",
            frame_type="FD Ext",
            is_extended=True,
            is_fd=True,
            is_remote=False,
            is_error=False,
            dlc=24,
            data_hex=" ".join(f"{b:02X}" for b in range(24)),
            data_ascii="." * 24,
            message_name="EC1_EngineConfig",
            sender="ECU0",
            signals={
                "MaxTorque": DecodedSignalValue(raw=2500, value=2500.0, unit="Nm", label=None, spn=544),
            },
            j1939=J1939FrameInfo(
                priority=6,
                edp=0,
                dp=0,
                pf=254,
                ps=227,
                pdu_format="PDU1",
                pgn=65251,
                pgn_hex="0x0FEE3",
                pgn_label="EC1 (Engine Configuration 1)",
                sa=0,
                sa_hex="0x00",
                da=0xF9,
                da_hex="0xF9",
                is_tp_control=False,
                is_tp_data=False,
                is_tp_reassembled=True,
                tp_protocol="RTS/CTS",
                tp_total_bytes=24,
                tp_packets=4,
            ),
        ),
        # 5. RTR frame
        CanFrameRecord(
            seq=5,
            timestamp=1700000000.163456,
            rel_time=0.04,
            dt=0.01,
            channel="CAN1",
            direction="Tx",
            arbitration_id=0x305,
            id_hex="0x305",
            frame_type="RTR",
            is_extended=False,
            is_fd=False,
            is_remote=True,
            is_error=False,
            dlc=0,
            data_hex="",
            data_ascii="",
            message_name=None,
            sender=None,
            signals={},
            j1939=None,
        ),
        # 6. ERR frame
        CanFrameRecord(
            seq=6,
            timestamp=1700000000.173456,
            rel_time=0.05,
            dt=0.01,
            channel="CAN1",
            direction="Rx",
            arbitration_id=0x004,
            id_hex="0x004",
            frame_type="ERR",
            is_extended=False,
            is_fd=False,
            is_remote=False,
            is_error=True,
            dlc=8,
            data_hex="00 00 08 00 00 00 00 00",
            data_ascii="........",
            message_name=None,
            sender=None,
            signals={},
            j1939=None,
        ),
    ]


def _make_raw_event(
    *,
    channel: str,
    timestamp: float,
    arbitration_id: int,
    payload: bytes,
    is_extended: bool = False,
    is_fd: bool = False,
    is_remote: bool = False,
    is_error: bool = False,
    direction: str = "Rx",
) -> RawBusEvent:
    proto = BusProtocolFamily.J1939 if is_extended and channel == "CAN2" else (
        BusProtocolFamily.CAN_FD if is_fd else BusProtocolFamily.CAN
    )
    return RawBusEvent(
        protocol=proto,
        channel=channel,
        timestamp=timestamp,
        direction=direction,
        identifier=arbitration_id,
        payload=payload,
        is_extended=is_extended,
        is_fd=is_fd,
        is_remote=is_remote,
        is_error=is_error,
    )


def _feed_j1939_tp_bam(
    coord: WorkspaceSessionCoordinator,
    *,
    pgn: int = 65260,
    sa: int = 0x00,
    payload: bytes = b"1MVECTORTRUCK001*",
    t0: float = 1700000010.0,
) -> None:
    """Feed a complete J1939 BAM multi-packet sequence (>8 bytes) into the coordinator."""
    total_len = len(payload)
    num_packets = (total_len + 6) // 7
    cm_data = bytes([
        TP_CTRL_BAM,
        total_len & 0xFF,
        (total_len >> 8) & 0xFF,
        num_packets,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    cm_id = build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=sa, da=0xFF)
    dt_id = build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=sa, da=0xFF)
    coord._handle_raw_event(
        _make_raw_event(channel="CAN2", timestamp=t0, arbitration_id=cm_id, payload=cm_data, is_extended=True)
    )
    for seq in range(1, num_packets + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7]
        dt_data = bytes([seq]) + chunk.ljust(7, b"\xFF")
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN2",
                timestamp=t0 + seq * 0.002,
                arbitration_id=dt_id,
                payload=dt_data,
                is_extended=True,
            )
        )


def _feed_j1939_tp_rts_cts(
    coord: WorkspaceSessionCoordinator,
    *,
    pgn: int = 65251,
    sa: int = 0x00,
    da: int = 0xF9,
    payload: bytes = bytes(range(1, 25)),
    t0: float = 1700000020.0,
) -> None:
    """Feed a complete J1939 RTS/CTS multi-packet sequence (>8 bytes) into the coordinator."""
    total_len = len(payload)
    num_packets = (total_len + 6) // 7
    rts_data = bytes([
        TP_CTRL_RTS,
        total_len & 0xFF,
        (total_len >> 8) & 0xFF,
        num_packets,
        num_packets,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    cts_data = bytes([
        TP_CTRL_CTS,
        num_packets,
        1,
        0xFF,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])
    rts_id = build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=sa, da=da)
    cts_id = build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=da, da=sa)
    dt_id = build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=sa, da=da)
    coord._handle_raw_event(
        _make_raw_event(channel="CAN2", timestamp=t0, arbitration_id=rts_id, payload=rts_data, is_extended=True)
    )
    coord._handle_raw_event(
        _make_raw_event(
            channel="CAN2", timestamp=t0 + 0.001, arbitration_id=cts_id, payload=cts_data, is_extended=True
        )
    )
    for seq in range(1, num_packets + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7]
        dt_data = bytes([seq]) + chunk.ljust(7, b"\xFF")
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN2",
                timestamp=t0 + (seq + 1) * 0.002,
                arbitration_id=dt_id,
                payload=dt_data,
                is_extended=True,
            )
        )


def _wait_until(predicate, *, timeout: float = 3.0, step: float = 0.01) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(step)
    raise AssertionError("Timed out waiting for condition")


# ---------------------------------------------------------------------------
# 1. Static check: /ws/stream must contain zero .model_dump() loops
# ---------------------------------------------------------------------------


def test_server_ws_stream_has_no_model_dump_and_uses_phase3_hooks() -> None:
    source = SERVER_PY.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(SERVER_PY))

    ws_fn: ast.AsyncFunctionDef | None = None
    for node in ast.walk(tree):
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "websocket_stream":
            ws_fn = node
            break
    assert ws_fn is not None, "websocket_stream handler not found in server.py"

    attr_names = {
        node.attr for node in ast.walk(ws_fn) if isinstance(node, ast.Attribute)
    }
    assert "model_dump" not in attr_names, "/ws/stream must not call .model_dump()"
    assert "send_json" not in attr_names, "/ws/stream should send pre-packed JSON text via send_text()"
    for expected in (
        "subscribe_ws",
        "unsubscribe_ws",
        "build_ws_snapshot_json",
        "build_ws_packet_json",
        "send_text",
    ):
        assert expected in attr_names, f"/ws/stream missing expected call .{expected}()"


# ---------------------------------------------------------------------------
# 2. Strict native enforcement (gated by MACVECTOR_REQUIRE_PHASE3_RUST=1)
# ---------------------------------------------------------------------------


async def test_strict_native_enforcement_zero_silent_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When MACVECTOR_USE_RUST=1, prove serialize_ws_frame, pack_ws_batch, and PeriodicTxJob
    are actively invoked with ZERO silent fallback to CanFrameRecord.model_dump() or asyncio.Task."""
    if os.environ.get("MACVECTOR_REQUIRE_PHASE3_RUST") == "1":
        assert _has_phase3_native_installed(), "Phase 3 Rust exports missing under MACVECTOR_REQUIRE_PHASE3_RUST=1"

    use_rust_env = os.environ.get("MACVECTOR_USE_RUST")
    if use_rust_env != "1":
        if os.environ.get("MACVECTOR_REQUIRE_PHASE3_RUST") == "1":
            pytest.fail("MACVECTOR_REQUIRE_PHASE3_RUST=1 requires MACVECTOR_USE_RUST=1")
        assert not _is_phase3_rust_active()
        return

    _require_phase3_native_or_skip()
    assert _is_phase3_rust_active(), "MACVECTOR_USE_RUST=1 is set but Phase 3 native symbols are inactive"

    rust_mod = j1939._rust_core
    assert rust_mod is not None

    # Spy on native entry points AND poison Python fallback paths so any silent fallback fails loudly.
    calls = {"serialize_ws_frame": 0, "pack_ws_batch": 0, "PeriodicTxJob": 0}
    orig_ser = rust_mod.serialize_ws_frame
    orig_pack = rust_mod.pack_ws_batch
    orig_tx = rust_mod.PeriodicTxJob

    def spy_ser(*args: Any, **kwargs: Any) -> str:
        calls["serialize_ws_frame"] += 1
        return orig_ser(*args, **kwargs)

    def spy_pack(*args: Any, **kwargs: Any) -> str:
        calls["pack_ws_batch"] += 1
        return orig_pack(*args, **kwargs)

    def spy_tx(*args: Any, **kwargs: Any) -> Any:
        calls["PeriodicTxJob"] += 1
        return orig_tx(*args, **kwargs)

    def forbid_model_dump(self: Any, *args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Silent fallback detected: CanFrameRecord.model_dump() called under MACVECTOR_USE_RUST=1")

    async def forbid_py_tx_loop(self: Any, *args: Any, **kwargs: Any) -> None:
        raise AssertionError("Silent fallback detected: _periodic_tx_loop() called under MACVECTOR_USE_RUST=1")

    monkeypatch.setattr(rust_mod, "serialize_ws_frame", spy_ser)
    monkeypatch.setattr(rust_mod, "pack_ws_batch", spy_pack)
    monkeypatch.setattr(rust_mod, "PeriodicTxJob", spy_tx)
    monkeypatch.setattr(CanFrameRecord, "model_dump", forbid_model_dump)
    monkeypatch.setattr(WorkspaceSessionCoordinator, "_periodic_tx_loop", forbid_py_tx_loop)

    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel=f"vcan_strict_{tmp_path.name}",
            bitrate=500000,
            simulator_profile="none",
        )
    )
    coord.channels["CAN2"].enabled = False
    ws_q = coord.subscribe_ws()

    await coord.start_measurement()
    try:
        # 1) Feed live raw event -> must pre-serialize with serialize_ws_frame (pushing str to ws_q)
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=time.time(),
                arbitration_id=0x100,
                payload=bytes([0x14, 0x20, 0x00, 0x00, 0x00, 0x21, 0x00, 0x00]),
            )
        )
        assert calls["serialize_ws_frame"] == 1
        item = ws_q.get_nowait()
        assert isinstance(item, str)

        # 2) Pack snapshot and frame_batch -> must use pack_ws_batch with zero CanFrameRecord.model_dump()
        snap_json = coord.build_ws_snapshot_json(limit=150)
        batch_json = coord.build_ws_packet_json("frame_batch", [item])
        assert calls["pack_ws_batch"] == 2
        assert json.loads(snap_json)["type"] == "snapshot"
        assert json.loads(batch_json)["type"] == "frame_batch"

        # 3) Periodic TX -> must use PeriodicTxJob with zero asyncio.Task fallback
        info = await coord.transmit(
            TransmitRequest(
                channel="CAN1",
                arbitration_id=0x123,
                periodic=True,
                period_ms=10,
                data_hex="AA BB CC DD",
            )
        )
        assert calls["PeriodicTxJob"] == 1
        job = coord._tx_jobs[info.job_id]
        assert job.rust_job is not None
        assert job.task is None

        deadline = time.monotonic() + 1.0
        while job.info.sent_count < 3 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert job.info.sent_count >= 3
        assert await coord.stop_transmit_job(info.job_id) is True
    finally:
        coord.unsubscribe_ws(ws_q)
        await coord.stop_measurement()


# ---------------------------------------------------------------------------
# 3. Exact wire schema parity across all frame types, non-finite floats, Unicode & J1939 TP
# ---------------------------------------------------------------------------


def test_ws_packet_schema_all_frame_types_unicode_and_non_finite_floats(tmp_path: Path) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    records = _all_frame_type_records()
    server_time = 1700000001.5

    raw_json = coord.build_ws_packet_json("frame_batch", records, server_time=server_time)
    parsed = json.loads(raw_json)

    assert set(parsed.keys()) == {"type", "server_time", "stats", "frames"}
    assert parsed["type"] == "frame_batch"
    assert parsed["server_time"] == server_time
    assert parsed["stats"] == coord.get_status_snapshot()
    expected_frames = [r.model_dump() for r in records]
    assert _tag_json_types(parsed["frames"]) == _tag_json_types(expected_frames)

    # Empty batch
    empty_raw = coord.build_ws_packet_json("frame_batch", [], server_time=server_time)
    empty_parsed = json.loads(empty_raw)
    assert empty_parsed == {
        "type": "frame_batch",
        "server_time": server_time,
        "stats": coord.get_status_snapshot(),
        "frames": [],
    }

    # Initial snapshot
    for r in records:
        coord._recent_frames.append(r)
    snap_parsed = json.loads(coord.build_ws_snapshot_json(limit=150))
    assert snap_parsed["type"] == "snapshot"
    assert _tag_json_types(snap_parsed["frames"]) == _tag_json_types(expected_frames)

    # Non-finite floats in frame fields, signal raw/value, and server_time -> sanitized to null
    bad_nan = records[0].model_copy(
        update={
            "timestamp": math.nan,
            "rel_time": math.inf,
            "dt": -math.inf,
            "signals": {
                "NaNVal": DecodedSignalValue(raw=math.nan, value=math.nan, unit="x", label=None, spn=None),
                "PosInf": DecodedSignalValue(raw=math.inf, value=math.inf, unit="y", label=None, spn=None),
                "NegInf": DecodedSignalValue(raw=-math.inf, value=-math.inf, unit="z", label=None, spn=None),
            },
        }
    )
    sanitized_json = coord.build_ws_packet_json("frame_batch", [bad_nan], server_time=math.nan)
    sanitized = json.loads(sanitized_json)
    assert sanitized["server_time"] is None
    f0 = sanitized["frames"][0]
    assert f0["timestamp"] is None
    assert f0["rel_time"] is None
    assert f0["dt"] is None
    for sig_name in ("NaNVal", "PosInf", "NegInf"):
        assert f0["signals"][sig_name]["raw"] is None
        assert f0["signals"][sig_name]["value"] is None

    # Direct serialize_ws_frame_record parity when Rust is active
    if _is_phase3_rust_active():
        for rec in records:
            via_record = json.loads(j1939._rust_core.serialize_ws_frame_record(rec))
            assert _tag_json_types(via_record) == _tag_json_types(rec.model_dump())


def test_ws_live_j1939_bam_and_rts_cts_tp_reassembly_wire_schema(tmp_path: Path) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord._measurement_t0 = 1700000000.0
    ws_q = coord.subscribe_ws()
    try:
        # Feed Std, FD Std, FD Ext, RTR, ERR, J1939 BAM (>8B), and J1939 RTS/CTS (>8B)
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=1700000001.0,
                arbitration_id=0x100,
                payload=struct.pack("<BBBhBBH", 0x13, 100, 0, 2500, 0x21, 0, 0)[:8],
            )
        )
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=1700000001.1,
                arbitration_id=0x222,
                payload=bytes(range(12)),
                is_fd=True,
            )
        )
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=1700000001.2,
                arbitration_id=0x12345678,
                payload=bytes(range(16)),
                is_extended=True,
                is_fd=True,
            )
        )
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=1700000001.3,
                arbitration_id=0x305,
                payload=b"",
                is_remote=True,
            )
        )
        coord._handle_raw_event(
            _make_raw_event(
                channel="CAN1",
                timestamp=1700000001.4,
                arbitration_id=0x004,
                payload=bytes(8),
                is_error=True,
            )
        )
        _feed_j1939_tp_bam(coord, pgn=65260, payload=b"1MVECTORTRUCK001*", t0=1700000002.0)
        _feed_j1939_tp_rts_cts(coord, pgn=65251, payload=bytes(range(1, 25)), t0=1700000003.0)

        queued: list[str | CanFrameRecord] = []
        while not ws_q.empty():
            queued.append(ws_q.get_nowait())

        if _is_phase3_rust_active():
            assert all(isinstance(item, str) for item in queued)
        else:
            assert all(isinstance(item, CanFrameRecord) for item in queued)

        packet = json.loads(coord.build_ws_packet_json("frame_batch", queued, server_time=1700000005.0))
        expected = [r.model_dump() for r in coord.get_recent_frames(limit=100)]
        assert _tag_json_types(packet["frames"]) == _tag_json_types(expected)

        frame_types = {f["frame_type"] for f in packet["frames"]}
        assert {"Std", "Ext", "FD Std", "FD Ext", "RTR", "ERR"}.issubset(frame_types)

        reassembled = [f for f in packet["frames"] if f["j1939"] and f["j1939"]["is_tp_reassembled"]]
        protocols = {f["j1939"]["tp_protocol"]: f for f in reassembled}
        assert "BAM" in protocols
        assert protocols["BAM"]["dlc"] == 17
        assert protocols["BAM"]["j1939"]["tp_total_bytes"] == 17
        assert protocols["BAM"]["j1939"]["tp_packets"] == 3
        assert "RTS/CTS" in protocols
        assert protocols["RTS/CTS"]["dlc"] == 24
        assert protocols["RTS/CTS"]["j1939"]["tp_total_bytes"] == 24
        assert protocols["RTS/CTS"]["j1939"]["tp_packets"] == 4
    finally:
        coord.unsubscribe_ws(ws_q)


def test_cross_mode_differential_ws_parity_rust_vs_python(tmp_path: Path) -> None:
    """Run identical live ingestion (all frame types + BAM + RTS/CTS + Unicode + non-finite)
    in isolated MACVECTOR_USE_RUST=0 and MACVECTOR_USE_RUST=1 subprocesses and assert
    exact JSON structure and Python int/float/bool/str type parity."""
    _require_phase3_native_or_skip()

    script = f"""
import json, math, os, struct
from pathlib import Path
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.j1939 import decoder as j1939
from macvector.j1939.decoder import (
    PGN_TP_CM, PGN_TP_DT, TP_CTRL_BAM, TP_CTRL_CTS, TP_CTRL_RTS, build_j1939_id
)
from macvector.models import CanFrameRecord, DecodedSignalValue, J1939FrameInfo
from macvector.protocol_base import BusProtocolFamily, RawBusEvent

coord = WorkspaceSessionCoordinator(sample_dbc_dir=Path({str(SAMPLE_DIR)!r}), recordings_dir=Path({str(tmp_path)!r}))
coord._measurement_t0 = 1700000000.0
q = coord.subscribe_ws()

def emit(ch, ts, aid, payload, ext=False, fd=False, rtr=False, err=False):
    proto = BusProtocolFamily.J1939 if ext and ch == "CAN2" else (
        BusProtocolFamily.CAN_FD if fd else BusProtocolFamily.CAN
    )
    coord._handle_raw_event(RawBusEvent(
        protocol=proto, channel=ch, timestamp=ts, direction="Rx",
        identifier=aid, payload=payload, is_extended=ext, is_fd=fd, is_remote=rtr, is_error=err,
    ))

# Std EV (enum + scaled float)
emit("CAN1", 1700000001.0, 0x100, struct.pack("<BBBhBBH", 0x14, 125, 0, 3100, 0x22, 0, 0)[:8])
# FD Std & FD Ext
emit("CAN1", 1700000001.1, 0x222, bytes(range(12)), fd=True)
emit("CAN1", 1700000001.2, 0x12345678, bytes(range(16)), ext=True, fd=True)
# RTR & ERR
emit("CAN1", 1700000001.3, 0x305, b"", rtr=True)
emit("CAN1", 1700000001.4, 0x004, bytes(8), err=True)

# J1939 BAM (17 bytes)
bam_payload = b"1MVECTORTRUCK001*"
pgn_bam = 65260
cm_bam = bytes([TP_CTRL_BAM, 17, 0, 3, 0xFF, pgn_bam & 0xFF, (pgn_bam >> 8) & 0xFF, (pgn_bam >> 16) & 0xFF])
emit("CAN2", 1700000002.0, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0, da=0xFF), cm_bam, ext=True)
for seq in range(1, 4):
    chunk = bam_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\\xFF")
    emit("CAN2", 1700000002.0 + seq * 0.002, build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=0, da=0xFF), bytes([seq]) + chunk, ext=True)

# J1939 RTS/CTS (24 bytes)
rts_payload = bytes(range(1, 25))
pgn_rts = 65251
rts_cm = bytes([TP_CTRL_RTS, 24, 0, 4, 4, pgn_rts & 0xFF, (pgn_rts >> 8) & 0xFF, (pgn_rts >> 16) & 0xFF])
cts_cm = bytes([TP_CTRL_CTS, 4, 1, 0xFF, 0xFF, pgn_rts & 0xFF, (pgn_rts >> 8) & 0xFF, (pgn_rts >> 16) & 0xFF])
emit("CAN2", 1700000003.0, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0, da=0xF9), rts_cm, ext=True)
emit("CAN2", 1700000003.001, build_j1939_id(priority=7, pgn=PGN_TP_CM, sa=0xF9, da=0), cts_cm, ext=True)
for seq in range(1, 5):
    chunk = rts_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\\xFF")
    emit("CAN2", 1700000003.0 + (seq + 1) * 0.002, build_j1939_id(priority=7, pgn=PGN_TP_DT, sa=0, da=0xF9), bytes([seq]) + chunk, ext=True)

items = []
while not q.empty():
    items.append(q.get_nowait())

# Also test Unicode + non-finite record via build_ws_packet_json
special_rec = CanFrameRecord(
    seq=999, timestamp=math.nan, rel_time=math.inf, dt=-math.inf,
    channel='CAN "U" \\\\ Türkçe 🚗', direction="Rx", arbitration_id=0x444, id_hex="0x444",
    frame_type="Std", is_extended=False, is_fd=False, is_remote=False, is_error=False,
    dlc=2, data_hex="AA BB", data_ascii="..",
    message_name='Msg "Q" \\\\ \\n 日本語', sender='ECU_"Ü"',
    signals={{
        'Sig "1"': DecodedSignalValue(raw=10, value=math.nan, unit="°C", label='L "1"\\t✓', spn=190),
        'Sig_Int': DecodedSignalValue(raw=7, value=7, unit="", label="OK", spn=None),
    }},
    j1939=None,
)

batch_json = coord.build_ws_packet_json("frame_batch", items, server_time=1700000010.25)
snap_json = coord.build_ws_packet_json("snapshot", coord.get_recent_frames(limit=150), server_time=1700000010.5)
special_json = coord.build_ws_packet_json("frame_batch", [special_rec], server_time=math.inf)
empty_json = coord.build_ws_packet_json("frame_batch", [], server_time=1700000011.0)

def tag(o):
    if o is None: return ["null", None]
    if isinstance(o, bool): return ["bool", o]
    if isinstance(o, int): return ["int", o]
    if isinstance(o, float): return ["float", o]
    if isinstance(o, str): return ["str", o]
    if isinstance(o, list): return ["list", [tag(x) for x in o]]
    if isinstance(o, dict): return ["dict", list(o.keys()), {{k: tag(v) for k, v in o.items()}}]
    raise TypeError(type(o))

print(json.dumps({{
    "rust_active": getattr(j1939._rust_core, "pack_ws_batch", None) is not None,
    "queued_all_str": all(isinstance(x, str) for x in items),
    "batch": tag(json.loads(batch_json)),
    "snapshot": tag(json.loads(snap_json)),
    "special": tag(json.loads(special_json)),
    "empty": tag(json.loads(empty_json)),
}}))
"""
    py_out = _run_fresh_python(script, use_rust="0")
    rs_out = _run_fresh_python(script, use_rust="1")

    assert py_out["rust_active"] is False
    assert py_out["queued_all_str"] is False
    assert rs_out["rust_active"] is True
    assert rs_out["queued_all_str"] is True

    assert rs_out["batch"] == py_out["batch"]
    assert rs_out["snapshot"] == py_out["snapshot"]
    assert rs_out["special"] == py_out["special"]
    assert rs_out["empty"] == py_out["empty"]

    # Confirm both BAM (17B) and RTS/CTS (24B) reassembled frames were actually included in parity check
    rs_frames = rs_out["batch"][2]["frames"][1]
    tp_protos = {
        f[2]["j1939"][2]["tp_protocol"][1]
        for f in rs_frames
        if f[2]["j1939"][0] == "dict" and f[2]["j1939"][2]["is_tp_reassembled"][1]
    }
    assert tp_protos == {"BAM", "RTS/CTS"}


# ---------------------------------------------------------------------------
# 4. Multi-client /ws/stream fan-out, queue overflow/eviction (4096), load_project()
# ---------------------------------------------------------------------------


def test_ws_stream_multi_client_fanout_and_snapshot_schema(tmp_path: Path) -> None:
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    with TestClient(app) as client:
        client.post("/api/measurement/start").raise_for_status()
        with client.websocket_connect("/ws/stream") as ws1, client.websocket_connect("/ws/stream") as ws2:
            snap1 = ws1.receive_json()
            snap2 = ws2.receive_json()
            for snap in (snap1, snap2):
                assert snap["type"] == "snapshot"
                assert isinstance(snap["server_time"], float)
                for key in (
                    "running",
                    "recording_written",
                    "recording_dropped",
                    "recording_error",
                    "replay_error",
                    "channels",
                ):
                    assert key in snap["stats"]

            # Each client batches on its own clock, and ws1 may have batches waiting that are older
            # than ws2's subscription. Read until both streams cover the same run of frames.
            streams: list[dict[int, dict[str, Any]]] = [{}, {}]
            deadline = time.monotonic() + 30.0
            shared = 0
            while shared < 20:
                assert time.monotonic() < deadline, f"Clients shared only {shared} frames in 30 s"
                # Read the client that is behind, so neither backlog grows without being read.
                behind = min((0, 1), key=lambda i: max(streams[i], default=-1))
                batch = (ws1, ws2)[behind].receive_json()
                assert batch["type"] == "frame_batch"
                for frame in batch["frames"]:
                    assert frame["seq"] not in streams[behind], "A client received a frame twice"
                    streams[behind][frame["seq"]] = frame
                if all(streams):
                    first = max(min(stream) for stream in streams)
                    last = min(max(stream) for stream in streams)
                    shared = max(0, last - first + 1)

            # From the later subscription on, both clients get every frame, with identical payloads.
            for seq in range(first, last + 1):
                assert seq in streams[0], f"Client 1 missed frame {seq}"
                assert seq in streams[1], f"Client 2 missed frame {seq}"
                assert streams[0][seq] == streams[1][seq]
        client.post("/api/measurement/stop").raise_for_status()


def test_ws_raw_queue_overflow_eviction_and_load_project_clears_queues(tmp_path: Path) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord._measurement_t0 = 1700000000.0
    q = coord.subscribe_ws()
    try:
        assert q.maxsize == 4096
        total_pushed = 4150
        for i in range(total_pushed):
            coord._handle_raw_event(
                _make_raw_event(
                    channel="CAN1",
                    timestamp=1700000000.0 + i * 0.0001,
                    arbitration_id=0x100,
                    payload=bytes([i & 0xFF, 0, 0, 0, 0, 0, 0, 0]),
                )
            )
        assert q.qsize() == 4096
        drained: list[dict[str, Any]] = []
        while not q.empty():
            item = q.get_nowait()
            drained.append(json.loads(item) if isinstance(item, str) else item.model_dump())

        # Oldest 54 frames (seq 1..54) evicted, newest 4096 frames (seq 55..4150) retained in FIFO order
        assert len(drained) == 4096
        assert drained[0]["seq"] == total_pushed - 4096 + 1
        assert drained[-1]["seq"] == total_pushed
        assert [f["seq"] for f in drained] == list(range(55, total_pushed + 1))

        # Push a few more frames, then load_project() must drain _ws_raw_queues completely
        for i in range(5):
            coord._handle_raw_event(
                _make_raw_event(
                    channel="CAN1",
                    timestamp=1700000010.0 + i * 0.001,
                    arbitration_id=0x100,
                    payload=bytes(8),
                )
            )
        assert q.qsize() == 5
        project = coord.export_project()
        coord.load_project(project)
        assert q.empty(), "load_project() must clear _ws_raw_queues"
        assert len(coord.get_recent_frames()) == 0
    finally:
        coord.unsubscribe_ws(q)


# ---------------------------------------------------------------------------
# 5. Periodic TX edge cases (both MACVECTOR_USE_RUST=0 and MACVECTOR_USE_RUST=1)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("delay", [1e-15, 1e100, math.inf, math.nan, -1, 0])
def test_native_invalid_backoff_finishes_without_retry(delay: float) -> None:
    if not _is_phase3_rust_active():
        pytest.skip("PeriodicTxJob inactive under current MACVECTOR_USE_RUST setting")
    # A second call stops even a broken scheduler, avoiding an unbounded retry loop.
    tick = Mock(side_effect=[delay, False])
    job = j1939._rust_core.PeriodicTxJob(10, tick)
    try:
        _wait_until(lambda: not job.is_running(), timeout=2.0)
        tick.assert_called_once_with()
    finally:
        job.stop()


def test_native_periodic_tx_job_direct_validation() -> None:
    if not _is_phase3_rust_active():
        pytest.skip("PeriodicTxJob inactive under current MACVECTOR_USE_RUST setting")
    cls = j1939._rust_core.PeriodicTxJob
    with pytest.raises(ValueError, match="period_ms"):
        cls(0, lambda: False)

    ticks: list[float] = []
    job = cls(10000, lambda: (ticks.append(time.monotonic()), None)[1])
    try:
        _wait_until(lambda: len(ticks) >= 1, timeout=1.0)
        assert job.is_running() is True
        t0 = time.monotonic()
        job.stop()
        elapsed = time.monotonic() - t0
        assert elapsed < 0.5, f"stop() took too long on 10000ms job: {elapsed:.3f}s"
        assert job.is_running() is False
        count_after = len(ticks)
        time.sleep(0.05)
        assert len(ticks) == count_after
    finally:
        job.stop()


async def test_periodic_tx_concurrent_multiple_jobs_and_long_period_immediate_stop(
    tmp_path: Path,
) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="virtual",
            hardware_channel=f"vcan_p3_multi_1_{tmp_path.name}",
            bitrate=500000,
            simulator_profile="none",
        )
    )
    coord.upsert_channel(
        ChannelConfig(
            id="CAN2",
            enabled=True,
            interface="virtual",
            hardware_channel=f"vcan_p3_multi_2_{tmp_path.name}",
            bitrate=500000,
            simulator_profile="none",
        )
    )

    await coord.start_measurement()
    try:
        j1 = await coord.transmit(
            TransmitRequest(
                channel="CAN1", arbitration_id=0x111, periodic=True, period_ms=10, data_hex="11 22"
            )
        )
        j2 = await coord.transmit(
            TransmitRequest(
                channel="CAN2", arbitration_id=0x222, periodic=True, period_ms=15, data_hex="33 44"
            )
        )
        j_long = await coord.transmit(
            TransmitRequest(
                channel="CAN1", arbitration_id=0x333, periodic=True, period_ms=10000, data_hex="55 66"
            )
        )

        # Verify expected scheduler mode
        for jid in (j1.job_id, j2.job_id, j_long.job_id):
            job = coord._tx_jobs[jid]
            if _is_phase3_rust_active():
                assert job.rust_job is not None
                assert job.task is None
            else:
                assert job.rust_job is None
                assert job.task is not None

        # Wait for fast jobs to tick multiple times and long job to send its initial frame
        deadline = time.monotonic() + 1.5
        while (
            coord._tx_jobs[j1.job_id].info.sent_count < 3
            or coord._tx_jobs[j2.job_id].info.sent_count < 3
            or coord._tx_jobs[j_long.job_id].info.sent_count < 1
        ) and time.monotonic() < deadline:
            await asyncio.sleep(0.01)

        assert coord._tx_jobs[j1.job_id].info.sent_count >= 3
        assert coord._tx_jobs[j2.job_id].info.sent_count >= 3
        assert coord._tx_jobs[j_long.job_id].info.sent_count == 1

        # Immediate stop on 10000 ms sleeping job must return quickly with zero post-stop sends
        bus_can1 = coord._transports["CAN1"]._bus
        assert bus_can1 is not None
        send_spy = Mock(wraps=bus_can1.send)
        bus_can1.send = send_spy

        t_stop = time.monotonic()
        stopped = await coord.stop_transmit_job(j_long.job_id)
        stop_elapsed = time.monotonic() - t_stop
        assert stopped is True
        assert stop_elapsed < 0.5, f"Stopping 10000ms job took {stop_elapsed:.3f}s"

        # Stop j1 too, then verify zero bus.send calls on CAN1 after both CAN1 jobs stop
        assert await coord.stop_transmit_job(j1.job_id) is True
        calls_after_can1_stopped = send_spy.call_count
        j2_info = coord._tx_jobs[j2.job_id].info
        j2_before = j2_info.sent_count
        await asyncio.sleep(0.08)
        assert send_spy.call_count == calls_after_can1_stopped, "Post-stop bus.send detected on CAN1"
        # Meanwhile j2 on CAN2 kept running. A slow runner can delay its next tick
        # past the window above, so wait for it up to a bounded deadline.
        deadline = time.monotonic() + 1.5
        while j2_info.sent_count <= j2_before and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert j2_info.sent_count > j2_before, f"CAN2 job stalled: {j2_info.last_error}"
        assert j2_info.active, f"CAN2 job stopped: {j2_info.last_error}"
        assert await coord.stop_transmit_job(j2.job_id) is True
    finally:
        await coord.stop_measurement()


@pytest.fixture
def pcan_tx_bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Isolated virtual-backed PCAN bench exercising real coordinator + scheduler."""
    monkeypatch.delenv("MACVECTOR_AUTOSTART", raising=False)
    with VirtualBus(channel=f"p3_pcan_{tmp_path.name}") as bus:
        bus.status = Mock(return_value=PCAN_ERROR_OK)
        bus.send = Mock(wraps=bus.send)
        monkeypatch.setattr(can, "Bus", Mock(return_value=bus))
        app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
        with TestClient(app, raise_server_exceptions=False) as client:
            client.post("/api/channels", json={"id": "CAN2", "enabled": False}).raise_for_status()
            client.post(
                "/api/channels",
                json={
                    "id": "CAN1",
                    "interface": "pcan",
                    "hardware_channel": "PCAN_USBBUS1",
                    "bitrate": 500000,
                    "simulator_profile": "none",
                },
            ).raise_for_status()
            res = client.post("/api/measurement/start").json()
            assert res["channels"]["CAN1"]["status"] == "connected"
            yield client, bus, app.state.coordinator


def test_periodic_tx_long_period_cancel_zero_post_stop_bus_send(pcan_tx_bench) -> None:
    client, bus, _coord = pcan_tx_bench
    resp = send_confirmed(
        client,
        {"channel": "CAN1", "arbitration_id": 0x123, "data_hex": "AA BB", "periodic": True, "period_ms": 10000},
    )
    resp.raise_for_status()
    job_id = resp.json()["job_id"]
    _wait_until(lambda: bus.send.call_count >= 1)
    assert bus.send.call_count == 1

    t0 = time.monotonic()
    del_resp = client.delete(f"/api/transmit/jobs/{job_id}")
    del_resp.raise_for_status()
    assert del_resp.json()["stopped"] is True
    assert time.monotonic() - t0 < 0.5
    time.sleep(0.1)
    assert bus.send.call_count == 1


def test_periodic_tx_bus_off_stops_job_immediately(pcan_tx_bench) -> None:
    client, bus, _coord = pcan_tx_bench
    resp = send_confirmed(
        client,
        {"channel": "CAN1", "arbitration_id": 0x124, "data_hex": "01 02", "periodic": True, "period_ms": 10000},
    )
    resp.raise_for_status()
    _wait_until(lambda: bus.send.call_count == 1)

    bus.status.return_value = PCAN_ERROR_BUSOFF
    _wait_until(lambda: not client.get("/api/transmit/jobs").json()[0]["active"])
    job = client.get("/api/transmit/jobs").json()[0]
    assert job["active"] is False
    assert "BUSOFF" in (job["last_error"] or "").upper()
    time.sleep(0.08)
    assert bus.send.call_count == 1


def test_periodic_tx_listen_only_stops_running_job(pcan_tx_bench) -> None:
    client, bus, coord = pcan_tx_bench
    resp = send_confirmed(
        client,
        {"channel": "CAN1", "arbitration_id": 0x125, "data_hex": "01 02", "periodic": True, "period_ms": 15},
    )
    resp.raise_for_status()
    _wait_until(lambda: bus.send.call_count >= 2)

    coord.channels["CAN1"].listen_only = True
    _wait_until(lambda: not client.get("/api/transmit/jobs").json()[0]["active"])
    job = client.get("/api/transmit/jobs").json()[0]
    assert job["active"] is False
    assert "listen-only" in (job["last_error"] or "").lower()
    calls_after = bus.send.call_count
    time.sleep(0.08)
    assert bus.send.call_count == calls_after


@pytest.mark.parametrize(("period_ms", "min_gap_s"), [(20, 0.085), (400, 0.38)])
def test_periodic_tx_transient_backoff_respects_max_interval_and_schedule(
    pcan_tx_bench, period_ms: int, min_gap_s: float
) -> None:
    """Verify retry delay is max(interval_s, backoff_s) for both short and long periods."""
    client, bus, _coord = pcan_tx_bench
    attempts: list[float] = []

    def send_once_fail(msg):
        attempts.append(time.monotonic())
        if len(attempts) == 1:
            raise can.CanOperationError(_QUEUE_FULL_MSG)

    bus.send.side_effect = send_once_fail
    resp = send_confirmed(
        client,
        {
            "channel": "CAN1",
            "arbitration_id": 0x126,
            "data_hex": "DE AD",
            "periodic": True,
            "period_ms": period_ms,
        },
    )
    resp.raise_for_status()
    job_id = resp.json()["job_id"]
    _wait_until(lambda: len(attempts) >= 2, timeout=2.5)
    client.delete(f"/api/transmit/jobs/{job_id}").raise_for_status()

    gap = attempts[1] - attempts[0]
    assert gap >= min_gap_s, f"period_ms={period_ms}: expected gap >= {min_gap_s}s, got {gap:.4f}s"


def test_periodic_tx_stops_after_3_transient_failures(pcan_tx_bench) -> None:
    client, bus, _coord = pcan_tx_bench
    bus.send.side_effect = can.CanOperationError(_QUEUE_FULL_MSG)
    resp = send_confirmed(
        client,
        {"channel": "CAN1", "arbitration_id": 0x127, "data_hex": "AA", "periodic": True, "period_ms": 10},
    )
    resp.raise_for_status()
    _wait_until(lambda: not client.get("/api/transmit/jobs").json()[0]["active"], timeout=3.0)
    job = client.get("/api/transmit/jobs").json()[0]
    assert bus.send.call_count == 3
    assert job["attempt_count"] == 3
    assert job["failed_count"] == 3
    assert job["sent_count"] == 0
    assert "3 consecutive" in (job["last_error"] or "")


def test_periodic_tx_stops_immediately_on_hard_failure(pcan_tx_bench) -> None:
    client, bus, _coord = pcan_tx_bench
    bus.send.side_effect = can.CanOperationError("Device unplugged")
    resp = send_confirmed(
        client,
        {"channel": "CAN1", "arbitration_id": 0x128, "data_hex": "BB", "periodic": True, "period_ms": 10},
    )
    resp.raise_for_status()
    _wait_until(lambda: not client.get("/api/transmit/jobs").json()[0]["active"], timeout=2.0)
    job = client.get("/api/transmit/jobs").json()[0]
    assert bus.send.call_count == 1
    assert job["attempt_count"] == 1
    assert job["failed_count"] == 1
    assert job["sent_count"] == 0
    assert "unplugged" in (job["last_error"] or "").lower()
