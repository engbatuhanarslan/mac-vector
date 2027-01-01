"""Read-only local Unix-domain datagram receiver and VSS bridge for ETS2 telemetry (#1302-#1304).

Strict isolation guarantees:
- Local user-private AF_UNIX SOCK_DGRAM socket only (0700 parent directory, 0600 socket file).
- Zero network/TCP/UDP listeners, zero game input, zero installation writes, zero CAN TX,
  and zero synthetic CAN frames injected into CAN Trace or bus monitor.
- Zero third-party runtime dependencies (Python standard library only).
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
import threading
import time
from typing import Any, Callable

PROTOCOL_VERSION = 1
EXPECTED_SOURCE = "eut2"
MAX_DATAGRAM_BYTES = 4096
MAX_HISTORY_SAMPLES = 600
DEFAULT_STALE_TIMEOUT_S = 2.0
SOCKET_FILENAME = "telemetry.sock"
ETS2_WINDOWS_UNAVAILABLE_ERROR = "ETS2 telemetry receiver is not available on Windows yet."

VSS_VEHICLE_SPEED_PATH = "Vehicle.Speed"
VSS_ENGINE_SPEED_PATH = "Vehicle.Powertrain.CombustionEngine.Speed"
SPEED_MPS_TO_KMH = 3.6


def default_ets2_socket_dir() -> Path:
    """Return the default user-private directory for the ETS2 Unix-domain socket."""
    uid = os.getuid() if hasattr(os, "getuid") else 0
    return Path(tempfile.gettempdir()) / f"macvector-ets2-{uid}"


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant not allowed: {token}")


def _validate_non_negative_int(value: Any, field_name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field_name} must be a non-negative integer")
    return value


def _validate_optional_finite_float(value: Any, field_name: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field_name} must be a finite number or null")
    try:
        numeric = float(value)
    except OverflowError as exc:
        raise ValueError(f"{field_name} is out of range") from exc
    if not math.isfinite(numeric):
        raise ValueError(f"{field_name} must be finite")
    return numeric


@dataclass(frozen=True)
class ParsedEts2Datagram:
    """Validated ETS2 telemetry datagram conforming to the #1301 contract."""

    version: int
    source: str
    sequence: int
    paused_simulation_us: int
    timer_restart: bool
    paused: bool
    rpm: float | None
    speed_mps: float | None
    fixture: bool = False


def parse_ets2_datagram(raw: bytes) -> ParsedEts2Datagram:
    """Validate and parse a single raw JSON datagram against the #1301 schema.

    Raises ValueError on any schema, type, size, or finiteness violation.
    """
    if not isinstance(raw, (bytes, bytearray)) or len(raw) == 0:
        raise ValueError("Empty datagram")
    if len(raw) > MAX_DATAGRAM_BYTES:
        raise ValueError(f"Datagram exceeds maximum size of {MAX_DATAGRAM_BYTES} bytes")

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Datagram is not valid UTF-8") from exc

    try:
        payload = json.loads(text, parse_constant=_reject_json_constant)
    except (json.JSONDecodeError, ValueError) as exc:
        raise ValueError(f"Malformed JSON datagram: {exc}") from exc

    if not isinstance(payload, dict):
        raise ValueError("Datagram payload must be a JSON object")

    version = payload.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version != PROTOCOL_VERSION:
        raise ValueError(f"version must equal {PROTOCOL_VERSION}")

    source = payload.get("source")
    if not isinstance(source, str) or source != EXPECTED_SOURCE:
        raise ValueError(f"source must equal {EXPECTED_SOURCE!r}")

    sequence = _validate_non_negative_int(payload.get("sequence"), "sequence")
    paused_simulation_us = _validate_non_negative_int(
        payload.get("paused_simulation_us"), "paused_simulation_us"
    )

    timer_restart = payload.get("timer_restart")
    if not isinstance(timer_restart, bool):
        raise ValueError("timer_restart must be a boolean")

    paused = payload.get("paused")
    if not isinstance(paused, bool):
        raise ValueError("paused must be a boolean")

    if "rpm" not in payload:
        raise ValueError("rpm field is required (float or null)")
    rpm = _validate_optional_finite_float(payload.get("rpm"), "rpm")

    if "speed_mps" not in payload:
        raise ValueError("speed_mps field is required (float or null)")
    speed_mps = _validate_optional_finite_float(payload.get("speed_mps"), "speed_mps")

    fixture_raw = payload.get("fixture", False)
    if not isinstance(fixture_raw, bool):
        raise ValueError("fixture must be a boolean when provided")

    return ParsedEts2Datagram(
        version=version,
        source=source,
        sequence=sequence,
        paused_simulation_us=paused_simulation_us,
        timer_restart=timer_restart,
        paused=paused,
        rpm=rpm,
        speed_mps=speed_mps,
        fixture=fixture_raw,
    )


