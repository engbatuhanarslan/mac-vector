"""Pydantic data models for MacVector REST & WebSocket IPC."""

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


class FeatureAvailability(BaseModel):
    available: bool
    reason: str | None = None


class PlatformCapabilities(BaseModel):
    platform: Literal["macos", "linux", "windows"]
    scripts: FeatureAvailability
    ets2: FeatureAvailability


class HardwareInterfaceInfo(BaseModel):
    interface: str
    title: str
    macos_supported: bool = True
    driver_available: bool = True
    supports_fd: bool = False
    detected_channels: list[str] = Field(default_factory=list)
    notes: str = ""


class ChannelConfig(BaseModel):
    id: str = Field(..., description="Logical channel ID, e.g., CAN1 or CAN2")
    enabled: bool = True
    interface: str = Field(default="virtual", description="python-can interface name")
    hardware_channel: str = Field(default="vcan_bus_1", description="Underlying python-can channel identifier")
    bitrate: int = Field(default=500000)
    fd: bool = Field(default=False)
    data_bitrate: int = Field(default=2000000)
    protocol_hint: Literal["can", "j1939"] = "can"
    listen_only: bool = False
    dbc_ids: list[str] = Field(default_factory=list)
    simulator_profile: Literal["none", "ev_powertrain", "j1939_fleet", "mixed"] = "ev_powertrain"


class ChannelStats(BaseModel):
    id: str
    status: Literal["disconnected", "connected", "error"] = "disconnected"
    error_message: str | None = None
    bus_load_pct: float = 0.0
    fps: float = 0.0
    rx_count: int = 0
    tx_count: int = 0
    tx_attempt_count: int = 0
    tx_failed_count: int = 0
    error_count: int = 0
    bus_warning: str | None = None
    last_tx_error: str | None = None


class DecodedSignalValue(BaseModel):
    raw: int | float | str
    value: int | float | str
    unit: str = ""
    label: str | None = None
    spn: int | None = None


class J1939FrameInfo(BaseModel):
    priority: int
    edp: int
    dp: int
    pf: int
    ps: int
    pdu_format: Literal["PDU1", "PDU2"]
    pgn: int
    pgn_hex: str
    pgn_label: str
    sa: int
    sa_hex: str
    da: int
    da_hex: str
    is_tp_control: bool = False
    is_tp_data: bool = False
    is_tp_reassembled: bool = False
    tp_protocol: Literal["BAM", "RTS/CTS"] | None = None
    tp_total_bytes: int | None = None
    tp_packets: int | None = None


class CanFrameRecord(BaseModel):
    seq: int
    timestamp: float
    rel_time: float
    dt: float
    channel: str
    direction: Literal["Rx", "Tx"]
    arbitration_id: int
    id_hex: str
    frame_type: Literal["Std", "Ext", "FD Std", "FD Ext", "RTR", "ERR"]
    is_extended: bool = False
    is_fd: bool = False
    is_remote: bool = False
    is_error: bool = False
    dlc: int
    data_hex: str
    data_ascii: str
    message_name: str | None = None
    sender: str | None = None
    signals: dict[str, DecodedSignalValue] = Field(default_factory=dict)
    j1939: J1939FrameInfo | None = None


class SignalUpdatePayload(BaseModel):
    name: str
    start_bit: int = Field(..., ge=0, le=511)
    length: int = Field(..., ge=1, le=64)
    byte_order: Literal["little_endian", "big_endian"] = "little_endian"
    value_type: Literal["unsigned", "signed", "float"] = "unsigned"
    scale: float = 1.0
    offset: float = 0.0
    minimum: float | None = None
    maximum: float | None = None
    unit: str = ""
    is_multiplexer: bool = False
    multiplexer_ids: list[int] | None = None
    multiplexer_signal: str | None = None
    comment: str | None = None
    choices: dict[int, str] | None = None
    spn: int | None = None


class TransmitPayload(BaseModel):
    channel: str = "CAN1"
    arbitration_id: int
    is_extended: bool = False
    is_fd: bool = False
    periodic: bool = False
    period_ms: int = Field(default=100, ge=5, le=60000)
    mode: Literal["raw", "signals"] = "raw"
    data_hex: str = "00 00 00 00 00 00 00 00"
    dbc_id: str | None = None
    signal_values: dict[str, float | int | str] = Field(default_factory=dict)


