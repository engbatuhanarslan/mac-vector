"""Virtual end-to-end regression suite for DBC vehicle speed & J1939 engine speed to VSS (#1212).

Covers encoded virtual CAN/J1939 frames -> actual DbcEngine decoding -> VSS mapping
(both DbcToVssMapper from #1205 and J1939EngineSpeedMapper from #1206) against the
pinned COVESA VSS v6.1 model. Strictly virtual / in-memory inputs only; never touches
physical CAN hardware.
"""

from __future__ import annotations

from pathlib import Path
from uuid import uuid4

import can
import pytest

from macvector.dbc.engine import DbcEngine
from macvector.j1939.decoder import build_j1939_id, decode_j1939_id
from macvector.vss import (
    J1939_EEC1_PGN,
    VSS_ENGINE_SPEED_PATH,
    DbcToVssMapper,
    DbcVssMapping,
    VssConversionError,
    build_ev_vehicle_speed_mappings,
    build_j1939_engine_speed_mapper,
    build_j1939_sample_mappings,
    load_default_sample_vss,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DBC_DIR = REPO_ROOT / "sample_dbc"

VSS_VEHICLE_SPEED_PATH = "Vehicle.Speed"
J1939_CCVS1_PGN = 65265  # 0xFEF1 Cruise Control / Vehicle Speed 1
EV_ABS_WHEEL_SPEEDS_ID = 0x300  # 768 (11-bit standard CAN)


def _make_eec1_raw_payload(raw_spn190: int) -> bytes:
    """Build an 8-byte J1939 EEC1 payload with 16-bit LE SPN 190 in bytes 3..4."""
    buf = bytearray(8)
    buf[3:5] = int(raw_spn190).to_bytes(2, byteorder="little", signed=False)
    return bytes(buf)


@pytest.mark.parametrize("speed_kmh", [0.0, 42.75, 64.25, 120.5, 250.0])
def test_ev_dbc_vehicle_speed_encoded_frame_to_vss(speed_kmh: float) -> None:
    """Standard 11-bit EV DBC wheel speed encodes, decodes, and maps to Vehicle.Speed (km/h, float)."""
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc")
    mapper = DbcToVssMapper(vss, build_ev_vehicle_speed_mappings())

    payload, msg_def = dbc_engine.encode_frame(
        loaded.dbc_id,
        EV_ABS_WHEEL_SPEEDS_ID,
        {
            "WheelSpeedFL": speed_kmh,
            "WheelSpeedFR": speed_kmh,
            "WheelSpeedRL": speed_kmh,
            "WheelSpeedRR": speed_kmh,
        },
    )
    assert msg_def.is_extended_frame is False
    assert len(payload) == 8

    result = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=EV_ABS_WHEEL_SPEEDS_ID,
        data=payload,
        is_extended=msg_def.is_extended_frame,
        dbc_ids=[loaded.dbc_id],
        timestamp=100.5,
        strict=True,
    )

    assert result.issues == []
    assert len(result.samples) == 1
    sample = result.samples[0]
    assert sample.vss_path == VSS_VEHICLE_SPEED_PATH
    assert sample.unit == "km/h"
    assert sample.datatype == "float"
    assert isinstance(sample.value, float)
    assert sample.value == pytest.approx(speed_kmh, abs=0.01)
    assert sample.dbc_message == "ABS_WheelSpeeds"
    assert sample.dbc_signal == "WheelSpeedFL"
    assert sample.timestamp == 100.5