def _build_signals_dict(
    speed_mps: float | None,
    rpm: float | None,
) -> dict[str, dict[str, Any]]:
    """Build VSS signal snapshot preserving missing values (never substituting 0)."""
    if speed_mps is None:
        speed_entry: dict[str, Any] = {
            "path": VSS_VEHICLE_SPEED_PATH,
            "value": None,
            "raw_mps": None,
            "unit": "km/h",
            "available": False,
        }
    else:
        speed_entry = {
            "path": VSS_VEHICLE_SPEED_PATH,
            "value": speed_mps * SPEED_MPS_TO_KMH,
            "raw_mps": speed_mps,
            "unit": "km/h",
            "available": True,
        }

    if rpm is None:
        rpm_entry: dict[str, Any] = {
            "path": VSS_ENGINE_SPEED_PATH,
            "value": None,
            "unit": "rpm",
            "available": False,
        }
    else:
        rpm_entry = {
            "path": VSS_ENGINE_SPEED_PATH,
            "value": rpm,
            "unit": "rpm",
            "available": True,
        }

    return {
        VSS_VEHICLE_SPEED_PATH: speed_entry,
        VSS_ENGINE_SPEED_PATH: rpm_entry,
    }


def _prepare_private_socket_dir(socket_dir: Path) -> Path:
    """Create and enforce 0700 permissions on the user-private socket directory."""
    if socket_dir.is_symlink():
        raise OSError(f"Refusing to use symlinked ETS2 socket directory: {socket_dir}")
    socket_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(socket_dir, 0o700)
    st = os.lstat(socket_dir)
    if not stat.S_ISDIR(st.st_mode):
        raise OSError(f"ETS2 socket path parent is not a directory: {socket_dir}")
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        raise OSError(f"ETS2 socket directory is not owned by current user: {socket_dir}")
    return socket_dir


def _unlink_socket_if_present(socket_path: Path) -> None:
    """Remove an existing Unix socket file without touching unrelated non-socket files."""
    try:
        st = os.lstat(socket_path)
    except FileNotFoundError:
        return
    if stat.S_ISSOCK(st.st_mode):
        try:
            socket_path.unlink()
        except FileNotFoundError:
            pass
    else:
        raise OSError(f"Refusing to overwrite non-socket file at {socket_path}")


