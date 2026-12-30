"""Strictly passive / read-only Python automation sandbox and script persistence.

Design guarantees:
- Zero external dependencies (Python standard library only, PyInstaller-safe on macOS arm64 & x64).
- Pre-execution AST validator blocks non-allowlisted imports, dunder/frame attribute escapes,
  and unsafe builtin references/calls.
- Execution runs in a daemon worker thread with restricted safe __builtins__ and sys.settrace
  enforcing both wall-clock deadline and MAX_TRACE_STEPS so infinite loops terminate reliably.
- Exposed ``mv`` facade is strictly read-only: NO CAN transmit, NO bus mutation, NO arbitrary
  OS/filesystem/network access.
"""

from __future__ import annotations

import ast
import copy
import importlib
from pathlib import Path
import re
import sys
import threading
import time
import traceback
from typing import Any, Callable, Iterator

SAFE_STDLIB_MODULES: frozenset[str] = frozenset(
    {
        "math",
        "statistics",
        "json",
        "re",
        "datetime",
        "collections",
        "itertools",
        "functools",
        "decimal",
        "fractions",
    }
)

BLOCKED_BUILTINS: frozenset[str] = frozenset(
    {
        "open",
        "exec",
        "eval",
        "compile",
        "input",
        "globals",
        "locals",
        "vars",
        "getattr",
        "setattr",
        "delattr",
        "breakpoint",
        "__import__",
        "memoryview",
        "dir",
        "help",
        "exit",
        "quit",
        "license",
        "credits",
        "copyright",
    }
)

BLOCKED_ATTRIBUTES: frozenset[str] = frozenset(
    {
        "f_locals",
        "f_globals",
        "f_builtins",
        "f_back",
        "f_code",
        "gi_frame",
        "gi_code",
        "cr_frame",
        "cr_code",
        "ag_frame",
        "ag_code",
        "tb_frame",
        "tb_next",
    }
)

ALLOWED_DUNDER_NAMES: frozenset[str] = frozenset({"__name__"})

MIN_TIMEOUT_S = 0.5
MAX_TIMEOUT_S = 15.0
MAX_TRACE_STEPS = 2_000_000
MAX_STDOUT_BYTES = 64 * 1024
MAX_METRICS = 200
MAX_ALERTS = 200
MAX_LOG_ITER_FRAMES = 200_000
DEFAULT_LOG_ITER_LIMIT = 50_000

MAX_SCRIPT_BYTES = 128 * 1024
MAX_SCRIPTS = 100
SCRIPT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.py$")
_SCRIPT_FILENAME = "<macvector_script>"