@pytest.mark.parametrize(
    ("source_unit", "encoded_value", "expected_kmh"),
    [
        ("m/s", 25.0, 90.0),
        ("mph", 50.0, 80.4672),
    ],
)
def test_dbc_vehicle_speed_unit_conversion_from_encoded_frame(
    tmp_path: Path,
    source_unit: str,
    encoded_value: float,
    expected_kmh: float,
) -> None:
    """Encoded DBC vehicle speed in m/s or mph converts to canonical Vehicle.Speed (km/h)."""
    dbc_text = f"""VERSION "1.0"
NS_ :
BS_:
BU_: ECU
BO_ 512 VehicleSpeedMsg: 8 ECU
 SG_ VehSpd : 0|16@1+ (0.1,0) [0|6553.5] "{source_unit}" Vector__XXX
"""
    dbc_file = tmp_path / f"speed_{source_unit.replace('/', '_')}.dbc"
    dbc_file.write_text(dbc_text, encoding="utf-8")

    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(dbc_file)
    mapper = DbcToVssMapper(
        vss,
        [
            DbcVssMapping(
                dbc_message="VehicleSpeedMsg",
                dbc_signal="VehSpd",
                vss_path=VSS_VEHICLE_SPEED_PATH,
            )
        ],
    )

    payload, msg_def = dbc_engine.encode_frame(
        loaded.dbc_id,
        512,
        {"VehSpd": encoded_value},
    )
    assert msg_def.is_extended_frame is False

    result = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=512,
        data=payload,
        is_extended=False,
        dbc_ids=[loaded.dbc_id],
        strict=True,
    )

    assert result.issues == []
    assert len(result.samples) == 1
    sample = result.samples[0]
    assert sample.vss_path == VSS_VEHICLE_SPEED_PATH
    assert sample.unit == "km/h"
    assert sample.source_unit == source_unit
    assert sample.datatype == "float"
    assert isinstance(sample.value, float)
    assert sample.value == pytest.approx(expected_kmh, abs=0.2)


@pytest.mark.parametrize("speed_kmh", [0.0, 55.25, 88.5, 130.75])
def test_j1939_ccvs1_vehicle_speed_encoded_frame_to_vss(speed_kmh: float) -> None:
    """29-bit J1939 CCVS1 (PGN 65265, SPN 84) encodes, decodes, and maps to Vehicle.Speed."""
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = DbcToVssMapper(vss, build_j1939_sample_mappings())

    ccvs1_id = build_j1939_id(pgn=J1939_CCVS1_PGN, sa=0x00, priority=6)
    payload, msg_def = dbc_engine.encode_frame(
        loaded.dbc_id,
        ccvs1_id,
        {"WheelBasedVehicleSpeed": speed_kmh},
    )
    assert msg_def.is_extended_frame is True

    decoded_id = decode_j1939_id(ccvs1_id)
    assert decoded_id.pgn == J1939_CCVS1_PGN

    result = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=ccvs1_id,
        data=payload,
        is_extended=True,
        pgn=decoded_id.pgn,
        dbc_ids=[loaded.dbc_id],
        timestamp=201.0,
        strict=True,
    )

    assert result.issues == []
    assert len(result.samples) == 1
    sample = result.samples[0]
    assert sample.vss_path == VSS_VEHICLE_SPEED_PATH
    assert sample.unit == "km/h"
    assert sample.datatype == "float"
    assert isinstance(sample.value, float)
    assert sample.value == pytest.approx(speed_kmh, abs=0.01)
    assert sample.dbc_message == "CCVS1"
    assert sample.dbc_signal == "WheelBasedVehicleSpeed"
    assert sample.timestamp == 201.0


