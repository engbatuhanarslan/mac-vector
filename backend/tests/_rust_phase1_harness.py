"""Deterministic workload harness for Phase 1 Rust vs Python differential parity tests.

Can be imported directly or executed as a standalone script in an isolated subprocess
with MACVECTOR_USE_RUST=0 or MACVECTOR_USE_RUST=1.
"""

from __future__ import annotations

import json
import math
import os
import random
import struct
import sys
from pathlib import Path
from typing import Any

from cantools.database.can import Message

from macvector.dbc.engine import DbcEngine
from macvector.j1939 import decoder as j1939_decoder
from macvector.j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_ABORT,
    TP_CTRL_BAM,
    TP_CTRL_CTS,
    TP_CTRL_EOM_ACK,
    TP_CTRL_RTS,
    J1939TransportReassembler,
    build_j1939_id,
)
from macvector.models import DecodedSignalValue, J1939FrameInfo, SignalUpdatePayload

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"


# ---------------------------------------------------------------------------
# Exact canonicalization helpers (exact Python types + IEEE-754 float bits)
# ---------------------------------------------------------------------------


def canonicalize_scalar(val: Any) -> dict[str, Any]:
    """Encode a scalar preserving exact Python type and IEEE-754 float64 bit pattern."""
    tname = type(val).__name__
    if val is None:
        return {"type": "NoneType", "value": None}
    if type(val) is bool:
        return {"type": "bool", "value": val}
    if type(val) is int:
        return {"type": "int", "value": val}
    if type(val) is float:
        bits_hex = struct.pack(">d", val).hex()
        return {
            "type": "float",
            "bits": bits_hex,
            "is_nan": math.isnan(val),
            "repr": repr(val),
        }
    if type(val) is bytes:
        return {"type": "bytes", "hex": val.hex(), "len": len(val)}
    if type(val) is str:
        return {"type": "str", "value": val}
    return {"type": tname, "repr": repr(val)}


def canonicalize_signal(sig: DecodedSignalValue) -> dict[str, Any]:
    return {
        "raw": canonicalize_scalar(sig.raw),
        "value": canonicalize_scalar(sig.value),
        "unit": canonicalize_scalar(sig.unit),
        "label": canonicalize_scalar(sig.label),
        "spn": canonicalize_scalar(sig.spn),
    }


def canonicalize_decode_result(
    result: tuple[str | None, str | None, dict[str, DecodedSignalValue]],
) -> dict[str, Any]:
    msg_name, sender, signals = result
    return {
        "msg_name": canonicalize_scalar(msg_name),
        "sender": canonicalize_scalar(sender),
        "signal_keys": list(signals.keys()),
        "signals": {k: canonicalize_signal(v) for k, v in sorted(signals.items())},
    }


def canonicalize_j1939_info(info: J1939FrameInfo) -> dict[str, Any]:
    return {
        "priority": canonicalize_scalar(info.priority),
        "edp": canonicalize_scalar(info.edp),
        "dp": canonicalize_scalar(info.dp),
        "pf": canonicalize_scalar(info.pf),
        "ps": canonicalize_scalar(info.ps),
        "pdu_format": canonicalize_scalar(info.pdu_format),
        "pgn": canonicalize_scalar(info.pgn),
        "pgn_hex": canonicalize_scalar(info.pgn_hex),
        "pgn_label": canonicalize_scalar(info.pgn_label),
        "sa": canonicalize_scalar(info.sa),
        "sa_hex": canonicalize_scalar(info.sa_hex),
        "da": canonicalize_scalar(info.da),
        "da_hex": canonicalize_scalar(info.da_hex),
        "is_tp_control": canonicalize_scalar(info.is_tp_control),
        "is_tp_data": canonicalize_scalar(info.is_tp_data),
        "is_tp_reassembled": canonicalize_scalar(info.is_tp_reassembled),
        "tp_protocol": canonicalize_scalar(info.tp_protocol),
        "tp_total_bytes": canonicalize_scalar(info.tp_total_bytes),
        "tp_packets": canonicalize_scalar(info.tp_packets),
    }


def canonicalize_tp_step(
    info: J1939FrameInfo,
    reassembled: Any,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "info": canonicalize_j1939_info(info),
        "reassembled": None,
    }
    if reassembled is not None:
        out["reassembled"] = {
            "channel": canonicalize_scalar(reassembled.channel),
            "timestamp": canonicalize_scalar(reassembled.timestamp),
            "synthetic_can_id": canonicalize_scalar(reassembled.synthetic_can_id),
            "payload": canonicalize_scalar(reassembled.payload),
            "j1939_info": canonicalize_j1939_info(reassembled.j1939_info),
        }
    return out


# ---------------------------------------------------------------------------
# Deterministic Synthetic DBC Fixtures
# ---------------------------------------------------------------------------

