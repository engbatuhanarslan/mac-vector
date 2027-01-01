"""Multi-Channel Asynchronous CAN Bus Manager, Transmit Scheduler, and Frame Pipeline."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
import inspect
import json
import math
from pathlib import Path
import threading
import time
import re
from typing import Any, Callable
import uuid

import can

from ..automation.runner import (
    MAX_LOG_ITER_FRAMES,
    ReadOnlyScriptContext,
    ScriptStore,
    run_script,
)
from ..dbc.discovery import DEFAULT_DISCOVERY_MAX_SAMPLES, discover_message_signals
from ..dbc.engine import DbcEngine
from ..j1939 import decoder as j1939
from ..j1939.decoder import J1939TransportReassembler
from ..logging_io.comparison import compare
from ..logging_io.pdf_report import generate_pdf_report_from_log
from ..logging_io.recorder import BusSessionLogger, OfflineLogReplayer
from ..logging_io.recording_reader import iter_frames
from ..logging_io.j1939_diagnostics import (
    DEFAULT_MAX_FAULTS as DEFAULT_J1939_MAX_FAULTS,
    DEFAULT_MAX_FRAMES as DEFAULT_J1939_MAX_FRAMES,
    DEFAULT_MAX_TIMELINE_EVENTS,
    analyze_j1939_log,
)
from ..logging_io.cycle_checks import DEFAULT_CYCLE_TOLERANCE_PCT
from ..logging_io.traffic_analysis import (
    DEFAULT_BUCKET_COUNT,
    DEFAULT_MAX_ANOMALIES,
    DEFAULT_MAX_FRAMES as DEFAULT_TRAFFIC_MAX_FRAMES,
    analyze_traffic_log,
)
from ..logging_io.uds import DEFAULT_MAX_FRAMES, DEFAULT_MAX_RECORDS, inspect_uds_log
from ..models import (
    CanFrameRecord,
    ChannelConfig,
    ChannelStats,
    J1939FrameInfo,
    LoggingPdfReportRequest,
    LoggingTriggerConfig,
    LoggingTriggerState,
    TransmitConfirmation,
    TransmitJobInfo,
    TransmitPayload,
    TransmitRequest,
    TxMessage,
    TxMessageDraft,
)
from ..project import CURRENT_PROJECT_VERSION, EmbeddedDbc, Project
from ..protocol_base import BusProtocolFamily, BusTransport, RawBusEvent
from ..sim.traffic import AutomotiveTrafficSimulator
from ..timing import sleep_for, sleep_until
from .hardware import CAN_FD_SUPPORTED_INTERFACES as _CAN_FD_SUPPORTED_INTERFACES
from .monitor import LiveBusMonitor
from .pcan_driver import (
    PCAN_CLOSE_TIMEOUT_S,
    PCAN_OPEN_TIMEOUT_S,
    PcanOpen,
    close_pcan_bus,
)
from .rx_clock import RxClock
from .tx_confirmation import CONFIRMATION_TTL_S, UNCONFIRMED_INTERFACES, TxConfirmations


def _format_ascii(data: bytes) -> str:
    return "".join(chr(b) if 32 <= b <= 126 else "." for b in data)


def _sanitize_json_value(obj: Any) -> Any:
    """Recursively replace non-finite floats with None so valid JSON is always emitted."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _sanitize_json_value(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_json_value(v) for v in obj]
    if isinstance(obj, tuple):
        return [_sanitize_json_value(v) for v in obj]
    return obj


# PCAN-Basic status bitmask constants (avoiding runtime dependency on PCANBasic)
_PCAN_ERROR_OK = 0x00000
_PCAN_ERROR_XMTFULL = 0x00001
_PCAN_ERROR_OVERRUN = 0x00002
_PCAN_ERROR_BUSLIGHT = 0x00004
_PCAN_ERROR_BUSHEAVY = 0x00008
_PCAN_ERROR_BUSOFF = 0x00010
_PCAN_ERROR_QOVERRUN = 0x00040
_PCAN_ERROR_QXMTFULL = 0x00080
_PCAN_ERROR_NODRIVER = 0x00200
_PCAN_ERROR_ILLHW = 0x01400
_PCAN_ERROR_ILLNET = 0x01800
_PCAN_ERROR_ILLCLIENT = 0x01C00
_PCAN_ERROR_BUSPASSIVE = 0x40000
_PCAN_ERROR_INITIALIZE = 0x4000000

_PCAN_INVALID_HANDLES = {_PCAN_ERROR_ILLHW, _PCAN_ERROR_ILLNET, _PCAN_ERROR_ILLCLIENT}

_LISTEN_ONLY_INTERFACES = {"pcan", "virtual"}


def _validate_can_fd(cfg: ChannelConfig) -> None:
    if cfg.fd and cfg.interface not in _CAN_FD_SUPPORTED_INTERFACES:
        raise ValueError(
            f"CAN FD is not supported on interface '{cfg.interface}'. "
            f"Supported CAN FD interfaces: {', '.join(sorted(_CAN_FD_SUPPORTED_INTERFACES))}."
        )

_PCAN_FD_CLOCK_HZ = 80_000_000
_PCAN_FD_MAX_NOM_BITRATE = 1_000_000
_PCAN_FD_MAX_DATA_BITRATE = 12_000_000
_PCAN_FD_DEFAULT_SAMPLE_POINT = 80.0
_PCAN_FD_MAX_REL_BITRATE_ERROR = 0.005


def build_pcan_fd_timing(bitrate: int, data_bitrate: int) -> can.BitTimingFd:
    """Build and validate a python-can BitTimingFd for PEAK PCAN-USB FD (80 MHz clock)."""
    if bitrate <= 0 or data_bitrate <= 0:
        raise ValueError(
            f"Unsupported PCAN CAN FD bitrates ({bitrate}/{data_bitrate}): bitrates must be positive."
        )
    if bitrate > _PCAN_FD_MAX_NOM_BITRATE:
        raise ValueError(
            f"Unsupported PCAN CAN FD nominal bitrate {bitrate}: must be <= {_PCAN_FD_MAX_NOM_BITRATE} bit/s."
        )
    if data_bitrate < bitrate:
        raise ValueError(
            f"Unsupported PCAN CAN FD bitrates: data_bitrate ({data_bitrate}) "
            f"must be >= nominal bitrate ({bitrate})."
        )
    if data_bitrate > _PCAN_FD_MAX_DATA_BITRATE:
        raise ValueError(
            f"Unsupported PCAN CAN FD data_bitrate {data_bitrate}: must be <= {_PCAN_FD_MAX_DATA_BITRATE} bit/s."
        )

    try:
        timing = can.BitTimingFd.from_sample_point(
            f_clock=_PCAN_FD_CLOCK_HZ,
            nom_bitrate=bitrate,
            nom_sample_point=_PCAN_FD_DEFAULT_SAMPLE_POINT,
            data_bitrate=data_bitrate,
            data_sample_point=_PCAN_FD_DEFAULT_SAMPLE_POINT,
        )
    except ValueError as exc:
        raise ValueError(
            f"Unsupported PCAN CAN FD bitrate combination ({bitrate}/{data_bitrate} bit/s at 80 MHz): {exc}"
        ) from exc

    nom_err = abs(timing.nom_bitrate - bitrate) / bitrate
    data_err = abs(timing.data_bitrate - data_bitrate) / data_bitrate
    if nom_err > _PCAN_FD_MAX_REL_BITRATE_ERROR or data_err > _PCAN_FD_MAX_REL_BITRATE_ERROR:
        raise ValueError(
            f"Unsupported PCAN CAN FD bitrate combination ({bitrate}/{data_bitrate} bit/s): "
            f"closest achievable at 80 MHz is {timing.nom_bitrate}/{timing.data_bitrate} bit/s."
        )

    # Validate PCAN-FD controller register limits
    if not (
        1 <= timing.nom_brp <= 1024
        and 1 <= timing.nom_tseg1 <= 256
        and 1 <= timing.nom_tseg2 <= 128
        and 1 <= timing.nom_sjw <= 128
        and 1 <= timing.data_brp <= 1024
        and 1 <= timing.data_tseg1 <= 32
        and 1 <= timing.data_tseg2 <= 16
        and 1 <= timing.data_sjw <= 16
    ):
        raise ValueError(
            f"Unsupported PCAN CAN FD bitrate combination ({bitrate}/{data_bitrate} bit/s): "
            "computed bit timing exceeds PCAN-FD register limits."
        )

    return timing


def _validate_listen_only(cfg: ChannelConfig) -> None:
    if cfg.listen_only and cfg.interface not in _LISTEN_ONLY_INTERFACES:
        raise ValueError(
            f"listen_only is only supported on 'pcan' and 'virtual' interfaces, not '{cfg.interface}'"
        )


def _ensure_pcan_listen_only_supported() -> None:
    try:
        from can.interfaces.pcan.pcan import PcanBus
    except Exception as exc:
        raise RuntimeError(f"PCAN listen_only unsupported: cannot import PcanBus ({exc})") from exc
    params = inspect.signature(PcanBus.__init__).parameters
    if "listen_only" not in params:
        raise RuntimeError(
            "Installed python-can PcanBus.__init__ does not declare listen_only support"
        )


def _is_pcan_loss_status(status_code: int) -> bool:
    # HWINUSE and NETINUSE share bits with the invalid-handle codes.
    return (bool(status_code & (_PCAN_ERROR_INITIALIZE | _PCAN_ERROR_NODRIVER))
            or (status_code & _PCAN_ERROR_ILLCLIENT) in _PCAN_INVALID_HANDLES)


def _is_disconnect_exception(exc: Exception) -> bool:
    lower = (str(exc) or "").lower()
    return any(
        tok in lower
        for tok in (
            "not connected",
            "disconnected",
            "closed",
            "shutdown",
            "uninitialized",
            "initialize",
            "illhw",
            "illnet",
            "illclient",
            "unplugged",
            "no such device",
            "device not found",
        )
    )

_STATUS_POLL_INTERVAL_S = 0.5
_STATUS_POLL_MIN_GAP_S = 0.25
_CYCLIC_TX_MAX_CONSECUTIVE_FAILURES = 3
_CYCLIC_TX_BACKOFF_SCHEDULE_S = (0.1, 0.25, 0.5)


def _decode_pcan_status(status_code: int) -> tuple[str | None, bool]:
    """Decode a PCAN bus.status() bitmask into (warning_message, is_bus_off)."""
    if status_code == _PCAN_ERROR_OK:
        return None, False

    flags: list[str] = []
    is_bus_off = bool(status_code & _PCAN_ERROR_BUSOFF)
    if is_bus_off:
        flags.append("BUSOFF")
    if status_code & _PCAN_ERROR_BUSHEAVY:
        flags.append("BUSHEAVY")
    if status_code & _PCAN_ERROR_BUSPASSIVE:
        flags.append("BUSPASSIVE")
    if status_code & _PCAN_ERROR_BUSLIGHT:
        flags.append("BUSLIGHT")
    if status_code & _PCAN_ERROR_QXMTFULL:
        flags.append("QXMTFULL")
    if status_code & _PCAN_ERROR_XMTFULL:
        flags.append("XMTFULL")
    if status_code & _PCAN_ERROR_QOVERRUN:
        flags.append("QOVERRUN")
    if status_code & _PCAN_ERROR_OVERRUN:
        flags.append("OVERRUN")

    if not flags:
        return f"PCAN bus warning (0x{status_code:X})", False

    summary = ", ".join(flags)
    if is_bus_off:
        return f"PCAN {summary}: controller bus-off (check wiring, bitrate, and peer)", True
    if status_code & _PCAN_ERROR_BUSHEAVY:
        return f"PCAN {summary}: bus error (no ACK from peer or termination/bitrate issue)", False
    return f"PCAN {summary}", False