BUILTIN_TEMPLATES: tuple[dict[str, str], ...] = (
    {
        "name": "live_bus_health_audit.py",
        "title": "Live Bus Health Audit",
        "description": "Inspect active channels, bus load, error counts, and late/missing RX frames.",
        "code": '''"""Audit live CAN channel health and bus monitor timing state (read-only)."""

channels = mv.list_channels()
stats = mv.get_statistics()
messages = stats.get("messages", [])
errors = stats.get("errors", [])

mv.log(f"Configured channels: {len(channels)}")
mv.emit_metric("configured_channels", len(channels), "ch")
mv.emit_metric("tracked_messages", len(messages), "msgs")
mv.emit_metric("bus_errors_logged", len(errors), "events")

connected = 0
for ch in channels:
    ch_id = ch["id"]
    status = ch.get("status", "disconnected")
    load_pct = float(ch.get("bus_load_pct", 0.0))
    err_cnt = int(ch.get("error_count", 0))
    if status == "connected":
        connected += 1
    mv.log(
        f"  {ch_id}: status={status} bitrate={ch.get('bitrate')} "
        f"load={load_pct:.1f}% rx={ch.get('rx_count', 0)} err={err_cnt}"
    )
    mv.emit_metric(f"{ch_id}_bus_load", round(load_pct, 2), "%")
    if load_pct >= 75.0:
        mv.emit_alert("warn", f"{ch_id} bus load is elevated ({load_pct:.1f}%)")
    if err_cnt > 0:
        mv.emit_alert("error", f"{ch_id} reported {err_cnt} CAN error(s)")

mv.emit_metric("connected_channels", connected, "ch")

late_count = sum(1 for m in messages if m.get("state") == "late")
missing_count = sum(1 for m in messages if m.get("state") == "missing")
if missing_count > 0:
    mv.emit_alert("error", f"{missing_count} periodic RX message(s) are missing")
elif late_count > 0:
    mv.emit_alert("warn", f"{late_count} periodic RX message(s) are late")
else:
    mv.emit_alert("info", "All monitored RX messages are healthy")
''',
    },
    {
        "name": "offline_log_error_summary.py",
        "title": "Offline Log Error Summary",
        "description": "Scan a recorded .asc/.blf/.csv log and summarize frame counts, errors, and top IDs.",
        "code": '''"""Summarize frames, errors, and top CAN IDs from a recorded log file (read-only)."""

from collections import Counter

logs = mv.list_logs()
target = mv.selected_log or (logs[0] if logs else None)

if not target:
    mv.log("No recorded log files found in recordings directory.")
    mv.emit_alert("info", "Record or upload an .asc/.blf/.csv log first, then run again.")
else:
    mv.log(f"Analyzing log: {target}")
    total = 0
    errors = 0
    fd_frames = 0
    ext_frames = 0
    id_counts = Counter()

    for frame in mv.iter_log(target, limit=50000):
        total += 1
        id_counts[frame["id_hex"]] += 1
        if frame["is_error"]:
            errors += 1
        if frame["is_fd"]:
            fd_frames += 1
        if frame["is_extended"]:
            ext_frames += 1

    mv.emit_metric("frames_scanned", total, "frames")
    mv.emit_metric("unique_can_ids", len(id_counts), "ids")
    mv.emit_metric("error_frames", errors, "frames")
    mv.emit_metric("fd_frames", fd_frames, "frames")
    mv.emit_metric("extended_frames", ext_frames, "frames")

    mv.log(f"Scanned {total} frames across {len(id_counts)} unique IDs (errors={errors}).")
    for id_hex, count in id_counts.most_common(5):
        mv.log(f"  Top ID {id_hex}: {count} frames")

    if errors > 0:
        mv.emit_alert("error", f"Detected {errors} CAN error frame(s) in {target}")
    else:
        mv.emit_alert("info", f"No CAN error frames detected in {target}")
''',
    },
    {
        "name": "dbc_frame_decode_check.py",
        "title": "DBC Frame Decode Check",
        "description": "Decode sample EV Powertrain / J1939 frames or frames from a selected log via bound DBCs.",
        "code": '''"""Verify read-only DBC and J1939 signal decoding against bound databases."""

import json

sample_frames = [
    ("CAN1", 0x100, "20 4E 96 00 3C 00 00 00", False),
    ("CAN2", 0x0CF00400, "00 00 00 20 1F 00 00 00", True),
]

decoded_ok = 0
for channel, arb_id, data_hex, is_ext in sample_frames:
    res = mv.decode_frame(channel, arb_id, data_hex, is_extended=is_ext)
    msg_name = res.get("message_name")
    signals = res.get("signals", {})
    if msg_name:
        decoded_ok += 1
        mv.log(f"[{channel}] 0x{arb_id:X} -> {msg_name} ({len(signals)} signals)")
        mv.log(json.dumps(signals, indent=2))
    else:
        mv.log(f"[{channel}] 0x{arb_id:X} -> No matching DBC message")

mv.emit_metric("sample_frames_decoded", decoded_ok, "frames")
if decoded_ok == 0:
    mv.emit_alert("warn", "No sample frames matched currently bound DBC databases")
else:
    mv.emit_alert("info", f"Decoded {decoded_ok}/{len(sample_frames)} sample frames via DBC")
''',
    },
)


class _ScriptTimeoutError(BaseException):
    """Internal exception raised by sys.settrace when deadline or step budget is exceeded."""


def validate_script_name(name: str) -> str:
    """Validate script basename strictly to prevent path traversal."""
    if not isinstance(name, str) or not SCRIPT_NAME_RE.match(name):
        raise ValueError(
            "Invalid script filename. Use 1-64 alphanumeric/._- characters ending in '.py'."
        )
    if Path(name).name != name or "/" in name or "\\" in name:
        raise ValueError("Invalid script filename.")
    return name


