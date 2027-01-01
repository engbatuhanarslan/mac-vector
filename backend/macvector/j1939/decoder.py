"""SAE J1939 29-bit Identifier Decoder & Transport Protocol (TP) Multi-Packet Reassembler.

Implements SAE J1939-21:
- 29-bit CAN ID breakdown:
  - Bits 26..28: Priority (0..7)
  - Bit 25: Extended Data Page (EDP)
  - Bit 24: Data Page (DP)
  - Bits 16..23: PDU Format (PF)
  - Bits 8..15: PDU Specific (PS) -> Destination Address (DA) if PF < 240 (PDU1),
                or Group Extension (GE) if PF >= 240 (PDU2, broadcast DA = 0xFF)
  - Bits 0..7: Source Address (SA)
- PGN calculation:
  - PDU1 (PF < 240): PGN = (EDP << 17) | (DP << 16) | (PF << 8)
  - PDU2 (PF >= 240): PGN = (EDP << 17) | (DP << 16) | (PF << 8) | PS
- Transport Protocol (TP):
  - PGN 60416 (0x0EC00) TP.CM:
    - Control 0x20 (32): BAM (Broadcast Announce Message)
    - Control 0x10 (16): RTS (Request To Send)
    - Control 0x11 (17): CTS (Clear To Send)
    - Control 0x13 (19): EndOfMsgAck
    - Control 0xFF (255): ConnAbort
  - PGN 60160 (0x0EB00) TP.DT:
    - Byte 0: Sequence Number (1..255)
    - Bytes 1..7: Up to 7 payload bytes per packet
"""

from __future__ import annotations

import os
from types import ModuleType
from dataclasses import dataclass, field
from typing import Literal

from ..models import J1939FrameInfo

PGN_TP_CM = 0x0EC00  # 60416
PGN_TP_DT = 0x0EB00  # 60160

TP_CTRL_RTS = 0x10
TP_CTRL_CTS = 0x11
TP_CTRL_EOM_ACK = 0x13
TP_CTRL_BAM = 0x20
TP_CTRL_ABORT = 0xFF

WELL_KNOWN_PGNS: dict[int, str] = {
    61443: "ETC1 (Electronic Transmission Controller 1)",
    61444: "EEC1 (Electronic Engine Controller 1)",
    65251: "EC1 (Engine Configuration 1)",
    65260: "VI (Vehicle Identification)",
    65262: "ET1 (Engine Temperature 1)",
    65263: "EFL/P1 (Engine Fluid Level/Pressure 1)",
    65265: "CCVS1 (Cruise Control/Vehicle Speed 1)",
    65269: "AMB (Ambient Conditions)",
    65271: "VEP1 (Vehicle Electrical Power 1)",
    60416: "TP.CM (Transport Protocol Connection Mgmt)",
    60160: "TP.DT (Transport Protocol Data Transfer)",
    59904: "RQST (PGN Request)",
    60928: "ACL (Address Claimed)",
    65226: "DM1 (Active Diagnostic Trouble Codes)",
    65227: "DM2 (Previously Active Diagnostic Trouble Codes)",
}


def decode_j1939_id(arbitration_id: int) -> J1939FrameInfo:
    """Decode a 29-bit extended CAN arbitration ID per SAE J1939-21."""
    can_id = arbitration_id & 0x1FFFFFFF
    priority = (can_id >> 26) & 0x07
    edp = (can_id >> 25) & 0x01
    dp = (can_id >> 24) & 0x01
    pf = (can_id >> 16) & 0xFF
    ps = (can_id >> 8) & 0xFF
    sa = can_id & 0xFF

    if pf < 240:
        pdu_format: Literal["PDU1", "PDU2"] = "PDU1"
        da = ps
        pgn = (edp << 17) | (dp << 16) | (pf << 8)
    else:
        pdu_format = "PDU2"
        da = 0xFF
        pgn = (edp << 17) | (dp << 16) | (pf << 8) | ps

    label = WELL_KNOWN_PGNS.get(pgn, f"PGN {pgn}")
    return J1939FrameInfo(
        priority=priority,
        edp=edp,
        dp=dp,
        pf=pf,
        ps=ps,
        pdu_format=pdu_format,
        pgn=pgn,
        pgn_hex=f"0x{pgn:05X}",
        pgn_label=label,
        sa=sa,
        sa_hex=f"0x{sa:02X}",
        da=da,
        da_hex=f"0x{da:02X}",
        is_tp_control=(pgn == PGN_TP_CM),
        is_tp_data=(pgn == PGN_TP_DT),
    )