def _classify_tx_error(exc: Exception, bus_status: int | None = None) -> tuple[str, str]:
    """Classify a transmit error as ('transient' | 'hard', actionable_reason)."""
    msg = str(exc).strip() or exc.__class__.__name__
    lower = msg.lower()

    if (bus_status is not None and (bus_status & _PCAN_ERROR_BUSOFF)) or any(
        tok in lower for tok in ("busoff", "bus-off", "bus off")
    ):
        return "hard", f"Bus-off error: {msg}"

    if any(
        tok in lower
        for tok in (
            "not connected",
            "disconnected",
            "closed",
            "shutdown",
            "uninitialized",
            "initialize",
            "illhw",
            "illnet",
            "no such device",
        )
    ):
        return "hard", f"Channel disconnected or unavailable: {msg}"

    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)) or any(
        tok in lower
        for tok in (
            "qxmtfull",
            "xmtfull",
            "queue full",
            "tx queue",
            "transmit queue",
            "buffer full",
            "no buffer space",
            "timeout",
            "timed out",
            "would block",
            "try again",
            "busy",
        )
    ):
        return "transient", f"Transmit queue full or timed out: {msg}"

    return "hard", f"Transmit failed: {msg}"


def _loop_supports_add_reader(loop: asyncio.AbstractEventLoop, fd: int) -> bool:
    """Return True if ``loop.add_reader`` works for ``fd`` (False on Windows ProactorEventLoop)."""
    if type(loop).add_reader is asyncio.BaseEventLoop.add_reader:
        return False
    try:
        loop.add_reader(fd, lambda: None)
    except NotImplementedError:
        return False
    loop.remove_reader(fd)
    return True


def _no_fileno() -> int:
    raise NotImplementedError("Event loop does not support add_reader")


def _create_notifier(
    bus: can.BusABC,
    reader: can.AsyncBufferedReader,
    loop: asyncio.AbstractEventLoop,
) -> can.Notifier:
    """Create a stock python-can Notifier, using its thread reader when add_reader is unavailable."""
    try:
        fd = bus.fileno()
    except NotImplementedError:
        fd = -1

    if fd >= 0 and not _loop_supports_add_reader(loop, fd):
        had_attr = "fileno" in bus.__dict__
        orig_fileno = bus.__dict__.get("fileno")
        bus.fileno = _no_fileno  # type: ignore[method-assign]
        try:
            return can.Notifier(bus, [reader], timeout=0.2, loop=loop)
        finally:
            if had_attr:
                bus.__dict__["fileno"] = orig_fileno
            else:
                bus.__dict__.pop("fileno", None)

    return can.Notifier(bus, [reader], timeout=0.2, loop=loop)


class PythonCanChannelTransport(BusTransport):
    """python-can backed implementation of BusTransport using AsyncBufferedReader."""

    def __init__(self, config: ChannelConfig) -> None:
        self.config = config
        self.protocol_family = (
            BusProtocolFamily.J1939
            if config.protocol_hint == "j1939"
            else (BusProtocolFamily.CAN_FD if config.fd else BusProtocolFamily.CAN)
        )
        self._bus: can.BusABC | None = None
        self._bus_lock = threading.RLock()
        self._notifier: can.Notifier | None = None
        self._reader: can.AsyncBufferedReader | None = None
        self._rx_task: asyncio.Task[None] | None = None
        self._callback: Callable[[RawBusEvent], None] | None = None
        self._sim: AutomotiveTrafficSimulator | None = None
        self._opening: PcanOpen | None = None
        self._rx_clock = RxClock()

    def set_receive_callback(self, callback: Callable[[RawBusEvent], None]) -> None:
        self._callback = callback

    async def connect(self) -> None:
        _validate_listen_only(self.config)
        _validate_can_fd(self.config)
        loop = asyncio.get_running_loop()
        kwargs: dict[str, Any] = {
            "interface": self.config.interface,
            "channel": self.config.hardware_channel,
        }
        if self.config.interface == "virtual":
            kwargs["receive_own_messages"] = False
            if self.config.fd:
                kwargs["protocol"] = can.CanProtocol.CAN_FD
        elif self.config.interface == "udp_multicast":
            kwargs["fd"] = self.config.fd
        elif self.config.interface == "pcan" and self.config.fd:
            kwargs["fd"] = True
            kwargs["timing"] = build_pcan_fd_timing(
                self.config.bitrate, self.config.data_bitrate
            )
            if self.config.listen_only:
                _ensure_pcan_listen_only_supported()
                kwargs["listen_only"] = True
        else:
            kwargs["bitrate"] = self.config.bitrate
            if self.config.fd:
                kwargs["fd"] = True
                kwargs["data_bitrate"] = self.config.data_bitrate
            if self.config.interface == "pcan" and self.config.listen_only:
                _ensure_pcan_listen_only_supported()
                kwargs["listen_only"] = True

        if self.config.interface == "pcan":
            self._opening = PcanOpen(lambda: can.Bus(**kwargs))
            try:
                bus = await self._opening.wait(PCAN_OPEN_TIMEOUT_S)
            finally:
                self._opening = None
        else:
            bus = can.Bus(**kwargs)
        with self._bus_lock:
            self._bus = bus
        self._reader = can.AsyncBufferedReader()
        self._notifier = _create_notifier(bus, self._reader, loop)
        self._rx_task = asyncio.create_task(self._consume_loop())

        if (
            self.config.interface == "virtual"
            and not self.config.listen_only
            and self.config.simulator_profile != "none"
        ):
            self._sim = AutomotiveTrafficSimulator(
                virtual_channel=self.config.hardware_channel,
                profile=self.config.simulator_profile,  # type: ignore[arg-type]
            )
            await self._sim.start()

    def cancel_connect(self) -> None:
        """End a connect() that waits for the PCAN driver."""
        if self._opening is not None:
            self._opening.abandon()

    async def _consume_loop(self) -> None:
        assert self._reader is not None
        while True:
            try:
                msg: can.Message = await self._reader.get_message()
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(0.02)
                continue

            if self._callback is not None:
                self._callback(
                    RawBusEvent(
                        protocol=self.protocol_family,
                        channel=self.config.id,
                        timestamp=self._rx_clock.to_wall_time(msg.timestamp, time.time()),
                        direction="Rx",
                        identifier=int(msg.arbitration_id),
                        payload=bytes(msg.data),
                        is_extended=bool(msg.is_extended_id),
                        is_fd=bool(getattr(msg, "is_fd", False)),
                        is_remote=bool(msg.is_remote_frame),
                        is_error=bool(msg.is_error_frame),
                        metadata={"bitrate_switch": bool(getattr(msg, "bitrate_switch", False)),
                                  "error_state_indicator": bool(getattr(msg, "error_state_indicator", False))},
                    )
                )

    def send_frame_wire(
        self,
        arbitration_id: int,
        data: bytes,
        is_extended: bool = False,
        is_fd: bool = False,
        is_remote: bool = False,
    ) -> RawBusEvent:
        """Thread-safe wire-level CAN send guarded against concurrent disconnect()."""
        if self.config.listen_only:
            raise RuntimeError(
                f"Channel '{self.config.id}' is in listen-only mode; transmit is disabled"
            )
        with self._bus_lock:
            if self._bus is None:
                raise RuntimeError(f"Channel {self.config.id} is not connected")
            ts = time.time()
            msg = can.Message(
                arbitration_id=arbitration_id,
                data=data,
                is_extended_id=is_extended,
                is_fd=is_fd,
                is_remote_frame=is_remote,
                timestamp=ts,
            )
            self._bus.send(msg)
        return RawBusEvent(
            protocol=self.protocol_family,
            channel=self.config.id,
            timestamp=ts,
            direction="Tx",
            identifier=arbitration_id,
            payload=data,
            is_extended=is_extended,
            is_fd=is_fd,
            is_remote=is_remote,
            is_error=False,
        )

    async def send_frame(
        self,
        arbitration_id: int,
        data: bytes,
        is_extended: bool = False,
        is_fd: bool = False,
        is_remote: bool = False,
    ) -> None:
        evt = self.send_frame_wire(
            arbitration_id=arbitration_id,
            data=data,
            is_extended=is_extended,
            is_fd=is_fd,
            is_remote=is_remote,
        )
        if self._callback is not None:
            self._callback(evt)

    def poll_bus_status(self) -> int | None:
        """Query public bus.status() for PCAN channels."""
        if self.config.interface != "pcan":
            return None
        with self._bus_lock:
            if self._bus is None:
                return None
            status_fn = getattr(self._bus, "status", None)
            if not callable(status_fn):
                return None
            code = status_fn()
        return int(code) if code is not None else None

    async def disconnect(self) -> None:
        if self._sim is not None:
            await self._sim.stop()
            self._sim = None
        if self._rx_task is not None:
            self._rx_task.cancel()
            await asyncio.gather(self._rx_task, return_exceptions=True)
            self._rx_task = None
        if self._notifier is not None:
            try:
                self._notifier.stop()
            except Exception:
                pass
            self._notifier = None
        pcan_bus: can.BusABC | None = None
        with self._bus_lock:
            if self.config.interface == "pcan":
                pcan_bus, self._bus = self._bus, None
            elif self._bus is not None:
                try:
                    self._bus.shutdown()
                except Exception:
                    pass
                self._bus = None
        if pcan_bus is not None:
            await close_pcan_bus(pcan_bus, PCAN_CLOSE_TIMEOUT_S)


@dataclass
class _WindowCounter:
    """Sliding 1-second bit & frame counter for accurate Bus Load % and FPS."""

    samples: deque[tuple[float, int]] = field(default_factory=deque)

    def add(self, now: float, bits_on_wire: int) -> None:
        self.samples.append((now, bits_on_wire))
        self._discard_old(now)

    def _discard_old(self, now: float) -> None:
        cutoff = now - 1.0
        while self.samples and self.samples[0][0] < cutoff:
            self.samples.popleft()

    def prune(self, now: float) -> tuple[int, int]:
        self._discard_old(now)
        total_frames = len(self.samples)
        total_bits = sum(b for _, b in self.samples)
        return total_frames, total_bits


@dataclass
class _PeriodicTxTask:
    info: TransmitJobInfo
    payload: bytes
    task: asyncio.Task[None] | None = None
    rust_job: Any = None


