"""Tests for strictly passive offline UDS + classic CAN ISO-TP log viewer."""

from __future__ import annotations

import shutil
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from macvector.api.server import create_app
from macvector.logging_io.recorder import BusSessionLogger
from macvector.logging_io.uds import inspect_uds_log

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_dbc"
FIXTURE_CSV = Path(__file__).resolve().parent / "fixtures" / "uds_classic_11bit_sample.csv"


def _write_log_from_frames(
    recordings_dir: Path,
    filename: str,
    fmt: str,
    frames: list[dict],
) -> Path:
    logger = BusSessionLogger(recordings_dir)
    logger.start(fmt=fmt, filename=filename)
    for f in frames:
        logger.record_frame(
            timestamp=f["timestamp"],
            channel=f.get("channel", "CAN1"),
            direction=f.get("direction", "Rx"),
            arbitration_id=f["arbitration_id"],
            data=f["data"],
            is_extended=f.get("is_extended", False),
            is_fd=f.get("is_fd", False),
            is_remote=f.get("is_remote", False),
            is_error=f.get("is_error", False),
        )
    logger.stop()
    return recordings_dir / filename


def test_deterministic_csv_fixture_end_to_end_passive_decode(tmp_path: Path) -> None:
    shutil.copy2(FIXTURE_CSV, tmp_path / FIXTURE_CSV.name)
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")

    with TestClient(app) as client:
        res = client.post(
            "/api/logging/uds/inspect",
            json={
                "filename": FIXTURE_CSV.name,
                "channel": "CAN1",
                "request_id": 0x7E0,
                "response_id": 0x7E8,
                "is_extended": False,
            },
        )
        assert res.status_code == 200
        body = res.json()

        assert body["filename"] == FIXTURE_CSV.name
        assert body["channel"] == "CAN1"
        assert body["request_id_hex"] == "0x7E0"
        assert body["response_id_hex"] == "0x7E8"
        assert body["truncated"] is False

        summary = body["summary"]
        # 14 frames total: 2 on CAN2 ignored, 1 FC on CAN1, 11 data frames -> 9 UDS records
        assert summary["scanned_frames"] == 14
        assert summary["ignored_channel_frames"] == 2
        assert summary["flow_control_frames"] == 1
        assert summary["total_records"] == 9
        assert summary["decoded_count"] == 6
        assert summary["negative_response_count"] == 1
        assert summary["unsupported_count"] == 2
        assert summary["malformed_count"] == 0
        assert summary["incomplete_count"] == 0

        records = body["records"]
        # 1. DiagnosticSessionControl Request 0x10 0x03
        assert records[0]["role"] == "request"
        assert records[0]["service_hex"] == "0x10"
        assert records[0]["service_name"] == "DiagnosticSessionControl"
        assert records[0]["subfunction_name"] == "extendedDiagnosticSession"
        assert records[0]["status"] == "decoded"

        # 2. DiagnosticSessionControl Positive Response 0x50 0x03
        assert records[1]["role"] == "response"
        assert records[1]["record_type"] == "positive_response"
        assert records[1]["service_hex"] == "0x10"
        assert records[1]["status"] == "decoded"

        # 3. ReadDataByIdentifier Request 0x22 F190
        assert records[2]["service_hex"] == "0x22"
        assert records[2]["did_hex"] == "0xF190"
        assert records[2]["did_name"] == "VIN"

        # 4. Multi-frame ReadDataByIdentifier Positive Response 0x62 F190 (20 bytes across 3 frames)
        assert records[3]["isotp_type"] == "multi_frame"
        assert records[3]["frame_count"] == 3
        assert records[3]["service_hex"] == "0x22"
        assert records[3]["did_hex"] == "0xF190"
        assert records[3]["did_name"] == "VIN"
        assert records[3]["payload_length"] == 20
        assert records[3]["status"] == "decoded"
        assert records[3]["timestamp"] == pytest.approx(1000.06)
        assert records[3]["end_timestamp"] == pytest.approx(1000.075)

        # 5. Unknown/OEM DID request 0x22 1234 (no guessing)
        assert records[4]["did_hex"] == "0x1234"
        assert records[4]["did_name"] == "Unknown / OEM DID"

        # 6. Negative response 0x7F 0x22 0x31
        assert records[5]["status"] == "negative_response"
        assert records[5]["record_type"] == "negative_response"
        assert records[5]["service_hex"] == "0x22"
        assert records[5]["nrc_hex"] == "0x31"
        assert records[5]["nrc_name"] == "requestOutOfRange"

        # 7. TesterPresent with suppressPosRsp bit
        assert records[6]["service_hex"] == "0x3E"
        assert records[6]["status"] == "decoded"
        assert "suppressPosRsp" in records[6]["summary"]

        # 8 & 9. SecurityAccess (0x27 / 0x67) is non-read-only -> labeled unsupported without guessing
        assert records[7]["status"] == "unsupported"
        assert records[7]["service_hex"] == "0x27"
        assert records[8]["status"] == "unsupported"
        assert records[8]["service_hex"] == "0x27"

        # Verify strictly passive: measurement remains stopped and zero TX jobs created
        health = client.get("/api/health").json()
        assert health["running"] is False
        assert client.get("/api/transmit/jobs").json() == []


