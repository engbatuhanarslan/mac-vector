"""Unit tests for SAE J1939 29-bit ID decoding and Transport Protocol (BAM & RTS/CTS) reassembly."""

from __future__ import annotations

import math
from pathlib import Path

import can
import pytest

from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_RTS,
    J1939TransportReassembler,
    build_j1939_id,
    decode_j1939_id,
)
from macvector.logging_io.recorder import BusSessionLogger


def test_decode_j1939_pdu2_eec1() -> None:
    # 0x0CF00400 -> Priority 3, EDP 0, DP 0, PF 0xF0 (240 >= 240 -> PDU2), PS 0x04 -> PGN 0x0F004 (61444), SA 0x00, DA 0xFF
    info = decode_j1939_id(0x0CF00400)
    assert info.priority == 3
    assert info.edp == 0
    assert info.dp == 0
    assert info.pdu_format == "PDU2"
    assert info.pgn == 61444
    assert info.pgn_hex == "0x0F004"
    assert info.sa == 0x00
    assert info.da == 0xFF


def test_decode_j1939_pdu1_peer_to_peer() -> None:
    # TP.CM RTS from SA 0x00 to DA 0x03 with priority 7 -> 0x1CEC0300
    arb_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x00, priority=7, da=0x03)
    assert arb_id == 0x1CEC0300
    info = decode_j1939_id(arb_id)
    assert info.priority == 7
    assert info.pdu_format == "PDU1"
    assert info.pgn == PGN_TP_CM
    assert info.sa == 0x00
    assert info.da == 0x03
    assert info.is_tp_control is True


def test_j1939_tp_bam_reassembly() -> None:
    reassembler = J1939TransportReassembler()
    payload = b"1M8GDM9AXKP042788"  # 17-byte VIN
    pgn_vi = 65260  # 0x0FEEC
    num_pkts = math.ceil(len(payload) / 7)  # 3 packets

    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x21, priority=7, da=0xFF)
    cm_data = bytes([
        TP_CTRL_BAM,
        len(payload) & 0xFF,
        (len(payload) >> 8) & 0xFF,
        num_pkts,
        0xFF,
        pgn_vi & 0xFF,
        (pgn_vi >> 8) & 0xFF,
        (pgn_vi >> 16) & 0xFF,
    ])
    _, res = reassembler.feed("CAN2", 1.0, cm_id, cm_data)
    assert res is None

    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x21, priority=7, da=0xFF)
    for seq in range(1, num_pkts + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        _, res = reassembler.feed("CAN2", 1.0 + seq * 0.02, dt_id, bytes([seq]) + chunk)
        if seq < num_pkts:
            assert res is None
        else:
            assert res is not None
            assert res.payload == payload
            assert res.j1939_info.pgn == pgn_vi
            assert res.j1939_info.is_tp_reassembled is True
            assert res.j1939_info.tp_protocol == "BAM"
            assert res.j1939_info.tp_total_bytes == 17


def test_j1939_tp_rts_cts_reassembly() -> None:
    reassembler = J1939TransportReassembler()
    payload = bytes(range(24))  # 24-byte EC1 config
    pgn_ec1 = 65251
    num_pkts = 4

    rts_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x00, priority=7, da=0x03)
    rts_data = bytes([
        TP_CTRL_RTS,
        len(payload),
        0x00,
        num_pkts,
        num_pkts,
        pgn_ec1 & 0xFF,
        (pgn_ec1 >> 8) & 0xFF,
        (pgn_ec1 >> 16) & 0xFF,
    ])
    _, res = reassembler.feed("CAN2", 2.0, rts_id, rts_data)
    assert res is None

    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x00, priority=7, da=0x03)
    for seq in range(1, num_pkts + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        _, res = reassembler.feed("CAN2", 2.0 + seq * 0.01, dt_id, bytes([seq]) + chunk)

    assert res is not None
    assert res.payload == payload
    assert res.j1939_info.pgn == pgn_ec1
    assert res.j1939_info.tp_protocol == "RTS/CTS"
    assert res.j1939_info.tp_total_bytes == 24


@pytest.mark.parametrize("fmt", ["asc", "blf"])
def test_j1939_tp_long_bam_survives_past_five_seconds_with_steady_spacing(
    tmp_path: Path, fmt: str
) -> None:
    """A valid 26-packet BAM DM1 transfer at 200 ms spacing (5.2 s total) must not time out."""
    payload = bytes([0x04, 0xFF]) + b"".join(
        bytes([i & 0xFF, 0x00, 0x03, 0x01]) for i in range(45)
    )
    assert len(payload) == 182
    num_pkts = 26
    pgn_dm1 = 65226

    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x00, priority=7, da=0xFF)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x00, priority=7, da=0xFF)
    cm_data = bytes([
        TP_CTRL_BAM,
        len(payload) & 0xFF,
        (len(payload) >> 8) & 0xFF,
        num_pkts,
        0xFF,
        pgn_dm1 & 0xFF,
        (pgn_dm1 >> 8) & 0xFF,
        (pgn_dm1 >> 16) & 0xFF,
    ])

    log_path = tmp_path / f"long_bam.{fmt}"
    writer = can.ASCWriter(str(log_path)) if fmt == "asc" else can.BLFWriter(str(log_path))
    t0 = 1_700_000_000.0
    writer.on_message_received(
        can.Message(timestamp=t0, arbitration_id=cm_id, is_extended_id=True, data=cm_data, channel=0)
    )
    for seq in range(1, num_pkts + 1):
        chunk = payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
        writer.on_message_received(
            can.Message(
                timestamp=t0 + seq * 0.200,
                arbitration_id=dt_id,
                is_extended_id=True,
                data=bytes([seq]) + chunk,
                channel=0,
            )
        )
    writer.stop()

    reassembler = J1939TransportReassembler()
    reassembled = []
    for frame in BusSessionLogger.iter_log_frames(log_path):
        _, res = reassembler.feed(
            frame["channel"], frame["timestamp"], frame["arbitration_id"], frame["data"]
        )
        if res is not None:
            reassembled.append(res)

    assert len(reassembled) == 1
    assert reassembled[0].j1939_info.pgn == pgn_dm1
    assert reassembled[0].payload == payload
    assert reassembler.pending_count == 0


