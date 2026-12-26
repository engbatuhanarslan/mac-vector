"""Multi-Channel Asynchronous CAN Bus Manager, Transmit Scheduler, and Frame Pipeline."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
import time
from typing import Any, Callable
import uuid

import can

from ..dbc.engine import DbcEngine
from ..j1939.decoder import J1939TransportReassembler
from ..logging_io.recorder import BusSessionLogger, OfflineLogReplayer
from ..models import (
    CanFrameRecord,
    ChannelConfig,
    ChannelStats,
    J1939FrameInfo,
    TransmitJobInfo,
    TransmitRequest,
)
from ..protocol_base import BusProtocolFamily, BusTransport, RawBusEvent
from ..sim.traffic import AutomotiveTrafficSimulator


def _format_ascii(data: bytes) -> str:
    return "".join(chr(b) if 32 <= b <= 126 else "." for b in data)


# PCAN-Basic status bitmask constants (avoiding runtime dependency on PCANBasic)
_PCAN_ERROR_OK = 0x00000
_PCAN_ERROR_XMTFULL = 0x00001
_PCAN_ERROR_OVERRUN = 0x00002
_PCAN_ERROR_BUSLIGHT = 0x00004
_PCAN_ERROR_BUSHEAVY = 0x00008
_PCAN_ERROR_BUSOFF = 0x00010
_PCAN_ERROR_QOVERRUN = 0x00040
_PCAN_ERROR_QXMTFULL = 0x00080
_PCAN_ERROR_BUSPASSIVE = 0x40000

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
        self._notifier: can.Notifier | None = None
        self._reader: can.AsyncBufferedReader | None = None
        self._rx_task: asyncio.Task[None] | None = None
        self._callback: Callable[[RawBusEvent], None] | None = None
        self._sim: AutomotiveTrafficSimulator | None = None

    def set_receive_callback(self, callback: Callable[[RawBusEvent], None]) -> None:
        self._callback = callback

    async def connect(self) -> None:
        loop = asyncio.get_running_loop()
        kwargs: dict[str, Any] = {
            "interface": self.config.interface,
            "channel": self.config.hardware_channel,
        }
        if self.config.interface == "virtual":
            kwargs["receive_own_messages"] = False
        else:
            kwargs["bitrate"] = self.config.bitrate
            if self.config.fd:
                kwargs["fd"] = True
                kwargs["data_bitrate"] = self.config.data_bitrate

        self._bus = can.Bus(**kwargs)
        self._reader = can.AsyncBufferedReader()
        self._notifier = can.Notifier(self._bus, [self._reader], timeout=0.2, loop=loop)
        self._rx_task = asyncio.create_task(self._consume_loop())

        if self.config.interface == "virtual" and self.config.simulator_profile != "none":
            self._sim = AutomotiveTrafficSimulator(
                virtual_channel=self.config.hardware_channel,
                profile=self.config.simulator_profile,  # type: ignore[arg-type]
            )
            await self._sim.start()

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
                        timestamp=float(msg.timestamp or time.time()),
                        direction="Rx",
                        identifier=int(msg.arbitration_id),
                        payload=bytes(msg.data),
                        is_extended=bool(msg.is_extended_id),
                        is_fd=bool(getattr(msg, "is_fd", False)),
                        is_remote=bool(msg.is_remote_frame),
                        is_error=bool(msg.is_error_frame),
                    )
                )

    async def send_frame(
        self,
        arbitration_id: int,
        data: bytes,
        is_extended: bool = False,
        is_fd: bool = False,
        is_remote: bool = False,
    ) -> None:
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
        if self._callback is not None:
            self._callback(
                RawBusEvent(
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
            )

    def poll_bus_status(self) -> int | None:
        """Query public bus.status() for PCAN channels."""
        if self.config.interface != "pcan" or self._bus is None:
            return None
        status_fn = getattr(self._bus, "status", None)
        if not callable(status_fn):
            return None
        try:
            code = status_fn()
            return int(code) if code is not None else None
        except Exception:
            return None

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
        if self._bus is not None:
            try:
                self._bus.shutdown()
            except Exception:
                pass
            self._bus = None


@dataclass
class _WindowCounter:
    """Sliding 1-second bit & frame counter for accurate Bus Load % and FPS."""

    samples: deque[tuple[float, int]] = field(default_factory=deque)

    def add(self, now: float, bits_on_wire: int) -> None:
        self.samples.append((now, bits_on_wire))
        self.prune(now)

    def prune(self, now: float) -> tuple[int, int]:
        cutoff = now - 1.0
        while self.samples and self.samples[0][0] < cutoff:
            self.samples.popleft()
        total_frames = len(self.samples)
        total_bits = sum(b for _, b in self.samples)
        return total_frames, total_bits


@dataclass
class _PeriodicTxTask:
    info: TransmitJobInfo
    payload: bytes
    task: asyncio.Task[None] | None = None


class WorkspaceSessionCoordinator:
    """Central automotive workspace engine coordinating channels, DBCs, J1939 TP, TX, and Logging."""

    def __init__(self, sample_dbc_dir: str | Path, recordings_dir: str | Path) -> None:
        self.sample_dbc_dir = Path(sample_dbc_dir)
        self.dbc_engine = DbcEngine()
        self.tp_reassembler = J1939TransportReassembler()
        self.logger = BusSessionLogger(recordings_dir=recordings_dir)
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
        self._tx_jobs: dict[str, _PeriodicTxTask] = {}
        self._status_poll_task: asyncio.Task[None] | None = None
        self._last_status_poll_ts: dict[str, float] = {}
        self._last_bus_warning: dict[str, str | None] = {}
        self._bus_off_channels: set[str] = set()

        self.running = False
        self._measurement_t0 = time.time()
        self._seq = 0
        self._last_ts_by_key: dict[tuple[str, int], float] = {}
        self._recent_frames: deque[CanFrameRecord] = deque(maxlen=4000)
        self._ws_queues: set[asyncio.Queue[CanFrameRecord]] = set()

    def subscribe(self) -> asyncio.Queue[CanFrameRecord]:
        q: asyncio.Queue[CanFrameRecord] = asyncio.Queue(maxsize=4096)
        self._ws_queues.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[CanFrameRecord]) -> None:
        self._ws_queues.discard(q)

    def get_recent_frames(self, limit: int = 400) -> list[CanFrameRecord]:
        items = list(self._recent_frames)
        return items[-limit:]

    def upsert_channel(self, cfg: ChannelConfig) -> ChannelConfig:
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

    async def start_measurement(self) -> dict[str, Any]:
        if self.running:
            return self.get_status_snapshot()

        self._measurement_t0 = time.time()
        self._seq = 0
        self._last_ts_by_key.clear()
        self._recent_frames.clear()
        self._last_status_poll_ts.clear()
        self._last_bus_warning.clear()
        self._bus_off_channels.clear()
        self.tp_reassembler.reset()

        for ch_id, cfg in self.channels.items():
            self._counters[ch_id] = _WindowCounter()
            st = ChannelStats(id=ch_id)
            self.stats[ch_id] = st
            if not cfg.enabled:
                continue
            transport = PythonCanChannelTransport(cfg)
            transport.set_receive_callback(self._handle_raw_event)
            try:
                await transport.connect()
                self._transports[ch_id] = transport
                st.status = "connected"
            except Exception as exc:
                st.status = "error"
                st.error_message = str(exc)

        self.running = True
        self._poll_connected_bus_statuses(force=True)
        self._status_poll_task = asyncio.create_task(self._status_poll_loop())
        return self.get_status_snapshot()

    async def stop_measurement(self) -> dict[str, Any]:
        if self._status_poll_task is not None:
            self._status_poll_task.cancel()
            await asyncio.gather(self._status_poll_task, return_exceptions=True)
            self._status_poll_task = None

        for job_id in list(self._tx_jobs.keys()):
            await self.stop_transmit_job(job_id)

        for ch_id, transport in list(self._transports.items()):
            await transport.disconnect()
            if ch_id in self.stats:
                self.stats[ch_id].status = "disconnected"
                self.stats[ch_id].fps = 0.0
                self.stats[ch_id].bus_load_pct = 0.0
                self.stats[ch_id].bus_warning = None
        self._transports.clear()
        self._last_status_poll_ts.clear()
        self._last_bus_warning.clear()
        self._bus_off_channels.clear()
        self.running = False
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

    def _stop_channel_tx_jobs_for_bus_off(self, ch_id: str, warning: str) -> None:
        stop_reason = f"Cyclic TX stopped: {warning}"
        for job in self._tx_jobs.values():
            if job.info.channel == ch_id and job.info.active:
                self.stats[ch_id].last_tx_error = stop_reason
                job.info.active = False
                job.info.last_error = stop_reason
                if job.task is not None and not job.task.done():
                    job.task.cancel()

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
        status_code = transport.poll_bus_status()
        if status_code is None:
            return None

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
            "replaying": self.replayer.status.active,
            "replay_file": self.replayer.status.filename,
            "replay_progress": f"{self.replayer.status.replayed_frames}/{self.replayer.status.total_frames}",
            "channels": channels_out,
        }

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
            ),
            record_to_logger=False,
        )

    def _handle_raw_event(self, evt: RawBusEvent, record_to_logger: bool = True) -> None:
        cfg = self.channels.get(evt.channel)
        st = self.stats.get(evt.channel)
        now = time.time()

        overhead = 67 if evt.is_extended else 47
        wire_bits = int((overhead + 8 * len(evt.payload)) * 1.15)
        if evt.channel in self._counters:
            self._counters[evt.channel].add(now, wire_bits)

        if st is not None:
            if evt.is_error:
                st.error_count += 1
            elif evt.direction == "Tx":
                st.tx_count += 1
            else:
                st.rx_count += 1

        if record_to_logger and self.logger.status.active:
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

        self._emit_processed_frame(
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
        if reassembled is not None:
            self._emit_processed_frame(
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
    ) -> None:
        self._seq += 1
        key = (channel, arbitration_id)
        prev_ts = self._last_ts_by_key.get(key)
        dt = round(max(0.0, timestamp - prev_ts), 6) if prev_ts is not None else 0.0
        self._last_ts_by_key[key] = timestamp
        rel_time = round(max(0.0, timestamp - self._measurement_t0), 6)

        pgn = j1939_info.pgn if j1939_info is not None else None
        msg_name, sender, signals = self.dbc_engine.decode_frame(
            dbc_ids=dbc_ids,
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
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(record)
            except asyncio.QueueFull:
                pass

    async def transmit(self, req: TransmitRequest) -> TransmitJobInfo:
        """Send a single-shot frame or start/update a periodic cyclic transmit job."""
        cfg = self.channels.get(req.channel)
        if cfg is None:
            raise ValueError(f"Channel '{req.channel}' is not configured")

        if req.arbitration_id < 0 or req.arbitration_id > 0x1FFFFFFF:
            raise ValueError(
                f"Arbitration ID {req.arbitration_id} out of range (must be 0x0..0x1FFFFFFF)"
            )

        msg_name: str | None = None
        if req.mode == "signals":
            payload, msg = self.dbc_engine.encode_frame(
                dbc_id=req.dbc_id,
                arbitration_id=req.arbitration_id,
                signal_values=req.signal_values,
            )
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

        job_id = req.job_id or f"tx_{uuid.uuid4().hex[:8]}"
        if job_id in self._tx_jobs:
            await self.stop_transmit_job(job_id)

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
                raise RuntimeError(reason) from exc

            info.sent_count = 1
            info.active = False
            info.last_error = None
            if st is not None:
                st.last_tx_error = None
            return info

        job = _PeriodicTxTask(info=info, payload=payload)
        job.task = asyncio.create_task(self._periodic_tx_loop(job))
        self._tx_jobs[job_id] = job
        return info

    async def _periodic_tx_loop(self, job: _PeriodicTxTask) -> None:
        interval_s = max(0.005, job.info.period_ms / 1000.0)
        consecutive_failures = 0
        try:
            while job.info.active and self.running:
                transport = self._transports.get(job.info.channel)
                st = self.stats.get(job.info.channel)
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
                        break
                    if consecutive_failures >= _CYCLIC_TX_MAX_CONSECUTIVE_FAILURES:
                        stop_reason = (
                            f"Cyclic TX stopped after {consecutive_failures} consecutive failed sends: {reason}"
                        )
                        job.info.last_error = stop_reason
                        if st is not None:
                            st.last_tx_error = stop_reason
                        break
                    job.info.last_error = reason
                    if st is not None:
                        st.last_tx_error = reason
                    backoff_s = max(
                        interval_s,
                        _CYCLIC_TX_BACKOFF_SCHEDULE_S[
                            min(consecutive_failures - 1, len(_CYCLIC_TX_BACKOFF_SCHEDULE_S) - 1)
                        ],
                    )
                    await asyncio.sleep(backoff_s)
                    continue

                if job.info.channel in self._bus_off_channels:
                    break
                await asyncio.sleep(interval_s)
        finally:
            job.info.active = False

    def list_transmit_jobs(self) -> list[TransmitJobInfo]:
        return [j.info for j in self._tx_jobs.values()]

    async def stop_transmit_job(self, job_id: str) -> bool:
        job = self._tx_jobs.pop(job_id, None)
        if job is None:
            return False
        job.info.active = False
        if job.task is not None:
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)
        return True
