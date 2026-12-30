"""Read-only local ETS2 telemetry receiver and VSS bridge for MacVector."""

from .receiver import (
    DEFAULT_STALE_TIMEOUT_S,
    EXPECTED_SOURCE,
    MAX_DATAGRAM_BYTES,
    MAX_HISTORY_SAMPLES,
    PROTOCOL_VERSION,
    SOCKET_FILENAME,
    SPEED_MPS_TO_KMH,
    VSS_ENGINE_SPEED_PATH,
    VSS_VEHICLE_SPEED_PATH,
    Ets2TelemetryReceiver,
    default_ets2_socket_dir,
    parse_ets2_datagram,
)
from .router import Ets2StartRequest, create_ets2_router

__all__ = [
    "DEFAULT_STALE_TIMEOUT_S",
    "EXPECTED_SOURCE",
    "Ets2StartRequest",
    "Ets2TelemetryReceiver",
    "MAX_DATAGRAM_BYTES",
    "MAX_HISTORY_SAMPLES",
    "PROTOCOL_VERSION",
    "SOCKET_FILENAME",
    "SPEED_MPS_TO_KMH",
    "VSS_ENGINE_SPEED_PATH",
    "VSS_VEHICLE_SPEED_PATH",
    "create_ets2_router",
    "default_ets2_socket_dir",
    "parse_ets2_datagram",
]