def test_j1939_tp_stalled_session_still_expires_after_inactivity() -> None:
    """A session that stops receiving valid DT packets must still expire after session_timeout_s."""
    reassembler = J1939TransportReassembler(session_timeout_s=5.0)
    cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x00, priority=7, da=0xFF)
    dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x00, priority=7, da=0xFF)
    cm_data = bytes([TP_CTRL_BAM, 14, 0, 2, 0xFF, 0xCA, 0xFE, 0x00])

    reassembler.feed("CAN1", 10.0, cm_id, cm_data)
    reassembler.feed("CAN1", 12.0, dt_id, bytes([1, 1, 2, 3, 4, 5, 6, 7]))
    # 5.01 s after last valid DT packet -> evicted before seq 2 arrives
    _, res = reassembler.feed("CAN1", 17.01, dt_id, bytes([2, 8, 9, 10, 11, 12, 13, 14]))
    assert res is None
    assert reassembler.pending_count == 0


def _tp_cm(ctrl: int, size: int, count: int, pgn: int = 65226) -> bytes:
    return bytes([ctrl, *size.to_bytes(2, "little"), count, 0xFF, *pgn.to_bytes(3, "little")])


def _feed_all(frames: list[tuple[int, bytes]]) -> tuple[list[bytes], J1939TransportReassembler]:
    """Feed (arbitration ID, data) 10 ms apart; return completed payloads and the reassembler."""
    reassembler = J1939TransportReassembler()
    done = []
    for i, (arb_id, data) in enumerate(frames):
        _, res = reassembler.feed("CAN1", 1.0 + i * 0.01, arb_id, data)
        if res is not None:
            done.append(res.payload)
    return done, reassembler


_TP_PEERS = [pytest.param(0x20, 0xFF, id="BAM"), pytest.param(0x10, 0x30, id="RTS")]