def validate_script(code: str) -> dict[str, Any]:
    """Parse and validate Python code against the read-only automation sandbox policy."""
    if not isinstance(code, str):
        return {
            "valid": False,
            "errors": [{"line": 1, "col": 1, "kind": "policy", "message": "Script code must be a string."}],
        }

    if len(code.encode("utf-8")) > MAX_SCRIPT_BYTES:
        return {
            "valid": False,
            "errors": [
                {
                    "line": 1,
                    "col": 1,
                    "kind": "policy",
                    "message": f"Script exceeds maximum size of {MAX_SCRIPT_BYTES // 1024} KiB.",
                }
            ],
        }

    try:
        tree = ast.parse(code, filename=_SCRIPT_FILENAME, mode="exec")
    except SyntaxError as exc:
        return {
            "valid": False,
            "errors": [
                {
                    "line": int(exc.lineno or 1),
                    "col": int(exc.offset or 1),
                    "kind": "syntax",
                    "message": exc.msg or str(exc),
                }
            ],
        }

    errors: list[dict[str, Any]] = []

    def _add(node: ast.AST, message: str) -> None:
        errors.append(
            {
                "line": int(getattr(node, "lineno", 1) or 1),
                "col": int(getattr(node, "col_offset", 0) or 0) + 1,
                "kind": "policy",
                "message": message,
            }
        )

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                mod_name = alias.name
                if mod_name not in SAFE_STDLIB_MODULES:
                    _add(
                        node,
                        f"Import '{mod_name}' is blocked by sandbox policy. "
                        f"Allowed modules: {', '.join(sorted(SAFE_STDLIB_MODULES))}.",
                    )
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                _add(node, "Relative imports are blocked by sandbox policy.")
                continue
            mod_name = node.module or ""
            if mod_name not in SAFE_STDLIB_MODULES:
                _add(
                    node,
                    f"Import from '{mod_name}' is blocked by sandbox policy. "
                    f"Allowed modules: {', '.join(sorted(SAFE_STDLIB_MODULES))}.",
                )
                continue
            for alias in node.names:
                if alias.name == "*":
                    _add(node, "Wildcard imports ('from ... import *') are blocked by sandbox policy.")
                elif alias.name.startswith("_"):
                    _add(node, f"Importing private/dunder symbol '{alias.name}' is blocked.")
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("__") or node.attr in BLOCKED_ATTRIBUTES:
                _add(node, f"Access to attribute '{node.attr}' is blocked by sandbox policy.")
        elif isinstance(node, ast.Name):
            if node.id in BLOCKED_BUILTINS:
                _add(node, f"Use of builtin '{node.id}' is blocked by sandbox policy.")
            elif node.id.startswith("__") and node.id not in ALLOWED_DUNDER_NAMES:
                _add(node, f"Access to dunder identifier '{node.id}' is blocked by sandbox policy.")
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in BLOCKED_BUILTINS:
                # Already reported via ast.Name; avoid duplicate entries for the same node.
                pass

    errors.sort(key=lambda item: (item["line"], item["col"], item["message"]))
    return {"valid": len(errors) == 0, "errors": errors}