class WorkspaceSessionCoordinator:
    """Central automotive workspace engine coordinating channels, DBCs, J1939 TP, TX, and Logging."""

    def __init__(
        self,
        sample_dbc_dir: str | Path,
        recordings_dir: str | Path,
        scripts_dir: str | Path | None = None,
    ) -> None:
        self.sample_dbc_dir = Path(sample_dbc_dir)
        self.dbc_engine = DbcEngine()
        self.tp_reassembler = J1939TransportReassembler()
        self.logger = BusSessionLogger(recordings_dir=recordings_dir)
        resolved_scripts = (
            Path(scripts_dir)
            if scripts_dir is not None
            else (self.logger.recordings_dir.parent / "automation_scripts")
        )
        self.script_store = ScriptStore(scripts_dir=resolved_scripts)
        self.replayer = OfflineLogReplayer(emit_callback=self._on_replayed_frame)

        # Preload sample EV Powertrain and SAE J1939 DBCs out-of-the-box
        ev_dbc = self.sample_dbc_dir / "powertrain_ev.dbc"
        j1939_dbc = self.sample_dbc_dir / "j1939_heavy_duty.dbc"
        ev_id = "dbc_powertrain_ev"
        j1939_id = "dbc_j1939_heavy_duty"
        if ev_dbc.exists():
            self.dbc_engine.load_dbc_file(ev_dbc, dbc_id=ev_id)
        if j1939_dbc.exists():
            self.dbc_engine.load_dbc_file(j1939_dbc, dbc_id=j1939_id)

        self.channels: dict[str, ChannelConfig] = {
            "CAN1": ChannelConfig(
                id="CAN1",
                enabled=True,
                interface="virtual",
                hardware_channel="vcan_bus_1",
                bitrate=500000,
                fd=False,
                protocol_hint="can",
                dbc_ids=[ev_id] if ev_dbc.exists() else [],
                simulator_profile="ev_powertrain",
            ),
            "CAN2": ChannelConfig(
                id="CAN2",
                enabled=True,
                interface="virtual",
                hardware_channel="vcan_j1939",
                bitrate=250000,
                fd=False,
                protocol_hint="j1939",
                dbc_ids=[j1939_id] if j1939_dbc.exists() else [],
                simulator_profile="j1939_fleet",
            ),
        }
        self.stats: dict[str, ChannelStats] = {
            "CAN1": ChannelStats(id="CAN1"),
            "CAN2": ChannelStats(id="CAN2"),
        }
        self._transports: dict[str, PythonCanChannelTransport] = {}
        self._counters: dict[str, _WindowCounter] = {
            "CAN1": _WindowCounter(),
            "CAN2": _WindowCounter(),
        }
        self.tx_messages: dict[str, TxMessage] = {}
        self._tx_jobs: dict[str, _PeriodicTxTask] = {}
        self._tx_confirmations = TxConfirmations()
        self.bus_monitor = LiveBusMonitor()
        self._status_poll_task: asyncio.Task[None] | None = None
        self._last_status_poll_ts: dict[str, float] = {}
        self._last_bus_warning: dict[str, str | None] = {}
        self._bus_off_channels: set[str] = set()
        self._disconnect_tasks: dict[str, asyncio.Task[None]] = {}
        self._reconnecting: set[str] = set()
        self._measurement_gen = 0
        # Opening a PCAN channel waits for its driver, so a start and a stop can overlap.
        self._measurement_lock = asyncio.Lock()
        self._connecting: set[PythonCanChannelTransport] = set()
        self._stop_count = 0
        self.starting = False

        self.running = False
        self._measurement_t0 = time.time()
        self._seq = 0
        self._last_ts_by_key: dict[tuple[str, int, bool], float] = {}
        self._recent_frames: deque[CanFrameRecord] = deque(maxlen=4000)
        self._ws_queues: set[asyncio.Queue[CanFrameRecord]] = set()
        self._ws_raw_queues: set[asyncio.Queue[str | CanFrameRecord]] = set()
        self._stream_dropped: int = 0
        self._trigger_state = LoggingTriggerState()
        self._trigger_prev_value: float | None = None

    def subscribe(self) -> asyncio.Queue[CanFrameRecord]:
        q: asyncio.Queue[CanFrameRecord] = asyncio.Queue(maxsize=4096)
        self._ws_queues.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[CanFrameRecord]) -> None:
        self._ws_queues.discard(q)

    def subscribe_ws(self) -> asyncio.Queue[str | CanFrameRecord]:
        """Dedicated WebSocket stream queue carrying pre-serialized JSON frames when Rust is active."""
        q: asyncio.Queue[str | CanFrameRecord] = asyncio.Queue(maxsize=4096)
        self._ws_raw_queues.add(q)
        return q

    def unsubscribe_ws(self, q: asyncio.Queue[str | CanFrameRecord]) -> None:
        self._ws_raw_queues.discard(q)

    def build_ws_packet_json(
        self,
        msg_type: str,
        frames: list[str | CanFrameRecord],
        *,
        server_time: float | None = None,
    ) -> str:
        """Assemble a complete WebSocket snapshot or frame_batch JSON payload."""
        now_ts = time.time() if server_time is None else server_time
        stats = self.get_status_snapshot()
        native_pack = getattr(j1939._rust_core, "pack_ws_batch", None)
        if callable(native_pack):
            try:
                return native_pack(msg_type, now_ts, stats, frames)
            except Exception:
                pass
        dumped = [
            json.loads(f) if isinstance(f, str) else f.model_dump()
            for f in frames
        ]
        payload = {
            "type": msg_type,
            "server_time": now_ts if math.isfinite(now_ts) else None,
            "stats": stats,
            "frames": dumped,
        }
        try:
            return json.dumps(payload, allow_nan=False)
        except ValueError:
            return json.dumps(_sanitize_json_value(payload), allow_nan=False)

    def build_ws_snapshot_json(self, limit: int = 150) -> str:
        return self.build_ws_packet_json("snapshot", self.get_recent_frames(limit=limit))

    def get_recent_frames(self, limit: int = 400) -> list[CanFrameRecord]:
        items = list(self._recent_frames)
        return items[-limit:]

    def discover_dbc_signals(
        self,
        dbc_id: str,
        frame_id: int,
        channel: str,
        max_samples: int = DEFAULT_DISCOVERY_MAX_SAMPLES,
    ) -> dict[str, Any]:
        """Read-only signal discovery from bounded observed RX frames."""
        if channel not in self.channels:
            raise ValueError(f"Channel '{channel}' is not configured")
        loaded = self.dbc_engine.get_loaded(dbc_id)
        if loaded is None:
            raise KeyError(f"Unknown DBC ID: {dbc_id}")
        msg = loaded.frame_index.get(frame_id)
        if msg is None:
            raise KeyError(f"Message 0x{frame_id:X} not found in {loaded.filename}")
        return discover_message_signals(
            dbc_id=dbc_id,
            message=msg,
            channel=channel,
            frames=list(self._recent_frames),
            max_samples=max_samples,
        )

    def upsert_channel(self, cfg: ChannelConfig) -> ChannelConfig:
        _validate_listen_only(cfg)
        self.channels[cfg.id] = cfg
        if cfg.id not in self.stats:
            self.stats[cfg.id] = ChannelStats(id=cfg.id)
        if cfg.id not in self._counters:
            self._counters[cfg.id] = _WindowCounter()
        return cfg

    def remove_dbc(self, dbc_id: str) -> bool:
        removed = self.dbc_engine.remove_database(dbc_id)
        if removed:
            for ch in self.channels.values():
                ch.dbc_ids = [d for d in ch.dbc_ids if d != dbc_id]
        return removed

    async def _connect(self, transport: PythonCanChannelTransport) -> None:
        self._connecting.add(transport)
        try:
            await transport.connect()
        finally:
            self._connecting.discard(transport)

    def cancel_start(self) -> None:
        """Give up a start or reconnect in progress. What is already open stays for stop_measurement()."""
        self._stop_count += 1
        for transport in list(self._connecting):
            transport.cancel_connect()

    async def start_measurement(self) -> dict[str, Any]:
        stop_count = self._stop_count
        async with self._measurement_lock:
            if self.running or self._stop_count != stop_count:
                return self.get_status_snapshot()
            self.starting = True
            try:
                return await self._open_channels(stop_count)
            finally:
                self.starting = False

    async def _open_channels(self, stop_count: int) -> dict[str, Any]:
        self._measurement_gen += 1
        self._measurement_t0 = time.time()
        self._seq = 0
        self._last_ts_by_key.clear()
        self._recent_frames.clear()
        self._stream_dropped = 0
        self._last_status_poll_ts.clear()
        self._last_bus_warning.clear()
        self._bus_off_channels.clear()
        self.bus_monitor.reset()
        self.tp_reassembler.reset()
        self._trigger_prev_value = None

        for ch_id, cfg in list(self.channels.items()):
            self._counters[ch_id] = _WindowCounter()
            st = ChannelStats(id=ch_id)
            self.stats[ch_id] = st
            if not cfg.enabled:
                continue
            transport = PythonCanChannelTransport(cfg)
            transport.set_receive_callback(self._handle_raw_event)
            try:
                await self._connect(transport)
                self._transports[ch_id] = transport
                st.status = "connected"
            except Exception as exc:
                await transport.disconnect()
                if self._stop_count != stop_count:
                    return self.get_status_snapshot()
                st.status = "error"
                st.error_message = str(exc)
                st.error_count += 1
                self.bus_monitor.record_error(ch_id, f"Connect failed: {exc}")
            if self._stop_count != stop_count:
                # The stop that came in between closes the channels opened so far.
                return self.get_status_snapshot()

        self.running = True
        self._poll_connected_bus_statuses(force=True)
        self._status_poll_task = asyncio.create_task(self._status_poll_loop())
        return self.get_status_snapshot()

    async def stop_measurement(self) -> dict[str, Any]:
        self._measurement_gen += 1
        self._tx_confirmations.clear()
        self.running = False
        self.cancel_start()
        async with self._measurement_lock:
            return await self._close_channels()

    async def _close_channels(self) -> dict[str, Any]:
        if self._status_poll_task is not None:
            self._status_poll_task.cancel()
            await asyncio.gather(self._status_poll_task, return_exceptions=True)
            self._status_poll_task = None

        for job_id in list(self._tx_jobs.keys()):
            await self.stop_transmit_job(job_id)

        pending_disconnects = list(self._disconnect_tasks.values())
        self._disconnect_tasks.clear()
        # Together, so that the waits for a hanging driver do not add up.
        closing = [asyncio.create_task(t.disconnect()) for t in self._transports.values()]
        await asyncio.gather(*pending_disconnects, *closing, return_exceptions=True)

        for ch_id in list(self._transports):
            if ch_id in self.stats:
                self.stats[ch_id].status = "disconnected"
                self.stats[ch_id].fps = 0.0
                self.stats[ch_id].bus_load_pct = 0.0
                self.stats[ch_id].bus_warning = None
        self._transports.clear()
        self._last_status_poll_ts.clear()
        self._last_bus_warning.clear()
        self._bus_off_channels.clear()
        self._trigger_prev_value = None
        self.running = False
        for task in closing:
            task.result()  # A failed disconnect still reaches the caller.
        return self.get_status_snapshot()

    async def _status_poll_loop(self) -> None:
        while self.running:
            try:
                await asyncio.sleep(_STATUS_POLL_INTERVAL_S)
            except asyncio.CancelledError:
                break
            if not self.running:
                break
            self._poll_connected_bus_statuses(force=False)

    def _cancel_tx_job_nowait(self, job: _PeriodicTxTask) -> None:
        if job.rust_job is not None:
            try:
                job.rust_job.cancel()
            except Exception:
                pass
        if job.task is not None and not job.task.done():
            job.task.cancel()

    async def _stop_tx_job_instance(self, job: _PeriodicTxTask) -> None:
        job.info.active = False
        if job.rust_job is not None:
            try:
                job.rust_job.stop()
            except Exception:
                pass
            job.rust_job = None
            # Flush any call_soon_threadsafe(_handle_raw_event, ...) already queued by the TX thread.
            await asyncio.sleep(0)
        if job.task is not None:
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)
            job.task = None

    def _stop_channel_tx_jobs_for_bus_off(self, ch_id: str, warning: str) -> None:
        stop_reason = f"Cyclic TX stopped: {warning}"
        for job in self._tx_jobs.values():
            if job.info.channel == ch_id and job.info.active:
                self.stats[ch_id].last_tx_error = stop_reason
                job.info.active = False
                job.info.last_error = stop_reason
                self._cancel_tx_job_nowait(job)

    def _handle_pcan_loss(self, ch_id: str, reason: str) -> None:
        """Stop jobs and disconnect only the affected PCAN channel on hardware loss."""
        st = self.stats.get(ch_id)
        if ch_id not in self._transports:
            return
        stop_reason = f"Cyclic TX stopped: {reason}"
        for job in self._tx_jobs.values():
            if job.info.channel == ch_id and job.info.active:
                job.info.active = False
                job.info.last_error = stop_reason
                self._cancel_tx_job_nowait(job)

        transport = self._transports.pop(ch_id, None)
        if transport is not None:
            try:
                loop = asyncio.get_running_loop()
                prev_task = self._disconnect_tasks.get(ch_id)
                async def _do_disconnect(t=transport, prev=prev_task) -> None:
                    if prev is not None and not prev.done():
                        await asyncio.gather(prev, return_exceptions=True)
                    await t.disconnect()
                self._disconnect_tasks[ch_id] = loop.create_task(_do_disconnect())
            except RuntimeError:
                pass

        self._bus_off_channels.discard(ch_id)
        self._last_bus_warning.pop(ch_id, None)
        if st is not None:
            st.status = "error"
            st.error_message = reason
            st.bus_warning = None
            st.fps = 0.0
            st.bus_load_pct = 0.0
            st.error_count += 1
        self.bus_monitor.record_error(ch_id, reason)

    async def reconnect_channel(self, ch_id: str) -> dict[str, Any]:
        """Manually reconnect a single enabled PCAN channel while measurement is running."""
        if ch_id in self._reconnecting:
            raise RuntimeError("This channel is already reconnecting.")
        self._reconnecting.add(ch_id)
        try:
            return await self._reopen_channel(ch_id)
        finally:
            self._reconnecting.discard(ch_id)

    async def _reopen_channel(self, ch_id: str) -> dict[str, Any]:
        if not self.running:
            raise RuntimeError("Measurement must be running to reconnect a channel.")
        gen = self._measurement_gen
        cfg = self.channels.get(ch_id)
        if cfg is None:
            raise KeyError(f"Unknown channel '{ch_id}'")
        if not cfg.enabled:
            raise ValueError(f"Channel '{ch_id}' is disabled")
        if cfg.interface != "pcan":
            raise ValueError(f"Manual reconnect is only supported for PCAN channels, not '{cfg.interface}'")

        # Stop active TX jobs for this channel only (no auto-TX recovery)
        for job in list(self._tx_jobs.values()):
            if job.info.channel == ch_id and job.info.active:
                job.info.last_error = f"Cyclic TX stopped: manual reconnect on '{ch_id}'"
                await self._stop_tx_job_instance(job)

        pending = self._disconnect_tasks.pop(ch_id, None)
        if pending is not None:
            await asyncio.gather(pending, return_exceptions=True)

        old_transport = self._transports.pop(ch_id, None)
        if old_transport is not None:
            await old_transport.disconnect()

        if not self.running or self._measurement_gen != gen:
            raise RuntimeError("Measurement stopped during reconnect.")

        self._bus_off_channels.discard(ch_id)
        self._last_bus_warning.pop(ch_id, None)
        self._last_status_poll_ts.pop(ch_id, None)
        self._counters[ch_id] = _WindowCounter()

        st = self.stats.setdefault(ch_id, ChannelStats(id=ch_id))
        transport = PythonCanChannelTransport(cfg)
        transport.set_receive_callback(self._handle_raw_event)
        try:
            await self._connect(transport)
            if not self.running or self._measurement_gen != gen:
                await transport.disconnect()
                raise RuntimeError("Measurement stopped during reconnect.")
            self._transports[ch_id] = transport
            st.status = "connected"
            st.error_message = None
            st.bus_warning = None
            st.last_tx_error = None
            self._poll_channel_bus_status(ch_id, force=True)
        except Exception as exc:
            if not self.running or self._measurement_gen != gen:
                raise
            await transport.disconnect()
            st.status = "error"
            st.error_message = str(exc)
            st.fps = 0.0
            st.bus_load_pct = 0.0
            st.error_count += 1
            self.bus_monitor.record_error(ch_id, f"Reconnect failed: {exc}")

        return self.get_status_snapshot()

    def _poll_channel_bus_status(self, ch_id: str, force: bool = False) -> int | None:
        cfg = self.channels.get(ch_id)
        transport = self._transports.get(ch_id)
        st = self.stats.get(ch_id)
        if (
            cfg is None
            or cfg.interface != "pcan"
            or transport is None
            or st is None
            or st.status != "connected"
        ):
            return None

        now = time.monotonic()
        last_ts = self._last_status_poll_ts.get(ch_id)
        if not force and last_ts is not None and (now - last_ts) < _STATUS_POLL_MIN_GAP_S:
            return None

        self._last_status_poll_ts[ch_id] = now
        try:
            status_code = transport.poll_bus_status()
        except Exception as exc:
            if _is_disconnect_exception(exc):
                self._handle_pcan_loss(ch_id, f"PCAN device lost: {exc}")
            return None
        if status_code is None:
            return None

        if _is_pcan_loss_status(status_code):
            self._handle_pcan_loss(
                ch_id, f"PCAN channel lost (status 0x{status_code:X})"
            )
            return status_code

        warning, is_bus_off = _decode_pcan_status(status_code)
        prev_warning = self._last_bus_warning.get(ch_id)
        if warning is None:
            st.bus_warning = None
            self._last_bus_warning[ch_id] = None
            self._bus_off_channels.discard(ch_id)
        else:
            st.bus_warning = warning
            if warning != prev_warning:
                st.error_count += 1
                self._last_bus_warning[ch_id] = warning
                self.bus_monitor.record_error(ch_id, warning)
            if is_bus_off:
                self._bus_off_channels.add(ch_id)
                self._stop_channel_tx_jobs_for_bus_off(ch_id, warning)
            else:
                self._bus_off_channels.discard(ch_id)
        return status_code

    def _poll_connected_bus_statuses(self, force: bool = False) -> None:
        for ch_id in list(self._transports.keys()):
            self._poll_channel_bus_status(ch_id, force=force)

    def get_status_snapshot(self) -> dict[str, Any]:
        if self.running:
            self._poll_connected_bus_statuses(force=False)
        now = time.time()
        channels_out: dict[str, Any] = {}
        for ch_id, st in self.stats.items():
            cfg = self.channels[ch_id]
            if self.running and st.status == "connected":
                fps, bits = self._counters[ch_id].prune(now)
                st.fps = round(float(fps), 1)
                bitrate = max(cfg.bitrate, 10000)
                st.bus_load_pct = round(min(100.0, (bits / bitrate) * 100.0), 2)
            channels_out[ch_id] = st.model_dump()

        return {
            "running": self.running,
            "recording": self.logger.status.active,
            "recording_file": self.logger.status.filename,
            "recording_frames": self.logger.status.frame_count,
            "recording_written": self.logger.status.written_frames,
            "recording_dropped": self.logger.status.dropped_frames,
            "recording_error": self.logger.status.error,
            "stream_dropped": self._stream_dropped,
            "replay_error": self.replayer.status.error,
            "replaying": self.replayer.status.active,
            "replay_file": self.replayer.status.filename,
            "replay_progress": f"{self.replayer.status.replayed_frames}/{self.replayer.status.total_frames}",
            "channels": channels_out,
        }

    def _lookup_dbc_cycle_ms(self, ch_id: str, arbitration_id: int, is_extended: bool) -> float | None:
        cfg = self.channels.get(ch_id)
        if cfg is None:
            return None
        for dbc_id in cfg.dbc_ids:
            loaded = self.dbc_engine.get_loaded(dbc_id)
            if loaded is None:
                continue
            try:
                msg = loaded.db.get_message_by_frame_id(arbitration_id, force_extended_id=is_extended)
            except KeyError:
                continue
            if bool(msg.is_extended_frame) == is_extended and msg.cycle_time and msg.cycle_time > 0:
                return float(msg.cycle_time)
        return None

    def get_statistics_snapshot(self, now_mono: float | None = None) -> dict[str, Any]:
        if self.running:
            self._poll_connected_bus_statuses(force=False)
        return self.bus_monitor.snapshot(
            running=self.running,
            channel_active_fn=lambda ch_id: (
                ch_id in self.channels
                and self.channels[ch_id].enabled
                and ch_id in self.stats
                and self.stats[ch_id].status == "connected"
            ),
            dbc_cycle_fn=self._lookup_dbc_cycle_ms,
            now_mono=now_mono,
        )

    def _on_replayed_frame(self, item: dict[str, Any]) -> None:
        ch = str(item.get("channel") or "CAN1")
        if ch not in self.channels:
            ch = next(iter(self.channels.keys()), "CAN1")
        self._handle_raw_event(
            RawBusEvent(
                protocol=BusProtocolFamily.CAN,
                channel=ch,
                timestamp=float(item["timestamp"]),
                direction=str(item.get("direction") or "Rx"),  # type: ignore[arg-type]
                identifier=int(item["arbitration_id"]),
                payload=bytes(item["data"]),
                is_extended=bool(item.get("is_extended", False)),
                is_fd=bool(item.get("is_fd", False)),
                is_remote=bool(item.get("is_remote", False)),
                is_error=bool(item.get("is_error", False)),
            ),
            record_to_logger=False,
            is_live=False,
        )

    def _handle_raw_event(
        self, evt: RawBusEvent, record_to_logger: bool = True, is_live: bool = True
    ) -> None:
        cfg = self.channels.get(evt.channel)
        st = self.stats.get(evt.channel)
        now = time.time()

        if is_live:
            overhead = 67 if evt.is_extended else 47
            wire_bits = int((overhead + 8 * len(evt.payload)) * 1.15)
            if evt.channel in self._counters:
                self._counters[evt.channel].add(now, wire_bits)

            if st is not None:
                if evt.is_error:
                    st.error_count += 1
                    self.bus_monitor.record_error(
                        evt.channel, f"CAN error frame (0x{evt.identifier:X})"
                    )
                elif evt.direction == "Tx":
                    st.tx_count += 1
                else:
                    st.rx_count += 1

            if not evt.is_error:
                self.bus_monitor.record_frame(
                    channel=evt.channel,
                    arbitration_id=evt.identifier,
                    is_extended=evt.is_extended,
                    direction="Tx" if evt.direction == "Tx" else "Rx",
                )

        was_recording = self.logger.status.active
        if record_to_logger and was_recording:
            self.logger.record_frame(
                timestamp=evt.timestamp,
                channel=evt.channel,
                direction=evt.direction,
                arbitration_id=evt.identifier,
                data=evt.payload,
                is_extended=evt.is_extended,
                is_fd=evt.is_fd,
                is_remote=evt.is_remote,
                is_error=evt.is_error,
                bitrate_switch=bool((evt.metadata or {}).get("bitrate_switch")),
                error_state_indicator=bool((evt.metadata or {}).get("error_state_indicator")),
            )

        j1939_info: J1939FrameInfo | None = None
        reassembled = None
        if evt.is_extended and not evt.is_error:
            j1939_info, reassembled = self.tp_reassembler.feed(
                channel=evt.channel,
                timestamp=evt.timestamp,
                arbitration_id=evt.identifier,
                data=evt.payload,
            )

        record = self._emit_processed_frame(
            channel=evt.channel,
            dbc_ids=cfg.dbc_ids if cfg else [],
            timestamp=evt.timestamp,
            direction=evt.direction,  # type: ignore[arg-type]
            arbitration_id=evt.identifier,
            payload=evt.payload,
            is_extended=evt.is_extended,
            is_fd=evt.is_fd,
            is_remote=evt.is_remote,
            is_error=evt.is_error,
            j1939_info=j1939_info,
        )

        # If this TP.DT packet completed a multi-packet BAM or RTS/CTS message (>8 bytes),
        # emit the reassembled PGN message so Trace and Graphics decode & plot it seamlessly!
        reassembled_record: CanFrameRecord | None = None
        if reassembled is not None:
            reassembled_record = self._emit_processed_frame(
                channel=reassembled.channel,
                dbc_ids=cfg.dbc_ids if cfg else [],
                timestamp=reassembled.timestamp,
                direction=evt.direction,  # type: ignore[arg-type]
                arbitration_id=reassembled.synthetic_can_id,
                payload=reassembled.payload,
                is_extended=True,
                is_fd=False,
                is_remote=False,
                is_error=False,
                j1939_info=reassembled.j1939_info,
            )

        if is_live and not evt.is_error and not evt.is_remote:
            triggered = self._evaluate_logging_trigger(record, len(evt.payload))
            if not triggered and reassembled_record is not None and reassembled is not None:
                triggered = self._evaluate_logging_trigger(reassembled_record, len(reassembled.payload))
            if triggered and record_to_logger and not was_recording and self.logger.status.active:
                self.logger.record_frame(
                    timestamp=evt.timestamp,
                    channel=evt.channel,
                    direction=evt.direction,
                    arbitration_id=evt.identifier,
                    data=evt.payload,
                    is_extended=evt.is_extended,
                    is_fd=evt.is_fd,
                    is_remote=evt.is_remote,
                    is_error=evt.is_error,
                    bitrate_switch=bool((evt.metadata or {}).get("bitrate_switch")),
                    error_state_indicator=bool((evt.metadata or {}).get("error_state_indicator")),
                )

    def _emit_processed_frame(
        self,
        channel: str,
        dbc_ids: list[str],
        timestamp: float,
        direction: str,
        arbitration_id: int,
        payload: bytes,
        is_extended: bool,
        is_fd: bool,
        is_remote: bool,
        is_error: bool,
        j1939_info: J1939FrameInfo | None,
    ) -> CanFrameRecord:
        self._seq += 1
        # An error frame is not a message: its ID can be a placeholder or a driver code.
        key = (channel, -1 if is_error else arbitration_id, is_extended)
        prev_ts = self._last_ts_by_key.get(key)
        dt = round(max(0.0, timestamp - prev_ts), 6) if prev_ts is not None else 0.0
        self._last_ts_by_key[key] = timestamp
        rel_time = round(max(0.0, timestamp - self._measurement_t0), 6)

        pgn = j1939_info.pgn if j1939_info is not None else None
        msg_name, sender, signals = self.dbc_engine.decode_frame(
            dbc_ids=[] if is_error else dbc_ids,
            arbitration_id=arbitration_id,
            data=payload,
            is_extended=is_extended,
            pgn=pgn,
        )
        if msg_name is None and j1939_info is not None:
            if j1939_info.is_tp_control:
                msg_name = "TP.CM"
            elif j1939_info.is_tp_data:
                msg_name = "TP.DT"

        if is_error:
            frame_type = "ERR"
        elif is_remote:
            frame_type = "RTR"
        elif is_fd:
            frame_type = "FD Ext" if is_extended else "FD Std"
        else:
            frame_type = "Ext" if is_extended else "Std"

        record = CanFrameRecord(
            seq=self._seq,
            timestamp=timestamp,
            rel_time=rel_time,
            dt=dt,
            channel=channel,
            direction="Tx" if direction == "Tx" else "Rx",
            arbitration_id=arbitration_id,
            id_hex=f"0x{arbitration_id:08X}" if is_extended else f"0x{arbitration_id:03X}",
            frame_type=frame_type,  # type: ignore[arg-type]
            is_extended=is_extended,
            is_fd=is_fd,
            is_remote=is_remote,
            is_error=is_error,
            dlc=len(payload),
            data_hex=payload.hex(" ").upper(),
            data_ascii=_format_ascii(payload),
            message_name=msg_name,
            sender=sender,
            signals=signals,
            j1939=j1939_info,
        )
        self._recent_frames.append(record)
        for q in list(self._ws_queues):
            if q.full():
                try:
                    q.get_nowait()
                    self._stream_dropped += 1
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(record)
            except asyncio.QueueFull:
                self._stream_dropped += 1

        if self._ws_raw_queues:
            native_ser = getattr(j1939._rust_core, "serialize_ws_frame", None)
            ws_item: str | CanFrameRecord = record
            if callable(native_ser):
                try:
                    ws_item = native_ser(
                        record.seq,
                        record.timestamp,
                        record.rel_time,
                        record.dt,
                        record.channel,
                        record.direction,
                        record.arbitration_id,
                        record.id_hex,
                        record.frame_type,
                        record.is_extended,
                        record.is_fd,
                        record.is_remote,
                        record.is_error,
                        record.dlc,
                        record.data_hex,
                        record.data_ascii,
                        record.message_name,
                        record.sender,
                        record.signals,
                        record.j1939,
                    )
                except Exception:
                    ws_item = record
            for q in list(self._ws_raw_queues):
                if q.full():
                    try:
                        q.get_nowait()
                        self._stream_dropped += 1
                    except asyncio.QueueEmpty:
                        pass
                try:
                    q.put_nowait(ws_item)
                except asyncio.QueueFull:
                    self._stream_dropped += 1
        return record

    def get_logging_trigger(self) -> LoggingTriggerState:
        return self._trigger_state.model_copy()

    def set_logging_trigger(self, cfg: LoggingTriggerConfig) -> LoggingTriggerState:
        if not math.isfinite(cfg.threshold):
            raise ValueError("Trigger threshold must be a finite number.")
        clean_key = cfg.key.strip()
        if cfg.enabled and not clean_key:
            raise ValueError("Trigger signal key is required when enabled.")
        self._trigger_state = LoggingTriggerState(
            enabled=cfg.enabled,
            key=clean_key,
            op=cfg.op,
            threshold=float(cfg.threshold),
            format=cfg.format,
            fired=False,
            error=None,
        )
        self._trigger_prev_value = None
        return self._trigger_state.model_copy()

    def _evaluate_logging_trigger(self, record: CanFrameRecord, payload_len: int) -> bool:
        trig = self._trigger_state
        if (
            not trig.enabled
            or trig.fired
            or record.is_error
            or record.is_remote
            or not record.message_name
            or not record.signals
        ):
            return False

        if record.j1939 is not None and (record.j1939.is_tp_control or record.j1939.is_tp_data):
            return False

        prefix = f"{record.channel}.{record.message_name}."
        if not trig.key.startswith(prefix):
            return False
        sig_name = trig.key[len(prefix):]
        sig = record.signals.get(sig_name)
        if sig is None:
            return False

        cfg = self.channels.get(record.channel)
        dbc_ids = cfg.dbc_ids if cfg is not None else []
        pgn = record.j1939.pgn if record.j1939 is not None else None
        expected_len = self.dbc_engine.get_message_length(
            dbc_ids=dbc_ids,
            arbitration_id=record.arbitration_id,
            is_extended=record.is_extended,
            pgn=pgn,
        )
        if expected_len is not None and payload_len < expected_len:
            return False

        raw_val = sig.value
        if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)):
            return False
        val = float(raw_val)
        if not math.isfinite(val):
            return False

        prev = self._trigger_prev_value
        self._trigger_prev_value = val
        if prev is None:
            return False

        crossed = (
            (prev <= trig.threshold and val > trig.threshold)
            if trig.op == ">"
            else (prev >= trig.threshold and val < trig.threshold)
        )
        if not crossed:
            return False

        if self.logger.status.active:
            return False

        try:
            self.logger.start(fmt=trig.format, prefix="macvector_trigger")
            trig.fired = True
            trig.error = None
            return True
        except Exception as exc:
            trig.error = str(exc)
            return False

    def snapshot_compare_context(self) -> tuple[dict[str, list[str]], DbcEngine]:
        """Capture consistent channel->DBC bindings and DBC engine snapshot on the event loop."""
        channel_dbc_ids = {ch_id: list(cfg.dbc_ids) for ch_id, cfg in self.channels.items()}
        return channel_dbc_ids, self.dbc_engine.snapshot()

    def compare_logs_json(
        self,
        filenames: list[str],
        *,
        channel_dbc_ids: dict[str, list[str]] | None = None,
        dbc_engine: DbcEngine | None = None,
    ) -> str:
        """Decode and JSON-encode comparison payload (safe to run off the event loop)."""
        return json.dumps(
            self.compare_logs(
                filenames,
                channel_dbc_ids=channel_dbc_ids,
                dbc_engine=dbc_engine,
            )
        )

    def compare_logs(
        self,
        filenames: list[str],
        *,
        channel_dbc_ids: dict[str, list[str]] | None = None,
        dbc_engine: DbcEngine | None = None,
    ) -> dict[str, Any]:
        """Decode two existing recordings offline via current DBC bindings."""
        if len(filenames) != 2:
            raise ValueError("Exactly two recording filenames are required for comparison.")

        active_bindings = (
            channel_dbc_ids
            if channel_dbc_ids is not None
            else {ch_id: list(cfg.dbc_ids) for ch_id, cfg in self.channels.items()}
        )
        active_dbc = dbc_engine if dbc_engine is not None else self.dbc_engine

        resolved_paths = []
        for fname in filenames:
            path = self.logger.resolve_recording_path(fname)
            if path.stat().st_size > 512 * 1024 * 1024:
                raise ValueError(f"Recording '{fname}' exceeds the 512 MiB comparison limit.")
            resolved_paths.append((fname, path))
        return compare(resolved_paths, active_dbc, active_bindings)

    def analyze_traffic_log(
        self,
        *,
        filename: str,
        channel: str | None = None,
        bitrate: int | None = None,
        bucket_count: int = DEFAULT_BUCKET_COUNT,
        max_frames: int = DEFAULT_TRAFFIC_MAX_FRAMES,
        max_anomalies: int = DEFAULT_MAX_ANOMALIES,
        cycle_tolerance_pct: float = DEFAULT_CYCLE_TOLERANCE_PCT,
        channel_dbc_ids: dict[str, list[str]] | None = None,
        dbc_engine: DbcEngine | None = None,
    ) -> dict[str, Any]:
        """Passively profile a validated local recording with optional read-only DBC names."""
        path = self.logger.resolve_recording_path(filename)
        active_bindings = (
            channel_dbc_ids
            if channel_dbc_ids is not None
            else {ch_id: list(cfg.dbc_ids) for ch_id, cfg in self.channels.items()}
        )
        active_dbc = dbc_engine if dbc_engine is not None else self.dbc_engine
        return analyze_traffic_log(
            path,
            filename=path.name,
            channel=channel,
            bitrate=bitrate,
            bucket_count=bucket_count,
            max_frames=max_frames,
            max_anomalies=max_anomalies,
            cycle_tolerance_pct=cycle_tolerance_pct,
            channel_dbc_ids=active_bindings,
            dbc_engine=active_dbc,
        )

    def analyze_j1939_log(
        self,
        *,
        filename: str,
        channel: str | None = None,
        max_frames: int = DEFAULT_J1939_MAX_FRAMES,
        max_timeline_events: int = DEFAULT_MAX_TIMELINE_EVENTS,
        max_faults: int = DEFAULT_J1939_MAX_FAULTS,
        channel_dbc_ids: dict[str, list[str]] | None = None,
        dbc_engine: DbcEngine | None = None,
    ) -> dict[str, Any]:
        """Passively analyze SAE J1939 control units, DM1/DM2 faults, and timeline."""
        path = self.logger.resolve_recording_path(filename)
        active_bindings = (
            channel_dbc_ids
            if channel_dbc_ids is not None
            else {ch_id: list(cfg.dbc_ids) for ch_id, cfg in self.channels.items()}
        )
        active_dbc = dbc_engine if dbc_engine is not None else self.dbc_engine
        return analyze_j1939_log(
            path,
            filename=path.name,
            channel=channel,
            max_frames=max_frames,
            max_timeline_events=max_timeline_events,
            max_faults=max_faults,
            channel_dbc_ids=active_bindings,
            dbc_engine=active_dbc,
        )

    def inspect_uds_log(
        self,
        *,
        filename: str,
        channel: str,
        request_id: int,
        response_id: int,
        is_extended: bool = False,
        max_frames: int = DEFAULT_MAX_FRAMES,
        max_records: int = DEFAULT_MAX_RECORDS,
    ) -> dict[str, Any]:
        """Passively decode classic CAN ISO-TP UDS records from a validated local log file."""
        path = self.logger.resolve_recording_path(filename)
        return inspect_uds_log(
            path,
            filename=path.name,
            channel=channel,
            request_id=request_id,
            response_id=response_id,
            is_extended=is_extended,
            max_frames=max_frames,
            max_records=max_records,
        )

    def generate_log_pdf_report(
        self,
        req: LoggingPdfReportRequest,
        *,
        channel_dbc_ids: dict[str, list[str]] | None = None,
        dbc_engine: DbcEngine | None = None,
    ) -> tuple[bytes, str]:
        """Generate a passive, read-only multi-page PDF 1.4 analysis report for an offline recording."""
        active_bindings = (
            channel_dbc_ids
            if channel_dbc_ids is not None
            else {ch_id: list(cfg.dbc_ids) for ch_id, cfg in self.channels.items()}
        )
        active_dbc = dbc_engine if dbc_engine is not None else self.dbc_engine
        path = self.logger.resolve_recording_path(req.filename)
        return generate_pdf_report_from_log(
            path,
            filename=req.filename,
            title=req.title,
            notes=req.notes,
            channel=req.channel,
            bitrate=req.bitrate,
            include_timeline=req.include_timeline,
            include_top_ids=req.include_top_ids,
            include_anomalies=req.include_anomalies,
            max_frames=req.max_frames,
            channel_dbc_ids=active_bindings,
            dbc_engine=active_dbc,
        )

    def build_read_only_script_context(
        self,
        *,
        log_filename: str | None = None,
    ) -> ReadOnlyScriptContext:
        """Create a strictly read-only snapshot context for sandboxed Python scripts."""
        status_snapshot = self.get_status_snapshot()
        channels_stats = status_snapshot.get("channels", {})
        channels_list: list[dict[str, Any]] = []
        for ch_id, cfg in self.channels.items():
            st = channels_stats.get(ch_id, {})
            channels_list.append(
                {
                    "id": cfg.id,
                    "enabled": cfg.enabled,
                    "interface": cfg.interface,
                    "hardware_channel": cfg.hardware_channel,
                    "bitrate": cfg.bitrate,
                    "fd": cfg.fd,
                    "data_bitrate": cfg.data_bitrate,
                    "protocol_hint": cfg.protocol_hint,
                    "listen_only": cfg.listen_only,
                    "dbc_ids": list(cfg.dbc_ids),
                    "status": st.get("status", "disconnected"),
                    "bus_load_pct": st.get("bus_load_pct", 0.0),
                    "fps": st.get("fps", 0.0),
                    "rx_count": st.get("rx_count", 0),
                    "tx_count": st.get("tx_count", 0),
                    "error_count": st.get("error_count", 0),
                    "bus_warning": st.get("bus_warning"),
                    "error_message": st.get("error_message"),
                }
            )

        stats_snapshot = self.get_statistics_snapshot()
        channel_dbc_ids, dbc_snapshot = self.snapshot_compare_context()
        logger_ref = self.logger
        cancelled = threading.Event()

        def _list_channels() -> list[dict[str, Any]]:
            return channels_list

        def _get_statistics() -> dict[str, Any]:
            return stats_snapshot

        def _list_logs() -> list[str]:
            return [item["filename"] for item in logger_ref.list_files()]

        def _iter_log(filename: str, channel: str | None, limit: int):
            path = logger_ref.resolve_recording_path(filename)
            cap = max(0, min(int(limit), MAX_LOG_ITER_FRAMES))
            yielded = 0
            if cap == 0:
                return
            frames, report = iter_frames(path)
            for frame in frames:
                if cancelled.is_set():
                    break
                frame_ch = str(frame.get("channel") or "CAN1")
                if channel is not None and frame_ch != channel:
                    continue
                arb_id = int(frame["arbitration_id"])
                is_ext = bool(frame.get("is_extended", False))
                raw_data = bytes(frame.get("data") or b"")
                yield {
                    "timestamp": float(frame["timestamp"]),
                    "channel": frame_ch,
                    "direction": str(frame.get("direction") or "Rx"),
                    "arbitration_id": arb_id,
                    "id_hex": f"0x{arb_id:08X}" if is_ext else f"0x{arb_id:03X}",
                    "data_hex": raw_data.hex(" ").upper(),
                    "dlc": len(raw_data),
                    "is_extended": is_ext,
                    "is_fd": bool(frame.get("is_fd", False)),
                    "is_error": bool(frame.get("is_error", False)),
                    "is_remote": bool(frame.get("is_remote", False)),
                }
                yielded += 1
                if yielded >= cap:
                    break
            if report is not None and (messages := report.messages()):
                script_context.log(f"{path.name}: {' '.join(messages)}")

        def _decode_frame(
            channel: str,
            arbitration_id: int,
            data_hex_or_bytes: str | bytes | bytearray,
            is_extended: bool,
        ) -> dict[str, Any]:
            if isinstance(data_hex_or_bytes, (bytes, bytearray)):
                payload = bytes(data_hex_or_bytes)
            elif isinstance(data_hex_or_bytes, str):
                cleaned = (
                    data_hex_or_bytes.replace("0x", "")
                    .replace("0X", "")
                    .replace(",", " ")
                    .replace(" ", "")
                    .strip()
                )
                if len(cleaned) % 2 != 0:
                    raise ValueError("Hex payload must contain an even number of hex digits")
                payload = bytes.fromhex(cleaned) if cleaned else b""
            else:
                raise ValueError("data_hex_or_bytes must be a hex string or bytes")

            j1939_info = j1939.decode_j1939_id(arbitration_id) if is_extended else None
            pgn = j1939_info.pgn if j1939_info is not None else None
            dbc_ids = channel_dbc_ids.get(channel) if channel in channel_dbc_ids else None
            msg_name, sender, signals = dbc_snapshot.decode_frame(
                dbc_ids=dbc_ids,
                arbitration_id=arbitration_id,
                data=payload,
                is_extended=is_extended,
                pgn=pgn,
            )
            return {
                "channel": channel,
                "arbitration_id": arbitration_id,
                "id_hex": f"0x{arbitration_id:08X}" if is_extended else f"0x{arbitration_id:03X}",
                "is_extended": is_extended,
                "message_name": msg_name,
                "sender": sender,
                "signals": {k: v.model_dump() for k, v in signals.items()},
                "j1939": j1939_info.model_dump() if j1939_info is not None else None,
            }

        selected = log_filename.strip() if isinstance(log_filename, str) and log_filename.strip() else None
        script_context = ReadOnlyScriptContext(
            list_channels=_list_channels,
            get_statistics=_get_statistics,
            list_logs=_list_logs,
            iter_log=_iter_log,
            decode_frame=_decode_frame,
            selected_log=selected,
            cancelled=cancelled,
        )
        return script_context

    def run_automation_script(
        self,
        *,
        code: str,
        timeout_s: float = 5.0,
        context: ReadOnlyScriptContext | None = None,
        log_filename: str | None = None,
    ) -> dict[str, Any]:
        """Run a validated read-only automation script without mutating bus state."""
        mv_ctx = context or self.build_read_only_script_context(log_filename=log_filename)
        return run_script(code, mv_ctx, timeout_s=timeout_s)

    def export_project(self) -> Project:
        databases = [
            EmbeddedDbc(dbc_id=item["dbc_id"], filename=item["filename"],
                        content=self.dbc_engine.export_dbc_string(item["dbc_id"]))
            for item in self.dbc_engine.list_databases()
        ]
        for row in self.tx_messages.values():
            self._validate_saved_encoding(row, self.channels, self.dbc_engine)
        return Project(format="macvector", version=CURRENT_PROJECT_VERSION, channels=list(self.channels.values()),
                       databases=databases, tx_messages=list(self.tx_messages.values()))

    def load_project(self, project: Project) -> None:
        if (self.running or self._measurement_lock.locked() or self._transports
                or self.logger.status.active or self.replayer.status.active
                or any(job.info.active for job in self._tx_jobs.values())):
            raise RuntimeError("Stop measurement, recording and replay before opening a project.")

        # Validate the complete replacement before changing anything in the live coordinator.
        engine = DbcEngine()
        for db in project.databases:
            if engine.get_loaded(db.dbc_id) or db.dbc_id in {"__proto__", "constructor", "prototype"}:
                raise ValueError(f"Invalid or duplicate DBC ID: {db.dbc_id}")
            try:
                engine.load_dbc_string(db.content, db.filename, dbc_id=db.dbc_id)
            except Exception as exc:
                raise ValueError(f"Cannot load {db.filename}: {exc}") from exc
        channels: dict[str, ChannelConfig] = {}
        for cfg in project.channels:
            if (cfg.id in channels or not re.fullmatch(r"[A-Za-z0-9 _-]{1,100}", cfg.id)
                    or cfg.id in {"__proto__", "constructor", "prototype"}
                    or cfg.interface not in {"virtual", "pcan", "slcan", "gs_usb", "canalystii",
                                             "udp_multicast", "socketcan", "iscan"}
                    or cfg.bitrate <= 0 or cfg.data_bitrate <= 0):
                raise ValueError(f"Invalid or duplicate channel: {cfg.id}")
            if any(not engine.get_loaded(d) for d in cfg.dbc_ids):
                raise ValueError(f"Missing database for {cfg.id}.")
            _validate_listen_only(cfg)
            channels[cfg.id] = cfg
        rows: dict[str, TxMessage] = {}
        for row in project.tx_messages:
            if row.id in rows or not re.fullmatch(r"msg_[0-9a-f]{32}", row.id):
                raise ValueError("Invalid or duplicate TX message ID.")
            self._validate_saved_encoding(row, channels, engine)
            rows[row.id] = row

        self.channels, self.dbc_engine, self.tx_messages = channels, engine, rows
        self.stats = {k: ChannelStats(id=k) for k in channels}
        self._counters = {k: _WindowCounter() for k in channels}
        self._tx_jobs.clear()
        self.bus_monitor.reset()
        self.tp_reassembler.reset()
        self._recent_frames.clear()
        self._last_ts_by_key.clear()
        self._seq = 0
        self._stream_dropped = 0
        for queue in self._ws_queues:
            while not queue.empty():
                queue.get_nowait()
        for queue in self._ws_raw_queues:
            while not queue.empty():
                queue.get_nowait()

    @classmethod
    def _validate_saved_encoding(cls, row: TxMessage, channels: dict[str, ChannelConfig], engine: DbcEngine) -> None:
        if row.mode == "signals" and not row.dbc_id:
            raise ValueError("A signal message requires a DBC.")
        payload, _, extended, fd = cls._encode_tx(row, channels, engine)
        if (payload.hex(" ").upper(), extended, fd) != (row.data_hex, row.is_extended, row.is_fd):
            raise ValueError(f"Review and re-save TX message '{row.name}': encoding changed.")

    def prepare_tx(self, req: TransmitPayload) -> tuple[bytes, str | None, bool, bool]:
        return self._encode_tx(req, self.channels, self.dbc_engine)

    @staticmethod
    def _encode_tx(req: TransmitPayload, channels: dict[str, ChannelConfig], engine: DbcEngine) -> tuple[bytes, str | None, bool, bool]:
        """Validate and encode a draft without opening a bus or scheduling a write."""
        cfg = channels.get(req.channel)
        if cfg is None:
            raise ValueError(f"Channel '{req.channel}' is not configured")

        if req.arbitration_id < 0 or req.arbitration_id > 0x1FFFFFFF:
            raise ValueError(
                f"Arbitration ID {req.arbitration_id} out of range (must be 0x0..0x1FFFFFFF)"
            )

        msg_name: str | None = None
        if req.mode == "signals":
            if req.dbc_id and not engine.get_loaded(req.dbc_id):
                raise ValueError(f"Database '{req.dbc_id}' is unavailable. Select a loaded DBC.")
            try:
                payload, msg = engine.encode_frame(
                    dbc_id=req.dbc_id,
                    arbitration_id=req.arbitration_id,
                    signal_values=req.signal_values,
                )
            except Exception as exc:
                raise ValueError(f"Cannot encode TX signals: {exc}") from exc
            msg_name = msg.name
            is_extended = bool(req.is_extended) or bool(msg.is_extended_frame)
            is_fd = bool(req.is_fd) or bool(getattr(msg, "is_fd", False))
        else:
            is_extended = bool(req.is_extended)
            is_fd = bool(req.is_fd)
            cleaned = req.data_hex.replace("0x", "").replace(",", " ").replace(" ", "").strip()
            if len(cleaned) % 2 != 0:
                raise ValueError("Hex payload must contain an even number of hex digits")
            payload = bytes.fromhex(cleaned) if cleaned else b""

        if not is_extended and req.arbitration_id > 0x7FF:
            raise ValueError(
                f"Standard CAN ID 0x{req.arbitration_id:X} exceeds 11-bit max (0x7FF); "
                "set is_extended=True for 29-bit extended IDs"
            )
        if is_fd and not cfg.fd:
            raise ValueError(
                f"CAN FD frame cannot be transmitted on Classic CAN channel '{req.channel}' (fd=False)"
            )
        if is_fd and len(payload) > 64:
            raise ValueError(f"CAN FD payload length {len(payload)} exceeds maximum of 64 bytes")
        if not is_fd and len(payload) > 8:
            raise ValueError(f"Classic CAN payload length {len(payload)} exceeds maximum of 8 bytes")

        return payload, msg_name, is_extended, is_fd

    def _editable_message(self, message_id: str) -> TxMessage:
        if message_id not in self.tx_messages:
            raise KeyError(f"Unknown TX message '{message_id}'")
        job = self._tx_jobs.get(message_id)
        if job and job.info.active:
            raise RuntimeError("Stop the running message first.")
        return self.tx_messages[message_id]

    def save_tx_message(self, draft: TxMessageDraft, message_id: str | None = None) -> TxMessage:
        if message_id is not None:
            self._editable_message(message_id)
        if draft.mode == "signals" and not draft.dbc_id:
            raise ValueError("Select a DBC for signal mode.")
        payload, msg_name, extended, fd = self.prepare_tx(draft)
        row = TxMessage(id=message_id or f"msg_{uuid.uuid4().hex}", **draft.model_dump(exclude={"id"}))
        row.name = row.name.strip() or msg_name or f"0x{row.arbitration_id:X}"
        row.data_hex = payload.hex(" ").upper()
        row.is_extended, row.is_fd = extended, fd
        self._tx_jobs.pop(row.id, None)
        self.tx_messages[row.id] = row
        return row

    def delete_tx_message(self, message_id: str) -> None:
        self._editable_message(message_id)
        self._tx_jobs.pop(message_id, None)
        del self.tx_messages[message_id]

    @staticmethod
    def _saved_tx_request(row: TxMessage, confirmation_token: str | None = None) -> TransmitRequest:
        return TransmitRequest(
            job_id=row.id,
            confirmation_token=confirmation_token,
            **row.model_dump(exclude={"id", "name"}),
        )

    async def start_tx_message(
        self, message_id: str, confirmation_token: str | None = None
    ) -> TransmitJobInfo:
        row = self._editable_message(message_id)
        if not self.running:
            raise RuntimeError("Start measurement before sending a saved message.")
        return await self.transmit(self._saved_tx_request(row, confirmation_token), saved=row)

    @staticmethod
    def _tx_action(
        cfg: ChannelConfig,
        req: TransmitPayload,
        payload: bytes,
        is_extended: bool,
        is_fd: bool,
        saved_id: str | None,
    ) -> tuple[Any, ...]:
        """Everything a physical confirmation covers. A change to any part needs a new one."""
        return (
            saved_id,
            cfg.id,
            cfg.interface,
            cfg.hardware_channel,
            cfg.bitrate,
            cfg.fd,
            cfg.data_bitrate,
            req.arbitration_id,
            is_extended,
            is_fd,
            payload,
            req.period_ms if req.periodic else None,
        )

    def confirm_tx_message(self, message_id: str) -> TransmitConfirmation:
        row = self._editable_message(message_id)
        return self.confirm_transmit(self._saved_tx_request(row), saved_id=row.id)

    def confirm_transmit(
        self, req: TransmitPayload, *, saved_id: str | None = None
    ) -> TransmitConfirmation:
        """Record the user's confirmation of one physical send. Nothing is transmitted here."""
        payload, _msg_name, is_extended, is_fd = self.prepare_tx(req)
        cfg = self.channels[req.channel]
        if cfg.interface in UNCONFIRMED_INTERFACES:
            raise ValueError(f"Channel '{req.channel}' is not a physical bus")
        if not cfg.enabled:
            raise ValueError(f"Channel '{req.channel}' is disabled")
        if cfg.listen_only:
            raise RuntimeError(
                f"Channel '{req.channel}' is in listen-only mode; transmit is disabled"
            )
        transport = self._transports.get(req.channel)
        if not self.running or transport is None:
            raise RuntimeError(f"Channel '{req.channel}' is not connected")
        token = self._tx_confirmations.issue(
            transport, self._tx_action(cfg, req, payload, is_extended, is_fd, saved_id)
        )
        return TransmitConfirmation(confirmation_token=token, expires_in_s=CONFIRMATION_TTL_S)

    async def transmit(self, req: TransmitRequest, *, saved: TxMessage | None = None) -> TransmitJobInfo:
        """Start a validated send. A saved message owns its job identifier."""
        payload, msg_name, is_extended, is_fd = self.prepare_tx(req)
        cfg = self.channels[req.channel]
        if not cfg.enabled:
            raise ValueError(f"Channel '{req.channel}' is disabled")
        if cfg.listen_only:
            raise RuntimeError(
                f"Channel '{req.channel}' is in listen-only mode; transmit is disabled"
            )
        if saved and (payload.hex(" ").upper(), is_extended, is_fd) != (
            saved.data_hex, saved.is_extended, saved.is_fd
        ):
            raise ValueError("The DBC encoding changed. Review and save this message before sending.")
        if req.job_id in self.tx_messages and saved is None:
            raise ValueError("Use the saved message start action for this ID.")

        if not self.running:
            has_enabled_hardware = any(
                ch.enabled and ch.interface != "virtual" for ch in self.channels.values()
            )
            if has_enabled_hardware:
                raise RuntimeError(
                    "Measurement is stopped with enabled hardware channel(s); "
                    "start measurement explicitly before transmitting"
                )
            await self.start_measurement()

        transport = self._transports.get(req.channel)
        if transport is None:
            raise ValueError(f"Channel '{req.channel}' is not connected")

        if cfg.interface == "pcan":
            self._poll_channel_bus_status(req.channel, force=True)
            if req.channel in self._bus_off_channels:
                st = self.stats.get(req.channel)
                reason = (
                    f"Transmit rejected: {st.bus_warning}"
                    if st is not None and st.bus_warning
                    else f"Transmit rejected: channel '{req.channel}' is in PCAN BUSOFF"
                )
                if st is not None:
                    st.last_tx_error = reason
                raise RuntimeError(reason)
            transport = self._transports.get(req.channel)
            st = self.stats.get(req.channel)
            if transport is None or (st is not None and st.status != "connected"):
                reason = (
                    st.error_message
                    if st is not None and st.error_message
                    else f"Channel '{req.channel}' is not connected"
                )
                if st is not None:
                    st.last_tx_error = reason
                raise RuntimeError(reason)

        job_id = req.job_id or f"tx_{uuid.uuid4().hex[:8]}"
        if req.periodic:
            for job in self._tx_jobs.values():
                other = job.info
                if (other.active and other.job_id != job_id and other.channel == req.channel
                        and other.arbitration_id == req.arbitration_id and other.is_extended == is_extended):
                    raise ValueError("A cyclic message with this channel, ID and format is already active.")
        if cfg.interface not in UNCONFIRMED_INTERFACES:
            self._tx_confirmations.consume(
                req.confirmation_token,
                transport,
                self._tx_action(
                    cfg, req, payload, is_extended, is_fd, saved.id if saved else None
                ),
            )
        if job_id in self._tx_jobs:
            if saved is None:
                await self.stop_transmit_job(job_id)
            else:
                self._tx_jobs.pop(job_id)  # Only inactive jobs pass _editable_message.

        info = TransmitJobInfo(
            job_id=job_id,
            channel=req.channel,
            arbitration_id=req.arbitration_id,
            id_hex=f"0x{req.arbitration_id:08X}" if is_extended else f"0x{req.arbitration_id:03X}",
            message_name=msg_name,
            is_extended=is_extended,
            is_fd=is_fd,
            periodic=req.periodic,
            period_ms=req.period_ms,
            data_hex=payload.hex(" ").upper(),
            active=req.periodic,
            sent_count=0,
        )

        if not req.periodic:
            st = self.stats.get(req.channel)
            info.attempt_count += 1
            if st is not None:
                st.tx_attempt_count += 1
            try:
                await transport.send_frame(
                    arbitration_id=req.arbitration_id,
                    data=payload,
                    is_extended=is_extended,
                    is_fd=is_fd,
                )
            except Exception as exc:
                info.failed_count += 1
                if st is not None:
                    st.tx_failed_count += 1
                status_code = self._poll_channel_bus_status(req.channel, force=True)
                _kind, reason = _classify_tx_error(exc, status_code)
                if st is not None and st.bus_warning and "bus" not in reason.lower():
                    reason = f"{reason} ({st.bus_warning})"
                info.last_error = reason
                if st is not None:
                    st.last_tx_error = reason
                if cfg.interface == "pcan" and _is_disconnect_exception(exc):
                    self._handle_pcan_loss(req.channel, reason)
                else:
                    self.bus_monitor.record_error(req.channel, reason)
                raise RuntimeError(reason) from exc

            info.sent_count = 1
            info.active = False
            info.last_error = None
            if st is not None:
                st.last_tx_error = None
            return info

        job = _PeriodicTxTask(info=info, payload=payload)
        self._tx_jobs[job_id] = job
        native_tx_cls = getattr(j1939._rust_core, "PeriodicTxJob", None)
        if callable(native_tx_cls):
            try:
                loop = asyncio.get_running_loop()
                job.rust_job = native_tx_cls(
                    max(5, int(job.info.period_ms)),
                    self._make_rust_tx_tick(job, loop),
                )
                return info
            except Exception:
                job.rust_job = None
        job.task = asyncio.create_task(self._periodic_tx_loop(job))
        return info

    def _make_rust_tx_tick(
        self,
        job: _PeriodicTxTask,
        loop: asyncio.AbstractEventLoop,
    ) -> Callable[[], float | bool | None]:
        interval_s = max(0.005, job.info.period_ms / 1000.0)
        consecutive_failures = 0

        def _dispatch(fn: Callable[..., Any], *args: Any) -> None:
            if not loop.is_closed():
                try:
                    loop.call_soon_threadsafe(fn, *args)
                except RuntimeError:
                    pass

        def _tick() -> float | bool | None:
            nonlocal consecutive_failures
            if not job.info.active or not self.running:
                job.info.active = False
                return False

            transport = self._transports.get(job.info.channel)
            st = self.stats.get(job.info.channel)
            cfg = self.channels.get(job.info.channel)

            if cfg is not None and cfg.listen_only:
                reason = f"Cyclic TX stopped: channel '{job.info.channel}' is in listen-only mode"
                job.info.last_error = reason
                job.info.active = False
                if st is not None:
                    st.last_tx_error = reason
                return False

            if transport is None or (st is not None and st.status != "connected"):
                reason = f"Cyclic TX stopped: channel '{job.info.channel}' is disconnected"
                job.info.last_error = reason
                job.info.active = False
                if st is not None:
                    st.last_tx_error = reason
                return False

            if job.info.channel in self._bus_off_channels:
                reason = (
                    f"Cyclic TX stopped: {st.bus_warning}"
                    if st is not None and st.bus_warning
                    else f"Cyclic TX stopped: channel '{job.info.channel}' is in PCAN BUSOFF"
                )
                job.info.last_error = reason
                job.info.active = False
                if st is not None:
                    st.last_tx_error = reason
                return False

            job.info.attempt_count += 1
            if st is not None:
                st.tx_attempt_count += 1

            try:
                evt = transport.send_frame_wire(
                    arbitration_id=job.info.arbitration_id,
                    data=job.payload,
                    is_extended=job.info.is_extended,
                    is_fd=job.info.is_fd,
                )
            except Exception as exc:
                job.info.failed_count += 1
                consecutive_failures += 1
                if st is not None:
                    st.tx_failed_count += 1
                status_code: int | None = None
                if cfg is not None and cfg.interface == "pcan":
                    try:
                        status_code = transport.poll_bus_status()
                    except Exception:
                        status_code = None
                kind, reason = _classify_tx_error(exc, status_code)
                if kind == "hard":
                    stop_reason = f"Cyclic TX stopped: {reason}"
                    job.info.last_error = stop_reason
                    job.info.active = False
                    if st is not None:
                        st.last_tx_error = stop_reason
                    if cfg is not None and cfg.interface == "pcan" and _is_disconnect_exception(exc):
                        _dispatch(self._handle_pcan_loss, job.info.channel, reason)
                    else:
                        _dispatch(self.bus_monitor.record_error, job.info.channel, stop_reason)
                        if status_code is not None:
                            _dispatch(self._poll_channel_bus_status, job.info.channel, True)
                    return False
                if consecutive_failures >= _CYCLIC_TX_MAX_CONSECUTIVE_FAILURES:
                    stop_reason = (
                        f"Cyclic TX stopped after {consecutive_failures} consecutive failed sends: {reason}"
                    )
                    job.info.last_error = stop_reason
                    job.info.active = False
                    if st is not None:
                        st.last_tx_error = stop_reason
                    _dispatch(self.bus_monitor.record_error, job.info.channel, stop_reason)
                    return False
                job.info.last_error = reason
                if st is not None:
                    st.last_tx_error = reason
                _dispatch(self.bus_monitor.record_error, job.info.channel, reason)
                if status_code is not None:
                    _dispatch(self._poll_channel_bus_status, job.info.channel, True)
                backoff_s = max(
                    interval_s,
                    _CYCLIC_TX_BACKOFF_SCHEDULE_S[
                        min(consecutive_failures - 1, len(_CYCLIC_TX_BACKOFF_SCHEDULE_S) - 1)
                    ],
                )
                return backoff_s

            job.info.sent_count += 1
            consecutive_failures = 0
            job.info.last_error = None
            if st is not None:
                st.last_tx_error = None
            _dispatch(self._handle_raw_event, evt)

            if job.info.channel in self._bus_off_channels:
                job.info.active = False
                return False
            return None

        return _tick

    async def _periodic_tx_loop(self, job: _PeriodicTxTask) -> None:
        interval_s = max(0.005, job.info.period_ms / 1000.0)
        consecutive_failures = 0
        try:
            while job.info.active and self.running:
                transport = self._transports.get(job.info.channel)
                st = self.stats.get(job.info.channel)
                cfg = self.channels.get(job.info.channel)
                if cfg is not None and cfg.listen_only:
                    reason = f"Cyclic TX stopped: channel '{job.info.channel}' is in listen-only mode"
                    job.info.last_error = reason
                    if st is not None:
                        st.last_tx_error = reason
                    break

                if transport is None or (st is not None and st.status != "connected"):
                    reason = f"Cyclic TX stopped: channel '{job.info.channel}' is disconnected"
                    job.info.last_error = reason
                    if st is not None:
                        st.last_tx_error = reason
                    break

                if job.info.channel in self._bus_off_channels:
                    reason = (
                        f"Cyclic TX stopped: {st.bus_warning}"
                        if st is not None and st.bus_warning
                        else f"Cyclic TX stopped: channel '{job.info.channel}' is in PCAN BUSOFF"
                    )
                    job.info.last_error = reason
                    if st is not None:
                        st.last_tx_error = reason
                    break

                job.info.attempt_count += 1
                if st is not None:
                    st.tx_attempt_count += 1

                send_started = time.perf_counter()
                try:
                    await transport.send_frame(
                        arbitration_id=job.info.arbitration_id,
                        data=job.payload,
                        is_extended=job.info.is_extended,
                        is_fd=job.info.is_fd,
                    )
                    job.info.sent_count += 1
                    consecutive_failures = 0
                    job.info.last_error = None
                    if st is not None:
                        st.last_tx_error = None
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    job.info.failed_count += 1
                    consecutive_failures += 1
                    if st is not None:
                        st.tx_failed_count += 1
                    status_code = self._poll_channel_bus_status(job.info.channel, force=True)
                    kind, reason = _classify_tx_error(exc, status_code)
                    if kind == "hard":
                        stop_reason = f"Cyclic TX stopped: {reason}"
                        job.info.last_error = stop_reason
                        if st is not None:
                            st.last_tx_error = stop_reason
                        if cfg is not None and cfg.interface == "pcan" and _is_disconnect_exception(exc):
                            self._handle_pcan_loss(job.info.channel, reason)
                        else:
                            self.bus_monitor.record_error(job.info.channel, stop_reason)
                        break
                    if consecutive_failures >= _CYCLIC_TX_MAX_CONSECUTIVE_FAILURES:
                        stop_reason = (
                            f"Cyclic TX stopped after {consecutive_failures} consecutive failed sends: {reason}"
                        )
                        job.info.last_error = stop_reason
                        if st is not None:
                            st.last_tx_error = stop_reason
                        self.bus_monitor.record_error(job.info.channel, stop_reason)
                        break
                    job.info.last_error = reason
                    if st is not None:
                        st.last_tx_error = reason
                    self.bus_monitor.record_error(job.info.channel, reason)
                    backoff_s = max(
                        interval_s,
                        _CYCLIC_TX_BACKOFF_SCHEDULE_S[
                            min(consecutive_failures - 1, len(_CYCLIC_TX_BACKOFF_SCHEDULE_S) - 1)
                        ],
                    )
                    await sleep_for(backoff_s)
                    continue

                if job.info.channel in self._bus_off_channels:
                    break
                await sleep_until(send_started + interval_s)
        finally:
            job.info.active = False

    def list_transmit_jobs(self) -> list[TransmitJobInfo]:
        return [j.info for j in self._tx_jobs.values()]

    async def stop_transmit_job(self, job_id: str) -> bool:
        job = self._tx_jobs.pop(job_id, None)
        if job is None:
            return False
        await self._stop_tx_job_instance(job)
        return True
