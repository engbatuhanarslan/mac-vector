"""Child process that executes one automation script inside a macOS sandbox.

Order matters: import what scripts may need, enter the sandbox, and only then read the script.
After ``enter_sandbox`` the process cannot open files, sockets or processes, so a script that
escapes the restricted Python namespace still reaches nothing but the parent's read-only calls.
"""

from __future__ import annotations

import ctypes
import importlib
import json
import sys
import time
import traceback
from types import ModuleType
from typing import Any, Callable, Iterator

from .runner import (
    _SCRIPT_FILENAME,
    DEFAULT_LOG_ITER_LIMIT,
    LOG_BATCH_FRAMES,
    MAX_LOG_ITER_FRAMES,
    MAX_SCRIPT_MESSAGE_BYTES,
    MAX_STDOUT_BYTES,
    MAX_TRACE_STEPS,
    SAFE_STDLIB_MODULES,
)

# Time zone data is public and libc reads it lazily; without it local times silently become UTC.
SANDBOX_PROFILE = b"""(version 1)
(deny default)
(allow file-read*
  (literal "/etc/localtime")
  (literal "/private/etc/localtime")
  (subpath "/private/var/db/timezone")
  (subpath "/usr/share/zoneinfo")
  (subpath "/usr/share/zoneinfo.default"))
"""

# Modules the standard library imports on first use. They cannot be read after the sandbox starts.
_PRELOAD_MODULES = (
    "_strptime",
    "calendar",
    "copy",
    "heapq",
    "linecache",
    "locale",
    "operator",
    "tracemalloc",
    "typing",
    "unicodedata",
    "warnings",
    "weakref",
    "encodings.ascii",
    "encodings.cp1252",
    "encodings.hex_codec",
    "encodings.idna",
    "encodings.latin_1",
    "encodings.utf_16",
    "encodings.utf_16_be",
    "encodings.utf_16_le",
    "encodings.utf_32",
    "encodings.utf_8_sig",
)

_RPC_ERRORS: dict[str, type[Exception]] = {
    cls.__name__: cls
    for cls in (
        FileNotFoundError,
        IndexError,
        KeyError,
        PermissionError,
        RuntimeError,
        TypeError,
        ValueError,
    )
}


# ``__file__`` differs from the recorded path in the packaged engine.
_WORKER_FILENAME = (lambda: None).__code__.co_filename


class _ScriptTimeoutError(BaseException):
    """Raised by the trace hook when the deadline or step budget is exceeded."""


def enter_sandbox() -> None:
    """Drop all OS access for this process. Raises when the sandbox is unavailable."""
    if sys.platform != "darwin":
        raise RuntimeError("the script sandbox requires macOS")
    lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    lib.sandbox_init.argtypes = [
        ctypes.c_char_p,
        ctypes.c_uint64,
        ctypes.POINTER(ctypes.c_char_p),
    ]
    lib.sandbox_init.restype = ctypes.c_int
    error = ctypes.c_char_p()
    if lib.sandbox_init(SANDBOX_PROFILE, 0, ctypes.byref(error)) != 0:
        detail = (error.value or b"unknown error").decode("utf-8", errors="replace")
        raise RuntimeError(f"macOS refused the sandbox profile ({detail})")


def _public_module(name: str) -> ModuleType:
    """Copy a module's public names, without the modules it happens to import."""
    source = importlib.import_module(name)
    names = getattr(source, "__all__", None) or [n for n in vars(source) if not n.startswith("_")]
    facade = ModuleType(name)
    for item in names:
        value = getattr(source, item)
        if not isinstance(value, ModuleType):
            setattr(facade, item, value)
    return facade


class _Channel:
    """Blocking JSON-lines calls to the parent process."""

    def __init__(self) -> None:
        self._in = sys.stdin.buffer
        self._out = sys.stdout.buffer

    def send(self, message: dict[str, Any]) -> None:
        line = json.dumps(message).encode("ascii") + b"\n"
        if len(line) > MAX_SCRIPT_MESSAGE_BYTES:
            raise ValueError("Script value is too large")
        self._out.write(line)
        self._out.flush()

    def receive(self) -> dict[str, Any]:
        line = self._in.readline()
        if not line:
            raise SystemExit(1)
        return json.loads(line)

    def call(self, method: str, *args: Any) -> Any:
        self.send({"call": method, "args": args})
        reply = self.receive()
        if "error" in reply:
            raise _RPC_ERRORS.get(reply["error"], RuntimeError)(reply["message"])
        return reply["result"]