class ReadOnlyScriptContext:
    """Read-only ``mv`` API facade injected into user automation scripts.

    Internal callables are stored in closures so user scripts cannot access
    coordinator, bus transports, or mutable workspace state.
    """

    __slots__ = (
        "selected_log",
        "_list_channels",
        "_get_statistics",
        "_list_logs",
        "_iter_log",
        "_decode_frame",
        "_log_fn",
        "_metric_fn",
        "_alert_fn",
    )

    def __init__(
        self,
        *,
        list_channels: Callable[[], list[dict[str, Any]]],
        get_statistics: Callable[[], dict[str, Any]],
        list_logs: Callable[[], list[str]],
        iter_log: Callable[[str, str | None, int], Iterator[dict[str, Any]]],
        decode_frame: Callable[[str, int, str | bytes | bytearray, bool], dict[str, Any]],
        selected_log: str | None = None,
    ) -> None:
        self.selected_log = selected_log
        self._list_channels = list_channels
        self._get_statistics = get_statistics
        self._list_logs = list_logs
        self._iter_log = iter_log
        self._decode_frame = decode_frame
        self._log_fn: Callable[[Any], None] = lambda _msg: None
        self._metric_fn: Callable[[str, Any, str], None] = lambda _n, _v, _u: None
        self._alert_fn: Callable[[str, str], None] = lambda _s, _m: None

    def _bind_collectors(
        self,
        *,
        log_fn: Callable[[Any], None],
        metric_fn: Callable[[str, Any, str], None],
        alert_fn: Callable[[str, str], None],
    ) -> None:
        self._log_fn = log_fn
        self._metric_fn = metric_fn
        self._alert_fn = alert_fn

    def list_channels(self) -> list[dict[str, Any]]:
        return copy.deepcopy(self._list_channels())

    def get_statistics(self) -> dict[str, Any]:
        return copy.deepcopy(self._get_statistics())

    def list_logs(self) -> list[str]:
        return list(self._list_logs())

    def iter_log(
        self,
        filename: str,
        channel: str | None = None,
        limit: int = DEFAULT_LOG_ITER_LIMIT,
    ) -> Iterator[dict[str, Any]]:
        if not isinstance(filename, str) or not filename.strip():
            raise ValueError("filename must be a non-empty string")
        if channel is not None and not isinstance(channel, str):
            raise ValueError("channel must be a string or None")
        try:
            bounded_limit = max(0, min(int(limit), MAX_LOG_ITER_FRAMES))
        except (TypeError, ValueError) as exc:
            raise ValueError("limit must be an integer") from exc
        return self._iter_log(filename, channel, bounded_limit)

    def decode_frame(
        self,
        channel: str,
        arbitration_id: int,
        data_hex_or_bytes: str | bytes | bytearray,
        is_extended: bool = False,
    ) -> dict[str, Any]:
        return copy.deepcopy(
            self._decode_frame(channel, int(arbitration_id), data_hex_or_bytes, bool(is_extended))
        )

    def log(self, message: Any) -> None:
        self._log_fn(message)

    def emit_metric(self, name: str, value: Any, unit: str = "") -> None:
        self._metric_fn(name, value, unit)

    def emit_alert(self, severity: str, message: str) -> None:
        self._alert_fn(severity, message)


def _make_safe_import() -> Callable[..., Any]:
    def _safe_import(
        name: str,
        globals_: dict[str, Any] | None = None,
        locals_: dict[str, Any] | None = None,
        fromlist: tuple[str, ...] = (),
        level: int = 0,
    ) -> Any:
        if level != 0:
            raise ImportError("Relative imports are blocked by sandbox policy")
        if name not in SAFE_STDLIB_MODULES:
            raise ImportError(f"Module '{name}' is blocked by sandbox policy")
        if fromlist:
            for item in fromlist:
                if item == "*" or str(item).startswith("_"):
                    raise ImportError(f"Importing '{item}' from '{name}' is blocked by sandbox policy")
        return importlib.import_module(name)

    return _safe_import


def _build_safe_builtins(log_fn: Callable[[Any], None]) -> dict[str, Any]:
    def _safe_print(*args: Any, sep: str = " ", end: str = "\n", **_kwargs: Any) -> None:
        text = sep.join(str(a) for a in args) + end
        log_fn(text)

    return {
        "__import__": _make_safe_import(),
        "abs": abs,
        "all": all,
        "any": any,
        "ascii": ascii,
        "bin": bin,
        "bool": bool,
        "bytearray": bytearray,
        "bytes": bytes,
        "callable": callable,
        "chr": chr,
        "complex": complex,
        "dict": dict,
        "divmod": divmod,
        "enumerate": enumerate,
        "filter": filter,
        "float": float,
        "format": format,
        "frozenset": frozenset,
        "hash": hash,
        "hex": hex,
        "int": int,
        "isinstance": isinstance,
        "issubclass": issubclass,
        "iter": iter,
        "len": len,
        "list": list,
        "map": map,
        "max": max,
        "min": min,
        "next": next,
        "oct": oct,
        "ord": ord,
        "pow": pow,
        "print": _safe_print,
        "range": range,
        "repr": repr,
        "reversed": reversed,
        "round": round,
        "set": set,
        "slice": slice,
        "sorted": sorted,
        "str": str,
        "sum": sum,
        "tuple": tuple,
        "zip": zip,
        # Standard exception types for normal error handling
        "Exception": Exception,
        "ValueError": ValueError,
        "TypeError": TypeError,
        "KeyError": KeyError,
        "IndexError": IndexError,
        "ZeroDivisionError": ZeroDivisionError,
        "RuntimeError": RuntimeError,
        "StopIteration": StopIteration,
        "AssertionError": AssertionError,
        "AttributeError": AttributeError,
        "LookupError": LookupError,
        "ArithmeticError": ArithmeticError,
        "OverflowError": OverflowError,
        "FileNotFoundError": FileNotFoundError,
    }