MIXED_LAYOUT_DBC = """VERSION "1.0"

NS_ :
\tBA_DEF_
\tBA_
\tVAL_
\tBA_DEF_DEF_

BS_:

BU_: ECU_A ECU_B

BO_ 291 MixedUnaligned: 8 ECU_A
 SG_ IntelU3 : 0|3@1+ (1,0) [0|7] "" ECU_B
 SG_ IntelS5Unaligned : 3|5@1- (1,-2) [-18|13] "cnt" ECU_B
 SG_ IntelS13Scaled : 8|13@1- (0.125,-40.5) [-552.5|471.375] "degC" ECU_B
 SG_ MotoU11Unaligned : 38|11@0+ (0.3333,1.25) [1.25|683.5] "kPa" ECU_B
 SG_ MotoS15Unaligned : 43|15@0- (0.01,-10.0) [-173.84|153.83] "Nm" ECU_B
 SG_ IntelU7EnumScaled : 24|7@1+ (2,-10) [-10|244] "mode" ECU_B
 SG_ MotoS4SignedEnum : 60|4@0- (1,0) [-8|7] "" ECU_B

BO_ 292 RoundingAndNegZero: 8 ECU_A
 SG_ NegZeroScale : 0|8@1- (-0.5,0) [-64|63.5] "V" ECU_B
 SG_ HalfToEvenA : 8|16@1+ (0.00005,0) [0|3.27675] "A" ECU_B
 SG_ HalfToEvenB : 24|16@1- (0.00015,-0.00005) [-5|5] "A" ECU_B
 SG_ IntScaleOffset : 40|8@1- (3,-100) [-484|281] "raw" ECU_B
 SG_ MotoNegScale : 55|12@0- (-0.125,10.0) [-246|266] "m/s" ECU_B

BA_DEF_ SG_ "SPN" INT 0 524287 ;
BA_DEF_DEF_ "SPN" 0 ;
BA_ "SPN" SG_ 291 IntelS13Scaled 520101 ;
BA_ "SPN" SG_ 291 MotoU11Unaligned 520102 ;

VAL_ 291 IntelU3 0 "Off" 1 "Init" 3 "Run" 7 "Fault" ;
VAL_ 291 IntelU7EnumScaled 0 "ZeroState" 5 "ActiveState" 127 "MaxState" ;
VAL_ 291 MotoS4SignedEnum -8 "MinNeg" -1 "MinusOne" 0 "Neutral" 7 "MaxPos" ;
"""

EDGE_WIDTHS_DBC = """VERSION "1.0"

BS_:

BU_: EdgeNode

BO_ 301 EdgeWidthsIntelA: 8 EdgeNode
 SG_ U1_I : 0|1@1+ (1,0) [0|1] "" Vector__XXX
 SG_ S1_I : 1|1@1- (1,0) [-1|0] "" Vector__XXX
 SG_ U7_I : 2|7@1+ (1,0) [0|127] "" Vector__XXX
 SG_ S9_I : 9|9@1- (1,0) [-256|255] "" Vector__XXX
 SG_ U15_I : 18|15@1+ (1,0) [0|32767] "" Vector__XXX
 SG_ S17_I : 33|17@1- (1,0) [-65536|65535] "" Vector__XXX
 SG_ U14_I : 50|14@1+ (1,0) [0|16383] "" Vector__XXX

BO_ 302 EdgeWidthsIntelB: 8 EdgeNode
 SG_ U31_I : 0|31@1+ (1,0) [0|2147483647] "" Vector__XXX
 SG_ S33_I : 31|33@1- (1,0) [-4294967296|4294967295] "" Vector__XXX

BO_ 303 EdgeWidthsIntel64U: 8 EdgeNode
 SG_ U64_I : 0|64@1+ (1,0) [0|18446744073709551615] "" Vector__XXX

BO_ 304 EdgeWidthsIntel64S: 8 EdgeNode
 SG_ S64_I : 0|64@1- (1,0) [-9223372036854775808|9223372036854775807] "" Vector__XXX

BO_ 305 EdgeWidthsIntel63And53: 16 EdgeNode
 SG_ S63_I : 0|63@1- (1,0) [-4611686018427387904|4611686018427387903] "" Vector__XXX
 SG_ U1_Tail : 63|1@1+ (1,0) [0|1] "" Vector__XXX
 SG_ U53_I : 64|53@1+ (0.5,0) [0|4503599627370495.5] "" Vector__XXX
 SG_ S11_Tail : 117|11@1- (1,0) [-1024|1023] "" Vector__XXX

BO_ 306 EdgeWidthsMotoA: 8 EdgeNode
 SG_ U1_M : 7|1@0+ (1,0) [0|1] "" Vector__XXX
 SG_ S1_M : 6|1@0- (1,0) [-1|0] "" Vector__XXX
 SG_ U7_M : 5|7@0+ (1,0) [0|127] "" Vector__XXX
 SG_ S9_M : 14|9@0- (1,0) [-256|255] "" Vector__XXX
 SG_ U15_M : 21|15@0+ (1,0) [0|32767] "" Vector__XXX
 SG_ S17_M : 38|17@0- (1,0) [-65536|65535] "" Vector__XXX
 SG_ U14_M : 53|14@0+ (1,0) [0|16383] "" Vector__XXX

BO_ 307 EdgeWidthsMoto64U: 8 EdgeNode
 SG_ U64_M : 7|64@0+ (1,0) [0|18446744073709551615] "" Vector__XXX

BO_ 308 EdgeWidthsMoto64S: 8 EdgeNode
 SG_ S64_M : 7|64@0- (1,0) [-9223372036854775808|9223372036854775807] "" Vector__XXX

BO_ 309 EdgeWidthsMoto32And32: 8 EdgeNode
 SG_ U32_M : 7|32@0+ (1,0) [0|4294967295] "" Vector__XXX
 SG_ S32_M : 39|32@0- (1,0) [-2147483648|2147483647] "" Vector__XXX

VAL_ 301 U1_I 0 "Low" 1 "High" ;
VAL_ 306 S1_M -1 "SetSigned" 0 "ClearSigned" ;
"""

