"""Error frames in ASC and BLF logs must reach every consumer without becoming message 0x0."""
from __future__ import annotations

import asyncio
from pathlib import Path

import can
import pytest

from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.dbc.engine import DbcEngine
from macvector.logging_io.comparison import compare
from macvector.logging_io.pdf_report import analyze_log_for_report
from macvector.logging_io.recorder import BusSessionLogger, OfflineLogReplayer
from macvector.logging_io.review import get_review_frame_window, open_recording_review
from macvector.logging_io.traffic_analysis import analyze_traffic_log

# Message 0 exists on purpose: an error frame must not be decoded as this message.
DBC = """VERSION ""
NS_ :
BS_:
BU_: ECU
BO_ 2147483648 ZeroExt: 8 ECU
 SG_ ZeroSig : 0|8@1+ (1,5) [0|255] "" ECU
BO_ 256 Engine: 8 ECU
 SG_ Speed : 0|8@1+ (1,0) [0|255] "rpm" ECU
"""


def _write_log(path: Path) -> Path:
    """Ten messages every 100 ms with two error frames, one of them first in the file."""
    writer = can.ASCWriter(str(path)) if path.suffix == ".asc" else can.BLFWriter(str(path))
    t0 = 1_700_000_000.0
    messages = [
        can.Message(timestamp=t0 + 0.1 * (i + 1), arbitration_id=0x100, is_extended_id=False,
                    data=bytes([i] * 8), channel=0)
        for i in range(10)
    ]
    errors = [can.Message(timestamp=t0 + t, is_error_frame=True, channel=0) for t in (0.0, 0.55)]
    for msg in sorted(messages + errors, key=lambda m: m.timestamp):
        writer.on_message_received(msg)
    writer.stop()
    return path


@pytest.fixture(params=["asc", "blf"])
def log(request: pytest.FixtureRequest, tmp_path: Path) -> Path:
    return _write_log(tmp_path / f"errors.{request.param}")


def test_reader_returns_error_frames_in_order(log: Path) -> None:
    frames = BusSessionLogger.read_log_frames(log)
    assert [i for i, f in enumerate(frames) if f["is_error"]] == [0, 6]
    assert len(frames) == 12
    assert all(f["channel"] == "CAN1" and f["direction"] == "Rx" for f in frames)


def test_traffic_analysis_counts_errors_but_lists_no_id_zero(log: Path) -> None:
    result = analyze_traffic_log(log, filename=log.name)
    assert result["summary"]["error_frames"] == 2
    assert result["summary"]["total_frames"] == 12
    assert sum(b["error_count"] for b in result["timeline"]) == 2
    assert [s["arbitration_id"] for s in result["id_stats"]] == [0x100]
    assert {a["type"] for a in result["anomalies"]} >= {"error_cluster"}
    assert max(b["unique_ids"] for b in result["timeline"]) == 1


def test_pdf_summary_counts_errors_but_lists_no_id_zero(log: Path) -> None:
    summary = analyze_log_for_report(log, filename=log.name)
    assert summary.error_frames == 2
    assert summary.total_frames == 12
    assert [s["id_hex"] for s in summary.top_ids] == ["0x100"]


def test_comparison_does_not_decode_error_frames(log: Path) -> None:
    engine = DbcEngine()
    dbc_id = engine.load_dbc_string(DBC, "zero.dbc", dbc_id="zero").dbc_id
    result = compare([(log.name, log), (log.name, log)], engine, {"CAN1": [dbc_id]})
    for entry in result["logs"]:
        assert [s["key"] for s in entry["series"]] == ["CAN1.Engine.Speed"]
        assert len(entry["series"][0]["points"]) == 10


def test_replay_shows_error_frames_without_decoding_them(log: Path, tmp_path: Path) -> None:
    coordinator = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    dbc_id = coordinator.dbc_engine.load_dbc_string(DBC, "zero.dbc", dbc_id="zero").dbc_id
    coordinator.channels["CAN1"].dbc_ids = [dbc_id]
    for frame in BusSessionLogger.iter_log_frames(log):
        coordinator._on_replayed_frame(frame)
    records = list(coordinator._recent_frames)
    errors = [r for r in records if r.is_error]
    assert len(records) == 12 and len(errors) == 2
    assert all(r.frame_type == "ERR" and not r.signals and r.message_name is None for r in errors)


def test_replayer_total_includes_error_frames(log: Path) -> None:
    seen: list[dict] = []

    async def run() -> int:
        replayer = OfflineLogReplayer(seen.append)
        status = await replayer.start(log, speed=1000.0)
        await replayer._task
        return status.total_frames

    assert asyncio.run(run()) == len(seen) == 12


@pytest.mark.parametrize("line, direction", [
    (" 0.500000 2  ErrorFrame", "Rx"),
    (" 0.500000 2  ErrorFrame\tECC: 10100010", "Rx"),
    (" 0.500000 CANFD 2 Rx ErrorFrame Not Acknowledge error, dominant error flag fffe c7 31ca", "Rx"),
    (" 0.500000 CANFD 2 Tx ErrorFrame Bit error", "Tx"),
])
def test_vector_asc_error_lines(tmp_path: Path, line: str, direction: str) -> None:
    path = tmp_path / "vector.asc"
    path.write_text(
        "date Thu Jan 1 10:00:00.000 am 2027\nbase hex  timestamps absolute\n"
        "internal events logged\n"
        " 0.100000 2  100             Rx   d 2 01 02\n" + line + "\n",
        encoding="utf-8",
    )
    frames = BusSessionLogger.read_log_frames(path)
    assert [f["is_error"] for f in frames] == [False, True]
    assert (frames[1]["channel"], frames[1]["direction"]) == ("CAN2", direction)
    assert frames[1]["timestamp"] == pytest.approx(0.5)
    assert frames[1]["is_extended"] is True and frames[1]["data"] == b""


def test_recording_review_shows_error_frames(log: Path) -> None:
    engine = DbcEngine()
    engine.load_dbc_string(DBC, "zero.dbc", dbc_id="zero")
    args = {"filename": log.name, "channel_dbc_ids": {"CAN1": ["zero"]}, "dbc_engine": engine}
    opened = open_recording_review(log, **args)
    assert opened["frame_count"] == 12
    # Message 0 was never on the bus, so it must not be offered as a signal.
    assert [s["signal_name"] for s in opened["signals"]] == ["Speed"]
    window = get_review_frame_window(log, limit=50, **args)
    records = window["frames"]
    assert [r["is_error"] for r in records].count(True) == 2
    assert all(r["frame_type"] == "ERR" and not r["signals"] for r in records if r["is_error"])
