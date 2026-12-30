"""Tests for Phase 2.4: Zero-Dependency Multi-Page CAN Log PDF Analysis Report."""

from __future__ import annotations

import csv
from pathlib import Path
import re
from typing import Any

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.logging_io.pdf_report import (
    HARD_MAX_FRAMES,
    MAX_NOTES_LENGTH,
    MAX_TITLE_LENGTH,
    MAX_UNIQUE_IDS,
    analyze_log_for_report,
    build_pdf_attachment_filename,
    generate_pdf_report_from_log,
    sanitize_pdf_text,
)
from macvector.logging_io.recorder import BusSessionLogger

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"


def _write_csv_log(path: Path, rows: list[dict[str, Any]]) -> None:
    fieldnames = [
        "timestamp",
        "channel",
        "direction",
        "arbitration_id_hex",
        "is_extended",
        "is_fd",
        "dlc",
        "data_hex",
        "is_remote",
        "is_error",
        "bitrate_switch",
        "error_state_indicator",
    ]
    with path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        for r in rows:
            data_bytes = bytes(r.get("data", b"\x01\x02\x03\x04\x05\x06\x07\x08"))
            is_ext = bool(r.get("is_extended", False))
            arb = int(r["arbitration_id"])
            writer.writerow(
                {
                    "timestamp": f"{float(r['timestamp']):.6f}",
                    "channel": r.get("channel", "CAN1"),
                    "direction": r.get("direction", "Rx"),
                    "arbitration_id_hex": f"0x{arb:0{8 if is_ext else 3}X}",
                    "is_extended": int(is_ext),
                    "is_fd": int(bool(r.get("is_fd", False))),
                    "dlc": len(data_bytes),
                    "data_hex": data_bytes.hex(" ").upper(),
                    "is_remote": int(bool(r.get("is_remote", False))),
                    "is_error": int(bool(r.get("is_error", False))),
                    "bitrate_switch": 0,
                    "error_state_indicator": 0,
                }
            )


def _assert_valid_pdf_14(pdf_bytes: bytes) -> dict[str, Any]:
    """Strictly verify PDF 1.4 header, exact xref byte offsets, stream lengths, trailer, and EOF."""
    assert pdf_bytes.startswith(b"%PDF-1.4\n"), "Missing %PDF-1.4 header"
    assert pdf_bytes.rstrip().endswith(b"%%EOF"), "Missing %%EOF footer"

    # Extract startxref byte offset
    m_start = re.search(rb"startxref\s+(\d+)\s+%%EOF\s*$", pdf_bytes)
    assert m_start is not None, "Missing startxref / %%EOF block"
    xref_offset = int(m_start.group(1))
    assert pdf_bytes[xref_offset : xref_offset + 4] == b"xref", "startxref does not point to xref"

    # Parse xref table and verify exact object byte offsets
    trailer_idx = pdf_bytes.index(b"trailer", xref_offset)
    xref_block = pdf_bytes[xref_offset:trailer_idx].decode("ascii").splitlines()
    assert xref_block[0].strip() == "xref"
    first_id, count = map(int, xref_block[1].split())
    assert first_id == 0
    entries = xref_block[2 : 2 + count]
    assert len(entries) == count
    assert entries[0].startswith("0000000000 65535 f")

    for obj_id in range(1, count):
        parts = entries[obj_id].split()
        offset = int(parts[0])
        assert parts[2] == "n"
        expected_prefix = f"{obj_id} 0 obj\n".encode("ascii")
        assert pdf_bytes[offset : offset + len(expected_prefix)] == expected_prefix, (
            f"Object {obj_id} offset {offset} mismatch"
        )

    # Verify trailer size
    trailer_block = pdf_bytes[trailer_idx : m_start.start()].decode("ascii")
    m_size = re.search(r"/Size\s+(\d+)", trailer_block)
    assert m_size is not None and int(m_size.group(1)) == count
    assert "/Root 1 0 R" in trailer_block

    # Verify built-in Type1 fonts
    assert b"/BaseFont /Helvetica" in pdf_bytes
    assert b"/BaseFont /Helvetica-Bold" in pdf_bytes
    assert b"/BaseFont /Courier" in pdf_bytes

    # Verify every stream /Length matches exact stream byte length
    stream_matches = list(re.finditer(rb"<< /Length (\d+) >>\nstream\n", pdf_bytes))
    assert len(stream_matches) >= 1
    for sm in stream_matches:
        declared_len = int(sm.group(1))
        body_start = sm.end()
        body_end = body_start + declared_len
        assert pdf_bytes[body_end : body_end + 9] == b"endstream", "Stream /Length mismatch"

    # Extract page count
    m_pages = re.search(rb"/Type /Pages /Kids \[([^\]]+)\] /Count (\d+)", pdf_bytes)
    assert m_pages is not None
    page_count = int(m_pages.group(2))
    assert page_count == len(stream_matches)

    # Verify Page X of Y footer on every page
    text_latin1 = pdf_bytes.decode("latin-1")
    for p in range(1, page_count + 1):
        assert f"(Page {p} of {page_count})" in text_latin1

    return {"page_count": page_count, "object_count": count, "text": text_latin1}


