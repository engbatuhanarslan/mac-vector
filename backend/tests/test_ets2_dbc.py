"""Tests for the ETS2 telemetry DBC (#1305). Simulated values only, no CAN channel is opened."""

from __future__ import annotations

from pathlib import Path

import cantools
from cantools.database import EncodeError
import pytest

from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.dbc.engine import DbcEngine
from macvector.vss import DbcToVssMapper, build_j1939_sample_mappings, load_default_sample_vss

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"
ETS2_DBC = SAMPLE_DIR / "ets2_telemetry.dbc"
J1939_DBC = SAMPLE_DIR / "j1939_heavy_duty.dbc"

RPM = ("EEC1", "EngineSpeed")
SPEED = ("CCVS1", "WheelBasedVehicleSpeed")
FRAME_IDS = {"EEC1": 0x0CF00400, "CCVS1": 0x18FEF100}
MAX_KMH = 250.996


@pytest.fixture
def strict_db():
    return cantools.database.load_file(ETS2_DBC, strict=True)


@pytest.fixture
def engine() -> DbcEngine:
    engine = DbcEngine()
    engine.load_dbc_file(ETS2_DBC, dbc_id="ets2")
    return engine


def test_contains_only_the_two_signals_and_is_marked_as_simulated(strict_db) -> None:
    assert [(m.name, [s.name for s in m.signals]) for m in strict_db.messages] == [
        ("EEC1", ["EngineSpeed"]),
        ("CCVS1", ["WheelBasedVehicleSpeed"]),
    ]
    for message in strict_db.messages:
        assert "Simulated ETS2 data" in message.comment
        assert "Simulated ETS2 data" in message.signals[0].comment


@pytest.mark.parametrize(("message_name", "signal_name"), [RPM, SPEED])
def test_definitions_equal_the_j1939_sample(engine, message_name, signal_name) -> None:
    engine.load_dbc_file(J1939_DBC, dbc_id="j1939")

    def definition(dbc_id: str) -> tuple[dict, dict]:
        detail = engine.serialize_database_detail(dbc_id)
        message = next(m for m in detail["messages"] if m["name"] == message_name)
        signal = next(s for s in message["signals"] if s["name"] == signal_name)
        # Nodes and comments differ on purpose: they name the simulated source.
        return (
            {k: message[k] for k in ("frame_id", "dlc", "is_extended", "is_fd", "protocol", "pgn")},
            {k: v for k, v in signal.items() if k not in ("receivers", "comment")},
        )

    message, signal = definition("ets2")
    assert (message, signal) == definition("j1939")
    assert message["frame_id"] == FRAME_IDS[message_name]
    assert signal["spn"] == {"EngineSpeed": 190, "WheelBasedVehicleSpeed": 84}[signal_name]


@pytest.mark.parametrize(
    ("target", "value", "expected_hex"),
    [
        (RPM, 0.0, "0000000000000000"),
        (RPM, 650.3, None),
        (RPM, 1250.0, "0000001027000000"),  # raw 10000 = 0x2710, little-endian in bytes 3-4
        (RPM, 8031.875, "000000fffa000000"),  # raw 0xFAFF
        (SPEED, 0.0 * 3.6, "0000000000000000"),
        (SPEED, 0.3 * 3.6, None),
        (SPEED, 25.0 * 3.6, "00005a0000000000"),  # 90 km/h, raw 23040 = 0x5A00 in bytes 1-2
        (SPEED, 22.22 * 3.6, None),
        (SPEED, MAX_KMH / 3.6 * 3.6, "00fffa0000000000"),  # raw 0xFAFF
    ],
)
def test_round_trip_within_half_a_raw_step(strict_db, engine, target, value, expected_hex) -> None:
    message_name, signal_name = target
    message = strict_db.get_message_by_name(message_name)
    signal = message.get_signal_by_name(signal_name)

    payload = message.encode({signal_name: value}, strict=True)
    if expected_hex is not None:
        assert payload.hex() == expected_hex
    assert engine.encode_frame("ets2", message.frame_id, {signal_name: value})[0] == payload

    half_step = signal.scale / 2
    assert abs(message.decode(payload)[signal_name] - value) <= half_step + 1e-9

    # The engine rounds decoded values to four decimals for display.
    name, _, decoded = engine.decode_frame(["ets2"], message.frame_id, payload, is_extended=True)
    assert name == message_name
    assert abs(decoded[signal_name].value - value) <= half_step + 0.5e-4 + 1e-9


@pytest.mark.parametrize(
    ("target", "value"),
    [
        (RPM, -0.01),
        (RPM, -1.0),
        (RPM, 8032.0),
        (RPM, 9000.0),
        (SPEED, -0.0001 * 3.6),  # would round to raw 0 without the range check
        (SPEED, -1.5 * 3.6),
        (SPEED, 251.0),  # fits 16 bits, but lies in the J1939 reserved range
        (SPEED, 80.0 * 3.6),
    ],
)
def test_negative_and_above_range_values_are_refused(strict_db, target, value) -> None:
    message_name, signal_name = target
    with pytest.raises(EncodeError):
        strict_db.get_message_by_name(message_name).encode({signal_name: value}, strict=True)


def test_existing_j1939_vss_mappings_work_with_this_dbc(engine) -> None:
    mapper = DbcToVssMapper(load_default_sample_vss(), build_j1939_sample_mappings())
    values = {}
    for (message_name, signal_name), value in ((RPM, 1250.0), (SPEED, 90.0)):
        frame_id = FRAME_IDS[message_name]
        payload, _ = engine.encode_frame("ets2", frame_id, {signal_name: value})
        result = mapper.map_can_frame(
            engine, arbitration_id=frame_id, data=payload, is_extended=True, dbc_ids=["ets2"], strict=True
        )
        values.update({sample.vss_path: sample.value for sample in result.samples})
    assert values == {"Vehicle.Powertrain.CombustionEngine.Speed": 1250.0, "Vehicle.Speed": 90.0}


def test_dbc_is_not_loaded_by_default(tmp_path) -> None:
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path)
    loaded = [db["filename"] for db in coordinator.dbc_engine.list_databases()]
    assert loaded == ["powertrain_ev.dbc", "j1939_heavy_duty.dbc"]
    bound = {dbc_id for channel in coordinator.channels.values() for dbc_id in channel.dbc_ids}
    assert bound <= {"dbc_powertrain_ev", "dbc_j1939_heavy_duty"}