CAN_FD_DBC = """VERSION "1.0"

NS_ :
\tBA_DEF_
\tBA_
\tVAL_
\tBA_DEF_DEF_

BS_:

BU_: FD_Gateway FD_Sensor

BO_ 401 FD_Frame16: 16 FD_Gateway
 SG_ HeadU16_I : 0|16@1+ (0.1,0) [0|6553.5] "V" FD_Sensor
 SG_ CrossBoundary_M : 60|13@0- (0.25,-100) [-1124|923.75] "A" FD_Sensor
 SG_ TailU24_I : 104|24@1+ (1,0) [0|16777215] "us" FD_Sensor

BO_ 402 FD_Frame64: 64 FD_Sensor
 SG_ LowByteEnum : 0|4@1+ (1,0) [0|15] "" FD_Gateway
 SG_ MidIntelS20 : 250|20@1- (0.05,12.5) [-26201.9|26226.85] "deg" FD_Gateway
 SG_ MidMotoU18 : 284|18@0+ (0.01,-50) [-50|2571.43] "bar" FD_Gateway
 SG_ HighIntelS32 : 448|32@1- (0.001,0) [-2147483.648|2147483.647] "m" FD_Gateway
 SG_ HighMotoU32 : 487|32@0+ (1,0) [0|4294967295] "seq" FD_Gateway

BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","ExtendedCAN","reserved","J1939PG","StandardCAN_FD","ExtendedCAN_FD";
BA_DEF_DEF_ "VFrameFormat" "StandardCAN_FD";
BA_ "VFrameFormat" BO_ 401 4;
BA_ "VFrameFormat" BO_ 402 4;

VAL_ 402 LowByteEnum 0 "Idle" 2 "Streaming" 15 "Error" ;
"""

# J1939 extended frame IDs in DBC have bit 31 (0x80000000) set:
# - PDU1 PGN 0x0EF00 (PF=0xEF < 240, DA=0x00, SA=0x05, Prio=6) -> CAN ID 0x18EF0005 -> DBC ID 2565799941
# - PDU2 PGN 0x3F0AB (EDP=1, DP=1, PF=0xF0, PS=0xAB, SA=0x00, Prio=6) -> CAN ID 0x1BF0AB00 -> DBC ID 2616240896
J1939_PGN_DBC = """VERSION "1.0"

NS_ :
\tBA_DEF_
\tBA_
\tVAL_
\tBA_DEF_DEF_

BS_:

BU_: J1939_ECU J1939_Tool

BO_ 2565799941 PropA_PDU1: 8 J1939_ECU
 SG_ CmdCode : 0|8@1+ (1,0) [0|255] "" J1939_Tool
 SG_ TargetTorque : 8|16@1- (0.25,0) [-8192|8191.75] "Nm" J1939_Tool
 SG_ MotoStatus : 31|12@0+ (1,0) [0|4095] "" J1939_Tool

BO_ 2616240896 ExtPage_PDU2: 8 J1939_ECU
 SG_ PageSensor : 0|16@1+ (0.125,-100) [-100|8091.875] "kPa" J1939_Tool
 SG_ PageSigned : 16|16@0- (0.5,0) [-16384|16383.5] "degC" J1939_Tool

BA_DEF_ "ProtocolType" STRING ;
BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","ExtendedCAN","reserved","J1939PG";
BA_DEF_ SG_ "SPN" INT 0 524287 ;
BA_DEF_DEF_ "ProtocolType" "J1939";
BA_DEF_DEF_ "VFrameFormat" "J1939PG";
BA_DEF_DEF_ "SPN" 0;

BA_ "ProtocolType" "J1939";
BA_ "VFrameFormat" BO_ 2565799941 3;
BA_ "VFrameFormat" BO_ 2616240896 3;
BA_ "SPN" SG_ 2565799941 CmdCode 521001 ;
BA_ "SPN" SG_ 2616240896 PageSensor 521002 ;

VAL_ 2565799941 CmdCode 1 "Start" 2 "Stop" 255 "NA" ;
"""

SPECIAL_FALLBACK_DBC = """VERSION "1.0"

NS_ :
\tSIG_VALTYPE_
\tVAL_

BS_:

BU_: SpecialECU

BO_ 501 FloatSignalsMsg: 12 SpecialECU
 SG_ Float32_I : 0|32@1- (1,0) [-1000000|1000000] "m" Vector__XXX
 SG_ Float64_I : 32|64@1- (1,0) [-1000000|1000000] "s" Vector__XXX

BO_ 502 MuxMsg: 8 SpecialECU
 SG_ Selector M : 0|8@1+ (1,0) [0|3] "" Vector__XXX
 SG_ CommonSig : 8|8@1+ (0.5,-10) [-10|117.5] "V" Vector__XXX
 SG_ Branch0_A m0 : 16|16@1- (0.1,0) [-3276.8|3276.7] "A" Vector__XXX
 SG_ Branch1_B m1 : 16|16@0+ (0.01,0) [0|655.35] "rpm" Vector__XXX

BO_ 503 Overlapping: 8 SpecialECU
 SG_ First : 26|11@0+ (1,0) [0|2047] "" Vector__XXX
 SG_ Second : 34|15@0- (1,0) [-16384|16383] "" Vector__XXX

SIG_VALTYPE_ 501 Float32_I : 1;
SIG_VALTYPE_ 501 Float64_I : 2;
VAL_ 502 Selector 0 "Bank0" 1 "Bank1" ;
"""


# ---------------------------------------------------------------------------
# Workload 1: Supported DBC decode (must have ZERO Message.decode calls in Rust)
# ---------------------------------------------------------------------------


