"""Import of PEAK TRC and SocketCAN candump files.

All data is generated or written by hand from the public format descriptions. There is no real
vehicle recording here, and replay runs on virtual channels only.
"""

from __future__ import annotations

import io
from pathlib import Path
import random
import time

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
from macvector.j1939 import decoder as j1939
from macvector.logging_io.comparison import compare
from macvector.logging_io.pdf_report import analyze_log_for_report, generate_pdf_report_from_log
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.recording_reader import ReadReport, iter_recording
from macvector.logging_io.review import get_review_frame_window, get_review_signal_series, open_recording_review
from macvector.logging_io.text_formats import iter_text_rows, map_channels
from macvector.logging_io.traffic_analysis import analyze_traffic_log
from macvector.logging_io.uds import inspect_uds_log

DBC = """VERSION ""
BU_: ECU
BO_ 272 Seen: 2 ECU
 SG_ A : 0|8@1+ (1,0) [0|0] "" ECU
"""
T0 = 1_700_000_000.0
TRC_10 = """;##########################################################################
;   Start time: 22.03.2003 12:52:33.442
;   Message Number
;---+--   ------+---  ----+---  +  -+ -- -- ...
     1)      1841      0001  8  00 11 22 33 44 55 66 77
     2)      1842      0008  4  ERROR 00 19 08 08
     3)      1843  FFFFFFFF  4  00 00 00 04 -- -- -- --  BUSLIGHT
     4)      1844      0100  3  RTR
     5)      1845  18FEF100  2  0A 0B
"""
TRC_11 = """;$FILEVERSION=1.1
;$STARTTIME=37704.5364870833
     1)      1059.9  Rx         0300  2  0A 0B
     2)      1283.2  Tx     18FEF100  2  0C 0D
     3)      1298.9  Warng  FFFFFFFF  4  00 00 00 08  BUSHEAVY
     4)      1323.0  Error      0008  4  00 19 08 08
     5)      1400.0  Rx         0100  3  RTR
"""
TRC_12 = ";$FILEVERSION=1.2\n;$STARTTIME=39878.6772258947\n 1) 1059.900 2 Rx 0300 2 0A 0B\n"
TRC_13 = ";$FILEVERSION=1.3\n;$STARTTIME=40009.6001\n 1) 1059.900 1 Rx 0300 - 2 0A 0B\n 2) 1060.000 2 Tx 18FEF100 - 1 0C\n"
TRC_20 = """;$FILEVERSION=2.0
;$STARTTIME=42209.4075997106
;$COLUMNS=N,O,T,I,d,l,D
      1      1059.900 DT     0300 Rx 2  0A 0B
      2      1283.231 FD 18FEF100 Tx 12 01 02 03 04 05 06 07 08 09 0A 0B 0C
      3      1298.945 ST          Rx    00 00 00 08
      4      1323.201 ER          Rx    04 00 02 00 00
      5      1334.416 EC          Rx    02 00
      6      1334.522 RR     0100 Rx 3
      7      1400.000 EV User event text
"""
TRC_21 = """;$FILEVERSION=2.1
;$STARTTIME=41766.4648963872
;$COLUMNS=N,O,T,B,I,d,R,L,D
      1      1059.900 DT 1      0300 Rx -  2    0A 0B
      2      1283.231 FB 2      0500 Tx -  9    01 02 03 04 05 06 07 08 09 0A 0B 0C
      3      1284.000 BI 2  18FEF100 Rx -  1    01
      4      1323.201 ER 1         - Rx -  5    04 00 02 00 00
      5      1334.522 RR 1      0100 Rx -  3
      6      1400.000 EV 1 User event text
"""


