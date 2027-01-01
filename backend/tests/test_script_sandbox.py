"""Escape and robustness tests for the sandboxed script process."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import time

import pytest

from macvector.automation import runner
from macvector.automation.runner import ReadOnlyScriptContext, run_script, validate_script
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from _platform import REQUIRES_MACOS_SCRIPT_SANDBOX

BACKEND_DIR = Path(__file__).resolve().parents[1]


def _context(**overrides) -> ReadOnlyScriptContext:
    callbacks = {
        "list_channels": lambda: [{"id": "CAN1"}],
        "get_statistics": lambda: {"messages": []},
        "list_logs": lambda: [],
        "iter_log": lambda _name, _channel, _limit: iter(()),
        "decode_frame": lambda *_args: {},
    }
    return ReadOnlyScriptContext(**{**callbacks, **overrides})


def _run(code: str, timeout_s: float = 5.0, **overrides) -> dict:
    return run_script(code, _context(**overrides), timeout_s=timeout_s)


@pytest.mark.parametrize(
    "code",
    [
        "import json\njson.codecs.open({path}).read()",
        "import json\njson.codecs.sys.modules['os'].system('true')",
        "from json import codecs\ncodecs.open({path}).read()",
        "import statistics\nstatistics.sys.modules",
        "import re\nre.enum.sys.modules",
    ],
)
def test_imported_modules_do_not_lead_to_other_modules(code: str, tmp_path: Path) -> None:
    secret = tmp_path / "secret.txt"
    secret.write_text("do-not-read")
    result = _run(code.replace("{path}", repr(str(secret))))
    assert result["status"] == "runtime_error", result
    assert "do-not-read" not in json.dumps(result)


@pytest.mark.skipif(
    sys.platform == "darwin",
    reason="Non-macOS refusal test: macOS has the active script sandbox.",
)
def test_script_is_refused_and_never_executes_without_macos_sandbox() -> None:
    callbacks_called: list[str] = []

    def _spy_channels() -> list[dict]:
        callbacks_called.append("list_channels")
        return [{"id": "CAN1"}]

    result = _run(
        "mv.log('must not execute')\n"
        "mv.emit_metric('ran', 1)\n"
        "mv.emit_alert('info', 'ran')\n"
        "mv.list_channels()\n",
        list_channels=_spy_channels,
    )
    assert result["status"] == "runtime_error", result
    assert "sandbox" in (result["error"] or "").lower()
    assert "macos" in (result["error"] or "").lower()
    assert result["stdout"] == ""
    assert result["metrics"] == []
    assert result["alerts"] == []
    assert callbacks_called == []


@pytest.mark.parametrize("attribute", ["_call", "_log_fn", "_module", "__class__"])
def test_private_attributes_are_blocked(attribute: str) -> None:
    assert validate_script(f"x = mv.{attribute}")["valid"] is False


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_namedtuple_api_stays_available() -> None:
    code = (
        "from collections import namedtuple\n"
        "P = namedtuple('P', 'x y')\n"
        "mv.log(P(1, 2)._replace(x=5)._asdict()['x'])\n"
    )
    result = _run(code)
    assert (result["status"], result["stdout"]) == ("ok", "5\n"), result


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_sandboxed_process_has_no_os_access(tmp_path: Path) -> None:
    """Check the boundary itself, assuming a script already broke out of the Python namespace."""
    secret = tmp_path / "secret.txt"
    secret.write_text("secret")
    probe = f"""
import json, os, socket, sys
sys.path.insert(0, {str(BACKEND_DIR)!r})
from macvector.automation.worker import enter_sandbox
sock = socket.socket()
actions = {{
    "read": lambda: open({str(secret)!r}).read(),
    "list": lambda: os.listdir({str(tmp_path)!r}),
    "write": lambda: open({str(tmp_path / "new.txt")!r}, "w"),
    "delete": lambda: os.unlink({str(secret)!r}),
    "connect": lambda: sock.connect(("127.0.0.1", 9)),
    "bind": lambda: sock.bind(("127.0.0.1", 0)),
    "fork": lambda: os.fork() or os._exit(0),
    "spawn": lambda: os.posix_spawn("/usr/bin/true", ["true"], {{}}),
    "signal": lambda: os.kill(os.getppid(), 0),
}}
enter_sandbox()
outcome = {{}}
for name, action in actions.items():
    try:
        action()
        outcome[name] = "allowed"
    except PermissionError:
        outcome[name] = "denied"
    except OSError as exc:
        outcome[name] = repr(exc)