def run_dbc_supported_workload(spy_decode: bool = True) -> dict[str, Any]:
    decode_calls = 0
    orig_decode = Message.decode

    def _spied_decode(self: Message, *args: Any, **kwargs: Any) -> Any:
        nonlocal decode_calls
        decode_calls += 1
        return orig_decode(self, *args, **kwargs)

    if spy_decode:
        Message.decode = _spied_decode  # type: ignore[method-assign]

    try:
        engine = DbcEngine()
        engine.load_dbc_string(MIXED_LAYOUT_DBC, "mixed.dbc", dbc_id="mixed")
        engine.load_dbc_string(EDGE_WIDTHS_DBC, "edge.dbc", dbc_id="edge")
        engine.load_dbc_string(CAN_FD_DBC, "fd.dbc", dbc_id="fd")
        engine.load_dbc_string(J1939_PGN_DBC, "j1939_synth.dbc", dbc_id="j1939_synth")
        engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc", dbc_id="ev")
        engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc", dbc_id="j1939_sample")

        results: list[dict[str, Any]] = []

        def record(
            case_id: str,
            dbc_ids: list[str] | None,
            arb_id: int,
            data: bytes,
            is_extended: bool = False,
            pgn: int | None = None,
            target_engine: DbcEngine | None = None,
        ) -> None:
            eng = target_engine or engine
            res = eng.decode_frame(dbc_ids, arb_id, data, is_extended=is_extended, pgn=pgn)
            results.append({"case": case_id, "decoded": canonicalize_decode_result(res)})

        # 1. Mixed Intel/Motorola unaligned signed/unsigned scale/offset/enums
        mixed_payloads = [
            b"\x00" * 8,
            b"\xFF" * 8,
            b"\xAA\x55\xF0\x0F\x81\x7E\xC3\x3C",
            b"\x03\x80\x1F\x55\xAA\xFF\x00\x80",
            b"\x07\xFF\xFF\x00\x00\x00\xA0\xF0",
            b"\x01\x00\x00\xFF\xFF\x00\x00\x70",
        ]
        for idx, payload in enumerate(mixed_payloads):
            record(f"mixed_{idx}", ["mixed"], 291, payload)

        # Rounding and negative-zero edge cases
        rounding_payloads = [
            b"\x00" * 8,  # NegZeroScale raw=0 * -0.5 -> -0.0 or 0.0 (must match Python bit-for-bit!)
            b"\x01\x01\x00\x01\x00\x01\x00\x00",
            b"\x02\x03\x00\x02\x00\xFF\x0F\xFF",
            b"\x80\x05\x00\xFF\xFF\x00\x08\x00",
            b"\x7F\x07\x00\x03\x00\xAA\x55\xF0",
        ]
        for idx, payload in enumerate(rounding_payloads):
            record(f"rounding_{idx}", ["mixed"], 292, payload)

        # 2. Edge widths: 1..64 bits Intel & Motorola unsigned/signed
        edge_patterns_8 = [
            b"\x00" * 8,
            b"\xFF" * 8,
            b"\x80\x00\x00\x00\x00\x00\x00\x00",
            b"\x00\x00\x00\x00\x00\x00\x00\x80",
            b"\x7F\xFF\xFF\xFF\xFF\xFF\xFF\xFF",
            b"\xFF\xFF\xFF\xFF\xFF\xFF\xFF\x7F",
            b"\x01\x23\x45\x67\x89\xAB\xCD\xEF",
            b"\xFE\xDC\xBA\x98\x76\x54\x32\x10",
        ]
        for msg_id in (301, 302, 303, 304, 306, 307, 308, 309):
            for idx, payload in enumerate(edge_patterns_8):
                record(f"edge_{msg_id}_{idx}", ["edge"], msg_id, payload)

        edge_patterns_16 = [
            b"\x00" * 16,
            b"\xFF" * 16,
            b"\x00\x00\x00\x00\x00\x00\x00\x40\xFF\xFF\xFF\xFF\xFF\xFF\x1F\x80",
            b"\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xBF\x01\x23\x45\x67\x89\xAB\xCD\xEF",
        ]
        for idx, payload in enumerate(edge_patterns_16):
            record(f"edge_305_{idx}", ["edge"], 305, payload)

        # 3. Padding (short payloads) & overlong payloads
        for short_len in (0, 1, 2, 4, 7):
            record(f"pad_mixed_len{short_len}", ["mixed"], 291, b"\x5A\xC3\x11\x88\xFE\x01\x22"[:short_len])
        record("overlong_mixed_len12", ["mixed"], 291, b"\x11\x22\x33\x44\x55\x66\x77\x88\x99\xAA\xBB\xCC")
        record("pad_fd16_len6", ["fd"], 401, b"\x10\x20\x30\x40\x50\x60")
        record("pad_fd64_len10", ["fd"], 402, bytes(range(10)))

        # 4. CAN FD 16-byte and 64-byte full payloads
        rng = random.Random(20260401)
        for idx in range(4):
            record(f"fd16_{idx}", ["fd"], 401, rng.randbytes(16))
            record(f"fd64_{idx}", ["fd"], 402, rng.randbytes(64))

        # 5. J1939 PGN matching (PDU1 with different SA/DA, PDU2 with EDP/DP=1, sample EEC1/CCVS1/VI/EC1)
        # PDU1 PGN 0x0EF00 sent from SA 0x42 to DA 0x99
        pdu1_id = build_j1939_id(pgn=0x0EF00, sa=0x42, priority=3, da=0x99)
        record("j1939_pdu1_match", ["j1939_synth"], pdu1_id, b"\x01\xFE\xFF\xAB\xCD\x00\x00\x00", is_extended=True, pgn=0x0EF00)
        # PDU2 PGN 0x3F0AB sent from SA 0x77
        pdu2_id = build_j1939_id(pgn=0x3F0AB, sa=0x77, priority=2)
        record("j1939_pdu2_edp_dp", ["j1939_synth"], pdu2_id, b"\x40\x1F\x80\x01\x00\x00\x00\x00", is_extended=True, pgn=0x3F0AB)
        # Unbound channel [] must return (None, None, {})
        record("unbound_empty_list", [], 291, b"\x11" * 8)
        # Unknown frame ID
        record("unknown_frame_id", None, 0x7FF, b"\x11" * 8)
        # Extended frame without pgn hint when exact ID not in frame_index
        record("ext_no_pgn_hint", ["j1939_synth"], pdu1_id, b"\x01" * 8, is_extended=True, pgn=None)

        # Sample DBCs (non-multiplexed messages: EV 0x100, 0x110, 0x200, 0x300; J1939 EEC1, CCVS1, ET1, EFL_P1, ETC1, VI, EC1)
        for ev_id in (0x100, 0x110, 0x200, 0x300):
            for idx in range(3):
                record(f"sample_ev_{ev_id:x}_{idx}", ["ev"], ev_id, rng.randbytes(8))

        eec1_payload = struct.pack("<BBBHBBB", 0x02, 185, 180, int(1600 / 0.125), 0, 0, 185)
        record("sample_j1939_eec1_sa11", ["j1939_sample"], 0x0CF00411, eec1_payload, is_extended=True, pgn=61444)
        record("sample_j1939_vi_17b", ["j1939_sample"], 0x18FEEC21, b"1M8GDM9AXKP042788", is_extended=True, pgn=65260)
        record("sample_j1939_ec1_24b", ["j1939_sample"], 0x18FEE300, bytes(range(24)), is_extended=True, pgn=65251)

        # 6. Deterministic seeded fuzz sweep across mixed & edge messages
        for idx in range(25):
            record(f"fuzz_mixed291_{idx}", ["mixed"], 291, rng.randbytes(8))
            record(f"fuzz_edge301_{idx}", ["edge"], 301, rng.randbytes(8))
            record(f"fuzz_edge306_{idx}", ["edge"], 306, rng.randbytes(8))

        # 7. Signal edits (upsert_signal: insert new, update existing, rename, choices/byte_order/scale) + snapshot + remove/reload
        edit_payload = b"\x03\x10\x20\x30\x40\x50\x80\xFF"
        record("edit_before", ["ev"], 0x100, edit_payload)

        # Add new signal in unused bytes 6..7 (bits 48..63)
        engine.upsert_signal(
            dbc_id="ev",
            frame_id=0x100,
            existing_signal_name=None,
            payload=SignalUpdatePayload(
                name="AddedSteeringAngle",
                start_bit=55,
                length=16,
                byte_order="big_endian",
                value_type="signed",
                scale=0.1,
                offset=-10.0,
                unit="deg",
                spn=529001,
                choices={-32513: "FullLeft", 0: "Center"},
            ),
        )
        record("edit_after_insert", ["ev"], 0x100, edit_payload)

        # Snapshot taken right after insert
        snap = engine.snapshot()
        record("snapshot_after_insert", ["ev"], 0x100, edit_payload, target_engine=snap)

        # Update & rename the inserted signal to little_endian unsigned with new scale/offset/choices
        engine.upsert_signal(
            dbc_id="ev",
            frame_id=0x100,
            existing_signal_name="AddedSteeringAngle",
            payload=SignalUpdatePayload(
                name="EditedSteeringRaw",
                start_bit=48,
                length=12,
                byte_order="little_endian",
                value_type="unsigned",
                scale=0.25,
                offset=5.0,
                unit="rad",
                spn=529002,
                choices={3968: "MatchedRaw"},
            ),
        )
        record("edit_after_update", ["ev"], 0x100, edit_payload)

        # Remove & reload dbc_id="mixed" with different signal definition
        removed = engine.remove_database("mixed")
        record("after_remove_mixed", ["mixed"], 291, b"\x11" * 8)
        reloaded_dbc = """VERSION "1.0"
BS_:
BU_: ReloadECU
BO_ 291 ReloadedMsg: 8 ReloadECU
 SG_ ReloadSig : 0|16@1+ (0.5,10) [10|32777.5] "Hz" Vector__XXX
"""
        engine.load_dbc_string(reloaded_dbc, "reloaded.dbc", dbc_id="mixed")
        record("after_reload_mixed", ["mixed"], 291, b"\x20\x01\x00\x00\x00\x00\x00\x00")

        return {
            "env_use_rust": os.environ.get("MACVECTOR_USE_RUST"),
            "removed_mixed": removed,
            "message_decode_calls": decode_calls,
            "results": results,
        }
    finally:
        if spy_decode:
            Message.decode = orig_decode  # type: ignore[method-assign]