class TransmitRequest(TransmitPayload):
    job_id: str | None = None
    # Required on physical interfaces. See can_bus/tx_confirmation.py.
    confirmation_token: str | None = None


class TxMessageStartRequest(BaseModel):
    confirmation_token: str | None = None


class TransmitConfirmation(BaseModel):
    confirmation_token: str
    expires_in_s: float


class TxMessageDraft(TransmitPayload):
    name: str = Field(default="", max_length=128)


class TxMessage(TxMessageDraft):
    id: str


class TransmitJobInfo(BaseModel):
    job_id: str
    channel: str
    arbitration_id: int
    id_hex: str
    message_name: str | None = None
    is_extended: bool
    is_fd: bool
    periodic: bool
    period_ms: int
    data_hex: str
    active: bool = True
    sent_count: int = 0
    attempt_count: int = 0
    failed_count: int = 0
    last_error: str | None = None


class LoggingStartRequest(BaseModel):
    filename: str | None = None
    format: Literal["asc", "blf", "csv"] = "asc"


class LoggingTriggerConfig(BaseModel):
    enabled: bool = False
    key: str = ""
    op: Literal[">", "<"] = ">"
    threshold: float = 0.0
    format: Literal["asc", "blf", "csv"] = "asc"


class LoggingTriggerState(LoggingTriggerConfig):
    fired: bool = False
    error: str | None = None


class LoggingCompareRequest(BaseModel):
    files: list[str]


class TrafficAnalysisRequest(BaseModel):
    filename: str
    channel: str | None = None
    bitrate: int | None = Field(default=None, gt=0)
    bucket_count: int = Field(default=60, ge=10, le=240)
    max_frames: int = Field(default=500_000, ge=1, le=2_000_000)
    max_anomalies: int = Field(default=200, ge=1, le=500)
    cycle_tolerance_pct: float = Field(default=20.0, ge=0, le=1_000)


class J1939DiagnosticsRequest(BaseModel):
    filename: str
    channel: str | None = None
    max_frames: int = Field(default=500_000, ge=1, le=2_000_000)
    max_timeline_events: int = Field(default=1_000, ge=1, le=5_000)
    max_faults: int = Field(default=2_000, ge=1, le=10_000)


class UdsLogInspectRequest(BaseModel):
    filename: str
    channel: str = "CAN1"
    request_id: int
    response_id: int
    is_extended: bool = False
    max_frames: int = Field(default=500_000, ge=1, le=2_000_000)
    max_records: int = Field(default=1_000, ge=1, le=5_000)


class LoggingPdfReportRequest(BaseModel):
    filename: str
    title: str | None = None
    notes: str | None = None
    channel: str | None = None
    bitrate: int | None = None
    include_timeline: bool = True
    include_top_ids: bool = True
    include_anomalies: bool = True
    max_frames: int = 500_000


class ReplayStartRequest(BaseModel):
    filename: str
    channel_override: str | None = None
    speed: float = Field(default=1.0, ge=0.1, le=20.0)


class DbcTextUploadRequest(BaseModel):
    filename: str
    content: str
    bind_channel: str | None = None


class SampleDbcLoadRequest(BaseModel):
    sample_name: Literal["powertrain_ev", "j1939_heavy_duty"]
    bind_channel: str | None = None


class ScriptSaveRequest(BaseModel):
    code: str


class ScriptValidateRequest(BaseModel):
    code: str


class ScriptRunRequest(BaseModel):
    code: str
    timeout_s: float = Field(default=5.0, ge=0.5, le=15.0)
    log_filename: str | None = None


class RecordingReviewOpenRequest(BaseModel):
    filename: str


class RecordingReviewFramesRequest(BaseModel):
    filename: str
    time_s: float = 0.0
    limit: int = Field(default=250, ge=1, le=1_000)
    before: int | None = Field(default=None, ge=0, le=999)
    signal_keys: list[str] = Field(default_factory=list)
    client_id: str | None = Field(default=None, max_length=64)


class RecordingReviewSignalsRequest(BaseModel):
    filename: str
    signal_keys: list[str] = Field(default_factory=list)
    start_s: float | None = None
    end_s: float | None = None
    buckets: int = Field(default=400, ge=10, le=1_000)
    client_id: str | None = Field(default=None, max_length=64)