@pytest.mark.parametrize(
    ("rpm", "source_address"),
    [
        (0.0, 0x00),
        (750.0, 0x00),
        (1850.0, 0x03),
        (4200.5, 0x17),
        (8031.875, 0x00),
    ],
)
def test_j1939_eec1_engine_speed_encoded_frame_to_vss(
    rpm: float,
    source_address: int,
) -> None:
    """29-bit J1939 EEC1 (PGN 61444, SPN 190) encodes, decodes, and maps via J1939EngineSpeedMapper."""
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    j1939_mapper = build_j1939_engine_speed_mapper()
    dbc_mapper = DbcToVssMapper(load_default_sample_vss(), build_j1939_sample_mappings())

    # Encode with DBC base ID, then transmit/decode with arbitrary J1939 source address
    base_eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)
    payload, msg_def = dbc_engine.encode_frame(
        loaded.dbc_id,
        base_eec1_id,
        {"EngineSpeed": rpm},
    )
    assert msg_def.is_extended_frame is True

    rx_eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=source_address, priority=3)
    j1939_res = j1939_mapper.map_can_frame(
        dbc_engine,
        arbitration_id=rx_eec1_id,
        data=payload,
        is_extended=True,
        dbc_ids=[loaded.dbc_id],
        timestamp=305.25,
        strict=True,
    )

    assert j1939_res.issues == []
    assert len(j1939_res.samples) == 1
    sample = j1939_res.samples[0]
    assert sample.vss_path == VSS_ENGINE_SPEED_PATH
    assert sample.unit == "rpm"
    assert sample.datatype == "float"
    assert isinstance(sample.value, float)
    assert sample.value == pytest.approx(rpm, abs=0.125)
    assert sample.dbc_message == "EEC1"
    assert sample.dbc_signal == "EngineSpeed"
    assert sample.timestamp == 305.25

    # Cross-check parity with explicit DbcToVssMapper sample mapping
    dbc_res = dbc_mapper.map_can_frame(
        dbc_engine,
        arbitration_id=rx_eec1_id,
        data=payload,
        is_extended=True,
        pgn=decode_j1939_id(rx_eec1_id).pgn,
        dbc_ids=[loaded.dbc_id],
        timestamp=305.25,
        strict=True,
    )
    assert dbc_res.issues == []
    assert len(dbc_res.samples) == 1
    assert dbc_res.samples[0].vss_path == sample.vss_path
    assert dbc_res.samples[0].unit == sample.unit
    assert dbc_res.samples[0].value == pytest.approx(sample.value, abs=0.125)


def test_virtual_can_bus_end_to_end_dbc_speed_and_j1939_engine_speed_to_vss() -> None:
    """Transmit encoded EV DBC + J1939 frames over python-can virtual bus and map RX frames to VSS."""
    vss = load_default_sample_vss()
    dbc_engine = DbcEngine()
    ev_dbc = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "powertrain_ev.dbc")
    j1939_dbc = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")

    ev_mapper = DbcToVssMapper(vss, build_ev_vehicle_speed_mappings())
    j1939_speed_mapper = DbcToVssMapper(vss, build_j1939_sample_mappings())
    j1939_rpm_mapper = build_j1939_engine_speed_mapper(vss)

    ev_payload, _ = dbc_engine.encode_frame(
        ev_dbc.dbc_id,
        EV_ABS_WHEEL_SPEEDS_ID,
        {"WheelSpeedFL": 72.4, "WheelSpeedFR": 72.4, "WheelSpeedRL": 72.3, "WheelSpeedRR": 72.3},
    )
    ccvs1_id = build_j1939_id(pgn=J1939_CCVS1_PGN, sa=0x00, priority=6)
    ccvs1_payload, _ = dbc_engine.encode_frame(
        j1939_dbc.dbc_id,
        ccvs1_id,
        {"WheelBasedVehicleSpeed": 95.5},
    )
    eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)
    eec1_payload, _ = dbc_engine.encode_frame(
        j1939_dbc.dbc_id,
        eec1_id,
        {"EngineSpeed": 2150.0},
    )

    channel_name = f"macvector-vss-1212-{uuid4().hex[:8]}"
    tx_bus = can.Bus(interface="virtual", channel=channel_name, receive_own_messages=False)
    rx_bus = can.Bus(interface="virtual", channel=channel_name, receive_own_messages=False)

    mapped_samples = []
    try:
        tx_frames = [
            can.Message(arbitration_id=EV_ABS_WHEEL_SPEEDS_ID, data=ev_payload, is_extended_id=False),
            can.Message(arbitration_id=ccvs1_id, data=ccvs1_payload, is_extended_id=True),
            can.Message(arbitration_id=eec1_id, data=eec1_payload, is_extended_id=True),
        ]
        for frame in tx_frames:
            tx_bus.send(frame)

        received: list[can.Message] = []
        for _ in tx_frames:
            msg = rx_bus.recv(timeout=1.0)
            assert msg is not None, "Expected virtual CAN frame was not received"
            received.append(msg)

        for msg in received:
            if not msg.is_extended_id:
                res = ev_mapper.map_can_frame(
                    dbc_engine,
                    arbitration_id=msg.arbitration_id,
                    data=bytes(msg.data),
                    is_extended=False,
                    dbc_ids=[ev_dbc.dbc_id],
                    timestamp=msg.timestamp,
                    strict=True,
                )
                mapped_samples.extend(res.samples)
            else:
                pgn = decode_j1939_id(msg.arbitration_id).pgn
                if pgn == J1939_EEC1_PGN:
                    res = j1939_rpm_mapper.map_can_frame(
                        dbc_engine,
                        arbitration_id=msg.arbitration_id,
                        data=bytes(msg.data),
                        is_extended=True,
                        pgn=pgn,
                        dbc_ids=[j1939_dbc.dbc_id],
                        timestamp=msg.timestamp,
                        strict=True,
                    )
                    mapped_samples.extend(res.samples)
                elif pgn == J1939_CCVS1_PGN:
                    res = j1939_speed_mapper.map_can_frame(
                        dbc_engine,
                        arbitration_id=msg.arbitration_id,
                        data=bytes(msg.data),
                        is_extended=True,
                        pgn=pgn,
                        dbc_ids=[j1939_dbc.dbc_id],
                        timestamp=msg.timestamp,
                        strict=True,
                    )
                    mapped_samples.extend(res.samples)
    finally:
        rx_bus.shutdown()
        tx_bus.shutdown()

    assert len(mapped_samples) == 3

    ev_sample = next(s for s in mapped_samples if s.dbc_message == "ABS_WheelSpeeds")
    assert ev_sample.vss_path == VSS_VEHICLE_SPEED_PATH
    assert ev_sample.unit == "km/h"
    assert ev_sample.datatype == "float"
    assert ev_sample.value == pytest.approx(72.4, abs=0.01)

    ccvs1_sample = next(s for s in mapped_samples if s.dbc_message == "CCVS1")
    assert ccvs1_sample.vss_path == VSS_VEHICLE_SPEED_PATH
    assert ccvs1_sample.unit == "km/h"
    assert ccvs1_sample.datatype == "float"
    assert ccvs1_sample.value == pytest.approx(95.5, abs=0.01)

    eec1_sample = next(s for s in mapped_samples if s.dbc_message == "EEC1")
    assert eec1_sample.vss_path == VSS_ENGINE_SPEED_PATH
    assert eec1_sample.unit == "rpm"
    assert eec1_sample.datatype == "float"
    assert eec1_sample.value == pytest.approx(2150.0, abs=0.125)