@pytest.mark.parametrize(("ctrl", "da"), _TP_PEERS)
@pytest.mark.parametrize(("size", "count"), [(22, 2), (22, 5), (14, 3), (15, 2), (1785, 254)])
def test_tp_announcement_with_wrong_packet_count_is_not_reassembled(
    ctrl: int, da: int, size: int, count: int
) -> None:
    cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=da)
    dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=da)
    packets = [(dt, bytes([seq]) + b"1234567") for seq in range(1, count + 1)]
    done, _ = _feed_all([(cm, _tp_cm(ctrl, size, count)), *packets])
    assert done == []


@pytest.mark.parametrize(("ctrl", "da"), _TP_PEERS)
@pytest.mark.parametrize(("size", "count"), [(22, 2), (10, 1), (8, 2), (0, 0)])
def test_invalid_tp_announcement_ends_the_earlier_session(
    ctrl: int, da: int, size: int, count: int
) -> None:
    """Packets after the invalid announcement must not complete the older transfer."""
    cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=da)
    dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=da)
    done, _ = _feed_all([
        (cm, _tp_cm(ctrl, 14, 2)),
        (dt, b"\x01OLD_OLD"),
        (cm, _tp_cm(ctrl, size, count)),
        (dt, b"\x01NEW_NEW"),
        (dt, b"\x02NEW_NEW"),
    ])
    assert done == []


def test_packets_of_an_invalid_rts_do_not_enter_a_broadcast_of_the_same_unit() -> None:
    bam_cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=0xFF)
    bam_dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=0xFF)
    rts_cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=0x30)
    rts_dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=0x30)
    done, _ = _feed_all([
        (bam_cm, _tp_cm(0x20, 14, 2)),
        (rts_cm, _tp_cm(0x10, 22, 2)),
        (bam_dt, b"\x01BAM_ONE"),
        (rts_dt, b"\x01RTS_ONE"),
        (rts_dt, b"\x02RTS_TWO"),
        (bam_dt, b"\x02BAM_TWO"),
    ])
    assert done == [b"BAM_ONEBAM_TWO"]


def test_packets_addressed_to_one_unit_never_enter_a_broadcast() -> None:
    """BAM data is always global, so an addressed packet without a session is ignored."""
    bam_cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=0xFF)
    bam_dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=0xFF)
    peer_dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=0x30)
    strays = [(peer_dt, b"\x01STRAY_1"), (peer_dt, b"\x02STRAY_2")]
    done, reassembler = _feed_all([(bam_cm, _tp_cm(0x20, 14, 2)), *strays])
    assert done == [] and reassembler.pending_count == 1
    done, _ = _feed_all([
        (bam_cm, _tp_cm(0x20, 14, 2)),
        *strays,
        (bam_dt, b"\x01BAM_ONE"),
        *strays,
        (bam_dt, b"\x02BAM_TWO"),
    ])
    assert done == [b"BAM_ONEBAM_TWO"]


@pytest.mark.parametrize(("ctrl", "da"), _TP_PEERS)
def test_short_tp_data_packet_is_not_stored(ctrl: int, da: int) -> None:
    """A short packet never shifts later bytes; a full repeat still completes the transfer."""
    cm = build_j1939_id(pgn=0x0EC00, sa=0x21, da=da)
    dt = build_j1939_id(pgn=0x0EB00, sa=0x21, da=da)
    announce = (cm, _tp_cm(ctrl, 10, 2))
    first, last = (dt, b"\x01ABCDEFG"), (dt, b"\x02HIJ")

    # The last packet needs only the remaining 3 bytes.
    assert _feed_all([announce, first, last])[0] == [b"ABCDEFGHIJ"]

    for short in (b"\x01ABCDEF", b"\x01A"):
        done, reassembler = _feed_all([announce, (dt, short), last])
        assert done == [] and reassembler.pending_count == 1
        assert _feed_all([announce, (dt, short), last, first])[0] == [b"ABCDEFGHIJ"]
    # A short repeat does not replace a full packet.
    assert _feed_all([announce, first, (dt, b"\x01X"), last])[0] == [b"ABCDEFGHIJ"]

    done, reassembler = _feed_all([announce, first, (dt, b"\x02HI")])
    assert done == [] and reassembler.pending_count == 1
    assert _feed_all([announce, first, (dt, b"\x02HI"), last])[0] == [b"ABCDEFGHIJ"]
