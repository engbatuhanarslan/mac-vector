"""Damaged and cut recordings in traffic and J1939 analysis. All data is generated."""

from __future__ import annotations

import json
import os
from pathlib import Path
import random
import subprocess
import sys

import can
from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.dbc.engine import DbcEngine
from macvector.j1939 import decoder as j1939
from macvector.logging_io.j1939_diagnostics import analyze_j1939_log
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.recording_reader import ReadReport, classify_asc_line, iter_recording
from macvector.logging_io.traffic_analysis import analyze_traffic_log

HEADER = "date Fri Jan 01 08:00:00.000 2027\nbase hex  timestamps absolute\ninternal events logged\n"
COMPLETE = {
    "incomplete": False, "incomplete_reason": None, "skipped_line_count": 0, "first_skipped_line": None,
    "relative_times": False, "recording_pause_count": 0,
}
DBC = """VERSION ""
BU_: ECU
BO_ 272 Seen: 2 ECU
 SG_ A : 0|8@1+ (1,0) [0|0] "" ECU
BO_ 273 Unseen: 2 ECU
 SG_ B : 0|8@1+ (1,0) [0|0] "" ECU
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_DEF_DEF_ "GenMsgCycleTime" 0;
BA_ "GenMsgCycleTime" BO_ 272 100;
BA_ "GenMsgCycleTime" BO_ 273 100;
"""


def asc_frames(count: int = 6) -> str:
    return "".join(f"   {i / 10:.6f} 1  110             Rx   d 2 10 20\n" for i in range(count))


def read(path: Path) -> tuple[list[dict], ReadReport]:
    report = ReadReport()
    return list(iter_recording(path, report)), report


def write_asc(directory: Path, text: str | bytes) -> Path:
    path = directory / "log.asc"
    path.write_bytes(text if isinstance(text, bytes) else text.encode())
    return path


def write_blf(directory: Path, count: int = 300) -> Path:
    path = directory / "full.blf"
    rnd = random.Random(1)
    with can.BLFWriter(str(path), max_container_size=2000) as writer:
        for i in range(count):
            writer.on_message_received(
                can.Message(timestamp=1000 + i / 100, channel=0, arbitration_id=0x110, is_extended_id=False,
                            data=rnd.randbytes(8))
            )
    return path


