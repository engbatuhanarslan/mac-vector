"""Unit tests for SAE J1939 29-bit ID decoding and Transport Protocol (BAM & RTS/CTS) reassembly."""

from __future__ import annotations

import math

from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_RTS,
    J1939TransportReassembler,
    build_j1939_id,
    decode_j1939_id,
)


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