# ---------------------------------------------------------------------------
# Workload 2: Special DBC messages (multiplexed & IEEE-754 float32/float64)
# ---------------------------------------------------------------------------


def run_dbc_special_workload() -> dict[str, Any]:
    engine = DbcEngine()
    special = engine.load_dbc_string(SPECIAL_FALLBACK_DBC, "special.dbc", dbc_id="special")
    assert not special._rust_decoders
    engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc", dbc_id="ev")

    results: list[dict[str, Any]] = []

    def record(case_id: str, dbc_ids: list[str], arb_id: int, data: bytes) -> None:
        res = engine.decode_frame(dbc_ids, arb_id, data, is_extended=False)
        results.append({"case": case_id, "decoded": canonicalize_decode_result(res)})

    record("overlap", ["special"], 503, bytes(range(8)))

    # IEEE-754 float32 + float64 payloads
    float_cases = [
        (0.0, 0.0),
        (-0.0, -0.0),
        (123.45678, -98765.43219),
        (-0.00004, 1e-6),
        (42.5, 3.141592653589793),
    ]
    for idx, (f32, f64) in enumerate(float_cases):
        record(f"float_{idx}", ["special"], 501, struct.pack("<fd", f32, f64))

    # Multiplexed message: bank 0, bank 1, and unmatched selector bank 2
    record("mux_bank0", ["special"], 502, b"\x00\x32\x9C\xFF\x00\x00\x00\x00")
    record("mux_bank1", ["special"], 502, b"\x01\x64\x12\x34\x00\x00\x00\x00")
    record("mux_bank2_unmatched", ["special"], 502, b"\x02\x10\x55\xAA\x00\x00\x00\x00")

    # Sample EV BMS_CellMuxDiag (0x210 = 528)
    record("ev_mux_bank0", ["ev"], 528, struct.pack("<BHHHB", 0, 3650, 3660, 3670, 0))
    record("ev_mux_bank1", ["ev"], 528, struct.pack("<BHHHB", 1, 3710, 3720, 3730, 0))

    return {
        "env_use_rust": os.environ.get("MACVECTOR_USE_RUST"),
        "results": results,
    }