def test_pdf_structure_and_multipage_pagination(tmp_path: Path) -> None:
    log_path = tmp_path / "multipage_capture.csv"
    rows: list[dict[str, Any]] = []
    t = 1000.0
    # 30 unique IDs + anomalies to guarantee multi-page layout (>= 2 pages)
    for step in range(40):
        for offset in range(30):
            rows.append(
                {
                    "timestamp": t,
                    "channel": "CAN1" if offset % 2 == 0 else "CAN2",
                    "direction": "Rx",
                    "arbitration_id": 0x100 + offset,
                    "data": bytes([offset, step & 0xFF, 0, 0, 0, 0, 0, 0]),
                }
            )
            t += 0.005
    # Add error frames, RX interval gap, and DLC change
    rows.append(
        {
            "timestamp": t + 0.4,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x100,
            "data": b"\xAA\xBB\xCC\xDD",
        }
    )
    rows.append(
        {
            "timestamp": t + 0.5,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x0,
            "data": b"\x00\x00\x00\x00",
            "is_error": True,
        }
    )
    _write_csv_log(log_path, rows)

    pdf_bytes, attachment = generate_pdf_report_from_log(
        log_path,
        filename=log_path.name,
        title="Multi-Page Validation Report",
        notes="Line 1 bench run\nLine 2 steady state",
        bitrate=500_000,
    )
    assert attachment == "multipage_capture_report.pdf"
    parsed = _assert_valid_pdf_14(pdf_bytes)
    assert parsed["page_count"] >= 2
    assert "Multi-Page Validation Report" in parsed["text"]
    assert "OPERATOR NOTES" in parsed["text"]
    assert "500 kbps" in parsed["text"]
    assert "ERROR" in parsed["text"]
    assert "DLC_CHG" in parsed["text"]
    assert "RX_GAP" in parsed["text"]


def test_asc_blf_csv_format_parity(tmp_path: Path) -> None:
    sample_frames = [
        (10.000, "CAN1", "Rx", 0x120, b"\x11\x22\x33\x44\x55\x66\x77\x88", False, False, False, False),
        (10.020, "CAN1", "Rx", 0x120, b"\x12\x22\x33\x44\x55\x66\x77\x88", False, False, False, False),
        (10.040, "CAN1", "Tx", 0x220, b"\xAA\xBB\xCC\xDD", False, False, False, False),
        (10.060, "CAN2", "Rx", 0x0CF00400, b"\x00\x00\x00\x40\x1F\x00\x00\x00", True, False, False, False),
        (10.080, "CAN1", "Rx", 0x120, b"\x13\x22\x33\x44\x55\x66\x77\x88", False, False, False, False),
    ]

    summaries = {}
    for fmt in ("asc", "blf", "csv"):
        logger = BusSessionLogger(recordings_dir=tmp_path)
        logger.start(fmt=fmt, filename=f"parity_{fmt}.{fmt}")
        for ts, ch, d, arb, payload, ext, fd, rtr, err in sample_frames:
            logger.record_frame(
                timestamp=ts,
                channel=ch,
                direction=d,
                arbitration_id=arb,
                data=payload,
                is_extended=ext,
                is_fd=fd,
                is_remote=rtr,
                is_error=err,
            )
        logger.stop()
        path = tmp_path / f"parity_{fmt}.{fmt}"
        summary = analyze_log_for_report(path, filename=path.name, bitrate=500_000)
        summaries[fmt] = summary
        pdf_bytes, _ = generate_pdf_report_from_log(path, filename=path.name, bitrate=500_000)
        _assert_valid_pdf_14(pdf_bytes)

    for fmt in ("asc", "blf"):
        assert summaries[fmt].total_frames == summaries["csv"].total_frames == 5
        assert summaries[fmt].rx_frames == summaries["csv"].rx_frames == 4
        assert summaries[fmt].tx_frames == summaries["csv"].tx_frames == 1
        assert summaries[fmt].unique_id_count == summaries["csv"].unique_id_count == 3
        assert summaries[fmt].duration_s == pytest.approx(summaries["csv"].duration_s, abs=0.002)