def build_j1939_id(
    pgn: int,
    sa: int,
    priority: int = 6,
    da: int = 0xFF,
) -> int:
    """Construct a 29-bit SAE J1939 CAN arbitration ID from PGN, SA, DA, and Priority."""
    edp = (pgn >> 17) & 0x01
    dp = (pgn >> 16) & 0x01
    pf = (pgn >> 8) & 0xFF
    if pf < 240:
        ps = da & 0xFF
    else:
        ps = pgn & 0xFF
    return (
        ((priority & 0x07) << 26)
        | (edp << 25)
        | (dp << 24)
        | (pf << 16)
        | (ps << 8)
        | (sa & 0xFF)
    )


def _load_rust_core() -> ModuleType | None:
    if os.environ.get("MACVECTOR_USE_RUST") != "1":
        return None
    try:
        import macvector_rust_core
    except Exception:
        # Optional extensions can also fail during native initialization.
        return None
    return macvector_rust_core


_rust_core = _load_rust_core()
_rust_extract_pgn = getattr(_rust_core, "extract_pgn", None)
if not callable(_rust_extract_pgn):
    _rust_extract_pgn = None


def extract_pgn_from_dbc_frame_id(frame_id: int) -> int:
    """Extract normalized 18-bit PGN from a cantools/DBC frame_id."""
    global _rust_extract_pgn
    can_id = frame_id & 0x1FFFFFFF
    extract = _rust_extract_pgn
    if extract is not None:
        try:
            pgn = extract(can_id)
        except Exception:
            pass
        else:
            # Phase 0 also rejects plausible but incorrect values from stale builds.
            mask = 0x3FF00 if ((can_id >> 16) & 0xFF) < 240 else 0x3FFFF
            if type(pgn) is int and pgn == ((can_id >> 8) & mask):
                return pgn
        _rust_extract_pgn = None
    return decode_j1939_id(can_id).pgn


def tp_announcement(data: bytes) -> tuple[int, int]:
    """Return (total bytes, packets to accept) from a BAM or RTS of at least 8 bytes.

    Accepts 0 packets when the count does not match the size, or the size needs no transfer.
    The session is still opened: it ends an earlier one with the same key and absorbs the
    packets that follow, so they cannot enter another transfer. It never completes.
    """
    total_bytes = data[1] | (data[2] << 8)
    total_packets = data[3]
    valid = total_bytes > 8 and total_packets == (total_bytes + 6) // 7
    return total_bytes, total_packets if valid else 0


def tp_packet_is_activity(data: bytes, total_bytes: int, total_packets: int) -> bool:
    """Whether a TP.DT packet keeps its session alive.

    True for a packet that can be stored: known sequence number, and 7 data bytes or, in the
    last packet, at least the remaining bytes. Also true for any packet of a rejected
    announcement (0 packets), so that its session absorbs the whole transfer.
    """
    if total_packets == 0:
        return True
    needed = min(7, total_bytes - (data[0] - 1) * 7)
    return 1 <= data[0] <= total_packets and len(data) - 1 >= needed


@dataclass
class _TpSession:
    channel: str
    sa: int
    da: int
    target_pgn: int
    total_bytes: int
    total_packets: int
    protocol: Literal["BAM", "RTS/CTS"]
    started_at: float
    last_activity_at: float
    packets: dict[int, bytes] = field(default_factory=dict)


@dataclass
class ReassembledJ1939Message:
    channel: str
    timestamp: float
    synthetic_can_id: int
    payload: bytes
    j1939_info: J1939FrameInfo