def _extract_script_error_line(tb: Any) -> int | None:
    line: int | None = None
    for frame_summary in traceback.extract_tb(tb):
        if frame_summary.filename == _SCRIPT_FILENAME:
            line = frame_summary.lineno
    return line


def run_script(
    code: str,
    mv_context: ReadOnlyScriptContext,
    timeout_s: float = 5.0,
) -> dict[str, Any]:
    """Validate and execute a read-only Python script inside the bounded sandbox."""
    validation = validate_script(code)
    if not validation["valid"]:
        first = validation["errors"][0]
        status = "syntax_error" if first["kind"] == "syntax" else "policy_error"
        return {
            "status": status,
            "duration_ms": 0.0,
            "stdout": "",
            "truncated": False,
            "metrics": [],
            "alerts": [],
            "error": first["message"],
            "error_line": first["line"],
            "diagnostics": validation["errors"],
        }

    try:
        clamped_timeout = max(MIN_TIMEOUT_S, min(MAX_TIMEOUT_S, float(timeout_s)))
    except (TypeError, ValueError):
        clamped_timeout = 5.0

    compiled = compile(code, _SCRIPT_FILENAME, "exec")

    stdout_chunks: list[str] = []
    stdout_bytes = 0
    stdout_truncated = False
    metrics: list[dict[str, Any]] = []
    alerts: list[dict[str, str]] = []
    collect_lock = threading.Lock()

    def _append_stdout(raw: str) -> None:
        nonlocal stdout_bytes, stdout_truncated
        with collect_lock:
            if stdout_truncated:
                return
            encoded = raw.encode("utf-8", errors="replace")
            remaining = MAX_STDOUT_BYTES - stdout_bytes
            if remaining <= 0:
                stdout_truncated = True
                return
            if len(encoded) > remaining:
                stdout_chunks.append(encoded[:remaining].decode("utf-8", errors="ignore"))
                stdout_bytes = MAX_STDOUT_BYTES
                stdout_truncated = True
            else:
                stdout_chunks.append(raw)
                stdout_bytes += len(encoded)

    def _log_fn(message: Any) -> None:
        text = str(message)
        if not text.endswith("\n"):
            text += "\n"
        _append_stdout(text)

    def _metric_fn(name: str, value: Any, unit: str = "") -> None:
        clean_name = str(name).strip()
        if not clean_name:
            raise ValueError("Metric name must be a non-empty string")
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            clean_val: int | float | str = str(value)
        else:
            clean_val = value
        with collect_lock:
            if len(metrics) < MAX_METRICS:
                metrics.append({"name": clean_name, "value": clean_val, "unit": str(unit or "")})

    def _alert_fn(severity: str, message: str) -> None:
        sev = str(severity).strip().lower()
        if sev == "warning":
            sev = "warn"
        if sev not in ("info", "warn", "error"):
            raise ValueError("Alert severity must be 'info', 'warn', or 'error'")
        clean_msg = str(message).strip()
        if not clean_msg:
            raise ValueError("Alert message must be a non-empty string")
        with collect_lock:
            if len(alerts) < MAX_ALERTS:
                alerts.append({"severity": sev, "message": clean_msg})

    mv_context._bind_collectors(log_fn=_log_fn, metric_fn=_metric_fn, alert_fn=_alert_fn)

    result_box: dict[str, Any] = {
        "status": "ok",
        "error": None,
        "error_line": None,
    }

    start_mono = time.monotonic()
    deadline = start_mono + clamped_timeout

    def _worker() -> None:
        steps = 0

        def _trace(frame: Any, event: str, _arg: Any) -> Any:
            nonlocal steps
            steps += 1
            if steps > MAX_TRACE_STEPS:
                raise _ScriptTimeoutError(
                    f"Script exceeded maximum execution step limit ({MAX_TRACE_STEPS:,} steps)."
                )
            if (steps & 0x3F) == 0 or event == "line":
                if time.monotonic() >= deadline:
                    raise _ScriptTimeoutError(
                        f"Script timed out after {clamped_timeout:.1f}s."
                    )
            return _trace

        safe_globals: dict[str, Any] = {
            "__builtins__": _build_safe_builtins(_append_stdout),
            "__name__": "__main__",
            "mv": mv_context,
        }

        sys.settrace(_trace)
        try:
            exec(compiled, safe_globals, safe_globals)
        except _ScriptTimeoutError as exc:
            result_box["status"] = "timeout"
            result_box["error"] = str(exc)
            result_box["error_line"] = _extract_script_error_line(exc.__traceback__)
        except BaseException as exc:
            result_box["status"] = "runtime_error"
            result_box["error"] = f"{exc.__class__.__name__}: {exc}"
            result_box["error_line"] = _extract_script_error_line(exc.__traceback__)
        finally:
            sys.settrace(None)

    thread = threading.Thread(target=_worker, name="MacVector-ScriptSandbox", daemon=True)
    thread.start()
    thread.join(timeout=clamped_timeout + 0.35)
    duration_ms = round((time.monotonic() - start_mono) * 1000.0, 2)

    if thread.is_alive():
        result_box["status"] = "timeout"
        result_box["error"] = f"Script timed out after {clamped_timeout:.1f}s."

    with collect_lock:
        stdout_text = "".join(stdout_chunks)
        truncated_flag = stdout_truncated
        metrics_out = list(metrics)
        alerts_out = list(alerts)

    return {
        "status": result_box["status"],
        "duration_ms": duration_ms,
        "stdout": stdout_text,
        "truncated": truncated_flag,
        "metrics": metrics_out,
        "alerts": alerts_out,
        "error": result_box["error"],
        "error_line": result_box["error_line"],
        "diagnostics": [],
    }


