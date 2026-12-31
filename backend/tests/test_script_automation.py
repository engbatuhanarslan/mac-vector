"""Deterministic unit & API tests for the read-only Python automation sandbox."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.automation.runner import (
    BUILTIN_TEMPLATES,
    MAX_STDOUT_BYTES,
    ScriptStore,
    validate_script,
)
from _platform import REQUIRES_MACOS_SCRIPT_SANDBOX


def _make_client(tmp_path: Path) -> TestClient:
    repo_root = Path(__file__).resolve().parents[2]
    app = create_app(
        sample_dbc_dir=repo_root / "sample_dbc",
        recordings_dir=tmp_path / "recordings",
        scripts_dir=tmp_path / "scripts",
        auto_start_measurement=False,
    )
    return TestClient(app)


def _write_synthetic_csv_log(recordings_dir: Path, filename: str = "sample_capture.csv") -> Path:
    recordings_dir.mkdir(parents=True, exist_ok=True)
    log_path = recordings_dir / filename
    log_path.write_text(
        "\n".join(
            [
                "timestamp,channel,direction,arbitration_id_hex,is_extended,is_fd,dlc,data_hex,is_remote,is_error,bitrate_switch,error_state_indicator",
                "1000.000000,CAN1,Rx,0x100,0,0,8,20 4E 96 00 3C 00 00 00,0,0,0,0",
                "1000.010000,CAN2,Rx,0x0CF00400,1,0,8,00 00 00 20 1F 00 00 00,0,0,0,0",
                "1000.020000,CAN1,Rx,0x100,0,0,8,00 00 00 00 00 00 00 00,0,1,0,0",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    return log_path


@pytest.mark.parametrize(
    "blocked_code",
    [
        "import os\nos.listdir('.')",
        "import subprocess\nsubprocess.run(['ls'])",
        "from pathlib import Path\nPath('.')",
        "open('/etc/passwd')",
        "eval('1+1')",
        "exec('x=1')",
        "getattr(mv, '__class__')",
        "x = ().__class__.__bases__[0].__subclasses__()",
        "f = __import__('os')",
        "globals()",
    ],
)
def test_ast_validator_blocks_unsafe_operations(blocked_code: str) -> None:
    res = validate_script(blocked_code)
    assert res["valid"] is False
    assert len(res["errors"]) >= 1
    assert all(err["kind"] == "policy" for err in res["errors"])


def test_ast_validator_reports_syntax_error_line() -> None:
    res = validate_script("x = 1\nif True\n    print(x)\n")
    assert res["valid"] is False
    assert res["errors"][0]["kind"] == "syntax"
    assert res["errors"][0]["line"] == 2


def test_ast_validator_allows_safe_stdlib_imports() -> None:
    code = """
import math
import statistics
import json
from collections import Counter

vals = [1, 2, 3, 4]
mv.log(json.dumps({"mean": statistics.mean(vals), "sqrt": math.sqrt(9)}))
mv.emit_metric("count", Counter(vals)[2], "n")
"""
    res = validate_script(code)
    assert res["valid"] is True
    assert res["errors"] == []


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_builtin_templates_validate_and_run_cleanly(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _write_synthetic_csv_log(tmp_path / "recordings", "sample_capture.csv")

    for tpl in BUILTIN_TEMPLATES:
        val_resp = client.post("/api/scripts/validate", json={"code": tpl["code"]})
        assert val_resp.status_code == 200
        assert val_resp.json()["valid"] is True

        run_resp = client.post(
            "/api/scripts/run",
            json={"code": tpl["code"], "timeout_s": 3.0, "log_filename": "sample_capture.csv"},
        )
        assert run_resp.status_code == 200
        body = run_resp.json()
        assert body["status"] == "ok", f"Template {tpl['name']} failed: {body}"
        assert body["duration_ms"] >= 0


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_infinite_loop_timeout_enforced(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    resp = client.post(
        "/api/scripts/run",
        json={"code": "while True:\n    pass\n", "timeout_s": 0.5},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "timeout"
    assert body["error"]
    assert body["duration_ms"] < 3000.0


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_iter_log_decode_frame_metrics_alerts_and_zero_tx_side_effects(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    coordinator = client.app.state.coordinator
    _write_synthetic_csv_log(tmp_path / "recordings", "bus_test.csv")

    assert coordinator.running is False
    assert coordinator.list_transmit_jobs() == []

    script = """
import math

logs = mv.list_logs()
assert "bus_test.csv" in logs
assert mv.selected_log == "bus_test.csv"