class Ets2TelemetryReceiver:
    """Read-only local AF_UNIX SOCK_DGRAM telemetry receiver and VSS bridge."""

    def __init__(
        self,
        socket_dir: Path | None = None,
        *,
        stale_timeout_s: float = DEFAULT_STALE_TIMEOUT_S,
        max_history: int = MAX_HISTORY_SAMPLES,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if (
            isinstance(stale_timeout_s, bool)
            or not isinstance(stale_timeout_s, (int, float))
            or not math.isfinite(float(stale_timeout_s))
            or float(stale_timeout_s) <= 0.0
        ):
            raise ValueError("stale_timeout_s must be a positive finite number")
        if isinstance(max_history, bool) or not isinstance(max_history, int) or max_history < 1:
            raise ValueError("max_history must be a positive integer")

        self._socket_dir = Path(socket_dir) if socket_dir is not None else default_ets2_socket_dir()
        self._socket_path = self._socket_dir / SOCKET_FILENAME
        self._stale_timeout_s = float(stale_timeout_s)
        self._max_history = max_history
        self._clock: Callable[[], float] = clock if clock is not None else time.monotonic

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None

        self._running = False
        self._error: str | None = None
        self._reset_telemetry_state_locked()

    @property
    def socket_dir(self) -> Path:
        return self._socket_dir

    @property
    def socket_path(self) -> Path:
        return self._socket_path

    @property
    def stale_timeout_s(self) -> float:
        with self._lock:
            return self._stale_timeout_s

    def _reset_telemetry_state_locked(self) -> None:
        self._has_received = False
        self._is_fixture_data = False
        self._source: str | None = None
        self._sequence: int | None = None
        self._segment_id = 0
        self._paused = False
        self._paused_simulation_us: int | None = None
        self._last_active_sim_us: int | None = None
        self._sample_interval_ms: float | None = None
        self._sample_count = 0
        self._dropped_count = 0
        self._last_received_monotonic: float | None = None
        self._last_speed_mps: float | None = None
        self._last_rpm: float | None = None
        self._history: deque[dict[str, Any]] = deque(maxlen=self._max_history)

    def start(self, *, stale_timeout_s: float | None = None) -> dict[str, Any]:
        """Bind the user-private AF_UNIX SOCK_DGRAM socket and start receiving."""
        if stale_timeout_s is not None:
            if (
                isinstance(stale_timeout_s, bool)
                or not isinstance(stale_timeout_s, (int, float))
                or not math.isfinite(float(stale_timeout_s))
                or float(stale_timeout_s) <= 0.0
            ):
                raise ValueError("stale_timeout_s must be a positive finite number")

        with self._lock:
            if stale_timeout_s is not None:
                self._stale_timeout_s = float(stale_timeout_s)
            if self._running:
                return self._snapshot_locked()

            self._error = None
            self._stop_event.clear()

            if sys.platform == "win32":
                self._error = ETS2_WINDOWS_UNAVAILABLE_ERROR
                self._running = False
                return self._snapshot_locked()

            sock: socket.socket | None = None
            try:
                _prepare_private_socket_dir(self._socket_dir)
                _unlink_socket_if_present(self._socket_path)
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
                sock.bind(str(self._socket_path))
                os.chmod(self._socket_path, 0o600)
                sock.settimeout(0.05)
            except OSError as exc:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self._error = f"Failed to bind ETS2 Unix socket: {exc}"
                self._running = False
                return self._snapshot_locked()

            # Fresh receiver lifecycle allows sequence restart from a newly started producer.
            self._sequence = None
            self._last_active_sim_us = None
            self._sock = sock
            self._running = True
            self._thread = threading.Thread(
                target=self._recv_loop,
                name="macvector-ets2-receiver",
                daemon=True,
            )
            self._thread.start()
            return self._snapshot_locked()

    def stop(self) -> dict[str, Any]:
        """Stop the receiver thread, close the socket, and unlink the socket file."""
        with self._lock:
            thread = self._thread
            sock = self._sock
            self._running = False
            self._stop_event.set()
            self._thread = None
            self._sock = None

        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

        try:
            _unlink_socket_if_present(self._socket_path)
        except OSError:
            pass

        with self._lock:
            return self._snapshot_locked()

    def reset(self) -> dict[str, Any]:
        """Clear bounded history, counters, and last-sample state without changing socket binding."""
        with self._lock:
            self._reset_telemetry_state_locked()
            if self._running:
                self._error = None
            return self._snapshot_locked()

    def _recv_loop(self) -> None:
        while not self._stop_event.is_set():
            sock = self._sock
            if sock is None:
                break
            try:
                # Read MAX_DATAGRAM_BYTES + 1 so any oversized datagram is detected and dropped.
                data = sock.recv(MAX_DATAGRAM_BYTES + 1)
            except socket.timeout:
                continue
            except OSError as exc:
                if self._stop_event.is_set():
                    break
                with self._lock:
                    self._error = f"ETS2 socket receive error: {exc}"
                    self._running = False
                break
            self.ingest_datagram(data)

    def ingest_datagram(self, raw: bytes) -> bool:
        """Validate and process one raw datagram. Returns True if accepted, False if dropped."""
        now_mono = self._clock()
        try:
            parsed = parse_ets2_datagram(raw)
        except ValueError:
            with self._lock:
                self._dropped_count += 1
            return False

        with self._lock:
            reconnected = (
                self._has_received
                and self._last_received_monotonic is not None
                and (now_mono - self._last_received_monotonic) > self._stale_timeout_s
            )

            # Enforce monotonic sequence unless timer_restart, reconnect, or fresh start.
            if (
                self._sequence is not None
                and not parsed.timer_restart
                and not reconnected
                and parsed.sequence <= self._sequence
            ):
                self._dropped_count += 1
                return False

            if not self._has_received or parsed.timer_restart or reconnected:
                self._segment_id += 1
                self._sample_interval_ms = None
                self._last_active_sim_us = None if parsed.paused else parsed.paused_simulation_us
            elif parsed.paused:
                self._sample_interval_ms = None
                self._last_active_sim_us = None
            else:
                if (
                    self._last_active_sim_us is not None
                    and parsed.paused_simulation_us >= self._last_active_sim_us
                ):
                    self._sample_interval_ms = (
                        parsed.paused_simulation_us - self._last_active_sim_us
                    ) / 1000.0
                else:
                    self._sample_interval_ms = None
                self._last_active_sim_us = parsed.paused_simulation_us

            self._has_received = True
            self._is_fixture_data = parsed.fixture
            self._source = parsed.source
            self._sequence = parsed.sequence
            self._paused = parsed.paused
            self._paused_simulation_us = parsed.paused_simulation_us
            self._sample_count += 1
            self._last_received_monotonic = now_mono
            self._last_speed_mps = parsed.speed_mps
            self._last_rpm = parsed.rpm

            speed_kmh = (
                parsed.speed_mps * SPEED_MPS_TO_KMH if parsed.speed_mps is not None else None
            )
            self._history.append(
                {
                    "sequence": parsed.sequence,
                    "segment_id": self._segment_id,
                    "paused": parsed.paused,
                    "paused_simulation_us": parsed.paused_simulation_us,
                    "sample_interval_ms": self._sample_interval_ms,
                    "timer_restart": parsed.timer_restart,
                    "is_fixture_data": parsed.fixture,
                    "received_monotonic_s": now_mono,
                    "speed_kmh": speed_kmh,
                    "speed_mps": parsed.speed_mps,
                    "rpm": parsed.rpm,
                }
            )
            return True

    def _compute_state_locked(self, now_mono: float) -> tuple[str, float | None]:
        age_ms: float | None = None
        if self._last_received_monotonic is not None:
            age_s = max(0.0, now_mono - self._last_received_monotonic)
            age_ms = round(age_s * 1000.0, 3)

        if self._error is not None and not self._running:
            return "error", age_ms
        if not self._running:
            return "stopped", age_ms
        if not self._has_received or self._last_received_monotonic is None:
            return "waiting", None
        if (now_mono - self._last_received_monotonic) > self._stale_timeout_s:
            return "disconnected", age_ms
        if self._paused:
            return "paused", age_ms
        return "live", age_ms

    def _snapshot_locked(self) -> dict[str, Any]:
        now_mono = self._clock()
        state, age_ms = self._compute_state_locked(now_mono)
        return {
            "running": self._running,
            "state": state,
            "socket_path": str(self._socket_path),
            "is_fixture_data": self._is_fixture_data,
            "source": self._source,
            "sequence": self._sequence,
            "segment_id": self._segment_id,
            "paused": self._paused,
            "paused_simulation_us": self._paused_simulation_us,
            "sample_interval_ms": self._sample_interval_ms,
            "sample_count": self._sample_count,
            "dropped_count": self._dropped_count,
            "last_received_age_ms": age_ms,
            "signals": _build_signals_dict(self._last_speed_mps, self._last_rpm),
            "history": list(self._history),
            "error": self._error,
        }

    def snapshot(self) -> dict[str, Any]:
        """Return a thread-safe read-only telemetry status snapshot."""
        with self._lock:
            return self._snapshot_locked()
