"""Regression coverage for rejected writes leaking into finalized Vector logs."""

import can
import pytest

from macvector.logging_io.recorder import BusSessionLogger


@pytest.mark.parametrize("valid_first", [False, True])
@pytest.mark.parametrize("fmt,channel,fd,error,reason", [
    ("asc", "CAN1", False, False, "8 bytes"),
    ("blf", "CAN1", False, False, "8 bytes"),
    ("blf", "CAN256", True, True, "255"),
])
def test_rejected_vector_frame_is_absent_after_stop(
    tmp_path, valid_first, fmt, channel, fd, error, reason
):
    logger = BusSessionLogger(tmp_path)
    logger.start(fmt, "validation")
    if valid_first:
        logger.record_frame(1700000000., "CAN1", "Rx", 0x101, b"accepted")
    logger.record_frame(1700000010., channel, "Rx", 272, b"0" * 9, is_fd=fd, is_error=error)
    status = logger.stop()
    assert status.error and reason in status.error
    assert status.dropped_frames == 1
    assert status.written_frames == int(valid_first)
    reader = (can.ASCReader if fmt == "asc" else can.BLFReader)(status.filepath)
    if fmt == "blf":
        assert reader.object_count == int(valid_first)
        assert reader.start_timestamp == reader.stop_timestamp == (1700000000. if valid_first else 0.)
    assert [(m.arbitration_id, bytes(m.data)) for m in reader] == (
        [(0x101, b"accepted")] if valid_first else []
    )


@pytest.mark.parametrize("fmt,fd", [("asc", True), ("blf", True), ("csv", False)])
def test_vector_validation_preserves_fd_and_csv(tmp_path, fmt, fd):
    logger = BusSessionLogger(tmp_path)
    logger.start(fmt, "preserved")
    data = bytes(range(64)) if fd else b"0" * 9
    logger.record_frame(1700000000., "CAN1", "Rx", 272, data, is_fd=fd)
    status = logger.stop()
    assert status.error is None
    assert [frame["data"] for frame in logger.read_log_frames(status.filepath)] == [data]