@pytest.mark.parametrize("fmt", ["asc", "blf", "csv"])
def test_uds_format_parity_and_29bit_extended_normal_addressing(tmp_path: Path, fmt: str) -> None:
    frames = [
        {
            "timestamp": 10.0,
            "channel": "CAN1",
            "direction": "Tx",
            "arbitration_id": 0x18DA10F1,
            "is_extended": True,
            "data": bytes([0x03, 0x22, 0xF1, 0x89, 0x00, 0x00, 0x00, 0x00]),
        },
        {
            "timestamp": 10.02,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x18DAF110,
            "is_extended": True,
            "data": bytes([0x10, 0x0A, 0x62, 0xF1, 0x89, 0x53, 0x57, 0x31]),
        },
        {
            "timestamp": 10.025,
            "channel": "CAN1",
            "direction": "Tx",
            "arbitration_id": 0x18DA10F1,
            "is_extended": True,
            "data": bytes([0x30, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
        },
        {
            "timestamp": 10.03,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x18DAF110,
            "is_extended": True,
            "data": bytes([0x21, 0x2E, 0x30, 0x2E, 0x35, 0x00, 0x00, 0x00]),
        },
        # Standard 11-bit frame on same numeric ID shouldn't match when is_extended=True
        {
            "timestamp": 10.04,
            "channel": "CAN1",
            "direction": "Rx",
            "arbitration_id": 0x7E8,
            "is_extended": False,
            "data": bytes([0x02, 0x7E, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
        },
    ]
    path = _write_log_from_frames(tmp_path, f"uds_ext.{fmt}", fmt, frames)
    result = inspect_uds_log(
        path,
        filename=path.name,
        channel="CAN1",
        request_id=0x18DA10F1,
        response_id=0x18DAF110,
        is_extended=True,
    )
    assert result["summary"]["total_records"] == 2
    assert result["summary"]["flow_control_frames"] == 1
    assert result["summary"]["ignored_other_id_frames"] == 1
    assert result["records"][0]["did_hex"] == "0xF189"
    assert result["records"][1]["isotp_type"] == "multi_frame"
    assert result["records"][1]["payload_length"] == 10
    assert result["records"][1]["status"] == "decoded"


def test_malformed_incomplete_and_independent_channel_direction_streams(tmp_path: Path) -> None:
    frames = [
        # 1. Malformed SF (SF_DL=0)
        {"timestamp": 1.0, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E0, "data": bytes([0x00, 0x10, 0x01])},
        # 2. Malformed FF (DLC < 8)
        {"timestamp": 1.1, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x10, 0x0A, 0x62, 0xF1])},
        # 3. Orphan CF without FF
        {"timestamp": 1.2, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x21, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF, 0x00])},
        # 4. Interleaved valid multi-frame on request (Tx) and response (Rx) simultaneously
        {"timestamp": 2.0, "channel": "CAN1", "direction": "Tx", "arbitration_id": 0x7E0, "data": bytes([0x10, 0x09, 0x22, 0xF1, 0x90, 0xF1, 0x89, 0xF1])},
        {"timestamp": 2.01, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x10, 0x0A, 0x62, 0xF1, 0x90, 0x41, 0x42, 0x43])},
        {"timestamp": 2.02, "channel": "CAN1", "direction": "Tx", "arbitration_id": 0x7E0, "data": bytes([0x21, 0x8A, 0xF1, 0x8B, 0x00, 0x00, 0x00, 0x00])},
        {"timestamp": 2.03, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x21, 0x44, 0x45, 0x46, 0x47, 0x00, 0x00, 0x00])},
        # 5. Sequence number mismatch (FF followed by SN=2 instead of SN=1)
        {"timestamp": 3.0, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x10, 0x0E, 0x62, 0xF1, 0x90, 0x31, 0x32, 0x33])},
        {"timestamp": 3.01, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x22, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x30])},
        # 6. Malformed Flow Control (FS=3 reserved)
        {"timestamp": 3.5, "channel": "CAN1", "direction": "Tx", "arbitration_id": 0x7E0, "data": bytes([0x33, 0x00, 0x00])},
        # 7. Invalid PCI nibble (0x4)
        {"timestamp": 3.6, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x40, 0x01, 0x02])},
        # 8. CAN FD frame on matching ID -> skipped cleanly
        {"timestamp": 3.7, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "is_fd": True, "data": bytes(12)},
        # 9. Incomplete multi-frame left open at EOF
        {"timestamp": 4.0, "channel": "CAN1", "direction": "Rx", "arbitration_id": 0x7E8, "data": bytes([0x10, 0x14, 0x62, 0xF1, 0x90, 0x58, 0x59, 0x5A])},
    ]
    path = _write_log_from_frames(tmp_path, "uds_edge_cases.csv", "csv", frames)
    res = inspect_uds_log(
        path,
        filename=path.name,
        channel="CAN1",
        request_id=0x7E0,
        response_id=0x7E8,
        is_extended=False,
    )

    assert res["summary"]["skipped_non_classic_frames"] == 1
    assert res["summary"]["decoded_count"] == 2
    assert res["summary"]["malformed_count"] == 6
    assert res["summary"]["incomplete_count"] == 1

    statuses = [r["status"] for r in res["records"]]
    assert statuses == [
        "malformed",   # SF_DL=0
        "malformed",   # FF DLC<8
        "malformed",   # Orphan CF
        "decoded",     # Interleaved Req MF (multi-DID 0x22)
        "decoded",     # Interleaved Resp MF (0x62 F190)
        "malformed",   # SN mismatch
        "malformed",   # Malformed FC
        "malformed",   # Invalid PCI 0x4
        "incomplete",  # Unfinished FF at EOF
    ]
    assert res["records"][3]["dids"] == ["0xF190", "0xF189", "0xF18A", "0xF18B"]