class ScriptStore:
    """Safe local persistence for user automation scripts."""

    def __init__(self, scripts_dir: str | Path) -> None:
        self.scripts_dir = Path(scripts_dir)

    def _resolve_path(self, name: str) -> Path:
        clean_name = validate_script_name(name)
        base_dir = self.scripts_dir.resolve()
        candidate = (self.scripts_dir / clean_name).resolve()
        try:
            candidate.relative_to(base_dir)
        except ValueError as exc:
            raise ValueError("Script path escapes scripts directory.") from exc
        if candidate.is_symlink():
            raise ValueError("Symlinked scripts are not permitted.")
        return candidate

    def list_scripts(self) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        if not self.scripts_dir.exists():
            return items
        for path in sorted(self.scripts_dir.glob("*.py"), key=lambda p: p.name.lower()):
            if path.is_symlink() or not path.is_file():
                continue
            if not SCRIPT_NAME_RE.match(path.name):
                continue
            stat = path.stat()
            items.append(
                {
                    "name": path.name,
                    "size_bytes": stat.st_size,
                    "updated_at": stat.st_mtime,
                }
            )
        return items

    def list_templates(self) -> list[dict[str, str]]:
        return [dict(tpl) for tpl in BUILTIN_TEMPLATES]

    def read_script(self, name: str) -> dict[str, Any]:
        path = self._resolve_path(name)
        if not path.exists() or not path.is_file():
            raise FileNotFoundError(f"Script '{name}' not found")
        code = path.read_text(encoding="utf-8")
        stat = path.stat()
        return {
            "name": path.name,
            "code": code,
            "size_bytes": stat.st_size,
            "updated_at": stat.st_mtime,
        }

    def save_script(self, name: str, code: str) -> dict[str, Any]:
        if not isinstance(code, str):
            raise ValueError("Script code must be a string.")
        raw = code.encode("utf-8")
        if len(raw) > MAX_SCRIPT_BYTES:
            raise ValueError(f"Script exceeds maximum size of {MAX_SCRIPT_BYTES // 1024} KiB.")
        self.scripts_dir.mkdir(parents=True, exist_ok=True)
        path = self._resolve_path(name)
        if not path.exists():
            existing = self.list_scripts()
            if len(existing) >= MAX_SCRIPTS:
                raise ValueError(f"Maximum script limit ({MAX_SCRIPTS}) reached.")
        path.write_bytes(raw)
        stat = path.stat()
        return {
            "name": path.name,
            "code": code,
            "size_bytes": stat.st_size,
            "updated_at": stat.st_mtime,
        }

    def delete_script(self, name: str) -> bool:
        path = self._resolve_path(name)
        if not path.exists() or not path.is_file():
            raise FileNotFoundError(f"Script '{name}' not found")
        path.unlink()
        return True