def test_channel_filter_and_bitrate_omitted_vs_estimated(tmp_path: Path) -> None:
    log_path = tmp_path / "dual_ch.csv"
    rows = [
        {"timestamp": 1.0 + i * 0.01, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x120}
        for i in range(20)
    ] + [
        {"timestamp": 1.0 + i * 0.02, "channel": "CAN2", "direction": "Rx", "arbitration_id": 0x220}
        for i in range(10)
    ]
    _write_csv_log(log_path, rows)

    summary_can1 = analyze_log_for_report(log_path, filename=log_path.name, channel="CAN1", bitrate=None)
    assert summary_can1.total_frames == 20
    assert summary_can1.unique_id_count == 1
    assert summary_can1.estimated_bus_load_pct is None
    assert "N/A" in summary_can1.bus_load_note

    pdf_no_bitrate, _ = generate_pdf_report_from_log(
        log_path, filename=log_path.name, channel="CAN1", bitrate=None
    )
    parsed_no = _assert_valid_pdf_14(pdf_no_bitrate)
    assert "Channel: CAN1" in parsed_no["text"]
    assert r"N/A \(bitrate omitted\)" in parsed_no["text"]
    assert "0x220" not in parsed_no["text"]

    summary_with_bitrate = analyze_log_for_report(log_path, filename=log_path.name, bitrate=500_000)
    assert summary_with_bitrate.total_frames == 30
    assert summary_with_bitrate.estimated_bus_load_pct is not None
    assert 0.0 < summary_with_bitrate.estimated_bus_load_pct <= 100.0
    assert "500 kbps" in summary_with_bitrate.bus_load_note

    pdf_with_bitrate, _ = generate_pdf_report_from_log(
        log_path, filename=log_path.name, bitrate=500_000
    )
    parsed_with = _assert_valid_pdf_14(pdf_with_bitrate)
    assert "500 kbps" in parsed_with["text"]
    assert "0x120" in parsed_with["text"]
    assert "0x220" in parsed_with["text"]


def test_special_characters_unicode_sanitization(tmp_path: Path) -> None:
    log_path = tmp_path / "weird (name) #1.csv"
    _write_csv_log(
        log_path,
        [
            {"timestamp": 0.0, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x101},
            {"timestamp": 0.1, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x101},
        ],
    )
    raw_title = "Şarj Ölçümü (Test\\Run) — σ=1.2µs 🚀"
    raw_notes = "Parentheses (a)(b), slash \\path\\to\\file, control\x07chars, emoji 🔋"
    assert "(" in sanitize_pdf_text(raw_title)
    assert "\x07" not in sanitize_pdf_text(raw_notes)

    pdf_bytes, attachment = generate_pdf_report_from_log(
        log_path,
        filename=log_path.name,
        title=raw_title,
        notes=raw_notes,
    )
    assert attachment == "weird_name_1_report.pdf"
    assert build_pdf_attachment_filename("   .asc") == "macvector_log_report.pdf"
    parsed = _assert_valid_pdf_14(pdf_bytes)
    assert r"\(Test\\Run\)" in parsed["text"]
    assert "Sarj Olcumu" in parsed["text"]


def test_empty_and_single_frame_logs(tmp_path: Path) -> None:
    empty_path = tmp_path / "empty.csv"
    _write_csv_log(empty_path, [])
    empty_pdf, _ = generate_pdf_report_from_log(empty_path, filename=empty_path.name, bitrate=500_000)
    parsed_empty = _assert_valid_pdf_14(empty_pdf)
    assert parsed_empty["page_count"] == 1
    assert "No frames matched" in parsed_empty["text"]
    assert "N/A" in parsed_empty["text"]

    single_path = tmp_path / "single.csv"
    _write_csv_log(
        single_path,
        [{"timestamp": 5.5, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x321}],
    )
    single_pdf, _ = generate_pdf_report_from_log(single_path, filename=single_path.name, bitrate=250_000)
    parsed_single = _assert_valid_pdf_14(single_pdf)
    assert parsed_single["page_count"] == 1
    assert "0x321" in parsed_single["text"]
    assert "N/A" in parsed_single["text"]