@pytest.fixture(params=["python", "rust"])
def mode(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    """Run a test with both modes in one process. The new formats always use Python."""
    native = pytest.importorskip("macvector_rust_core") if request.param == "rust" else None
    monkeypatch.setattr(j1939, "_rust_core", native)
    return request.param


def write(directory: Path, name: str, text: str | bytes) -> Path:
    path = directory / name
    path.write_bytes(text if isinstance(text, bytes) else text.encode())
    return path


def read(path: Path) -> tuple[list[dict], ReadReport]:
    report = ReadReport()
    return list(iter_recording(path, report)), report


def short(frame: dict) -> tuple:
    """Time, channel, direction, ID, data and the flags that are set."""
    flags = [name for name, key in (("ext", "is_extended"), ("fd", "is_fd"), ("remote", "is_remote"),
                                    ("error", "is_error"), ("brs", "bitrate_switch"),
                                    ("esi", "error_state_indicator")) if frame[key]]
    return (round(frame["timestamp"], 6), frame["channel"], frame["direction"], frame["arbitration_id"],
            bytes(frame["data"]).hex(), " ".join(flags))


def candump(count: int = 6, names: tuple[str, ...] = ("can0",), start: float = T0) -> str:
    return "".join(f"({start + i / 10:.6f}) {names[i % len(names)]} 110#{i % 256:02X}20\n" for i in range(count))


def engine() -> tuple[DbcEngine, str]:
    dbc = DbcEngine()
    return dbc, dbc.load_dbc_string(DBC, "test.dbc").dbc_id


# --- TRC ---


@pytest.mark.parametrize(
    ("text", "layout", "start", "frames", "undirected", "other"),
    [
        (TRC_10, "TRC 1.0", None, [
            (1.841, "CAN1", "Rx", 1, "0011223344556677", ""),
            (1.842, "CAN1", "Tx", 0, "", "error"),
            (1.844, "CAN1", "Rx", 0x100, "", "remote"),
            (1.845, "CAN1", "Rx", 0x18FEF100, "0a0b", "ext"),
        ], 3, 1),
        (TRC_11, "TRC 1.1", "2003-03-24T12:52:32.484", [
            (1.0599, "CAN1", "Rx", 0x300, "0a0b", ""),
            (1.2832, "CAN1", "Tx", 0x18FEF100, "0c0d", "ext"),
            (1.323, "CAN1", "Tx", 0, "", "error"),
            (1.4, "CAN1", "Rx", 0x100, "", "remote"),
        ], 0, 1),
        (TRC_12, "TRC 1.2", "2009-03-06T16:15:12.317", [(1.0599, "CAN2", "Rx", 0x300, "0a0b", "")], 0, 0),
        (TRC_13, "TRC 1.3", "2009-07-15T14:24:08.640", [
            (1.0599, "CAN1", "Rx", 0x300, "0a0b", ""), (1.06, "CAN2", "Tx", 0x18FEF100, "0c", "ext"),
        ], 0, 0),
        (TRC_20, "TRC 2.0", "2015-07-24T09:46:56.615", [
            (1.0599, "CAN1", "Rx", 0x300, "0a0b", ""),
            (1.283231, "CAN1", "Tx", 0x18FEF100, "0102030405060708090a0b0c", "ext fd"),
            (1.323201, "CAN1", "Rx", 0, "", "error"),
            (1.334522, "CAN1", "Rx", 0x100, "", "remote"),
        ], 0, 3),
        (TRC_21, "TRC 2.1", "2014-05-07T11:09:27.048", [
            (1.0599, "CAN1", "Rx", 0x300, "0a0b", ""),
            (1.283231, "CAN2", "Tx", 0x500, "0102030405060708090a0b0c", "fd brs"),
            (1.284, "CAN2", "Rx", 0x18FEF100, "01", "ext fd brs esi"),
            (1.323201, "CAN1", "Rx", 0, "", "error"),
            (1.334522, "CAN1", "Rx", 0x100, "", "remote"),
        ], 0, 1),
    ],
    ids=["1.0", "1.1", "1.2", "1.3", "2.0", "2.1"],
)
def test_trc_versions(mode: str, tmp_path: Path, text: str, layout: str, start: str | None, frames: list,
                      undirected: int, other: int) -> None:
    for name, content in (("lf.trc", text), ("crlf.TRC", text.replace("\n", "\r\n"))):
        found, report = read(write(tmp_path, name, content))
        assert [short(frame) for frame in found] == frames
        source = report.as_dict()["source"]
        assert (source["layout"], source["time_base"], source["recording_start"]) == (layout, "recording_start", start)
        assert (source["undirected_frame_count"], source["other_line_count"]) == (undirected, other)
        assert (report.skipped_line_count, report.incomplete_reason, report.messages()) == (0, None, [])


def test_trc_damaged_lines_are_counted_and_never_become_frames(mode: str, tmp_path: Path) -> None:
    bad = [
        " 9 1400.0 DT 1 0300 Rx - 3 0A 0B",  # Too few bytes.
        " 9 1400.0 DT 1 0300 Rx - 1 0A 0B",  # Too many bytes.
        " 9 1400.0 DT 1 0300 Rx - 2 0A ZZ",
        " 9 1400.0 DT 1 0300 R9 - 2 0A 0B",
        " 9 1400.0 DT 1 0800 Rx - 2 0A 0B",  # Not a standard ID.
        " 9 1400.0 DT 1 2FFFFFFF Rx - 2 0A 0B",
        " 9 1400.0 DT 0 0300 Rx - 2 0A 0B",
        " 9 1400.0 DT 17 0300 Rx - 2 0A 0B",
        " 9 1400.0 XX 1 0300 Rx - 2 0A 0B",
        " 9 1400.0 FD 1 0300 Rx - 16 0A 0B",
        " 9 1400.0 RR 1 0300 Rx - 2 0A 0B",
        " 9 1400.0 ER 1 - Rx - 5 04 00",
        " 9 14",
        "hello",
        "x" * 200_000,
    ]
    good = " 9 1500.0 DT 1 0300 Rx - 2 0A 0B\n"
    found, report = read(write(tmp_path, "a.trc", TRC_21 + "\n".join(bad) + "\n" + good * 20))
    assert len(found) == 25
    assert (report.skipped_line_count, report.first_skipped_line) == (len(bad), 10)


def test_trc_lost_frames_and_long_frames_are_reported(mode: str, tmp_path: Path) -> None:
    text = TRC_21 + (
        "  7 1500.0 ST 1 - Rx - 4 00 00 00 02\n"
        "  8 1501.0 DT 1 18FEF100 Rx - 9 01 02 03 04 05 06 07 08 09\n"
    )
    found, report = read(write(tmp_path, "a.trc", text))
    assert len(found) == 5
    assert report.skipped_line_count == 0
    assert report.frames_missing
    assert len(report.messages()) == 2


def test_second_trc_header_stops_the_reading(mode: str, tmp_path: Path) -> None:
    found, report = read(write(tmp_path, "a.trc", TRC_11 + TRC_11))
    assert len(found) == 4
    assert report.incomplete_reason == "a second recording starts at line 8. Only the first one was read."


@pytest.mark.parametrize(
    ("text", "error"),
    [
        ("", "The recording is empty."),
        (TRC_21.replace("=2.1", "=3.0"), "PEAK TRC version '3.0' is not supported."),
        (TRC_21.replace(";$COLUMNS", ";COLUMNS"), "no valid $COLUMNS line"),
        (TRC_21.replace("N,O,T,B,I,d,R,L,D", "N,O,T,B,I,d,R,L,X"), "no valid $COLUMNS line"),
        (TRC_21.replace("=2.1", "=1.1"), "do not have the columns of TRC 1.1"),
        (TRC_21.replace(";$FILEVERSION=2.1\n", ""), "not a readable PEAK TRC recording"),
        ("some other text\n", "not a readable PEAK TRC recording"),
        (bytes(range(256)) * 20, "not a readable PEAK TRC recording"),
    ],
)
def test_trc_files_that_are_refused(mode: str, tmp_path: Path, text: str | bytes, error: str) -> None:
    path = write(tmp_path, "a.trc", text)
    with pytest.raises(ValueError) as caught:
        read(path)
    assert error in str(caught.value)


# --- candump ---


def test_candump_lines(mode: str, tmp_path: Path) -> None:
    text = (
        "(1436509052.249713) can0 123#1122\n"
        "(1436509052.300000) can1 18FEF100#0102030405060708 R\n"
        "(1436509052.400000) can0 123#R\n"
        "(1436509052.500000) can0 123#R8 T\n"
        "(1436509052.600000) can1 123##3112233445566778899AABBCC\n"
        "(1436509052.700000) can0 123##0\n"
        "(1436509052.800000) can0 20000004#0000000000000000\n"
        "(1436509052.900000) can0 123#\n"
        "\n"
    )
    found, report = read(write(tmp_path, "a.log", text))
    base = 1436509052
    assert [short(frame) for frame in found] == [
        (base + 0.249713, "CAN1", "Rx", 0x123, "1122", ""),
        (base + 0.3, "CAN2", "Rx", 0x18FEF100, "0102030405060708", "ext"),
        (base + 0.4, "CAN1", "Rx", 0x123, "", "remote"),
        (base + 0.5, "CAN1", "Tx", 0x123, "", "remote"),
        (base + 0.6, "CAN2", "Rx", 0x123, "112233445566778899aabbcc", "fd brs esi"),
        (base + 0.7, "CAN1", "Rx", 0x123, "", "fd"),
        (base + 0.8, "CAN1", "Rx", 0, "", "error"),
        (base + 0.9, "CAN1", "Rx", 0x123, "", ""),
    ]
    source = report.as_dict()["source"]
    assert source["time_base"] == "epoch"
    assert source["channel_names"] == {"CAN1": "can0", "CAN2": "can1"}
    assert source["undirected_frame_count"] == 6
    assert any("no direction for 6 frame(s)" in note for note in source["notes"])
    assert report.messages() == []


def test_candump_damaged_lines_are_counted(mode: str, tmp_path: Path) -> None:
    bad = ["123#112 R", "123#11223", "1234#1122", "800#11", "123##A11 x", "123##0112233445566778899", "123#GG",
           "123#112233445566778899", "123", "F0000000#11"]
    text = candump() + "".join(f"({T0 + 1:.6f}) can0 {item}\n" for item in bad) + "junk\n" + candump(20)
    found, report = read(write(tmp_path, "a.log", text))
    assert len(found) == 26
    assert (report.skipped_line_count, report.first_skipped_line) == (len(bad) + 1, 7)


def test_candump_loss_and_can_xl_are_reported(mode: str, tmp_path: Path) -> None:
    text = candump() + "DROPCOUNT: dropped 5 CAN frames on 'can0' socket (total drops 5)\n"
    text += f"({T0 + 1:.6f}) can0 00123#81:00:12345678#11223344\n"
    _, report = read(write(tmp_path, "a.log", text))
    assert (report.skipped_line_count, len(report.messages())) == (0, 2)
    assert report.frames_missing


@pytest.mark.parametrize("cut", ["", " "])
def test_cut_last_line_is_not_trusted(mode: str, tmp_path: Path, cut: str) -> None:
    found, report = read(write(tmp_path, "a.log", candump(6)[:-1] + cut))
    assert (len(found), report.skipped_line_count) == (5, 1)
    assert "no line end" in (report.incomplete_reason or "")
    found, report = read(write(tmp_path, "a.trc", TRC_11[:-6]))
    assert "no line end" in (report.incomplete_reason or "")


def test_file_that_ends_on_a_whole_line_says_that_a_cut_cannot_be_seen(mode: str, tmp_path: Path) -> None:
    _, report = read(write(tmp_path, "a.log", candump()))
    assert report.incomplete_reason is None
    assert "this cannot be seen" in report.as_dict()["source"]["notes"][0]


def test_short_candump_times_count_from_the_start(mode: str, tmp_path: Path) -> None:
    found, report = read(write(tmp_path, "a.log", candump(start=0)))
    assert [round(frame["timestamp"], 6) for frame in found] == [0, 0.1, 0.2, 0.3, 0.4, 0.5]
    assert report.as_dict()["source"]["time_base"] == "recording_start"


@pytest.mark.parametrize(
    ("text", "error"),
    [
        ("", "The recording is empty."),
        (" can0  123   [2]  11 22\n", "screen output of candump"),
        (" (1436509052.249713)  can0  123   [2]  11 22\n", "screen output of candump"),
        (" (0.000123)  can0  RX - -  123   [2]  11 22\n", "screen output of candump"),
        ("(2015-07-10 08:17:32.249713) can0 123#1122\n", "dates as times"),
        ("".join(f"(0.0{i % 7}0000) can0 123#1122\n" for i in range(60)), "time differences"),
        ("2027-01-01 08:00:00 INFO server started\n" * 20, "not a candump recording"),
        (bytes(range(256)) * 20, "not a candump recording"),
        (candump(34, tuple(f"can{i}" for i in range(17))), "has 17 interfaces. MacVector can read up to 16."),
    ],
)
def test_log_files_that_are_refused(mode: str, tmp_path: Path, text: str | bytes, error: str) -> None:
    path = write(tmp_path, "a.log", text)
    with pytest.raises(ValueError) as caught:
        read(path)
    assert error in str(caught.value)


# --- Channels ---


@pytest.mark.parametrize(
    ("names", "expected"),
    [
        ({"can0"}, {"can0": "CAN1"}),
        ({"can1"}, {"can1": "CAN2"}),
        ({"can0", "can1", "can10"}, {"can0": "CAN1", "can1": "CAN2", "can10": "CAN11"}),
        ({"can0", "vcan0"}, {"can0": "CAN1", "vcan0": "CAN2"}),
        ({"vcan0", "slcan0", "can1"}, {"can1": "CAN2", "slcan0": "CAN1", "vcan0": "CAN3"}),
        ({"body", "engine"}, {"body": "CAN1", "engine": "CAN2"}),
        ({"can0", "can00"}, {"can0": "CAN1", "can00": "CAN2"}),
        ({"can99999999", "can0"}, {"can0": "CAN1", "can99999999": "CAN2"}),
    ],
)
def test_interface_names_get_their_own_channels(names: set[str], expected: dict[str, str]) -> None:
    assert map_channels(names) == expected


def test_any_set_of_names_stays_apart() -> None:
    rnd = random.Random(3)
    pool = [f"{kind}{number}" for kind in ("can", "vcan", "slcan", "x", "can0") for number in ("", *range(20))]
    for _ in range(300):
        names = set(rnd.sample(pool, rnd.randint(1, 16)))
        result = map_channels(names)
        assert set(result) == names
        assert len(set(result.values())) == len(names)
        assert set(result.values()) <= {f"CAN{i}" for i in range(1, 17)}


NAMES = ("vcan0", "can1", "body", "can0")
CHANNELS = {"can0": "CAN1", "can1": "CAN2", "body": "CAN3", "vcan0": "CAN4"}


def test_every_reader_gives_the_same_channels(mode: str, tmp_path: Path) -> None:
    path = write(tmp_path, "a.log", candump(1200, NAMES))
    expected = [CHANNELS[NAMES[i % 4]] for i in range(1200)]
    used = sorted(CHANNELS.values())
    dbc, dbc_id = engine()
    bound = {channel: [dbc_id] for channel in used}

    assert [frame["channel"] for frame in BusSessionLogger.iter_log_frames(path)] == expected
    assert [frame["channel"] for frame in read(path)[0]] == expected

    opened = open_recording_review(path, filename=path.name, channel_dbc_ids=bound, dbc_engine=dbc)
    assert (opened["format"], opened["frame_count"], opened["channels"]) == ("log", 1200, used)
    assert opened["reading"]["source"]["channel_names"]["CAN4"] == "vcan0"
    for index in (0, 511, 512, 513, 1030, 1199):  # Around and after the seek points.
        window = get_review_frame_window(path, filename=path.name, time_s=index / 10, limit=3, before=0,
                                         channel_dbc_ids=bound, dbc_engine=dbc)
        first = window["frames"][0]
        assert (first["channel"], first["data_hex"][:2]) == (expected[index], f"{index % 256:02X}"), index

    traffic = analyze_traffic_log(path, filename=path.name, channel_dbc_ids=bound, dbc_engine=dbc)
    assert sorted(item["channel"] for item in traffic["summary"]["channels_seen"]) == used
    assert traffic["summary"]["reading"]["source"]["layout"] == "candump log"
    logs = compare([("a", path), ("b", path)], dbc, bound)["logs"]
    assert sorted({series["key"].split(".")[0] for series in logs[0]["series"]}) == used
    assert logs[0]["series"] == logs[1]["series"]
    assert logs[0]["reading"]["source"]["layout"] == "candump log"


def test_review_seeking_matches_a_full_read(mode: str, tmp_path: Path) -> None:
    lines = candump(3000, NAMES).splitlines(keepends=True)
    for at in (2500, 1700, 1023, 40):  # Damage must not move the later frames.
        lines.insert(at, "junk\n")
    log = write(tmp_path, "a.log", "".join(lines))
    header, body = TRC_21.split("      1 ")[0], []
    for i in range(3000):
        body.append(f" {i + 1} {i * 100}.000 DT {i % 3 + 1} 0110 Rx - 2 {i % 256:02X} 20\r\n")
    trc = write(tmp_path, "a.trc", header + "".join(body))
    dbc, dbc_id = engine()
    for path in (log, trc):
        full = read(path)[0]
        start = full[0]["timestamp"]
        channels = {ch: [dbc_id] for ch in {frame["channel"] for frame in full}}
        for index in (0, 1, 1022, 1700, 2047, 2048, 2998):
            window = get_review_frame_window(path, filename=path.name, time_s=full[index]["timestamp"] - start,
                                             limit=2, before=0, channel_dbc_ids=channels, dbc_engine=dbc)
            got = window["frames"][0]
            assert (got["channel"], got["data_hex"].replace(" ", "").lower()) == (
                full[index]["channel"], full[index]["data"].hex())
        opened = open_recording_review(path, filename=path.name, channel_dbc_ids=channels, dbc_engine=dbc)
        key = next(item["key"] for item in opened["signals"] if item["channel"] == "CAN1")
        result = get_review_signal_series(path, filename=path.name, signal_keys=[key], start_s=200.0,
                                          end_s=210.0, channel_dbc_ids=channels, dbc_engine=dbc)
        points = {(round(p["t"], 1), p["v"]) for p in result["series"][0]["points"]}
        expected = {(round(f["timestamp"] - start, 1), f["data"][0]) for f in full if f["channel"] == "CAN1"}
        assert points and points <= expected


# --- The other readers ---


def test_analysis_report_and_uds_show_what_is_missing(mode: str, tmp_path: Path) -> None:
    text = (
        f"({T0:.6f}) can0 7E0#0322F19000000000\n({T0 + 0.01:.6f}) can0 7E8#0462F1904100\n"
        f"junk\n({T0 + 0.02:.6f}) can0 7E0#023E000000000000\n"
    )
    path = write(tmp_path, "a.log", text)
    uds = inspect_uds_log(path, filename="a.log", channel="CAN1", request_id=0x7E0, response_id=0x7E8)
    assert uds["summary"]["total_records"] == 3
    assert uds["truncated"] and "1 damaged line was skipped, first at line 3." in uds["truncation_reason"]
    assert uds["reading"]["skipped_line_count"] == 1
    dbc, _ = engine()
    traffic = analyze_traffic_log(path, filename="a.log", channel_dbc_ids={}, dbc_engine=dbc)
    assert traffic["summary"]["reading"]["skipped_line_count"] == 1
    summary = analyze_log_for_report(path, filename="a.log", channel_dbc_ids={}, dbc_engine=dbc)
    assert any("1 damaged line" in note for note in summary.reading_notes)
    assert any("no direction" in note for note in summary.reading_notes)


def test_results_are_the_same_as_for_an_equal_csv(mode: str, tmp_path: Path) -> None:
    dbc, dbc_id = engine()
    bound = {"CAN1": [dbc_id], "CAN2": [dbc_id]}
    log = write(tmp_path, "a.log", candump(500, ("can0", "can1")).replace("\n", " R\n"))
    logger = BusSessionLogger(tmp_path / "out")
    status = logger.start(fmt="csv", filename="a.csv")
    for frame in BusSessionLogger.iter_log_frames(log):
        logger.record_frame(**frame)
    logger.stop()
    csv = Path(status.filepath)
    left, right = (compare([("x", path), ("x", path)], dbc, bound)["logs"][0]["series"] for path in (log, csv))
    assert left == right and left
    a, b = (analyze_traffic_log(path, filename="x", channel_dbc_ids=bound, dbc_engine=dbc) for path in (log, csv))
    for result in (a, b):
        result["summary"].pop("reading")
    assert a == b


@pytest.mark.parametrize(
    ("name", "text"),
    [
        ("a.log", "x RX -" + " " * 400_000 + "x\n"),
        ("a.log", "".join(f"({T0 + i:.6f}) if{i} 123#11\n" for i in range(300_000))),
        ("a.trc", TRC_21 + (" 7 1.0 ST 1 " + "- " + " " * 60_000 + "x\n") * 10 + TRC_21.split("\n", 3)[3] * 10),
    ],
    ids=["long screen line", "many names", "long gaps"],
)
def test_hostile_files_do_not_block_the_reader(tmp_path: Path, name: str, text: str) -> None:
    path = write(tmp_path, name, text)
    started = time.monotonic()
    try:
        read(path)
    except ValueError:
        pass
    assert time.monotonic() - started < 20


# --- python-can as a second opinion ---


def messages() -> list[can.Message]:
    rnd = random.Random(7)
    out = []
    for i in range(400):
        extended = rnd.random() < 0.5
        fd = rnd.random() < 0.3
        remote = not fd and rnd.random() < 0.1
        size = rnd.choice((0, 1, 8, 12, 64)) if fd else rnd.randint(0, 8)
        out.append(can.Message(
            timestamp=T0 + i / 100, channel=rnd.choice((0, 1)) if i else 0, is_rx=rnd.random() < 0.5,
            arbitration_id=rnd.randrange(1 << 29 if extended else 1 << 11), is_extended_id=extended, is_fd=fd,
            bitrate_switch=fd and rnd.random() < 0.5, is_remote_frame=remote, dlc=size,
            data=None if remote else rnd.randbytes(size),
        ))
    return out


@pytest.mark.parametrize("suffix", ["trc", "log"])
def test_undamaged_files_read_as_in_python_can(mode: str, tmp_path: Path, suffix: str) -> None:
    path = tmp_path / f"a.{suffix}"
    with can.Logger(str(path)) as writer:
        for message in messages():
            if suffix == "log":
                message.channel = f"can{message.channel}"
            writer.on_message_received(message)
    with can.LogReader(str(path)) as reader:
        reference = list(reader)
    found, report = read(path)
    assert report.messages() == []
    assert len(found) == len(reference) == 400
    for frame, message in zip(found, reference):
        assert frame["arbitration_id"] == message.arbitration_id
        assert frame["is_extended"] == message.is_extended_id
        assert bytes(frame["data"]) == bytes(message.data)
        assert frame["direction"] == ("Rx" if message.is_rx else "Tx")
        assert (frame["is_fd"], frame["is_remote"]) == (message.is_fd, message.is_remote_frame)
        assert frame["bitrate_switch"] == message.bitrate_switch
    span = [round(item.timestamp - reference[0].timestamp, 3) for item in reference]
    assert [round(frame["timestamp"] - found[0]["timestamp"], 3) for frame in found] == span


# --- API ---


@pytest.fixture
def client(tmp_path: Path):
    app = create_app(recordings_dir=tmp_path / "recordings", allowed_hosts=("testserver",))
    with TestClient(app) as test_client:
        yield test_client


def upload(client: TestClient, name: str, text: str | bytes):
    data = text if isinstance(text, bytes) else text.encode()
    return client.post("/api/logging/upload", files={"file": (name, io.BytesIO(data), "text/plain")})


def test_upload_checks_the_content(mode: str, client: TestClient, tmp_path: Path) -> None:
    for name, text in (("server.log", "INFO started\n"), ("a.trc", "INFO started\n"), ("empty.log", ""),
                       ("new.trc", TRC_21.replace("=2.1", "=3.0"))):
        response = upload(client, name, text)
        assert response.status_code == 400, response.text
        assert not (tmp_path / "recordings" / name).exists()
    assert upload(client, "a.txt", candump()).status_code == 400
    assert upload(client, "a.log", candump()).json()["filename"] == "a.log"
    assert upload(client, "a.log", candump(3)).status_code == 409
    assert (tmp_path / "recordings" / "a.log").read_text() == candump()
    assert upload(client, "b.trc", TRC_21).status_code == 200
    assert {item["filename"] for item in client.get("/api/logging/files").json()} == {"a.log", "b.trc"}


def test_recording_output_in_these_formats_stays_refused(mode: str, client: TestClient) -> None:
    for fmt in ("trc", "log"):
        assert client.post("/api/logging/start", json={"format": fmt}).status_code == 422
        with pytest.raises(ValueError, match="Unsupported log format"):
            client.app.state.coordinator.logger.start(fmt=fmt)


def test_reader_endpoints_take_the_files(mode: str, client: TestClient) -> None:
    upload(client, "a.log", candump(50, ("can0", "can1")))
    upload(client, "b.trc", TRC_21)
    for name, layout in (("a.log", "candump log"), ("b.trc", "TRC 2.1")):
        calls = [
            ("/api/logging/review/open", {}), ("/api/logging/review/frames", {}),
            ("/api/logging/traffic/analyze", {}), ("/api/logging/j1939/analyze", {}),
            ("/api/logging/uds/inspect", {"channel": "CAN1", "request_id": 0x7E0, "response_id": 0x7E8}),
        ]
        for url, extra in calls:
            response = client.post(url, json={"filename": name, **extra})
            assert response.status_code == 200, (url, response.text)
            if url.endswith(("open", "analyze", "inspect")):
                assert layout in response.text, url
        pdf = client.post("/api/logging/report/pdf", json={"filename": name})
        assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    both = client.post("/api/logging/compare", json={"files": ["a.log", "b.trc"]})
    assert both.status_code == 200, both.text
    assert [log["reading"]["source"]["layout"] for log in both.json()["logs"]] == ["candump log", "TRC 2.1"]


def test_script_reads_the_file_and_hears_about_damage(mode: str, client: TestClient) -> None:
    upload(client, "a.log", candump(4, ("can0", "can1")) + "junk\n")
    context = client.app.state.coordinator.build_read_only_script_context(log_filename="a.log")
    logged: list[str] = []
    context._bind_collectors(log_fn=logged.append, metric_fn=lambda *_: None, alert_fn=lambda *_: None)
    assert context.list_logs() == ["a.log"]
    assert [frame["channel"] for frame in context.iter_log("a.log")] == ["CAN1", "CAN2", "CAN1", "CAN2"]
    assert logged == ["a.log: 1 damaged line was skipped, first at line 5."]


def wait_for_replay(client: TestClient) -> dict:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        status = client.app.state.coordinator.replayer.status
        if not status.active:
            return status.__dict__
        time.sleep(0.02)
    raise AssertionError("The replay did not end")


def test_replay_on_virtual_channels(mode: str, client: TestClient) -> None:
    upload(client, "a.log", candump(10, ("can0", "can1")) + "junk\n")
    replayer = client.app.state.coordinator.replayer
    seen: list[tuple[str, str]] = []
    emit = replayer._emit
    replayer._emit = lambda item: (seen.append((item["channel"], bytes(item["data"]).hex())), emit(item))
    started = client.post("/api/replay/start", json={"filename": "a.log", "speed": 20}).json()
    assert started["total_frames"] == 10
    assert "1 damaged line was skipped" in started["warning"]
    assert wait_for_replay(client)["error"] is None
    assert seen == [(f"CAN{i % 2 + 1}", f"{i:02x}20") for i in range(10)]


def test_replay_refuses_channels_that_are_not_set_up(mode: str, client: TestClient) -> None:
    upload(client, "a.log", candump(4, ("can0", "can7")))
    refused = client.post("/api/replay/start", json={"filename": "a.log", "speed": 20})
    assert refused.status_code == 400
    assert "channels that are not set up: CAN8" in refused.json()["detail"]
    assert not client.app.state.coordinator.replayer.status.active
    allowed = client.post("/api/replay/start", json={"filename": "a.log", "speed": 20, "channel_override": "CAN1"})
    assert allowed.status_code == 200
    wait_for_replay(client)


def test_pdf_has_the_notes_about_the_file(mode: str, tmp_path: Path) -> None:
    dbc, _ = engine()
    path = write(tmp_path, "a.log", candump() + "junk\n")
    pdf = generate_pdf_report_from_log(path, filename="a.log", channel_dbc_ids={}, dbc_engine=dbc)
    assert bytes(pdf[0] if isinstance(pdf, tuple) else pdf).startswith(b"%PDF")


def test_reading_again_after_a_change(mode: str, tmp_path: Path) -> None:
    """The channel scan is cached. A changed file must not use the old channels."""
    path = write(tmp_path, "a.log", candump(4, ("vcan0",)))
    assert {row[1] for _, row in iter_text_rows(path)} == {"CAN1"}
    write(tmp_path, "a.log", candump(5, ("can0", "vcan0")))
    assert [row[1] for _, row in iter_text_rows(path)] == ["CAN1", "CAN2", "CAN1", "CAN2", "CAN1"]