@pytest.fixture(params=["python", "rust"])
def mode(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    """Run a test with both readers in one process."""
    native = None
    if request.param == "rust":
        native = pytest.importorskip("macvector_rust_core")
        if not hasattr(getattr(native, "LogReader", None), "take_skipped"):
            pytest.skip("the installed native module has no skipped-line support")
    monkeypatch.setattr(j1939, "_rust_core", native)
    return request.param


@pytest.mark.parametrize(
    ("line", "kind"),
    [
        ("", "blank"),
        ("// version 9.0.0", "comment"),
        ("date Fri Jan 01 08:00:00.000 2027", "header"),
        ("base hex  timestamps absolute", "header"),
        ("no internal events logged", "header"),
        ("Begin Triggerblock Fri Jan 01 08:00:00.000 2027", "header"),
        ("End TriggerBlock", "header"),
        ("// Previous log file: a.asc", "comment"),
        ("   0.000000 Start of measurement", "event"),
        ("   1.000000 1  Statistic: D 1 R 0 XD 0 XR 0 E 0 O 0 B 0.02%", "event"),
        ("   1.000000 CAN 1 Status:chip status error active", "event"),
        ("   1.000000 1  J1939TP FEE3p 6 0 0 - Rx d 23 A0 0F", "event"),
        ("   1.000000 SV: 1 0 1 ::Engine::Speed = 1", "event"),
        ("   1.000000 log trigger event", "event"),
        ("hello", "damaged"),
        ("   1.0000", "damaged"),
        ("   1.000000 1  110", "damaged"),
        ("   1.000000 1  110   Rx   d 2 ZZ 20", "damaged"),
        ("   1.000000 1  XYZ   Rx   d 2 10 20", "damaged"),
        ("   1.000000 CANFD 1 Rx 110", "damaged"),
        ("   1.000000 1  11\0", "damaged"),
    ],
)
def test_asc_line_kinds(line: str, kind: str) -> None:
    assert classify_asc_line(line) == kind


def test_normal_asc_lines_are_not_damage(mode: str, tmp_path: Path) -> None:
    text = (
        HEADER + "// comment\n\nBegin Triggerblock Fri Jan 01 08:00:00.000 2027\n   0.000000 Start of measurement\n"
        + asc_frames() + "   0.700000 1  Statistic: D 1 R 0 XD 0 XR 0 E 0 O 0 B 0.02%\n"
        "   0.800000 CAN 1 Status:chip status error active\nEnd TriggerBlock\n"
    )
    frames, report = read(write_asc(tmp_path, text))
    assert len(frames) == 6
    assert report.as_dict() == COMPLETE


def test_damaged_asc_lines_are_counted(mode: str, tmp_path: Path) -> None:
    text = HEADER + asc_frames() + "   0.700000 1  110   Rx   d 2 ZZ 20\n// note\n   0.800000 1  XYZ   Rx   d 2 10 20\n"
    frames, report = read(write_asc(tmp_path, text))
    assert len(frames) == 6
    assert (report.skipped_line_count, report.first_skipped_line) == (2, 10)
    assert report.incomplete_reason is None


def test_garbled_direction_does_not_become_a_frame(mode: str, tmp_path: Path) -> None:
    text = HEADER + asc_frames() + "   0.700000 1  110   R9   d 2 10 20\n   0.800000 1  110   Rx   9 2 10 20\n"
    frames, report = read(write_asc(tmp_path, text))
    assert (len(frames), report.skipped_line_count) == (6, 2)


def test_more_skipped_lines_than_one_native_batch(mode: str, tmp_path: Path) -> None:
    frames, report = read(write_asc(tmp_path, HEADER + "junk\n" * 9000 + asc_frames()))
    assert (len(frames), report.skipped_line_count, report.first_skipped_line) == (6, 9000, 4)


def test_other_text_encoding_and_very_long_line(mode: str, tmp_path: Path) -> None:
    text = HEADER.encode() + "// Prüfung\n".encode("latin-1") + b"x" * 200_000 + b"\n" + asc_frames().encode()
    frames, report = read(write_asc(tmp_path, text))
    assert (len(frames), report.skipped_line_count, report.first_skipped_line) == (6, 1, 5)


def test_asc_without_its_end_marker_is_incomplete(mode: str, tmp_path: Path) -> None:
    text = HEADER + "Begin Triggerblock Fri Jan 01 08:00:00.000 2027\n" + asc_frames()
    frames, report = read(write_asc(tmp_path, text))
    assert len(frames) == 6
    assert report.incomplete_reason is not None


@pytest.mark.parametrize("data", [b"hello\nthis is not a log\n" * 5, bytes(range(256)) * 20, b"// only a comment\n"])
def test_asc_without_any_log_line_is_an_error(mode: str, tmp_path: Path, data: bytes) -> None:
    with pytest.raises(ValueError, match="not a readable ASC recording"):
        read(write_asc(tmp_path, data))


def test_asc_with_only_a_header_is_an_empty_log(mode: str, tmp_path: Path) -> None:
    frames, report = read(write_asc(tmp_path, HEADER))
    assert frames == [] and report.as_dict() == COMPLETE


@pytest.mark.parametrize("suffix", ["asc", "blf", "csv"])
def test_empty_file_is_an_error(mode: str, tmp_path: Path, suffix: str) -> None:
    path = tmp_path / f"log.{suffix}"
    path.touch()
    with pytest.raises(ValueError, match="empty"):
        read(path)


def test_complete_blf_is_not_marked(mode: str, tmp_path: Path) -> None:
    path = write_blf(tmp_path)
    frames, report = read(path)
    assert len(frames) == 300 and report.as_dict() == COMPLETE
    assert frames == list(BusSessionLogger.iter_log_frames(path))


@pytest.mark.parametrize(
    ("data", "message"),
    [
        (b"not a CAN log", "not a BLF recording"),
        (b"not a CAN log" * 100, "not a BLF recording"),
        (bytes(500), "no header"),
        (b"LOGG" + bytes(20), "cut off inside its header"),
        (b"LOGG" + bytes(200), "damaged header"),
    ],
)
def test_unreadable_blf_has_a_clear_error(mode: str, tmp_path: Path, data: bytes, message: str) -> None:
    path = tmp_path / "bad.blf"
    path.write_bytes(data)
    with pytest.raises(ValueError, match=message):
        read(path)


def test_cut_blf_gives_the_readable_part(mode: str, tmp_path: Path) -> None:
    path = write_blf(tmp_path)
    data = path.read_bytes()
    complete, _ = read(path)
    cut_path = tmp_path / "cut.blf"
    counts = []
    for size in range(144, len(data) - 3, 97):
        cut_path.write_bytes(data[:size])
        frames, report = read(cut_path)
        assert report.incomplete_reason is not None
        assert frames == complete[: len(frames)]
        counts.append(len(frames))
    assert counts == sorted(counts)
    assert counts[len(counts) // 2] > 100


def test_damage_inside_a_blf_is_an_error(mode: str, tmp_path: Path) -> None:
    path = write_blf(tmp_path)
    data = bytearray(path.read_bytes())
    data[len(data) // 2 : len(data) // 2 + 40] = bytes(40)
    path.write_bytes(data)
    with pytest.raises(ValueError, match="^The BLF recording is damaged and cannot be read.$"):
        read(path)


def test_old_native_module_falls_back_to_python(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class OldReader:
        def __init__(self, _path: str) -> None:
            raise AssertionError("must not be used for ASC")

    monkeypatch.setattr(j1939, "_rust_core", type("Old", (), {"LogReader": OldReader}))
    frames, report = read(write_asc(tmp_path, HEADER + asc_frames() + "junk\n"))
    assert (len(frames), report.skipped_line_count) == (6, 1)


def analyze(path: Path) -> dict:
    engine = DbcEngine()
    engine.load_dbc_string(DBC, filename="test.dbc", dbc_id="test")
    return analyze_traffic_log(path, filename=path.name, channel_dbc_ids={"CAN1": ["test"]}, dbc_engine=engine)


def test_missing_is_not_claimed_for_a_cut_file(mode: str, tmp_path: Path) -> None:
    path = write_blf(tmp_path)
    assert [m["result"] for m in analyze(path)["cycle_check"]["messages"]][0] == "missing"
    path.write_bytes(path.read_bytes()[:-500])
    result = analyze(path)
    unseen = next(m for m in result["cycle_check"]["messages"] if m["message_name"] == "Unseen")
    assert (unseen["result"], unseen["reason"]) == ("not_checked", "recording_incomplete")
    summary = result["summary"]
    assert summary["reading"]["incomplete"] and summary["truncated"] and not summary["frame_limit_reached"]
    assert "incomplete" in summary["truncation_reason"]


def test_skipped_line_makes_late_and_missing_uncertain(mode: str, tmp_path: Path) -> None:
    lines = asc_frames(10).splitlines(keepends=True)
    lines[4] = lines[4].replace("10 20", "Z0 20")
    check = analyze(write_asc(tmp_path, HEADER + "".join(lines)))["cycle_check"]
    results = {m["message_name"]: (m["result"], m["reason"]) for m in check["messages"]}
    assert results == {"Seen": ("late", None), "Unseen": ("not_checked", "lines_skipped")}
    assert check["late_uncertain"] is True
    assert analyze(write_asc(tmp_path, HEADER + asc_frames(10)))["cycle_check"]["late_uncertain"] is False


def test_open_transfer_at_the_cut_is_not_a_fault_of_the_unit(mode: str, tmp_path: Path) -> None:
    announce = "   0.000000 1  1CECFF00x       Rx   d 8 20 0E 00 02 FF CA FE 00\n"
    begin = "Begin Triggerblock Fri Jan 01 08:00:00.000 2027\n"
    for end, expected in (("End TriggerBlock\n", (1, 0)), ("", (0, 1))):
        path = write_asc(tmp_path, HEADER + begin + announce + end)
        result = analyze_j1939_log(path, filename=path.name)
        unit = result["control_units"][0]
        assert (unit["incomplete_transfers"], unit["transfers_open_at_frame_limit"]) == expected
        assert result["summary"]["reading"]["incomplete"] is (end == "")


def test_api_status_of_damaged_files(mode: str, tmp_path: Path) -> None:
    (tmp_path / "corrupt.blf").write_bytes(b"not a CAN log")
    data = write_blf(tmp_path).read_bytes()
    (tmp_path / "half.blf").write_bytes(data[: len(data) // 2])
    with TestClient(create_app(recordings_dir=tmp_path, allowed_hosts=("testserver",))) as client:
        for kind in ("traffic", "j1939"):
            url = f"/api/logging/{kind}/analyze"
            corrupt = client.post(url, json={"filename": "corrupt.blf"})
            assert (corrupt.status_code, corrupt.json()["detail"]) == (400, "The file is not a BLF recording.")
            half = client.post(url, json={"filename": "half.blf"})
            assert half.status_code == 200
            assert half.json()["summary"]["reading"]["incomplete"] is True


_PARITY = """
import json, logging, sys
from pathlib import Path
from macvector.logging_io.recording_reader import ReadReport, iter_recording
logging.disable(logging.CRITICAL)
out = []
for path in sorted(Path(sys.argv[1]).iterdir()):
    report = ReadReport()
    try:
        out.append([path.name, [repr(f) for f in iter_recording(path, report)], report.as_dict()])
    except ValueError as exc:
        out.append([path.name, str(exc)])
print(json.dumps(out))
"""


def test_python_and_rust_agree_on_damaged_files(tmp_path: Path) -> None:
    native = pytest.importorskip("macvector_rust_core")
    if not hasattr(native.LogReader, "take_skipped"):
        pytest.skip("the installed native module has no skipped-line support")
    rnd = random.Random(7)
    files = tmp_path / "files"
    files.mkdir()
    blf = write_blf(tmp_path).read_bytes()
    asc = (HEADER + asc_frames(20)).encode()
    for i in range(150):
        (files / f"cut{i}.blf").write_bytes(blf[: rnd.randrange(1, len(blf))])
        for name, source in (("flip", blf), ("text", asc)):
            data = bytearray(source)
            for _ in range(rnd.choice((1, 3))):
                data[rnd.randrange(len(data))] = rnd.choice(b"0123456789ABCDEFxz .Rd\n\0\xff")
            (files / f"{name}{i}.{'blf' if name == 'flip' else 'asc'}").write_bytes(data)
    results = []
    for rust in ("0", "1"):
        env = {**os.environ, "MACVECTOR_USE_RUST": rust, "PYTHONPATH": str(Path(__file__).parents[1])}
        run = subprocess.run([sys.executable, "-c", _PARITY, str(files)], env=env, capture_output=True, text=True,
                             check=True, timeout=120)
        results.append(json.loads(run.stdout))
    for python, rust_result in zip(*results, strict=True):
        assert python == rust_result


# --- Relative times and recording pauses ---------------------------------------------------------

BEGIN, END = "Begin Triggerblock Fri Jan 01 08:00:00.000 2027\n", "End TriggerBlock\n"
TWO = (
    DBC.replace("BO_ 272 Seen", "BO_ 256 Slow").replace("BO_ 273 Unseen", "BO_ 512 Fast")
    .replace("BO_ 272 100", "BO_ 256 100").replace("BO_ 273 100", "BO_ 512 50")
)


def asc_lines(events: list[tuple[int, int]], *, relative: bool = False) -> str:
    """Events are (time in ms, CAN ID)."""
    out, before = [], 0
    for ms, arb in sorted(events):
        out.append(f"   {(ms - before if relative else ms) / 1000:.6f} 1  {arb:x}             Rx   d 2 10 20\n")
        before = ms
    return "".join(out)


def cyclic(arb: int, step: int, start: int = 0, end: int = 5000) -> list[tuple[int, int]]:
    return [(ms, arb) for ms in range(start, end, step)]


def blocks(*parts: list[tuple[int, int]]) -> str:
    return HEADER + "".join(BEGIN + asc_lines(part) + END for part in parts)


def checked(directory: Path, text: str, dbc: str = TWO) -> tuple[dict, dict[int, dict]]:
    engine = DbcEngine()
    engine.load_dbc_string(dbc, filename="two.dbc", dbc_id="two")
    result = analyze_traffic_log(
        write_asc(directory, text), filename="log.asc", channel_dbc_ids={"CAN1": ["two"]}, dbc_engine=engine
    )
    return result, {m["message_name"]: m for m in result["cycle_check"]["messages"]}


def test_relative_times_give_no_cycle_result(mode: str, tmp_path: Path) -> None:
    events = cyclic(0x100, 300, end=30_000) + cyclic(0x200, 50, end=30_000)
    _, right = checked(tmp_path, HEADER + asc_lines(events))
    assert (right["Slow"]["result"], right["Slow"]["median_interval_ms"]) == ("late", 300.0)
    assert (right["Fast"]["result"], right["Fast"]["median_interval_ms"]) == ("within_limits", 50.0)

    header = HEADER.replace("absolute", "relative")
    for base in (header, header.replace("base hex", "BASE HEX")):
        result, found = checked(tmp_path, base + asc_lines(events, relative=True))
        for message in found.values():
            assert (message["result"], message["reason"]) == ("not_checked", "relative_times")
            assert "relative" in message["reason_text"]
            for key in ("median_interval_ms", "longest_interval_ms", "late_interval_count", "first_late",
                        "worst_late", "silent_at_end_ms"):
                assert not message[key], key
        assert result["summary"]["reading"] == {**COMPLETE, "relative_times": True}
        assert result["summary"]["truncated"] is True
        assert "relative to the previous event" in result["summary"]["truncation_reason"]


def test_relative_times_keep_missing_and_show_in_j1939(mode: str, tmp_path: Path) -> None:
    text = HEADER.replace("absolute", "relative") + asc_lines(cyclic(0x100, 100), relative=True)
    _, found = checked(tmp_path, text)
    assert (found["Slow"]["reason"], found["Fast"]["result"]) == ("relative_times", "missing")
    summary = analyze_j1939_log(write_asc(tmp_path, text), filename="log.asc")["summary"]
    assert summary["reading"]["relative_times"] is True
    assert "relative to the previous event" in summary["truncation_reason"]


def test_a_recording_pause_is_not_a_late_interval(mode: str, tmp_path: Path) -> None:
    # Each block is longer than one native batch.
    parts = [cyclic(0x100, 100, s, s + 60_000) + cyclic(0x200, 50, s, s + 60_000) for s in (0, 120_000, 240_000)]
    result, found = checked(tmp_path, blocks(*parts))
    assert result["summary"]["reading"] == {**COMPLETE, "recording_pause_count": 2}
    assert result["summary"]["truncated"] is False
    for name, cycle in (("Slow", 100.0), ("Fast", 50.0)):
        message = found[name]
        assert (message["result"], message["late_interval_count"], message["silent_at_end_ms"]) == (
            "within_limits", 0, None)
        assert message["median_interval_ms"] == message["longest_interval_ms"] == cycle
    report = ReadReport()
    seen = [report.recording_pause_count for _ in iter_recording(tmp_path / "log.asc", report)]
    assert seen == [0] * 1800 + [1] * 1800 + [2] * 1800


@pytest.mark.parametrize(
    ("first", "second", "gap", "at", "silent"),
    [
        (cyclic(0x100, 100, 0, 2000), cyclic(0x100, 100, 65_000, 70_000), 3050.0, 4.95, 3050.0),
        (cyclic(0x100, 100), cyclic(0x100, 100, 65_000, 67_000), 3050.0, 69.95, 3050.0),
        (cyclic(0x100, 100), [], 4950.0, 69.95, 4950.0),
        (cyclic(0x100, 100), cyclic(0x100, 100, 68_000, 70_000), 3000.0, 68.0, None),
    ],
    ids=["stops in the first block", "stops in the last block", "absent in the last block", "back too late"],
)
def test_a_stop_inside_a_block_is_late(
    mode: str, tmp_path: Path, first: list, second: list, gap: float, at: float, silent: float | None
) -> None:
    _, found = checked(tmp_path, blocks(first + cyclic(0x200, 50), second + cyclic(0x200, 50, 65_000, 70_000)))
    message = found["Slow"]
    assert (message["result"], message["late_interval_count"]) == ("late", 1)
    assert (message["longest_interval_ms"], message["silent_at_end_ms"]) == (gap, silent)
    assert message["worst_late"]["relative_time"] == pytest.approx(at)
    assert message["median_interval_ms"] == 100.0
    assert found["Fast"]["result"] == "within_limits"


def test_message_that_starts_in_a_later_block(mode: str, tmp_path: Path) -> None:
    _, found = checked(tmp_path, blocks(
        cyclic(0x200, 50), cyclic(0x200, 50, 65_000, 70_000) + cyclic(0x100, 100, 68_000, 70_000)))
    assert found["Slow"]["result"] == "within_limits"


def test_frames_split_by_pauses_are_not_judged(mode: str, tmp_path: Path) -> None:
    _, found = checked(tmp_path, blocks(*[[(s, 0x100)] + cyclic(0x200, 50, s, s + 1000) for s in (0, 9000, 18_000)]))
    message = found["Slow"]
    assert (message["result"], message["reason"]) == ("not_checked", "split_by_pauses")
    assert message["median_interval_ms"] is None


def test_one_block_gives_the_same_result_as_none(mode: str, tmp_path: Path) -> None:
    events = cyclic(0x100, 100, 0, 2000) + cyclic(0x100, 150, 3000, 4000) + cyclic(0x200, 50, 0, 6000)
    lines = asc_lines(events)
    half = lines.index("   3.0")
    plain, found = checked(tmp_path, HEADER + lines)
    assert (found["Slow"]["result"], found["Slow"]["late_interval_count"]) == ("late", 8)
    assert (found["Slow"]["longest_interval_ms"], found["Slow"]["silent_at_end_ms"]) == (2050.0, 2050.0)
    for text in (
        HEADER + BEGIN + lines + END,
        HEADER + lines[:half] + BEGIN + lines[half:] + END,  # frames in front of the only block
        HEADER + BEGIN + END + BEGIN + lines + END + BEGIN + END,  # empty blocks
    ):
        other, _ = checked(tmp_path, text)
        assert other["summary"]["reading"] == COMPLETE
        assert other["cycle_check"] == plain["cycle_check"]


def test_damaged_line_inside_the_pause_keeps_the_boundary(mode: str, tmp_path: Path) -> None:
    text = blocks(cyclic(0x100, 100), cyclic(0x100, 100, 65_000, 70_000)).replace(END, "junk\n" + END + "junk\n", 1)
    _, report = read(write_asc(tmp_path, text))
    assert (report.recording_pause_count, report.skipped_line_count, report.incomplete_reason) == (1, 2, None)