# ---------------------------------------------------------------------------
# Workload 3: J1939 Transport Protocol (BAM & RTS/CTS) + end-to-end TP->DBC
# ---------------------------------------------------------------------------


def _cm_bytes(ctrl: int, total_bytes: int, total_packets: int, pgn: int, b4: int = 0xFF) -> bytes:
    return bytes(
        [
            ctrl,
            total_bytes & 0xFF,
            (total_bytes >> 8) & 0xFF,
            total_packets & 0xFF,
            b4 & 0xFF,
            pgn & 0xFF,
            (pgn >> 8) & 0xFF,
            (pgn >> 16) & 0xFF,
        ]
    )


def _dt_bytes(seq: int, chunk: bytes, pad: bool = True) -> bytes:
    body = chunk.ljust(7, b"\xFF") if pad else chunk
    return bytes([seq]) + body


def run_j1939_tp_workload() -> dict[str, Any]:
    reassembler = J1939TransportReassembler(session_timeout_s=2.0)
    dbc_engine = DbcEngine()
    dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc", dbc_id="j1939")

    steps: list[dict[str, Any]] = []
    max_py_sessions = 0

    def feed_step(
        label: str,
        channel: str,
        timestamp: float,
        arb_id: int,
        data: bytes,
        decode_if_reassembled: bool = False,
    ) -> Any:
        nonlocal max_py_sessions
        info, res = reassembler.feed(channel, timestamp, arb_id, data)
        py_sessions = len(getattr(reassembler, "_sessions", {}))
        if py_sessions > max_py_sessions:
            max_py_sessions = py_sessions
        entry: dict[str, Any] = {
            "step": label,
            "result": canonicalize_tp_step(info, res),
        }
        if decode_if_reassembled and res is not None:
            decoded = dbc_engine.decode_frame(
                ["j1939"],
                res.synthetic_can_id,
                res.payload,
                is_extended=True,
                pgn=res.j1939_info.pgn,
            )
            entry["decoded_dbc"] = canonicalize_decode_result(decoded)
        steps.append(entry)
        return res

    # 1. BAM standard 17-byte VIN + end-to-end DBC decode
    vin = b"1M8GDM9AXKP042788"
    cm_bam_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x21, priority=7, da=0xFF)
    dt_bam_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x21, priority=7, da=0xFF)
    feed_step("bam_vin_cm", "CAN1", 10.0, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 17, 3, 65260))
    # Out-of-order: seq 3, seq 1, duplicate seq 1 (overwrites!), invalid seq 0 & 4, then seq 2
    feed_step("bam_vin_dt3", "CAN1", 10.05, dt_bam_id, _dt_bytes(3, vin[14:17]))
    feed_step("bam_vin_dt1_stale", "CAN1", 10.10, dt_bam_id, _dt_bytes(1, b"STALE!!"))
    feed_step("bam_vin_dt0_invalid", "CAN1", 10.12, dt_bam_id, _dt_bytes(0, b"IGNORED"))
    feed_step("bam_vin_dt4_invalid", "CAN1", 10.13, dt_bam_id, _dt_bytes(4, b"IGNORED"))
    feed_step("bam_vin_dt1_fresh", "CAN1", 10.15, dt_bam_id, _dt_bytes(1, vin[0:7]))
    feed_step("bam_vin_dt2_complete", "CAN1", 10.20, dt_bam_id, _dt_bytes(2, vin[7:14]), decode_if_reassembled=True)
    # Late duplicate after completion must be ignored
    feed_step("bam_vin_dt2_late_dup", "CAN1", 10.25, dt_bam_id, _dt_bytes(2, vin[7:14]))

    # 2. BAM exact multiple of 7 bytes (14 bytes = 2 packets) + short DT chunk
    feed_step("bam_14_cm", "CAN1", 20.0, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("bam_14_dt1", "CAN1", 20.05, dt_bam_id, _dt_bytes(1, b"ABCDEFG"))
    feed_step("bam_14_dt2", "CAN1", 20.10, dt_bam_id, _dt_bytes(2, b"HIJKLMN"))

    # 3. Invalid / short TP.CM and TP.DT frames
    feed_step("cm_too_short", "CAN1", 25.0, cm_bam_id, b"\x20\x11\x00\x03")
    feed_step("cm_bytes_le_8", "CAN1", 25.01, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 8, 2, 65260))
    feed_step("cm_pkts_lt_2", "CAN1", 25.02, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 10, 1, 65260))
    feed_step("dt_too_short", "CAN1", 25.03, dt_bam_id, b"\x01")

    # 4. RTS/CTS 24-byte EC1 with CTS, EOM_ACK, and non-TP frame interleaved + DBC decode
    ec1_payload = bytes(range(24))
    rts_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x00, priority=7, da=0x03)
    cts_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x03, priority=7, da=0x00)
    dt_rts_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x00, priority=7, da=0x03)
    eec1_id = build_j1939_id(pgn=61444, sa=0x00, priority=3)
    feed_step("rts_ec1_cm", "CAN2", 30.0, rts_id, _cm_bytes(TP_CTRL_RTS, 24, 4, 65251, b4=4))
    feed_step("rts_ec1_cts", "CAN2", 30.01, cts_id, _cm_bytes(TP_CTRL_CTS, 2, 1, 65251, b4=0xFF))
    feed_step("rts_ec1_dt4", "CAN2", 30.02, dt_rts_id, _dt_bytes(4, ec1_payload[21:24]))
    feed_step("rts_ec1_non_tp", "CAN2", 30.03, eec1_id, b"\x00" * 8)
    feed_step("rts_ec1_dt2", "CAN2", 30.04, dt_rts_id, _dt_bytes(2, ec1_payload[7:14]))
    feed_step("rts_ec1_dt1", "CAN2", 30.05, dt_rts_id, _dt_bytes(1, ec1_payload[0:7]))
    feed_step("rts_ec1_dt3_complete", "CAN2", 30.06, dt_rts_id, _dt_bytes(3, ec1_payload[14:21]), decode_if_reassembled=True)
    feed_step("rts_ec1_eom_ack", "CAN2", 30.07, cts_id, _cm_bytes(TP_CTRL_EOM_ACK, 24, 4, 65251))

    # 5. RTS/CTS with PDU1 target PGN (0x0EF00, PF < 240 -> preserves peer DA in synthetic ID)
    pdu1_payload = b"PDU1_PAYLOAD_15"
    rts_pdu1_id = build_j1939_id(pgn=PGN_TP_CM, sa=0x11, priority=6, da=0x22)
    dt_pdu1_id = build_j1939_id(pgn=PGN_TP_DT, sa=0x11, priority=6, da=0x22)
    feed_step("rts_pdu1_cm", "CAN2", 35.0, rts_pdu1_id, _cm_bytes(TP_CTRL_RTS, 15, 3, 0x0EF00, b4=3))
    for seq in (1, 2, 3):
        feed_step(f"rts_pdu1_dt{seq}", "CAN2", 35.0 + seq * 0.01, dt_pdu1_id, _dt_bytes(seq, pdu1_payload[(seq - 1) * 7 : seq * 7]))

    # 6. DT addressed to one unit never enters the sender's open BAM: BAM data is always global
    stray_bam_cm = build_j1939_id(pgn=PGN_TP_CM, sa=0x33, priority=7, da=0xFF)
    stray_bam_dt = build_j1939_id(pgn=PGN_TP_DT, sa=0x33, priority=7, da=0xFF)
    stray_dt_peer = build_j1939_id(pgn=PGN_TP_DT, sa=0x33, priority=7, da=0x44)
    feed_step("bam_stray_cm", "CAN1", 40.0, stray_bam_cm, _cm_bytes(TP_CTRL_BAM, 10, 2, 65260))
    for seq, chunk in ((1, b"STRAY_1"), (2, b"STRAY_2")):
        res = feed_step(f"bam_stray_peer_dt{seq}", "CAN1", 40.0 + seq * 0.01, stray_dt_peer, _dt_bytes(seq, chunk))
        assert res is None, "an addressed packet completed a BAM"
    feed_step("bam_stray_dt1", "CAN1", 40.05, stray_bam_dt, _dt_bytes(1, b"1234567"))
    feed_step("bam_stray_peer_dt1_again", "CAN1", 40.06, stray_dt_peer, _dt_bytes(1, b"STRAY_1"))
    res = feed_step("bam_stray_dt2", "CAN1", 40.10, stray_bam_dt, _dt_bytes(2, b"890"))
    assert res is not None and res.payload == b"1234567890"

    # 7. Abort: sender abort (sa -> da) and receiver abort (da -> sa)
    feed_step("abort_sender_cm", "CAN1", 50.0, rts_id, _cm_bytes(TP_CTRL_RTS, 14, 2, 65251, b4=2))
    feed_step("abort_sender_dt1", "CAN1", 50.05, dt_rts_id, _dt_bytes(1, b"1234567"))
    feed_step("abort_sender_ctrl", "CAN1", 50.10, rts_id, _cm_bytes(TP_CTRL_ABORT, 0, 0, 65251))
    feed_step("abort_sender_dt2_ignored", "CAN1", 50.15, dt_rts_id, _dt_bytes(2, b"8901234"))

    feed_step("abort_recv_cm", "CAN1", 52.0, rts_id, _cm_bytes(TP_CTRL_RTS, 14, 2, 65251, b4=2))
    feed_step("abort_recv_dt1", "CAN1", 52.05, dt_rts_id, _dt_bytes(1, b"1234567"))
    feed_step("abort_recv_ctrl", "CAN1", 52.10, cts_id, _cm_bytes(TP_CTRL_ABORT, 0, 0, 65251))
    feed_step("abort_recv_dt2_ignored", "CAN1", 52.15, dt_rts_id, _dt_bytes(2, b"8901234"))

    # 8. Timeout: inactivity relative to last valid packet (now - last_activity_at == 2.0 -> alive) vs expired (> 2.0 -> evicted)
    feed_step("timeout_exact_cm", "CAN1", 60.0, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("timeout_exact_dt1", "CAN1", 61.0, dt_bam_id, _dt_bytes(1, b"EXACT11"))
    feed_step("timeout_exact_dt2_at_boundary", "CAN1", 63.0, dt_bam_id, _dt_bytes(2, b"EXACT22"))

    feed_step("timeout_exp_cm", "CAN1", 70.0, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("timeout_exp_dt1", "CAN1", 71.0, dt_bam_id, _dt_bytes(1, b"EXPIRE1"))
    feed_step("timeout_exp_dt2_after_timeout", "CAN1", 73.001, dt_bam_id, _dt_bytes(2, b"EXPIRE2"))

    # 9. Interleaving: same SA with BAM + RTS/CTS, different channels with same (sa, da), session overwrite
    ch1_bam_cm = build_j1939_id(pgn=PGN_TP_CM, sa=0x50, priority=7, da=0xFF)
    ch1_bam_dt = build_j1939_id(pgn=PGN_TP_DT, sa=0x50, priority=7, da=0xFF)
    ch1_rts_cm = build_j1939_id(pgn=PGN_TP_CM, sa=0x50, priority=7, da=0x60)
    ch1_rts_dt = build_j1939_id(pgn=PGN_TP_DT, sa=0x50, priority=7, da=0x60)
    feed_step("interleave_c1_bam_cm", "CAN1", 80.0, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 12, 2, 65260))
    feed_step("interleave_c1_rts_cm", "CAN1", 80.01, ch1_rts_cm, _cm_bytes(TP_CTRL_RTS, 12, 2, 65251, b4=2))
    feed_step("interleave_c2_bam_cm", "CAN2", 80.02, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 12, 2, 65260))
    feed_step("interleave_c1_bam_dt1", "CAN1", 80.03, ch1_bam_dt, _dt_bytes(1, b"C1_BAM1"))
    feed_step("interleave_c2_bam_dt1", "CAN2", 80.04, ch1_bam_dt, _dt_bytes(1, b"C2_BAM1"))
    feed_step("interleave_c1_rts_dt1", "CAN1", 80.05, ch1_rts_dt, _dt_bytes(1, b"C1_RTS1"))
    feed_step("interleave_c2_bam_dt2", "CAN2", 80.06, ch1_bam_dt, _dt_bytes(2, b"C2_B2"))
    feed_step("interleave_c1_rts_dt2", "CAN1", 80.07, ch1_rts_dt, _dt_bytes(2, b"C1_R2"))
    feed_step("interleave_c1_bam_dt2", "CAN1", 80.08, ch1_bam_dt, _dt_bytes(2, b"C1_B2"))

    # New BAM from same (channel, sa, da) overwrites incomplete session
    feed_step("overwrite_old_cm", "CAN1", 85.0, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("overwrite_old_dt1", "CAN1", 85.01, ch1_bam_dt, _dt_bytes(1, b"OLD_OLD"))
    feed_step("overwrite_new_cm", "CAN1", 85.02, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 14, 2, 65251))
    feed_step("overwrite_new_dt1", "CAN1", 85.03, ch1_bam_dt, _dt_bytes(1, b"NEW_PK1"))
    feed_step("overwrite_new_dt2", "CAN1", 85.04, ch1_bam_dt, _dt_bytes(2, b"NEW_PK2"))

    # 10. Reset clears in-flight sessions, then allows clean reuse
    feed_step("reset_before_cm", "CAN1", 90.0, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("reset_before_dt1", "CAN1", 90.01, ch1_bam_dt, _dt_bytes(1, b"BEFORE1"))
    reassembler.reset()
    feed_step("reset_after_dt2_ignored", "CAN1", 90.02, ch1_bam_dt, _dt_bytes(2, b"BEFORE2"))
    feed_step("reset_fresh_cm", "CAN1", 90.03, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("reset_fresh_dt1", "CAN1", 90.04, ch1_bam_dt, _dt_bytes(1, b"FRESH_1"))
    feed_step("reset_fresh_dt2", "CAN1", 90.05, ch1_bam_dt, _dt_bytes(2, b"FRESH_2"))

    # 11. Packet count that does not match the size, and short data packets
    feed_step("bad_count_old_cm", "CAN1", 95.0, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 14, 2, 65260))
    feed_step("bad_count_old_dt1", "CAN1", 95.01, ch1_bam_dt, _dt_bytes(1, b"OLD_OLD"))
    feed_step("bad_count_cm", "CAN1", 95.02, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 22, 2, 65260))
    feed_step("bad_count_dt1", "CAN1", 95.03, ch1_bam_dt, _dt_bytes(1, b"BADBAD1"))
    feed_step("bad_count_dt2", "CAN1", 95.04, ch1_bam_dt, _dt_bytes(2, b"BADBAD2"))
    feed_step("short_dt_cm", "CAN1", 96.0, ch1_bam_cm, _cm_bytes(TP_CTRL_BAM, 10, 2, 65260))
    feed_step("short_dt1", "CAN1", 96.01, ch1_bam_dt, _dt_bytes(1, b"SHORT", pad=False))
    feed_step("short_dt2_last", "CAN1", 96.02, ch1_bam_dt, _dt_bytes(2, b"890", pad=False))
    feed_step("short_dt1_full", "CAN1", 96.03, ch1_bam_dt, _dt_bytes(1, b"1234567"))

    # 12. Max J1939 TP message: 255 packets = 1785 bytes
    max_payload = bytes((i * 37 + 13) & 0xFF for i in range(1785))
    feed_step("max_255_cm", "CAN3", 100.0, cm_bam_id, _cm_bytes(TP_CTRL_BAM, 1785, 255, 65260))
    for seq in range(1, 256):
        chunk = max_payload[(seq - 1) * 7 : seq * 7]
        info, res = reassembler.feed("CAN3", 100.0 + seq * 0.001, dt_bam_id, _dt_bytes(seq, chunk))
        if seq == 255:
            steps.append({"step": "max_255_complete", "result": canonicalize_tp_step(info, res)})
        else:
            assert res is None

    rust_pgn_active = getattr(j1939_decoder, "_rust_extract_pgn", None) is not None
    rust_tp_obj = getattr(reassembler, "_rust_tp", None)
    rust_tp_type = (
        f"{type(rust_tp_obj).__module__}.{type(rust_tp_obj).__name__}"
        if rust_tp_obj is not None
        else None
    )
    return {
        "env_use_rust": os.environ.get("MACVECTOR_USE_RUST"),
        "rust_pgn_active": rust_pgn_active,
        "rust_tp_type": rust_tp_type,
        "max_py_sessions_observed": max_py_sessions,
        "results": steps,
    }


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: _rust_phase1_harness.py <dbc_supported|dbc_special|j1939_tp>")
    mode = sys.argv[1]
    if mode == "dbc_supported":
        payload = run_dbc_supported_workload(spy_decode=True)
    elif mode == "dbc_special":
        payload = run_dbc_special_workload()
    elif mode == "j1939_tp":
        payload = run_j1939_tp_workload()
    else:
        raise SystemExit(f"Unknown workload: {mode}")
    sys.stdout.write(json.dumps(payload, sort_keys=True))


if __name__ == "__main__":
    main()