class J1939TransportReassembler:
    """Stateful multi-packet J1939 Transport Protocol reassembler (BAM & RTS/CTS)."""

    def __init__(self, session_timeout_s: float = 5.0) -> None:
        self._timeout_s = session_timeout_s
        # Keyed by (channel, sa, da) where da=0xFF for BAM and specific peer DA for RTS/CTS
        self._sessions: dict[tuple[str, int, int], _TpSession] = {}

        self._rust_tp = None
        if _rust_core is not None:
            try:
                self._rust_tp = _rust_core.TransportReassembler(session_timeout_s)
            except Exception:
                # Missing or incompatible optional class (including Phase 0 builds).
                pass

    @property
    def pending_count(self) -> int:
        if hasattr(self._rust_tp, "pending_count"):
            return self._rust_tp.pending_count()
        return len(self._sessions)

    def reset(self) -> None:
        self._sessions.clear()
        if self._rust_tp is not None:
            try:
                self._rust_tp.reset()
            except Exception:
                self._rust_tp = None

    def _evict_expired(self, now: float) -> None:
        expired = [
            key
            for key, sess in self._sessions.items()
            if (now - sess.last_activity_at) > self._timeout_s
        ]
        for key in expired:
            self._sessions.pop(key, None)

    def feed(
        self,
        channel: str,
        timestamp: float,
        arbitration_id: int,
        data: bytes,
    ) -> tuple[J1939FrameInfo, ReassembledJ1939Message | None]:
        """Process a 29-bit J1939 frame and return (frame_info, optional_reassembled_msg)."""
        info = decode_j1939_id(arbitration_id)
        if self._rust_tp is not None:
            try:
                result = self._rust_tp.feed(channel, timestamp, arbitration_id & 0x1FFFFFFF, bytes(data))
                if result is None:
                    return info, None
                pgn, da, protocol, length, count, payload = result
                return info, self._completed(
                    channel, timestamp, info.sa, da, pgn, protocol, length, count, payload
                )
            except Exception:
                # Do not mix fragments from a failed native session with new Python sessions.
                self._rust_tp = None
        self._evict_expired(timestamp)

        if info.pgn == PGN_TP_CM and len(data) >= 8:
            ctrl = data[0]
            target_pgn = data[5] | (data[6] << 8) | (data[7] << 16)
            if ctrl == TP_CTRL_BAM:
                total_bytes, total_packets = tp_announcement(data)
                self._sessions[(channel, info.sa, 0xFF)] = _TpSession(
                    channel=channel,
                    sa=info.sa,
                    da=0xFF,
                    target_pgn=target_pgn,
                    total_bytes=total_bytes,
                    total_packets=total_packets,
                    protocol="BAM",
                    started_at=timestamp,
                    last_activity_at=timestamp,
                )
            elif ctrl == TP_CTRL_RTS:
                total_bytes, total_packets = tp_announcement(data)
                self._sessions[(channel, info.sa, info.da)] = _TpSession(
                    channel=channel,
                    sa=info.sa,
                    da=info.da,
                    target_pgn=target_pgn,
                    total_bytes=total_bytes,
                    total_packets=total_packets,
                    protocol="RTS/CTS",
                    started_at=timestamp,
                    last_activity_at=timestamp,
                )
            elif ctrl == TP_CTRL_ABORT:
                self._sessions.pop((channel, info.sa, info.da), None)
                self._sessions.pop((channel, info.da, info.sa), None)
            return info, None

        if info.pgn == PGN_TP_DT and len(data) >= 2:
            key = (channel, info.sa, info.da)
            sess = self._sessions.get(key)
            if sess is None and info.da != 0xFF:
                # Fallback check if broadcast session exists for this SA
                sess = self._sessions.get((channel, info.sa, 0xFF))
                if sess is not None:
                    key = (channel, info.sa, 0xFF)
            if sess is None:
                return info, None

            if not tp_packet_is_activity(data, sess.total_bytes, sess.total_packets):
                return info, None
            sess.last_activity_at = timestamp
            if sess.total_packets == 0:
                return info, None
            sess.packets[data[0]] = bytes(data[1:8])

            if len(sess.packets) == sess.total_packets:
                assembled = b"".join(
                    sess.packets[idx] for idx in range(1, sess.total_packets + 1)
                )[: sess.total_bytes]
                self._sessions.pop(key, None)

                return info, self._completed(
                    channel, timestamp, sess.sa, sess.da, sess.target_pgn, sess.protocol,
                    sess.total_bytes, sess.total_packets, assembled,
                )

        return info, None

    @staticmethod
    def _completed(
        channel: str, timestamp: float, sa: int, da: int, pgn: int,
        protocol: Literal["BAM", "RTS/CTS"], length: int, count: int, payload: bytes,
    ) -> ReassembledJ1939Message:
        synthetic_id = build_j1939_id(pgn=pgn, sa=sa, da=da)
        info = decode_j1939_id(synthetic_id)
        info.is_tp_reassembled = True
        info.tp_protocol = protocol
        info.tp_total_bytes = length
        info.tp_packets = count
        return ReassembledJ1939Message(channel, timestamp, synthetic_id, payload, info)
