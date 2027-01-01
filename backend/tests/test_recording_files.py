"""Recordings are never overwritten, and uploads are limited to log files."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from macvector.api import server
from macvector.logging_io.recorder import BusSessionLogger, RecordingExistsError

LOG = b"timestamp,channel,direction,arbitration_id_hex,data_hex\r\n1.0,CAN1,Rx,0x100,01 02\r\n"


@pytest.fixture
def recordings(tmp_path: Path) -> Path:
    path = tmp_path / "recordings"
    path.mkdir()
    return path


@pytest.fixture
def client(tmp_path: Path, recordings: Path):
    app = server.create_app(
        sample_dbc_dir=tmp_path, recordings_dir=recordings, static_dir=tmp_path / "none"
    )
    with TestClient(app) as test_client:
        yield test_client


def upload(client: TestClient, name: str, content: bytes = LOG):
    return client.post("/api/logging/upload", files={"file": (name, content)})


def test_existing_recording_is_kept_and_reported(client: TestClient, recordings: Path) -> None:
    (recordings / "trip.csv").write_bytes(LOG)

    for name in ("trip", "trip.csv", "../trip.csv"):
        res = client.post("/api/logging/start", json={"format": "csv", "filename": name})
        assert res.status_code == 409
        assert "trip.csv" in res.json()["detail"]

    assert (recordings / "trip.csv").read_bytes() == LOG
    assert client.post("/api/logging/stop").json()["active"] is False


@pytest.mark.parametrize("body", [
    {"format": "csv", "filename": "first.csv"},
    {"format": "csv", "filename": "taken.csv"},
    {"format": "csv", "filename": "bad\0name"},
    {"format": "csv", "filename": "x" * 300},
    {"format": "csv", "filename": "CON"},
    {"format": "csv", "filename": "nul.csv"},
    {"format": "csv", "filename": "COM1"},
    {"format": "csv", "filename": "trip:stream.csv"},
    {"format": "csv", "filename": "trip.csv "},
    {"format": "csv", "filename": "trip."},
])
def test_refused_start_leaves_the_current_recording_running(
    client: TestClient, recordings: Path, body: dict[str, str]
) -> None:
    (recordings / "taken.csv").write_bytes(LOG)
    logger = client.app.state.coordinator.logger
    assert client.post("/api/logging/start", json={"format": "csv", "filename": "first"}).status_code == 200
    logger.record_frame(1.0, "CAN1", "Rx", 0x100, b"\x01")

    assert client.post("/api/logging/start", json=body).status_code in (400, 409)

    logger.record_frame(2.0, "CAN1", "Rx", 0x100, b"\x02")
    stopped = client.post("/api/logging/stop").json()
    assert (stopped["filename"], stopped["written_frames"]) == ("first.csv", 2)
    assert len(BusSessionLogger.read_log_frames(recordings / "first.csv")) == 2


def test_links_are_never_followed(recordings: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside.asc"
    (recordings / "link.asc").symlink_to(outside)
    logger = BusSessionLogger(recordings)

    with pytest.raises(RecordingExistsError):
        logger.start(fmt="asc", filename="link.asc")
    assert not outside.exists()


def test_failed_start_removes_its_empty_file(
    recordings: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    logger = BusSessionLogger(recordings)

    def fail(*_args: object) -> None:
        raise OSError("disk problem")

    monkeypatch.setattr(logger, "_start", fail)
    with pytest.raises(OSError, match="disk problem"):
        logger.start(fmt="asc", filename="new.asc")
    assert list(recordings.iterdir()) == []


def test_automatic_names_do_not_collide(recordings: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from datetime import datetime

    from macvector.logging_io import recorder

    class FixedTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 1, 2, 3, 4, 5, 6)

    monkeypatch.setattr(recorder, "datetime", FixedTime)
    logger = BusSessionLogger(recordings)
    names = [logger.start(fmt="csv").filename for _ in range(3)]
    logger.stop()
    assert len(set(names)) == 3
    assert sorted(p.name for p in recordings.iterdir()) == sorted(names)


def test_upload_adds_a_log_that_can_be_read(client: TestClient, recordings: Path) -> None:
    res = upload(client, "../../capture.CSV")
    assert res.status_code == 200
    assert res.json() == {"filename": "capture.CSV", "size_bytes": len(LOG)}
    assert (recordings / "capture.CSV").read_bytes() == LOG
    assert [f["filename"] for f in client.get("/api/logging/files").json()] == ["capture.CSV"]


def test_upload_never_replaces_a_file(client: TestClient, recordings: Path) -> None:
    assert upload(client, "trip.csv").status_code == 200
    assert upload(client, "trip.csv", b"other").status_code == 409
    assert (recordings / "trip.csv").read_bytes() == LOG

    client.post("/api/logging/start", json={"format": "asc", "filename": "live.asc"})
    assert upload(client, "live.asc", b"other").status_code == 409
    assert client.post("/api/logging/stop").json()["error"] is None


@pytest.mark.parametrize(
    "name",
    [
        "run.sh",
        "page.html",
        "noext",
        ".csv",
        "trip.csv.exe",
        "CON.csv",
        "NUL.asc",
        "COM1.blf",
        "trip:stream.csv",
        "trip.csv ",
        "trip.csv.",
        "trip..csv",
    ],
)
def test_upload_accepts_only_log_files(client: TestClient, recordings: Path, name: str) -> None:
    assert upload(client, name).status_code == 400
    assert list(recordings.iterdir()) == []


def test_upload_size_is_limited(
    client: TestClient, recordings: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server, "MAX_LOG_UPLOAD_BYTES", len(LOG))
    assert upload(client, "exact.csv").status_code == 200
    assert upload(client, "large.csv", LOG + b"x").status_code == 413
    assert [p.name for p in recordings.iterdir()] == ["exact.csv"]


def test_interrupted_upload_leaves_nothing(recordings: Path) -> None:
    class Broken:
        def read(self, _size: int) -> bytes:
            raise OSError("read failed")

    with pytest.raises(OSError, match="read failed"):
        BusSessionLogger(recordings).import_file("part.asc", Broken())  # type: ignore[arg-type]
    assert list(recordings.iterdir()) == []