print(json.dumps(outcome))
"""
    done = subprocess.run([sys.executable, "-I", "-c", probe], capture_output=True, text=True, timeout=30)
    assert done.returncode == 0, done.stderr
    outcome = json.loads(done.stdout)
    assert outcome == {name: "denied" for name in outcome}
    assert len(outcome) == 9
    assert secret.read_text() == "secret"


def test_script_is_refused_when_the_sandbox_cannot_start(monkeypatch: pytest.MonkeyPatch) -> None:
    bootstrap = (
        f"import sys; sys.path.insert(0, {str(BACKEND_DIR)!r}); "
        "from macvector.automation import worker; worker.SANDBOX_PROFILE = b'(broken'; "
        "sys.exit(worker.main())"
    )
    monkeypatch.setattr(runner, "_worker_command", lambda: [sys.executable, "-I", "-c", bootstrap])
    result = _run("mv.log('must not run')")
    assert result["status"] == "runtime_error"
    assert "sandbox could not start" in result["error"]
    assert result["stdout"] == ""


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_child_does_not_inherit_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MACVECTOR_API_TOKEN", "secret-token")
    seen: dict = {}
    real_popen = subprocess.Popen

    def _spy(*args, **kwargs):
        seen.update(kwargs["env"])
        return real_popen(*args, **kwargs)

    monkeypatch.setattr(runner.subprocess, "Popen", _spy)
    assert _run("mv.log(1)")["status"] == "ok"
    assert set(seen) == {"LANG", "LC_CTYPE"}


@REQUIRES_MACOS_SCRIPT_SANDBOX
@pytest.mark.parametrize(
    "code",
    [
        "from collections import Counter\nimport itertools\nCounter(itertools.repeat(1))",
        "while True:\n    try:\n        while True:\n            pass\n    except:\n        pass",
        "import re\nre.match('(a+)+$', 'a' * 60 + 'b')",
    ],
    ids=["c-loop", "swallowed-timeout", "regex"],
)
def test_script_that_ignores_the_deadline_is_killed(code: str) -> None:
    started = time.monotonic()
    result = _run("mv.log('before')\n" + code, timeout_s=0.5)
    assert result["status"] == "timeout", result
    assert result["stdout"] == "before\n"
    assert time.monotonic() - started < 10


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_deadline_also_stops_a_log_scan_in_the_backend(tmp_path: Path) -> None:
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    (recordings / "big.csv").write_text("placeholder")
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=recordings)
    pulled = 0

    def _endless(_path):
        nonlocal pulled
        while True:
            pulled += 1
            yield {"timestamp": 0.0, "channel": "CAN1", "arbitration_id": 1, "data": b""}

    from macvector.logging_io.recorder import BusSessionLogger

    original = BusSessionLogger.iter_log_frames
    BusSessionLogger.iter_log_frames = staticmethod(_endless)
    try:
        result = coordinator.run_automation_script(
            code="for f in mv.iter_log('big.csv', channel='CAN2'):\n    pass", timeout_s=0.5
        )
    finally:
        BusSessionLogger.iter_log_frames = original
    assert result["status"] == "timeout", result
    assert pulled > 0


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_log_frames_arrive_complete_and_in_order() -> None:
    def _frames(_name, _channel, limit):
        return ({"n": n} for n in range(limit))

    code = (
        "frames = [f['n'] for f in mv.iter_log('x', limit=1000)]\n"
        "mv.log(frames == list(range(1000)))\n"
        "both = zip(mv.iter_log('x', limit=3), mv.iter_log('x', limit=1203))\n"
        "mv.log([(a['n'], b['n']) for a, b in both])\n"
        "mv.log(sum(1 for _ in mv.iter_log('x', limit=1203)))\n"
    )
    result = _run(code, iter_log=_frames)
    assert result["status"] == "ok", result
    assert result["stdout"] == "True\n[(0, 0), (1, 1), (2, 2)]\n1203\n"


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_backend_errors_keep_their_type_in_the_script() -> None:
    def _missing(_name, _channel, _limit):
        raise FileNotFoundError("Recording not found: x.csv")
        yield

    code = (
        "try:\n    list(mv.iter_log('x.csv'))\n"
        "except FileNotFoundError as exc:\n    mv.log(exc)\n"
        "mv.emit_alert('loud', 'x')\n"
    )
    result = _run(code, iter_log=_missing)
    assert result["stdout"] == "Recording not found: x.csv\n"
    assert result["error"] == "ValueError: Alert severity must be 'info', 'warn', or 'error'"
    assert result["error_line"] == 5


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_standard_library_works_inside_the_sandbox() -> None:
    code = """
import collections, datetime, decimal, fractions, functools, itertools, json, math, re, statistics
stamp = datetime.datetime.strptime("2026-01-02", "%Y-%m-%d")
mv.log(stamp.strftime("%A"))
mv.log(datetime.datetime.fromtimestamp(1767225600).isoformat())
mv.log(datetime.datetime.utcnow().year > 2000)
mv.log(collections.Counter("aab").most_common(1))
mv.log(statistics.NormalDist(0, 1).cdf(0) + float(decimal.Decimal("1.5")))
mv.log(re.findall("[a-z]+", "ab cd"))
mv.log("ş".encode("utf-16-le").hex() + "é".encode("latin-1").hex())
mv.log(functools.reduce(lambda a, b: a + b, itertools.islice(itertools.count(), 4)))
mv.log(fractions.Fraction(1, 3) + 1)
mv.log(math.floor(statistics.median([1, 2, 9])))
"""
    from datetime import datetime

    result = _run(code)
    assert result["status"] == "ok", result
    assert result["stdout"].splitlines() == [
        "Friday",
        datetime.fromtimestamp(1767225600).isoformat(),
        "True",
        "[('a', 2)]",
        "2.0",
        "['ab', 'cd']",
        "5f01e9",
        "6",
        "4/3",
        "2",
    ]


@REQUIRES_MACOS_SCRIPT_SANDBOX
def test_output_limits_and_non_finite_metrics() -> None:
    code = (
        "for i in range(500):\n    mv.emit_metric('m', i)\n    mv.emit_alert('info', 'a')\n"
        "print('ş' * 100000)\n"
    )
    result = _run(code)
    assert len(result["metrics"]) == 200 and len(result["alerts"]) == 200
    assert result["truncated"] is True
    assert len(result["stdout"].encode()) <= runner.MAX_STDOUT_BYTES
    nan = _run("mv.emit_metric('n', float('nan'))")
    assert nan["metrics"] == [{"name": "n", "value": "nan", "unit": ""}]


def test_statistics_survive_the_process_boundary(tmp_path: Path) -> None:
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    context = coordinator.build_read_only_script_context()
    for value in (context.list_channels(), context.get_statistics()):
        assert json.loads(json.dumps(value)) == value