def test_bounded_truncation_and_api_validation(tmp_path: Path) -> None:
    frames = [
        {
            "timestamp": 1.0 + i * 0.01,
            "channel": "CAN1",
            "direction": "Tx",
            "arbitration_id": 0x7E0,
            "data": bytes([0x02, 0x3E, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
        }
        for i in range(12)
    ]
    path = _write_log_from_frames(tmp_path, "uds_many.csv", "csv", frames)

    # Record cap triggers truncation cleanly
    capped_records = inspect_uds_log(
        path,
        filename=path.name,
        channel="CAN1",
        request_id=0x7E0,
        response_id=0x7E8,
        max_records=5,
    )
    assert capped_records["truncated"] is True
    assert capped_records["summary"]["total_records"] == 5
    assert "5 UDS records" in (capped_records["truncation_reason"] or "")

    # Frame cap triggers truncation cleanly
    capped_frames = inspect_uds_log(
        path,
        filename=path.name,
        channel="CAN1",
        request_id=0x7E0,
        response_id=0x7E8,
        max_frames=4,
    )
    assert capped_frames["truncated"] is True
    assert capped_frames["summary"]["scanned_frames"] == 4
    assert "4 CAN frames" in (capped_frames["truncation_reason"] or "")

    # API validation: path traversal, missing file, same IDs, out-of-range IDs
    app = create_app(sample_dbc_dir=SAMPLE_DIR, recordings_dir=tmp_path, static_dir=tmp_path / "no_static")
    with TestClient(app) as client:
        r_trav = client.post(
            "/api/logging/uds/inspect",
            json={"filename": "../secret.csv", "channel": "CAN1", "request_id": 0x7E0, "response_id": 0x7E8},
        )
        assert r_trav.status_code == 400

        r_missing = client.post(
            "/api/logging/uds/inspect",
            json={"filename": "missing.csv", "channel": "CAN1", "request_id": 0x7E0, "response_id": 0x7E8},
        )
        assert r_missing.status_code == 404

        r_same = client.post(
            "/api/logging/uds/inspect",
            json={"filename": "uds_many.csv", "channel": "CAN1", "request_id": 0x7E0, "response_id": 0x7E0},
        )
        assert r_same.status_code == 400

        r_range = client.post(
            "/api/logging/uds/inspect",
            json={
                "filename": "uds_many.csv",
                "channel": "CAN1",
                "request_id": 0x800,
                "response_id": 0x7E8,
                "is_extended": False,
            },
        )
        assert r_range.status_code == 400