@pytest.mark.parametrize(
    ("payload", "expected_code"),
    [
        (_make_eec1_raw_payload(0xFFFF), "j1939_unavailable"),
        (_make_eec1_raw_payload(0xFE00), "j1939_error"),
        (_make_eec1_raw_payload(0xFB00), "j1939_reserved"),
        (b"\x00\x01\x02\x03", "missing_signal"),
    ],
)
def test_j1939_eec1_invalid_and_truncated_frames_do_not_emit_fake_zero_rpm(
    payload: bytes,
    expected_code: str,
) -> None:
    """Sentinel and truncated EEC1 virtual frames report explicit issues without emitting 0.0 rpm."""
    dbc_engine = DbcEngine()
    loaded = dbc_engine.load_dbc_file(SAMPLE_DBC_DIR / "j1939_heavy_duty.dbc")
    mapper = build_j1939_engine_speed_mapper()
    eec1_id = build_j1939_id(pgn=J1939_EEC1_PGN, sa=0x00, priority=3)

    res = mapper.map_can_frame(
        dbc_engine,
        arbitration_id=eec1_id,
        data=payload,
        is_extended=True,
        dbc_ids=[loaded.dbc_id],
        strict=False,
    )
    assert res.samples == []
    assert len(res.issues) == 1
    assert res.issues[0].code == expected_code
    assert res.issues[0].vss_path == VSS_ENGINE_SPEED_PATH

    with pytest.raises(VssConversionError) as exc_info:
        mapper.map_can_frame(
            dbc_engine,
            arbitration_id=eec1_id,
            data=payload,
            is_extended=True,
            dbc_ids=[loaded.dbc_id],
            strict=True,
        )
    assert exc_info.value.code == expected_code