class ScriptApi:
    """The ``mv`` object of a script. Every method is a read-only request to the parent."""

    __slots__ = ("selected_log", "_call")

    def __init__(self, call: Callable[..., Any], selected_log: str | None) -> None:
        self.selected_log = selected_log
        self._call = call

    def list_channels(self) -> list[dict[str, Any]]:
        return self._call("list_channels")

    def get_statistics(self) -> dict[str, Any]:
        return self._call("get_statistics")

    def list_logs(self) -> list[str]:
        return self._call("list_logs")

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
        return self._iter_frames(filename, channel, bounded_limit)

    def _iter_frames(self, filename: str, channel: str | None, limit: int) -> Iterator[dict[str, Any]]:
        iterator_id = self._call("iter_open", filename, channel, limit)
        while True:
            batch = self._call("iter_next", iterator_id)
            yield from batch
            if len(batch) < LOG_BATCH_FRAMES:
                break
        self._call("iter_close", iterator_id)

    def decode_frame(
        self,
        channel: str,
        arbitration_id: int,
        data_hex_or_bytes: str | bytes | bytearray,
        is_extended: bool = False,
    ) -> dict[str, Any]:
        if isinstance(data_hex_or_bytes, (bytes, bytearray)):
            data_hex_or_bytes = data_hex_or_bytes.hex()
        return self._call(
            "decode_frame", channel, int(arbitration_id), data_hex_or_bytes, bool(is_extended)
        )

    def log(self, message: Any) -> None:
        self._call("log", str(message)[: MAX_STDOUT_BYTES + 1])

    def emit_metric(self, name: str, value: Any, unit: str = "") -> None:
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            value = str(value)
        self._call("emit_metric", str(name), value, str(unit or ""))

    def emit_alert(self, severity: str, message: str) -> None:
        self._call("emit_alert", str(severity), str(message))


def _build_safe_builtins(
    modules: dict[str, ModuleType], print_fn: Callable[[str], None]
) -> dict[str, Any]:
    def _safe_import(
        name: str,
        globals_: dict[str, Any] | None = None,
        locals_: dict[str, Any] | None = None,
        fromlist: tuple[str, ...] = (),
        level: int = 0,
    ) -> Any:
        if level != 0:
            raise ImportError("Relative imports are blocked by sandbox policy")
        if name in ("_strptime", "time"):
            # datetime.strptime() and strftime() import these through the caller's builtins.
            # Scripts cannot name them: the validator rejects the import.
            return sys.modules[name]
        if name not in modules:
            raise ImportError(f"Module '{name}' is blocked by sandbox policy")
        for item in fromlist or ():
            if item == "*" or str(item).startswith("_"):
                raise ImportError(f"Importing '{item}' from '{name}' is blocked by sandbox policy")
        return modules[name]

    def _safe_print(*args: Any, sep: str = " ", end: str = "\n", **_kwargs: Any) -> None:
        print_fn(sep.join(str(a) for a in args) + end)

    return {
        "__import__": _safe_import,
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


def _script_error_line(tb: Any) -> int | None:
    line: int | None = None
    for frame, lineno in traceback.walk_tb(tb):
        if frame.f_code.co_filename == _SCRIPT_FILENAME:
            line = lineno
    return line


def _execute(job: dict[str, Any], channel: _Channel, modules: dict[str, ModuleType]) -> dict[str, Any]:
    timeout_s = float(job["timeout_s"])
    deadline = time.monotonic() + timeout_s
    compiled = compile(job["code"], _SCRIPT_FILENAME, "exec")
    script_globals: dict[str, Any] = {
        "__builtins__": _build_safe_builtins(
            modules, lambda text: channel.call("print", text[: MAX_STDOUT_BYTES + 1])
        ),
        "__name__": "__main__",
        "mv": ScriptApi(channel.call, job.get("selected_log")),
    }
    steps = 0

    def _trace(frame: Any, event: str, _arg: Any) -> Any:
        nonlocal steps
        if frame.f_code.co_filename == _WORKER_FILENAME:
            return None  # An interrupted request would desynchronise the channel.
        steps += 1
        if steps > MAX_TRACE_STEPS:
            raise _ScriptTimeoutError(
                f"Script exceeded maximum execution step limit ({MAX_TRACE_STEPS:,} steps)."
            )
        if time.monotonic() >= deadline:
            raise _ScriptTimeoutError(f"Script timed out after {timeout_s:.1f}s.")
        return _trace

    sys.settrace(_trace)
    try:
        exec(compiled, script_globals, script_globals)
    except _ScriptTimeoutError as exc:
        sys.settrace(None)
        return {"status": "timeout", "error": str(exc), "error_line": _script_error_line(exc.__traceback__)}
    except BaseException as exc:
        sys.settrace(None)
        return {
            "status": "runtime_error",
            "error": f"{type(exc).__name__}: {exc}"[:MAX_STDOUT_BYTES],
            "error_line": _script_error_line(exc.__traceback__),
        }
    finally:
        sys.settrace(None)
    return {"status": "ok"}


def main() -> int:
    channel = _Channel()
    try:
        for name in _PRELOAD_MODULES:
            importlib.import_module(name)
        modules = {name: _public_module(name) for name in SAFE_STDLIB_MODULES}
        time.localtime()
        enter_sandbox()
    except Exception as exc:
        channel.send({"ready": False, "error": str(exc)})
        return 1
    channel.send({"ready": True})
    channel.send(_execute(channel.receive(), channel, modules))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
