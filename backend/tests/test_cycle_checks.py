"""DBC cycle time checks in the traffic analysis. All DBC files and recordings are generated here."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
from macvector.logging_io.cycle_checks import CycleChecker
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.traffic_analysis import analyze_traffic_log

EXT = 1 << 31
T0 = 1_700_000_000.0


def dbc_text(
    messages: list[tuple[int, str, int | None]],
    *,
    send_types: dict[int, str] | None = None,
    default_cycle: int = 0,
    j1939: bool | str = False,
) -> str:
    """Messages are (DBC frame ID, name, cycle time in ms or None for no value of its own)."""
    kinds = ["cyclic", "spontaneous", "cyclicIfActive", "cyclicAndSpontaneous", "NoMsgSendType"]
    lines = ['VERSION ""', "", "NS_ :", "", "BS_:", "", "BU_: ECU", ""]
    for frame_id, name, _ in messages:
        lines += [f"BO_ {frame_id} {name}: 8 ECU", ' SG_ Value : 0|8@1+ (1,0) [0|255] "" ECU', ""]
    lines += ['BA_DEF_ BO_ "GenMsgCycleTime" INT 0 60000;']
    lines += ['BA_DEF_ BO_ "GenMsgSendType" ENUM ' + ",".join(f'"{k}"' for k in kinds) + ";"]
    if j1939 == "message":
        lines += ['BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","ExtendedCAN","reserved","J1939PG";']
        lines += ['BA_DEF_DEF_ "VFrameFormat" "J1939PG";']
    elif j1939:
        lines += ['BA_DEF_ "ProtocolType" STRING;', 'BA_DEF_DEF_ "ProtocolType" "";']
    lines += [f'BA_DEF_DEF_ "GenMsgCycleTime" {default_cycle};', 'BA_DEF_DEF_ "GenMsgSendType" "NoMsgSendType";']
    if j1939 is True:
        lines += ['BA_ "ProtocolType" "J1939";']
    lines += [f'BA_ "GenMsgCycleTime" BO_ {i} {c};' for i, _, c in messages if c is not None]
    lines += [f'BA_ "GenMsgSendType" BO_ {i} {kinds.index(k)};' for i, k in (send_types or {}).items()]
    return "\n".join(lines) + "\n"


def rx(times_ms, arb: int = 0x100, **extra) -> list[dict]:
    return [{"timestamp": T0 + t / 1000, "arbitration_id": arb, **extra} for t in times_ms]


def record(directory: Path, frames: list[dict], name: str = "log.csv", *, sort: bool = True) -> Path:
    logger = BusSessionLogger(directory)
    logger.start(fmt=name.rsplit(".", 1)[1], filename=name)
    for f in sorted(frames, key=lambda f: f["timestamp"]) if sort else frames:
        logger.record_frame(
            timestamp=f["timestamp"], channel=f.get("channel", "CAN1"), direction=f.get("direction", "Rx"),
            arbitration_id=f["arbitration_id"], data=f.get("data", b"\x01" * 8),
            is_extended=f.get("is_extended", False), is_fd=False,
            is_remote=f.get("is_remote", False), is_error=f.get("is_error", False),
        )
    logger.stop()
    return directory / name


def check(path: Path, dbcs: dict[str, str | list[str]], **options) -> dict:
    engine, bindings = DbcEngine(), {}
    for channel, texts in dbcs.items():
        for n, text in enumerate([texts] if isinstance(texts, str) else texts):
            dbc_id = f"{channel}-{n}"
            engine.load_dbc_string(text, filename=f"{dbc_id}.dbc", dbc_id=dbc_id)
            bindings.setdefault(channel, []).append(dbc_id)
    return analyze_traffic_log(
        path, filename=path.name, channel_dbc_ids=bindings, dbc_engine=engine, **options
    )["cycle_check"]


def only(result: dict) -> dict:
    assert len(result["messages"]) == 1, result["messages"]
    return result["messages"][0]


ONE = dbc_text([(0x100, "Speed", 100)])


@pytest.mark.parametrize("ext", ["asc", "blf", "csv"])
def test_steady_150_ms_against_100_ms_is_late(tmp_path: Path, ext: str) -> None:
    result = check(record(tmp_path, rx(range(0, 3000, 150)), f"log.{ext}"), {"CAN1": ONE})
    item = only(result)
    assert item["result"] == "late" and item["reason"] is None
    assert (item["expected_ms"], item["limit_ms"], item["frame_count"]) == (100.0, 120.0, 20)
    assert item["median_interval_ms"] == item["longest_interval_ms"] == pytest.approx(150, abs=0.01)
    assert item["late_interval_count"] == 19
    assert item["first_late"]["relative_time"] == pytest.approx(0.15, abs=1e-5)
    assert result["tolerance_pct"] == 20.0 and "design value" in result["note"]
    assert result["counts"] == {"late": 1, "missing": 0, "not_checked": 0, "within_limits": 0}


@pytest.mark.parametrize("ext", ["asc", "blf", "csv"])
def test_exact_limit_is_not_late_but_just_above_is(tmp_path: Path, ext: str) -> None:
    exact = record(tmp_path, rx(range(0, 12_000, 120)), f"exact.{ext}")
    assert only(check(exact, {"CAN1": ONE}))["result"] == "within_limits"
    above = record(tmp_path, rx([0, 120, 240.01, 360.01]), f"above.{ext}")
    item = only(check(above, {"CAN1": ONE}))
    assert (item["result"], item["late_interval_count"]) == ("late", 1)


def test_tolerance_comes_from_the_request(tmp_path: Path) -> None:
    path = record(tmp_path, rx(range(0, 3000, 150)))
    result = check(path, {"CAN1": ONE}, cycle_tolerance_pct=50)
    assert only(result)["result"] == "within_limits" and only(result)["limit_ms"] == 150.0
    assert result["tolerance_pct"] == 50.0
    assert only(check(path, {"CAN1": ONE}, cycle_tolerance_pct=0))["limit_ms"] == 100.0
    for bad in (-1, 1001, float("nan"), True, "20"):
        with pytest.raises(ValueError, match="cycle_tolerance_pct"):
            check(path, {"CAN1": ONE}, cycle_tolerance_pct=bad)


def test_normal_jitter_is_within_limits(tmp_path: Path) -> None:
    times = [i * 100 + (-8, 5, 0, 9, -3)[i % 5] for i in range(100)]
    item = only(check(record(tmp_path, rx(times)), {"CAN1": ONE}))
    assert item["result"] == "within_limits"
    assert item["late_interval_count"] == 0 and item["first_late"] is item["worst_late"] is None


def test_first_and_worst_gap_are_different_moments(tmp_path: Path) -> None:
    times = [0, 100, 200, 400, 500, 1200, 1300, 1430]
    item = only(check(record(tmp_path, rx(times)), {"CAN1": ONE}))
    assert (item["result"], item["late_interval_count"]) == ("late", 3)
    assert (item["first_late"]["relative_time"], item["first_late"]["interval_ms"]) == (0.4, 200.0)
    assert (item["worst_late"]["relative_time"], item["worst_late"]["interval_ms"]) == (1.2, 700.0)
    assert item["worst_late"]["timestamp"] == pytest.approx(T0 + 1.2)
    assert item["median_interval_ms"] == 100.0


def test_message_that_stops_while_the_channel_goes_on_is_late(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "Speed", 100), (0x200, "Alive", 100)])
    path = record(tmp_path, rx(range(0, 1000, 100)) + rx(range(0, 5001, 100), 0x200))
    late, fine = check(path, {"CAN1": dbc})["messages"]
    assert (late["message_name"], late["result"], late["late_interval_count"]) == ("Speed", "late", 1)
    assert late["silent_at_end_ms"] == late["worst_late"]["interval_ms"] == 4100.0
    assert (fine["message_name"], fine["result"], fine["silent_at_end_ms"]) == ("Alive", "within_limits", None)


def test_missing_message_is_separate_from_late(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "Speed", 100), (0x200, "Gone", 50), (0x300, "GoneNoCycle", None)])
    result = check(record(tmp_path, rx(range(0, 2000, 200))), {"CAN1": dbc})
    assert [(i["message_name"], i["result"]) for i in result["messages"]] == [("Speed", "late"), ("Gone", "missing")]
    gone = result["messages"][1]
    assert gone["frame_count"] == 0 and gone["expected_ms"] == 50.0
    assert gone["median_interval_ms"] is gone["late_interval_count"] is None
    assert "another network" in gone["reason_text"]
    assert result["channels"] == [{"channel": "CAN1", "dbc_message_count": 3, "dbc_messages_received": 1}]


def test_missing_is_not_checked_when_the_frame_limit_stops_the_reading(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "Speed", 100), (0x200, "Gone", 50)])
    path = record(tmp_path, rx(range(0, 2000, 100)))
    result = check(path, {"CAN1": dbc}, max_frames=10)
    assert [(i["result"], i["reason"]) for i in result["messages"]] == [
        ("not_checked", "recording_not_fully_read"), ("within_limits", None),
    ]
    assert result["counts"]["missing"] == 0
    assert check(path, {"CAN1": dbc}, max_frames=20)["counts"]["missing"] == 1


@pytest.mark.parametrize("send_type,checked", [
    ("cyclic", True), ("NoMsgSendType", True), ("cyclicAndSpontaneous", True),
    ("spontaneous", False), ("cyclicIfActive", False),
])
def test_event_messages_are_not_checked(tmp_path: Path, send_type: str, checked: bool) -> None:
    dbc = dbc_text(
        [(0x100, "Seen", 100), (0x200, "Unseen", 100)], send_types={0x100: send_type, 0x200: send_type}
    )
    result = check(record(tmp_path, rx(range(0, 3000, 300))), {"CAN1": dbc})
    outcome = [(i["result"], i["reason"]) for i in result["messages"]]
    if checked:
        assert outcome == [("late", None), ("missing", "never_seen")]
    else:
        assert outcome == [("not_checked", "event_message")] * 2


def test_no_cycle_time_and_too_few_frames_are_not_checked(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "NoCycle", 0), (0x200, "Two", 100), (0x300, "Three", 100), (0x400, "SameTime", 100)])
    frames = rx([0, 900, 1800]) + rx([0, 900], 0x200) + rx([0, 100, 200], 0x300) + rx([0] * 5, 0x400)
    result = check(record(tmp_path, frames), {"CAN1": dbc})
    by_name = {i["message_name"]: i for i in result["messages"]}
    assert (by_name["NoCycle"]["reason"], by_name["NoCycle"]["expected_ms"]) == ("no_cycle_time", None)
    assert by_name["NoCycle"]["longest_interval_ms"] == 900.0
    assert by_name["Two"]["reason"] == by_name["SameTime"]["reason"] == "too_few_frames"
    assert by_name["Two"]["late_interval_count"] is None
    assert by_name["Three"]["result"] == "late"  # Stopped at 200 ms on a channel that ran to 1800 ms.


def test_dbc_default_cycle_time_is_marked(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "Own", 100), (0x200, "Default", None)], default_cycle=100)
    result = check(record(tmp_path, rx(range(0, 1000, 100)) + rx(range(0, 1000, 100), 0x200)), {"CAN1": dbc})
    assert {i["message_name"]: (i["expected_ms"], i["expected_is_dbc_default"]) for i in result["messages"]} == {
        "Own": (100.0, False), "Default": (100.0, True),
    }


def test_two_channels_use_their_own_dbc(tmp_path: Path) -> None:
    frames = rx(range(0, 3000, 150)) + rx(range(0, 3000, 150), channel="CAN2")
    path = record(tmp_path, frames)
    dbcs = {"CAN1": ONE, "CAN2": dbc_text([(0x100, "Slow", 200), (0x300, "Gone", 10)])}
    result = check(path, dbcs)
    assert [(i["channel"], i["message_name"], i["result"]) for i in result["messages"]] == [
        ("CAN1", "Speed", "late"), ("CAN2", "Gone", "missing"), ("CAN2", "Slow", "within_limits"),
    ]
    assert {i["channel"] for i in check(path, dbcs, channel="CAN2")["messages"]} == {"CAN2"}


def test_channel_without_frames_is_not_checked(tmp_path: Path) -> None:
    path = record(tmp_path, rx(range(0, 1000, 100)))
    result = check(path, {"CAN1": ONE, "CAN2": ONE})
    assert [(i["channel"], i["result"], i["reason"]) for i in result["messages"]] == [
        ("CAN2", "not_checked", "channel_not_recorded"), ("CAN1", "within_limits", None),
    ]
    # The early return for a selection without frames gives the same answer.
    assert only(check(path, {"CAN1": ONE, "CAN2": ONE}, channel="CAN2"))["reason"] == "channel_not_recorded"


def test_error_remote_and_sent_frames_are_not_received_messages(tmp_path: Path) -> None:
    dbc = dbc_text([(0x100, "Speed", 100), (0x200, "Remote", 100), (0x300, "Sent", 100), (0x0, "Zero", 100)])
    frames = rx(range(0, 1000, 200))
    frames += rx(range(100, 900, 200), is_remote=True, data=b"") + rx(range(100, 900, 200), direction="Tx")
    frames += rx(range(0, 900, 100), 0x200, is_remote=True, data=b"") + rx(range(0, 900, 100), 0x300, direction="Tx")
    frames += rx(range(0, 900, 100), 0x0, is_error=True, data=b"")
    result = check(record(tmp_path, frames), {"CAN1": dbc})
    by_name = {i["message_name"]: i for i in result["messages"]}
    assert (by_name["Speed"]["result"], by_name["Speed"]["frame_count"]) == ("late", 5)
    assert by_name["Remote"]["result"] == by_name["Zero"]["result"] == "missing"
    assert (by_name["Sent"]["result"], by_name["Sent"]["reason"]) == ("not_checked", "sent_only")


def test_frames_stored_out_of_order_create_no_gap(tmp_path: Path) -> None:
    times = [0, 100, 300, 200, 400, 500, 700, 600, 800]
    item = only(check(record(tmp_path, rx(times), sort=False), {"CAN1": ONE}))
    assert (item["result"], item["longest_interval_ms"]) == ("within_limits", 100.0)


def test_clock_restart_is_not_checked(tmp_path: Path) -> None:
    # Sorted together, two runs at 150 ms would look like one message at 75 ms.
    times = [*range(0, 3000, 150), *range(75, 3000, 150)]
    item = only(check(record(tmp_path, rx(times), sort=False), {"CAN1": ONE}))
    assert (item["result"], item["reason"]) == ("not_checked", "time_jumps_back")


def test_no_dbc_gives_an_empty_check(tmp_path: Path) -> None:
    path = record(tmp_path, rx(range(0, 1000, 100)))
    result = analyze_traffic_log(path, filename=path.name)["cycle_check"]
    assert result["dbc_loaded"] is False and result["messages"] == []
    assert only(check(path, {"CAN1": ONE}))["dbc_filename"] == "CAN1-0.dbc"


def test_first_dbc_of_a_channel_wins_without_a_false_missing(tmp_path: Path) -> None:
    second = dbc_text([(0x100, "Other", 10), (0x200, "Gone", 10)])
    result = check(record(tmp_path, rx(range(0, 1000, 100))), {"CAN1": [ONE, second]})
    assert [(i["message_name"], i["result"]) for i in result["messages"]] == [
        ("Gone", "missing"), ("Speed", "within_limits"),
    ]


def test_gap_check_is_unchanged(tmp_path: Path) -> None:
    times = [*range(0, 1000, 100), 1900, 2000]
    path = record(tmp_path, rx(times))
    plain = analyze_traffic_log(path, filename=path.name)
    gaps = [a for a in plain["anomalies"] if a["type"] == "interval_gap"]
    assert len(gaps) == 1 and "max(3×mean, mean+100 ms)" in gaps[0]["details"]
    engine = DbcEngine()
    engine.load_dbc_string(ONE, filename="a.dbc", dbc_id="a")
    with_dbc = analyze_traffic_log(path, filename=path.name, channel_dbc_ids={"CAN1": ["a"]}, dbc_engine=engine)
    assert with_dbc["anomalies"] == plain["anomalies"]


EEC1 = 0x0CF00400
J1939 = dbc_text([(EEC1 | EXT, "EEC1", 20)], j1939=True)


@pytest.mark.parametrize("mark", [True, "message"])  # ProtocolType of the file, VFrameFormat of the message
def test_j1939_is_checked_per_source_address(tmp_path: Path, mark: bool | str) -> None:
    dbc = dbc_text([(EEC1 | EXT, "EEC1", 20)], j1939=mark)
    frames = rx(range(0, 2000, 20), EEC1, is_extended=True) + rx(range(0, 2000, 50), EEC1 | 0x17, is_extended=True)
    late, fine = check(record(tmp_path, frames), {"CAN1": dbc})["messages"]
    assert (late["source_address"], late["result"], late["id_hex"]) == (0x17, "late", "0x0CF00417")
    assert (fine["source_address"], fine["result"]) == (0x00, "within_limits")
    assert late["pgn"] == fine["pgn"] == 0xF004 and late["destination_address"] is None


def test_j1939_priority_change_stays_one_message(tmp_path: Path) -> None:
    frames = rx(range(0, 2000, 40), EEC1, is_extended=True) + rx(range(20, 2000, 40), 0x18F00400, is_extended=True)
    item = only(check(record(tmp_path, frames), {"CAN1": J1939}))
    assert (item["result"], item["frame_count"]) == ("within_limits", 100)


def test_j1939_destinations_are_separate_messages(tmp_path: Path) -> None:
    dbc = dbc_text([(0x0C000003 | EXT, "TSC1", 10)], j1939=True)
    frames = rx(range(0, 1000, 20), 0x0C000003, is_extended=True)
    frames += rx(range(10, 1000, 20), 0x0C000F03, is_extended=True)
    result = check(record(tmp_path, frames), {"CAN1": dbc})
    assert [(i["destination_address"], i["result"]) for i in result["messages"]] == [(0x00, "late"), (0x0F, "late")]


def test_j1939_message_in_transport_packets_is_received(tmp_path: Path) -> None:
    dbc = dbc_text([(0x18FEE300 | EXT, "EC1", 1000), (0x18FEEC00 | EXT, "VI", 1000)], j1939=True)
    frames = []
    for start in range(0, 5000, 1000):
        frames += rx([start], 0x1CECFF00, is_extended=True, data=bytes([0x20, 20, 0, 3, 0xFF, 0xE3, 0xFE, 0]))
        for n in (1, 2, 3):
            frames += rx([start + 50 * n], 0x1CEBFF00, is_extended=True, data=bytes([n]) + b"\x01" * 7)
    result = check(record(tmp_path, frames), {"CAN1": dbc})
    assert [(i["message_name"], i["result"], i["frame_count"]) for i in result["messages"]] == [
        ("VI", "missing", 0), ("EC1", "within_limits", 5),
    ]


def test_extended_dbc_that_is_not_j1939_matches_by_id_only(tmp_path: Path) -> None:
    dbc = dbc_text([(0x18FF1000 | EXT, "A", 100), (0x18FF2000 | EXT, "B", 100)])
    frames = rx(range(0, 1000, 100), 0x18FF1000, is_extended=True) + rx(range(0, 1000, 500), 0x18FF2001, is_extended=True)
    result = check(record(tmp_path, frames), {"CAN1": dbc})
    assert [(i["message_name"], i["result"], i["reason"]) for i in result["messages"]] == [
        ("B", "not_checked", "seen_with_other_id"), ("A", "within_limits", None),
    ]


def test_stream_limit_is_reported(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr("macvector.logging_io.cycle_checks.MAX_CYCLE_STREAMS", 1)
    dbc = dbc_text([(0x100, "A", 100), (0x200, "B", 100)])
    path = record(tmp_path, rx(range(0, 1000, 100)) + rx(range(0, 1000, 100), 0x200))
    result = check(path, {"CAN1": dbc})
    assert result["stream_limit_reached"] is True
    assert only(result)["message_name"] == "A"  # B was received, so it must not be called missing.


def test_checker_without_frames_has_no_time_origin() -> None:
    checker = CycleChecker(channel_dbc_ids=None, dbc_engine=None, channel_filter=None, tolerance_pct=20)
    assert checker.result(origin=None, channels_seen=set())["messages"] == []


def test_api_returns_the_check_and_validates_the_tolerance(tmp_path: Path) -> None:
    record(tmp_path, rx(range(0, 3000, 150), 0x100))
    app = create_app(recordings_dir=tmp_path, allowed_hosts=("testserver",))
    with TestClient(app) as client:
        url, body = "/api/logging/traffic/analyze", {"filename": "log.csv"}
        plain = client.post(url, json=body)
        assert plain.status_code == 200
        assert plain.json()["cycle_check"]["tolerance_pct"] == 20.0
        assert client.post(url, json={**body, "cycle_tolerance_pct": 35.5}).json()["cycle_check"]["tolerance_pct"] == 35.5
        for bad in (-0.1, 1000.1):
            assert client.post(url, json={**body, "cycle_tolerance_pct": bad}).status_code == 422


def test_python_and_rust_give_the_same_check(tmp_path: Path) -> None:
    pytest.importorskip("macvector_rust_core")
    frames = rx(range(0, 2000, 25), EEC1, is_extended=True) + rx([0, 20, 40, 400], EEC1 | 0x17, is_extended=True)
    for start in range(0, 2000, 500):
        frames += rx([start], 0x1CECFF00, is_extended=True, data=bytes([0x20, 9, 0, 2, 0xFF, 0xE3, 0xFE, 0]))
        frames += rx([start + 50], 0x1CEBFF00, is_extended=True, data=b"\x01" + b"\x01" * 7)
        frames += rx([start + 100], 0x1CEBFF00, is_extended=True, data=b"\x02" + b"\x01" * 7)
    text = dbc_text([(EEC1 | EXT, "EEC1", 20), (0x18FEE300 | EXT, "EC1", 300), (0x18FEEC00 | EXT, "VI", 9)], j1939=True)
    for ext in ("asc", "blf", "csv"):
        record(tmp_path, frames, f"log.{ext}")
    code = """
import json, pathlib, sys
from macvector.dbc.engine import DbcEngine
from macvector.logging_io.traffic_analysis import analyze_traffic_log
engine = DbcEngine(); engine.load_dbc_string(sys.stdin.read(), filename='j.dbc', dbc_id='j')
print(json.dumps([analyze_traffic_log(p, filename=p.name, channel_dbc_ids={'CAN1': ['j']}, dbc_engine=engine)
    ['cycle_check'] for p in sorted(pathlib.Path(sys.argv[1]).glob('log.*'))]))
"""
    outputs = [
        json.loads(subprocess.run(
            [sys.executable, "-c", code, str(tmp_path)], input=text, capture_output=True, text=True, check=True,
            cwd=Path(__file__).resolve().parents[1], env={**os.environ, "MACVECTOR_USE_RUST": mode},
        ).stdout)
        for mode in ("0", "1")
    ]
    assert outputs[0] == outputs[1]
    assert outputs[0][0]["counts"] == {"late": 3, "missing": 1, "not_checked": 0, "within_limits": 0}
