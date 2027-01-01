"""Phase 1 Rust vs pure-Python differential parity tests for DBC decode and J1939 TP.

Verifies:
- Pure-Python oracle correctness across mixed Intel/Motorola, unaligned, signed/unsigned,
  scale/offset, enums, edge widths (1..64 bits), edits (upsert_signal), padding/FD/PGN,
  multiplexed/float messages, and J1939 BAM & RTS/CTS TP state machine scenarios.
- Optional native extension usability without Rust installed (MACVECTOR_USE_RUST unset, 0,
  or blocked native import).
- Deterministic differential parity between isolated MACVECTOR_USE_RUST=0 and
  MACVECTOR_USE_RUST=1 processes, comparing exact Python types, IEEE-754 float bits,
  labels, metadata, bytes, IDs, and timestamps, while proving real native execution
  (no silent fallback to Python).
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from _rust_phase1_harness import (  # noqa: E402
    run_dbc_special_workload,
    run_dbc_supported_workload,
    run_j1939_tp_workload,
)

BACKEND_DIR = Path(__file__).resolve().parents[1]
HARNESS_PATH = Path(__file__).resolve().with_name("_rust_phase1_harness.py")


def _has_native_extension() -> bool:
    return importlib.util.find_spec("macvector_rust_core") is not None


def _require_native_extension_or_skip() -> None:
    if _has_native_extension():
        return
    if os.environ.get("MACVECTOR_USE_RUST") == "1":
        pytest.fail(
            "MACVECTOR_USE_RUST=1 is set, but 'macvector_rust_core' is not installed in this environment"
        )
    pytest.skip("macvector_rust_core native extension is not installed; skipping Rust parity test")


def _run_harness_subprocess(workload: str, use_rust: str | None) -> dict[str, Any]:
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
        [sys.executable, str(HARNESS_PATH), workload],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"Harness {workload!r} failed (MACVECTOR_USE_RUST={use_rust!r}, rc={proc.returncode}):\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def _assert_equal_case_by_case(
    py_items: list[dict[str, Any]],
    rust_items: list[dict[str, Any]],
    key_field: str,
) -> None:
    assert len(rust_items) == len(py_items), (
        f"Result count mismatch: rust={len(rust_items)} vs python={len(py_items)}"
    )
    for py_item, rust_item in zip(py_items, rust_items, strict=True):
        assert rust_item[key_field] == py_item[key_field]
        assert rust_item == py_item, (
            f"Parity mismatch at {key_field}={py_item[key_field]!r}:\n"
            f"PYTHON: {json.dumps(py_item, sort_keys=True)}\n"
            f"RUST:   {json.dumps(rust_item, sort_keys=True)}"
        )


# ---------------------------------------------------------------------------
# 1. Pure-Python oracle sanity tests (always run, even without Rust)
# ---------------------------------------------------------------------------


def test_python_oracle_dbc_supported_workload() -> None:
    out = run_dbc_supported_workload(spy_decode=True)
    cases = {item["case"]: item["decoded"] for item in out["results"]}
    assert out["removed_mixed"] is True
    # Mixed unaligned enums & SPNs
    assert cases["mixed_3"]["signals"]["IntelU3"]["label"]["value"] == "Run"
    assert cases["mixed_3"]["signals"]["IntelS13Scaled"]["spn"]["value"] == 520101
    # 64-bit unsigned max & 64-bit signed min
    assert cases["edge_303_1"]["signals"]["U64_I"]["value"]["value"] == (1 << 64) - 1
    assert cases["edge_304_3"]["signals"]["S64_I"]["value"]["value"] == -(1 << 63)
    assert cases["edge_307_1"]["signals"]["U64_M"]["value"]["value"] == (1 << 64) - 1
    assert cases["edge_308_2"]["signals"]["S64_M"]["value"]["value"] == -(1 << 63)
    # Unbound channel [] and unknown ID
    assert cases["unbound_empty_list"]["msg_name"]["value"] is None
    assert cases["unknown_frame_id"]["msg_name"]["value"] is None
    # Edits (insert -> update/rename -> remove -> reload)
    assert "AddedSteeringAngle" not in cases["edit_before"]["signals"]
    assert "AddedSteeringAngle" in cases["edit_after_insert"]["signals"]
    assert "AddedSteeringAngle" in cases["snapshot_after_insert"]["signals"]
    assert "EditedSteeringRaw" in cases["edit_after_update"]["signals"]
    assert "AddedSteeringAngle" not in cases["edit_after_update"]["signals"]
    assert cases["after_remove_mixed"]["msg_name"]["value"] is None
    assert cases["after_reload_mixed"]["msg_name"]["value"] == "ReloadedMsg"


def test_python_oracle_dbc_special_workload() -> None:
    out = run_dbc_special_workload()
    cases = {item["case"]: item["decoded"] for item in out["results"]}
    assert cases["float_4"]["signals"]["Float32_I"]["value"]["type"] == "float"
    assert "Branch0_A" in cases["mux_bank0"]["signals"]
    assert "Branch1_B" not in cases["mux_bank0"]["signals"]
    assert "Branch1_B" in cases["mux_bank1"]["signals"]
    assert "Branch0_A" not in cases["mux_bank1"]["signals"]


def test_python_oracle_j1939_tp_workload() -> None:
    out = run_j1939_tp_workload()
    steps = {item["step"]: item for item in out["results"]}
    # BAM VIN reassembled & decoded
    vin_res = steps["bam_vin_dt2_complete"]["result"]["reassembled"]
    assert vin_res is not None
    assert bytes.fromhex(vin_res["payload"]["hex"]) == b"1M8GDM9AXKP042788"
    assert steps["bam_vin_dt2_complete"]["decoded_dbc"]["msg_name"]["value"] == "VI_FleetIdent"
    assert steps["bam_vin_dt2_late_dup"]["result"]["reassembled"] is None
    # RTS/CTS EC1 reassembled & decoded
    ec1_res = steps["rts_ec1_dt3_complete"]["result"]["reassembled"]
    assert ec1_res is not None
    assert bytes.fromhex(ec1_res["payload"]["hex"]) == bytes(range(24))
    assert steps["rts_ec1_dt3_complete"]["decoded_dbc"]["msg_name"]["value"] == "EC1_EngineConfig"
    # PDU1 preserves peer DA
    pdu1_res = steps["rts_pdu1_dt3"]["result"]["reassembled"]
    assert pdu1_res is not None
    assert pdu1_res["j1939_info"]["da"]["value"] == 0x22
    # Aborts prevent completion
    assert steps["abort_sender_dt2_ignored"]["result"]["reassembled"] is None
    assert steps["abort_recv_dt2_ignored"]["result"]["reassembled"] is None
    # Timeout exact boundary succeeds; expired does not
    assert steps["timeout_exact_dt2_at_boundary"]["result"]["reassembled"] is not None
    assert steps["timeout_exp_dt2_after_timeout"]["result"]["reassembled"] is None
    # Interleaved sessions complete independently
    assert bytes.fromhex(steps["interleave_c2_bam_dt2"]["result"]["reassembled"]["payload"]["hex"]) == b"C2_BAM1C2_B2"
    assert bytes.fromhex(steps["interleave_c1_rts_dt2"]["result"]["reassembled"]["payload"]["hex"]) == b"C1_RTS1C1_R2"
    assert bytes.fromhex(steps["interleave_c1_bam_dt2"]["result"]["reassembled"]["payload"]["hex"]) == b"C1_BAM1C1_B2"
    # Overwrite uses new session
    assert bytes.fromhex(steps["overwrite_new_dt2"]["result"]["reassembled"]["payload"]["hex"]) == b"NEW_PK1NEW_PK2"
    # Reset clears previous session
    assert steps["reset_after_dt2_ignored"]["result"]["reassembled"] is None
    assert bytes.fromhex(steps["reset_fresh_dt2"]["result"]["reassembled"]["payload"]["hex"]) == b"FRESH_1FRESH_2"
    # Max 255-packet message
    assert steps["bad_count_dt2"]["result"]["reassembled"] is None
    assert steps["short_dt2_last"]["result"]["reassembled"] is None
    assert bytes.fromhex(steps["short_dt1_full"]["result"]["reassembled"]["payload"]["hex"]) == b"1234567890"

    max_res = steps["max_255_complete"]["result"]["reassembled"]
    assert max_res is not None
    assert max_res["payload"]["len"] == 1785


# ---------------------------------------------------------------------------
# 2. Optional extension usability without Rust (always runs)
# ---------------------------------------------------------------------------


def test_optional_extension_usable_without_rust() -> None:
    """Backend must work identically when MACVECTOR_USE_RUST is unset, 0, or extension is missing."""
    py_zero = _run_harness_subprocess("dbc_supported", use_rust="0")
    py_unset = _run_harness_subprocess("dbc_supported", use_rust=None)
    _assert_equal_case_by_case(py_zero["results"], py_unset["results"], "case")

    # Block macvector_rust_core import even when MACVECTOR_USE_RUST=1
    blocker_script = (
        "import json, sys\n"
        "class _BlockRust:\n"
        "    def find_spec(self, fullname, path, target=None):\n"
        "        if fullname == 'macvector_rust_core':\n"
        "            raise ModuleNotFoundError('blocked for test')\n"
        "        return None\n"
        "sys.meta_path.insert(0, _BlockRust())\n"
        f"sys.path.insert(0, {str(TESTS_DIR)!r})\n"
        "from _rust_phase1_harness import run_dbc_supported_workload, run_j1939_tp_workload\n"
        "out = {'dbc': run_dbc_supported_workload(spy_decode=False)['results'], "
        "'tp': run_j1939_tp_workload()['results']}\n"
        "sys.stdout.write(json.dumps(out, sort_keys=True))\n"
    )
    env = os.environ.copy()
    env["MACVECTOR_USE_RUST"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(BACKEND_DIR), env.get("PYTHONPATH"))))
    proc = subprocess.run(
        [sys.executable, "-c", blocker_script],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    blocked = json.loads(proc.stdout)
    tp_zero = _run_harness_subprocess("j1939_tp", use_rust="0")
    _assert_equal_case_by_case(py_zero["results"], blocked["dbc"], "case")
    _assert_equal_case_by_case(tp_zero["results"], blocked["tp"], "step")


# ---------------------------------------------------------------------------
# 3. Real MACVECTOR_USE_RUST=1 vs MACVECTOR_USE_RUST=0 differential parity
# ---------------------------------------------------------------------------


def test_differential_dbc_supported_parity_and_native_execution() -> None:
    _require_native_extension_or_skip()
    py_out = _run_harness_subprocess("dbc_supported", use_rust="0")
    rust_out = _run_harness_subprocess("dbc_supported", use_rust="1")

    # Prove spy actually fires in pure Python mode and NEVER fires in Rust mode (no silent fallback)
    assert py_out["message_decode_calls"] > 0, "Expected Message.decode calls in pure Python mode"
    assert rust_out["message_decode_calls"] == 0, (
        f"Silent fallback detected: Message.decode was called {rust_out['message_decode_calls']} "
        f"time(s) under MACVECTOR_USE_RUST=1 on supported messages"
    )
    _assert_equal_case_by_case(py_out["results"], rust_out["results"], "case")


def test_differential_dbc_special_messages_parity() -> None:
    _require_native_extension_or_skip()
    py_out = _run_harness_subprocess("dbc_special", use_rust="0")
    rust_out = _run_harness_subprocess("dbc_special", use_rust="1")
    _assert_equal_case_by_case(py_out["results"], rust_out["results"], "case")


def test_differential_j1939_tp_parity_and_native_execution() -> None:
    _require_native_extension_or_skip()
    py_out = _run_harness_subprocess("j1939_tp", use_rust="0")
    rust_out = _run_harness_subprocess("j1939_tp", use_rust="1")

    # Prove actual native execution (no silent fallback to Python PGN or Python TP _sessions)
    assert py_out["rust_tp_type"] is None, f"Unexpected Rust TP in Python mode: {py_out['rust_tp_type']}"
    assert rust_out["rust_pgn_active"] is True, "Expected native Rust PGN extractor under MACVECTOR_USE_RUST=1"
    assert rust_out["rust_tp_type"] == "macvector_rust_core.TransportReassembler", (
        f"Expected macvector_rust_core.TransportReassembler under MACVECTOR_USE_RUST=1, got {rust_out['rust_tp_type']!r}"
    )
    assert py_out["max_py_sessions_observed"] > 0, "Expected Python _sessions to be populated in Python mode"
    assert rust_out["max_py_sessions_observed"] == 0, (
        f"Silent fallback detected: Python J1939TransportReassembler._sessions held "
        f"{rust_out['max_py_sessions_observed']} session(s) under MACVECTOR_USE_RUST=1"
    )
    _assert_equal_case_by_case(py_out["results"], rust_out["results"], "step")


def test_native_physical_bits_before_display_rounding(monkeypatch: pytest.MonkeyPatch) -> None:
    """Exercise each width and both byte orders before the API rounds to four places."""
    _require_native_extension_or_skip()
    import random
    import struct

    import macvector_rust_core as core
    from cantools.database.can import Message, Signal
    from cantools.database.conversion import BaseConversion

    from macvector.dbc import engine

    monkeypatch.setattr(engine.j1939, "_rust_core", core)
    rng = random.Random(1939)
    factors = [(1, 0), (-3, 11), (0.000013, -0.17), (7, 0.125)]
    for width in range(1, 65):
        for order in ("little_endian", "big_endian"):
            for signed in (False, True):
                scale, offset = factors[width % len(factors)]
                sig = Signal(
                    "S", start=3, length=width, byte_order=order, is_signed=signed,
                    conversion=BaseConversion.factory(scale=scale, offset=offset, choices={0: "Zero"}),
                )
                msg = Message(1, "M", 12, [sig], is_fd=True)
                decoder = engine._compile_decoder(msg)
                assert isinstance(decoder, core.DbcDecoder)
                for payload in (bytes(12), b"\xff" * 12, rng.randbytes(12), rng.randbytes(12)):
                    [(actual, label)] = decoder.decode(payload)
                    expected = msg.decode(payload, decode_choices=False)["S"]
                    choice = msg.decode(payload, decode_choices=True)["S"]
                    assert label == (choice if isinstance(choice, str) else None)
                    assert type(actual) is type(expected)
                    if isinstance(expected, float):
                        assert struct.pack(">d", actual) == struct.pack(">d", expected)
                    else:
                        assert actual == expected