frames = list(mv.iter_log(mv.selected_log, channel="CAN1", limit=100))
mv.emit_metric("can1_frames", len(frames), "frames")

errors = sum(1 for f in frames if f["is_error"])
mv.emit_metric("can1_errors", errors, "frames")
if errors > 0:
    mv.emit_alert("warn", f"Found {errors} error frame(s) on CAN1")

first = frames[0]
decoded_ev = mv.decode_frame("CAN1", first["arbitration_id"], first["data_hex"], is_extended=first["is_extended"])
assert decoded_ev["message_name"] is not None
assert len(decoded_ev["signals"]) > 0

decoded_j1939 = mv.decode_frame("CAN2", 0x0CF00400, bytes.fromhex("00 00 00 20 1F 00 00 00"), is_extended=True)
assert decoded_j1939["j1939"] is not None
assert decoded_j1939["j1939"]["pgn"] == 61444

mv.log(f"Decoded EV={decoded_ev['message_name']} J1939={decoded_j1939['message_name']} sqrt={int(math.sqrt(16))}")
mv.emit_alert("info", "Read-only audit complete")
"""
    resp = client.post(
        "/api/scripts/run",
        json={"code": script, "timeout_s": 5.0, "log_filename": "bus_test.csv"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok", body
    assert "Decoded EV=" in body["stdout"]
    assert {"name": "can1_frames", "value": 2, "unit": "frames"} in body["metrics"]
    assert {"name": "can1_errors", "value": 1, "unit": "frames"} in body["metrics"]
    assert any(a["severity"] == "warn" and "1 error frame" in a["message"] for a in body["alerts"])
    assert any(a["severity"] == "info" and "audit complete" in a["message"] for a in body["alerts"])

    # Verify zero active measurement or TX side effects
    assert coordinator.running is False
    assert coordinator.list_transmit_jobs() == []
    for st in coordinator.stats.values():
        assert st.tx_count == 0
        assert st.tx_attempt_count == 0


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_stdout_truncation_cap_and_runtime_error_line(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    # Stdout > 64 KiB should truncate cleanly
    big_out = client.post(
        "/api/scripts/run",
        json={"code": "for i in range(2000):\n    print('X' * 64)\n", "timeout_s": 3.0},
    )
    assert big_out.status_code == 200
    big_body = big_out.json()
    assert big_body["status"] == "ok"
    assert big_body["truncated"] is True
    assert len(big_body["stdout"].encode("utf-8")) <= MAX_STDOUT_BYTES

    # Runtime error line tracking
    err_resp = client.post(
        "/api/scripts/run",
        json={"code": "a = 10\nb = 0\nc = a / b\n", "timeout_s": 3.0},
    )
    assert err_resp.status_code == 200
    err_body = err_resp.json()
    assert err_body["status"] == "runtime_error"
    assert "ZeroDivisionError" in (err_body["error"] or "")
    assert err_body["error_line"] == 3


def test_script_crud_and_path_traversal_rejection(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    # Initial list has templates and no saved scripts
    r_list = client.get("/api/scripts")
    assert r_list.status_code == 200
    data = r_list.json()
    assert data["scripts"] == []
    assert len(data["templates"]) >= 3

    # Save script
    code = "mv.log('hello from saved script')\n"
    r_put = client.put("/api/scripts/my_audit_01.py", json={"code": code})
    assert r_put.status_code == 200
    assert r_put.json()["name"] == "my_audit_01.py"
    assert r_put.json()["code"] == code

    # Read script
    r_get = client.get("/api/scripts/my_audit_01.py")
    assert r_get.status_code == 200
    assert r_get.json()["code"] == code

    # List includes saved script
    r_list2 = client.get("/api/scripts")
    assert [s["name"] for s in r_list2.json()["scripts"]] == ["my_audit_01.py"]

    # Reject invalid names / path traversal via API and store directly
    for bad_name in ("..evil.py", "not_python.txt", "-leading_dash.py", "a/b.py", "../escape.py"):
        store = ScriptStore(tmp_path / "scripts")
        with pytest.raises(ValueError):
            store.save_script(bad_name, "x = 1\n")

    r_bad = client.put("/api/scripts/..evil.py", json={"code": "x = 1\n"})
    assert r_bad.status_code == 400

    # Delete script
    r_del = client.delete("/api/scripts/my_audit_01.py")
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True

    # Missing script returns 404
    r_missing = client.get("/api/scripts/my_audit_01.py")
    assert r_missing.status_code == 404
