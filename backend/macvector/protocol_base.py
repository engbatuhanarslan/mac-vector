"""Modular protocol/bus abstraction layer.

Phase 1 implements CAN and CAN FD (including SAE J1939 over 29-bit CAN) via python-can.
Future phases (LIN, Automotive Ethernet SOME/IP & DoIP) can subclass BusTransport
without changing the workspace session coordinator or WebSocket streaming pipeline.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import Enum
from typing import Any, Callable


class BusProtocolFamily(str, Enum):
    CAN = "can"
    CAN_FD = "can_fd"
    J1939 = "j1939"
    # Reserved for Phase 2+ expansion:
    LIN = "lin"
    ETHERNET_SOMEIP = "ethernet_someip"


@dataclass
class RawBusEvent:
    """Protocol-agnostic bus packet representation before protocol decoding."""

    protocol: BusProtocolFamily
    channel: str
    timestamp: float
    direction: str  # "Rx" | "Tx"
    identifier: int
    payload: bytes
    is_extended: bool = False
    is_fd: bool = False
    is_remote: bool = False
    is_error: bool = False
    metadata: dict[str, Any] | None = None


class BusTransport(ABC):
    """Abstract base interface for automotive bus hardware/virtual transports."""

    protocol_family: BusProtocolFamily = BusProtocolFamily.CAN

    @abstractmethod
    async def connect(self) -> None:
        """Open underlying hardware or virtual bus adapter."""

    @abstractmethod
    async def disconnect(self) -> None:
        """Close underlying hardware or virtual bus adapter cleanly."""

    @abstractmethod
    async def send_frame(
        self,
        arbitration_id: int,
        data: bytes,
        is_extended: bool = False,
        is_fd: bool = False,
        is_remote: bool = False,
    ) -> None:
        """Transmit a frame onto the bus."""

    @abstractmethod
    def set_receive_callback(self, callback: Callable[[RawBusEvent], None]) -> None:
        """Register listener invoked for every incoming or echoed bus event."""