def test_bounded_scanning_max_frames_and_unique_id_cap(tmp_path: Path) -> None:
    # 1. max_frames truncation
    path_frames = tmp_path / "many_frames.csv"
    _write_csv_log(
        path_frames,
        [
            {"timestamp": i * 0.01, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x100}
            for i in range(30)
        ],
    )
    summary = analyze_log_for_report(path_frames, filename=path_frames.name, max_frames=12)
    assert summary.frames_truncated is True
    assert summary.scanned_frames == 12
    assert summary.total_frames == 12
    pdf_trunc, _ = generate_pdf_report_from_log(path_frames, filename=path_frames.name, max_frames=12)
    parsed_trunc = _assert_valid_pdf_14(pdf_trunc)
    assert "BOUNDED SCAN NOTICE" in parsed_trunc["text"]

    # 2. Unique CAN IDs cap (4,096)
    path_ids = tmp_path / "many_ids.csv"
    _write_csv_log(
        path_ids,
        [
            {
                "timestamp": i * 0.001,
                "channel": "CAN1",
                "direction": "Rx",
                "arbitration_id": i,
                "is_extended": i > 0x7FF,
                "data": b"\x01\x02",
            }
            for i in range(MAX_UNIQUE_IDS + 15)
        ],
    )
    summary_ids = analyze_log_for_report(path_ids, filename=path_ids.name)
    assert summary_ids.unique_id_count == MAX_UNIQUE_IDS
    assert summary_ids.unique_ids_truncated is True
    assert summary_ids.unique_ids_overflow_frames == 15


def test_section_toggles_and_burst_detection(tmp_path: Path) -> None:
    burst_path = tmp_path / "burst.csv"
    rows: list[dict[str, Any]] = []
    # Steady 2 frames/sec for seconds 0..9
    for s in range(10):
        for k in range(2):
            rows.append({"timestamp": s + k * 0.2, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x110})
    # Sharp burst of 60 frames in second 5
    for k in range(60):
        rows.append({"timestamp": 5.0 + k * 0.005, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x111})
    rows.sort(key=lambda r: r["timestamp"])
    _write_csv_log(burst_path, rows)

    summary = analyze_log_for_report(burst_path, filename=burst_path.name)
    assert any(a.category == "BURST" for a in summary.anomalies)

    pdf_min, _ = generate_pdf_report_from_log(
        burst_path,
        filename=burst_path.name,
        include_timeline=False,
        include_top_ids=False,
        include_anomalies=False,
    )
    parsed_min = _assert_valid_pdf_14(pdf_min)
    assert "Traffic Throughput" not in parsed_min["text"]
    assert "Top CAN IDs" not in parsed_min["text"]
    assert "Chronological Factual Anomalies" not in parsed_min["text"]


def test_api_endpoint_dbc_enrichment_validation_and_zero_side_effects(tmp_path: Path) -> None:
    app = create_app(
        sample_dbc_dir=SAMPLE_DIR,
        recordings_dir=tmp_path,
        static_dir=tmp_path / "no_static",
    )
    coord = app.state.coordinator

    # Write a recording with CAN1 0x110 (272 = Inverter_Status in powertrain_ev.dbc)
    rec_path = tmp_path / "ev_bench.csv"
    _write_csv_log(
        rec_path,
        [
            {"timestamp": 100.0 + i * 0.02, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x110}
            for i in range(15)
        ],
    )

    with TestClient(app) as client:
        status_before = coord.get_status_snapshot()
        dbcs_before = coord.dbc_engine.list_databases()
        tx_jobs_before = coord.list_transmit_jobs()

        res = client.post(
            "/api/logging/report/pdf",
            json={
                "filename": "ev_bench.csv",
                "title": "EV Bench Check",
                "notes": "Read-only verification",
                "bitrate": 500000,
                "include_timeline": True,
                "include_top_ids": True,
                "include_anomalies": True,
            },
        )
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("application/pdf")
        assert res.headers["content-disposition"] == 'attachment; filename="ev_bench_report.pdf"'
        parsed = _assert_valid_pdf_14(res.content)
        assert "Inverter_Status" in parsed["text"]
        assert "EV Bench Check" in parsed["text"]

        # Zero side effects on measurement, TX, DBC, or logger state
        assert coord.running is False
        assert coord.get_status_snapshot() == status_before
        assert coord.dbc_engine.list_databases() == dbcs_before
        assert coord.list_transmit_jobs() == tx_jobs_before
        assert coord.logger.status.active is False

        # Invalid inputs -> 404 / 400
        assert client.post("/api/logging/report/pdf", json={"filename": "missing.asc"}).status_code == 404
        assert client.post("/api/logging/report/pdf", json={"filename": "../ev_bench.csv"}).status_code == 400
        assert client.post("/api/logging/report/pdf", json={"filename": "ev_bench.txt"}).status_code == 400
        assert client.post("/api/logging/report/pdf", json={"filename": ""}).status_code == 400
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "bitrate": 0},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "bitrate": -125000},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "max_frames": 0},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "max_frames": HARD_MAX_FRAMES + 1},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "title": "x" * (MAX_TITLE_LENGTH + 1)},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/logging/report/pdf",
                json={"filename": "ev_bench.csv", "notes": "n" * (MAX_NOTES_LENGTH + 1)},
            ).status_code
            == 400
        )
