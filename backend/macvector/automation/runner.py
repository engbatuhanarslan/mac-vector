"""Strictly passive / read-only Python automation sandbox and script persistence.

Design guarantees:
- Zero external dependencies (Python standard library only, PyInstaller-safe on macOS arm64 & x64).
- Pre-execution AST validator blocks non-allowlisted imports, dunder/frame attribute escapes,
  and unsafe builtin references/calls.
- Scripts never execute in this process. ``worker.py`` runs them in a separate child process
  that enters a deny-by-default macOS sandbox (no files, network, processes or signals) before
  it receives any code. The AST checks and restricted builtins are a second layer, not the
  boundary.
- The child enforces the deadline and MAX_TRACE_STEPS; the parent kills it if it overruns.
- Exposed ``mv`` facade is strictly read-only. The child can only request the methods listed in
  ``_ScriptSession``: NO CAN transmit, NO bus mutation, NO arbitrary OS/filesystem/network access.
"""

from __future__ import annotations

import ast
import copy
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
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

# Documented namedtuple API; every other underscore-prefixed attribute is private.
ALLOWED_PRIVATE_ATTRIBUTES: frozenset[str] = frozenset({"_asdict", "_fields", "_make", "_replace"})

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

# Limits of the JSON-lines channel between this process and the sandboxed child.
MAX_SCRIPT_MESSAGE_BYTES = 1024 * 1024
LOG_BATCH_FRAMES = 500
MAX_OPEN_LOG_ITERATORS = 16
SANDBOX_START_TIMEOUT_S = 15.0
SANDBOX_KILL_GRACE_S = 0.35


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
        "description": "Scan a recorded .asc/.blf/.csv/.trc/.log file and summarize frame counts, errors, and top IDs.",
        "code": '''"""Summarize frames, errors, and top CAN IDs from a recorded log file (read-only)."""

from collections import Counter

logs = mv.list_logs()
target = mv.selected_log or (logs[0] if logs else None)

if not target:
    mv.log("No recorded log files found in recordings directory.")
    mv.emit_alert("info", "Record or upload an .asc/.blf/.csv/.trc/.log file first, then run again.")
else:
    mv.log(f"Analyzing log: {target}")
    total = 0
    errors = 0
    fd_frames = 0
    ext_frames = 0
    id_counts = Counter()

    for frame in mv.iter_log(target, limit=50000):
        total += 1
        if frame["is_error"]:
            errors += 1
        else:
            id_counts[frame["id_hex"]] += 1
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
            if (
                node.attr.startswith("_") and node.attr not in ALLOWED_PRIVATE_ATTRIBUTES
            ) or node.attr in BLOCKED_ATTRIBUTES:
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
        "_cancelled",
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
        cancelled: threading.Event | None = None,
    ) -> None:
        self.selected_log = selected_log
        # Set at the deadline so a long log scan stops in this process as well.
        self._cancelled = cancelled or threading.Event()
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


class _ScriptOutput:
    """Bounded collectors for everything a script reports."""

    def __init__(self) -> None:
        self.stdout_chunks: list[str] = []
        self.stdout_bytes = 0
        self.truncated = False
        self.metrics: list[dict[str, Any]] = []
        self.alerts: list[dict[str, str]] = []

    def append_stdout(self, raw: str) -> None:
        if self.truncated:
            return
        encoded = raw.encode("utf-8", errors="replace")
        remaining = MAX_STDOUT_BYTES - self.stdout_bytes
        if len(encoded) > remaining:
            encoded = encoded[:remaining]
            self.truncated = True
        self.stdout_chunks.append(encoded.decode("utf-8", errors="ignore"))
        self.stdout_bytes += len(encoded)

    def log(self, message: Any) -> None:
        text = str(message)
        self.append_stdout(text if text.endswith("\n") else text + "\n")

    def metric(self, name: str, value: Any, unit: str = "") -> None:
        clean_name = str(name).strip()
        if not clean_name:
            raise ValueError("Metric name must be a non-empty string")
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float, str))
            or (isinstance(value, float) and not math.isfinite(value))
        ):
            value = str(value)
        if len(self.metrics) < MAX_METRICS:
            self.metrics.append({"name": clean_name, "value": value, "unit": str(unit or "")})

    def alert(self, severity: str, message: str) -> None:
        sev = str(severity).strip().lower()
        if sev == "warning":
            sev = "warn"
        if sev not in ("info", "warn", "error"):
            raise ValueError("Alert severity must be 'info', 'warn', or 'error'")
        clean_msg = str(message).strip()
        if not clean_msg:
            raise ValueError("Alert message must be a non-empty string")
        if len(self.alerts) < MAX_ALERTS:
            self.alerts.append({"severity": sev, "message": clean_msg})


class _ScriptSession:
    """Serve one sandboxed child. Only the methods in ``_methods`` can be requested."""

    def __init__(self, context: ReadOnlyScriptContext, output: _ScriptOutput) -> None:
        self._context = context
        self._iterators: dict[int, Iterator[dict[str, Any]]] = {}
        self._next_iterator = 1
        self._methods: dict[str, Callable[..., Any]] = {
            "list_channels": context.list_channels,
            "get_statistics": context.get_statistics,
            "list_logs": context.list_logs,
            "decode_frame": context.decode_frame,
            "iter_open": self._iter_open,
            "iter_next": self._iter_next,
            "iter_close": self._iter_close,
            "log": context.log,
            "emit_metric": context.emit_metric,
            "emit_alert": context.emit_alert,
            "print": output.append_stdout,
        }

    def _iter_open(self, filename: str, channel: str | None, limit: int) -> int:
        if len(self._iterators) >= MAX_OPEN_LOG_ITERATORS:
            raise RuntimeError(f"A script can read at most {MAX_OPEN_LOG_ITERATORS} logs at once")
        iterator_id = self._next_iterator
        self._next_iterator += 1
        self._iterators[iterator_id] = self._context.iter_log(filename, channel, limit)
        return iterator_id

    def _iter_next(self, iterator_id: int) -> list[dict[str, Any]]:
        iterator = self._iterators[iterator_id]
        batch: list[dict[str, Any]] = []
        for frame in iterator:
            batch.append(frame)
            if len(batch) >= LOG_BATCH_FRAMES:
                break
        return batch

    def _iter_close(self, iterator_id: int) -> None:
        iterator = self._iterators.pop(iterator_id, None)
        if iterator is not None and hasattr(iterator, "close"):
            iterator.close()

    def close(self) -> None:
        for iterator_id in list(self._iterators):
            self._iter_close(iterator_id)

    def handle(self, message: dict[str, Any]) -> dict[str, Any]:
        try:
            method = self._methods.get(message.get("call"))
            if method is None:
                raise PermissionError("Method is not available to scripts")
            return {"result": method(*message.get("args", []))}
        except Exception as exc:
            text = str(exc.args[0]) if len(exc.args) == 1 else str(exc)
            return {"error": type(exc).__name__, "message": text}


def _worker_command() -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, "--script-worker"]
    package_root = str(Path(__file__).resolve().parents[2])
    bootstrap = (
        f"import sys; sys.path.insert(0, {package_root!r}); "
        "from macvector.automation.worker import main; sys.exit(main())"
    )
    return [sys.executable, "-I", "-S", "-c", bootstrap]


def _run_in_child(
    code: str,
    mv_context: ReadOnlyScriptContext,
    output: _ScriptOutput,
    timeout_s: float,
) -> dict[str, Any]:
    """Run validated code in a sandboxed child and return its final status."""
    start_mono = time.monotonic()

    def _result(status: str, error: str | None = None, line: int | None = None) -> dict[str, Any]:
        return {
            "status": status,
            "error": error,
            "error_line": line,
            "duration_ms": round((time.monotonic() - start_mono) * 1000.0, 2),
        }

    try:
        # The environment is empty on purpose: it can hold the API token and user secrets.
        child = subprocess.Popen(
            _worker_command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={"LANG": "en_US.UTF-8", "LC_CTYPE": "UTF-8"},
            cwd="/",
            start_new_session=True,
        )
    except OSError as exc:
        return _result("runtime_error", f"Script sandbox could not start: {exc}")

    assert child.stdin is not None and child.stdout is not None
    expired = threading.Event()

    def _expire() -> None:
        expired.set()
        mv_context._cancelled.set()
        child.kill()

    def _send(message: dict[str, Any]) -> None:
        child.stdin.write(json.dumps(message, default=str).encode("ascii") + b"\n")
        child.stdin.flush()

    def _receive() -> dict[str, Any] | None:
        line = child.stdout.readline(MAX_SCRIPT_MESSAGE_BYTES + 1)
        if not line.endswith(b"\n"):
            return None
        message = json.loads(line)
        return message if isinstance(message, dict) else None

    session = _ScriptSession(mv_context, output)
    watchdog = threading.Timer(SANDBOX_START_TIMEOUT_S, _expire)
    watchdog.daemon = True
    watchdog.start()
    started = False
    try:
        hello = _receive()
        if hello is None or hello.get("ready") is not True:
            detail = (hello or {}).get("error") or "the sandbox process did not start"
            return _result("runtime_error", f"Script sandbox could not start: {detail}")

        watchdog.cancel()
        started = True
        start_mono = time.monotonic()
        watchdog = threading.Timer(timeout_s + SANDBOX_KILL_GRACE_S, _expire)
        watchdog.daemon = True
        watchdog.start()
        _send({"code": code, "timeout_s": timeout_s, "selected_log": mv_context.selected_log})
        while (message := _receive()) is not None:
            if "status" in message:
                status = message["status"]
                line = message.get("error_line")
                if status == "ok":
                    return _result("ok")
                return _result(
                    "timeout" if status == "timeout" else "runtime_error",
                    str(message.get("error") or "Script failed"),
                    line if isinstance(line, int) else None,
                )
            _send(session.handle(message))
    except (OSError, ValueError):
        pass  # A killed or misbehaving child is reported below.
    finally:
        watchdog.cancel()
        mv_context._cancelled.set()
        session.close()
        child.kill()
        child.wait()
        child.stdout.close()
        try:
            child.stdin.close()
        except OSError:
            pass

    if expired.is_set() and started:
        return _result("timeout", f"Script timed out after {timeout_s:.1f}s.")
    return _result("runtime_error", "Script process stopped unexpectedly.")


def run_script(
    code: str,
    mv_context: ReadOnlyScriptContext,
    timeout_s: float = 5.0,
) -> dict[str, Any]:
    """Validate a read-only Python script and execute it in a sandboxed child process."""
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

    output = _ScriptOutput()
    mv_context._bind_collectors(
        log_fn=output.log, metric_fn=output.metric, alert_fn=output.alert
    )
    result = _run_in_child(code, mv_context, output, clamped_timeout)
    return {
        "status": result["status"],
        "duration_ms": result["duration_ms"],
        "stdout": "".join(output.stdout_chunks),
        "truncated": output.truncated,
        "metrics": output.metrics,
        "alerts": output.alerts,
        "error": result["error"],
        "error_line": result["error_line"],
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
