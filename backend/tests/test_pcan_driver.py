"""The PCAN driver must never be started twice at once, and must never block the engine.

Every test uses a fake driver. Like libPCBUSB, it may start or stop in the calls that count here.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import threading
import time
from typing import Any, AsyncIterator, Iterator

from can.interfaces.pcan import basic, pcan
import httpx
import pytest

from macvector.api.server import create_app
from macvector.can_bus import hardware
from macvector.can_bus.manager import WorkspaceSessionCoordinator
from macvector.models import ChannelConfig

WAIT_S = 20


class FakeDriver:
    """Records calls that overlap. ``hold`` makes the calls with that name wait."""

    def __init__(self) -> None:
        self.overlaps: list[tuple[str, str]] = []
        self.calls: list[tuple[str, int]] = []
        self.init_result = basic.PCAN_ERROR_OK
        self._inside: str | None = None
        self._held: dict[str, threading.Event] = {}
        self._reached: dict[str, threading.Event] = {}

    def __call__(self) -> FakeDriver:
        return self

    def hold(self, name: str) -> None:
        self._reached[name] = threading.Event()
        self._held[name] = threading.Event()

    def release(self) -> None:
        for event in list(self._held.values()):
            event.set()
        self._held.clear()

    async def reached(self, name: str) -> None:
        await _until(self._reached[name].is_set)

    def names(self, *wanted: str) -> list[str]:
        return [name for name, _thread in self.calls if name in wanted]

    def _call(self, name: str) -> None:
        other, self._inside = self._inside, name
        if other is not None:
            self.overlaps.append((other, name))
        self.calls.append((name, threading.get_ident()))
        held = self._held.get(name)
        if held is not None:
            self._reached[name].set()
            held.wait()
        time.sleep(0.003)
        self._inside = None

    def Initialize(self, *_args: Any) -> Any:
        self._call("Initialize")
        return self.init_result

    def Uninitialize(self, *_args: Any) -> Any:
        self._call("Uninitialize")
        return basic.PCAN_ERROR_OK

    def SetValue(self, *_args: Any) -> Any:
        self._call("SetValue")
        return basic.PCAN_ERROR_OK

    def GetValue(self, _handle: Any, param: Any) -> tuple[Any, Any]:
        self._call("GetValue")
        if param is basic.PCAN_API_VERSION:
            return basic.PCAN_ERROR_OK, b"4.6.0"
        return basic.PCAN_ERROR_OK, [] if param is basic.PCAN_ATTACHED_CHANNELS else 0

    # These never start the driver.
    def GetStatus(self, *_args: Any) -> Any:
        return basic.PCAN_ERROR_OK

    def GetErrorText(self, *_args: Any) -> tuple[Any, bytes]:
        return basic.PCAN_ERROR_OK, b"fake driver error"

    def Read(self, *_args: Any) -> tuple[Any, None, None]:
        return basic.PCAN_ERROR_QRCVEMPTY, None, None


async def _until(condition: Any) -> None:
    async with asyncio.timeout(WAIT_S):
        while not condition():
            await asyncio.sleep(0.005)


@pytest.fixture
def driver(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeDriver]:
    fake = FakeDriver()
    monkeypatch.setattr(basic, "PCANBasic", fake)
    monkeypatch.setattr(pcan, "PCANBasic", fake)
    monkeypatch.setattr(pcan, "HAS_EVENTS", False)
    # Only the PCAN part of the scan belongs here.
    monkeypatch.setattr(hardware, "_detect_serial_ports", lambda: [])
    monkeypatch.setattr(hardware, "_check_gs_usb", lambda: (False, [], ""))
    monkeypatch.setattr(hardware, "_check_canalystii", lambda: (False, [], ""))
    yield fake
    fake.release()


@pytest.fixture
async def api(driver: FakeDriver, tmp_path: Path) -> AsyncIterator[httpx.AsyncClient]:
    app = create_app(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coordinator = app.state.coordinator
    coordinator.channels = {"CAN1": _pcan_channel()}
    del coordinator.stats["CAN2"]
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver", timeout=None) as client:
        client.app = app  # type: ignore[attr-defined]
        yield client
        driver.release()
        await coordinator.stop_measurement()


def _pcan_channel(**changes: Any) -> ChannelConfig:
    return ChannelConfig(
        **{"id": "CAN1", "interface": "pcan", "hardware_channel": "PCAN_USBBUS1", "listen_only": True, **changes}
    )


def _coordinator(api: httpx.AsyncClient) -> WorkspaceSessionCoordinator:
    return api.app.state.coordinator  # type: ignore[attr-defined]


async def test_overlapping_scans_start_the_driver_once_at_a_time(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    replies = await asyncio.gather(*(api.get("/api/hardware/interfaces") for _ in range(4)))
    assert [reply.status_code for reply in replies] == [200] * 4
    assert driver.calls
    assert driver.overlaps == []
    assert len({thread for _name, thread in driver.calls}) == 1


@pytest.mark.parametrize("opens", [True, False])
async def test_scans_never_overlap_opening_and_closing_a_channel(
    opens: bool, api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    if not opens:
        driver.init_result = basic.PCAN_ERROR_HWINUSE
    finished = False

    async def keep_scanning() -> None:
        while not finished:
            assert (await api.get("/api/hardware/interfaces")).status_code == 200

    scans = [asyncio.create_task(keep_scanning()) for _ in range(2)]
    try:
        for _ in range(3):
            await asyncio.sleep(0.02)
            started = (await api.post("/api/measurement/start")).json()
            assert started["channels"]["CAN1"]["status"] == ("connected" if opens else "error")
            await asyncio.sleep(0.02)
            await api.post("/api/measurement/stop")
    finally:
        finished = True
        await asyncio.gather(*scans)
    expected = ["Initialize", "Uninitialize"] if opens else ["Initialize"]
    assert driver.names("Initialize", "Uninitialize") == expected * 3
    assert driver.overlaps == []


async def test_a_failed_open_reports_the_error_and_stays_on_the_driver_thread(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    driver.init_result = basic.PCAN_ERROR_HWINUSE
    started = await _coordinator(api).start_measurement()
    assert "fake driver error" in started["channels"]["CAN1"]["error_message"]
    threads = {thread for _name, thread in driver.calls}
    assert len(threads) == 1 and threading.get_ident() not in threads


async def test_a_hanging_scan_does_not_block_the_engine(
    api: httpx.AsyncClient, driver: FakeDriver, monkeypatch: pytest.MonkeyPatch
) -> None:
    coordinator = _coordinator(api)
    coordinator.channels = {
        "CAN1": ChannelConfig(id="CAN1", interface="virtual", hardware_channel="pcan_hang", simulator_profile="none")
    }
    driver.hold("GetValue")
    scan = asyncio.create_task(api.get("/api/hardware/interfaces"))
    await driver.reached("GetValue")

    async with asyncio.timeout(WAIT_S):
        assert (await api.get("/api/health")).status_code == 200
        assert (await api.post("/api/measurement/start")).json()["running"] is True
        assert (await api.post("/api/measurement/stop")).json()["running"] is False
        # Quitting ends the open request at once.
        api.app.state.release_driver_waits()  # type: ignore[attr-defined]
        assert (await scan).status_code == 503

    # A driver that does not answer is reported. The other interfaces stay usable.
    driver.release()
    await _until(lambda: hardware._pcan_scan is None or hardware._pcan_scan.done())
    assert (await api.get("/api/hardware/interfaces")).status_code == 200
    monkeypatch.setattr(hardware, "PCAN_SCAN_TIMEOUT_S", 0.05)
    driver.hold("GetValue")
    for _ in range(2):
        reply = await api.get("/api/hardware/interfaces")
        infos = {item["interface"]: item for item in reply.json()}
        assert "did not answer" in infos["pcan"]["notes"]
        assert infos["pcan"]["driver_available"] is False
        assert infos["virtual"]["driver_available"] is True
    assert driver.overlaps == []


@pytest.mark.parametrize("how", ["stop", "quit"])
async def test_stopping_does_not_wait_for_a_channel_that_hangs_while_opening(
    how: str, api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    coordinator = _coordinator(api)
    driver.hold("Initialize")
    start = asyncio.create_task(coordinator.start_measurement())
    await driver.reached("Initialize")
    if how == "quit":
        api.app.state.release_driver_waits()  # type: ignore[attr-defined]
        assert (await start)["running"] is False
    stopped = await coordinator.stop_measurement()
    assert stopped["running"] is False and stopped["channels"]["CAN1"]["status"] == "disconnected"
    assert (await start)["running"] is False

    # The late channel is closed before the next start opens it again.
    again = asyncio.create_task(coordinator.start_measurement())
    await _until(lambda: coordinator.starting)
    driver.release()
    assert (await again)["channels"]["CAN1"]["status"] == "connected"
    assert driver.names("Initialize", "Uninitialize") == ["Initialize", "Uninitialize", "Initialize"]


async def test_starts_at_the_same_time_open_a_channel_once(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    coordinator = _coordinator(api)
    results = await asyncio.gather(*(coordinator.start_measurement() for _ in range(3)))
    assert [result["running"] for result in results] == [True] * 3
    assert driver.names("Initialize") == ["Initialize"]


async def test_a_start_that_waits_for_a_stopped_start_is_stopped_too(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    coordinator = _coordinator(api)
    driver.hold("Initialize")
    starts = [asyncio.create_task(coordinator.start_measurement()) for _ in range(2)]
    await driver.reached("Initialize")
    await coordinator.stop_measurement()
    driver.release()
    assert [(await start)["running"] for start in starts] == [False, False]
    await _until(lambda: driver.names("Uninitialize"))
    assert driver.names("Initialize", "Uninitialize") == ["Initialize", "Uninitialize"]


async def test_an_open_or_close_that_hangs_ends_in_an_error(
    api: httpx.AsyncClient, driver: FakeDriver, monkeypatch: pytest.MonkeyPatch
) -> None:
    from macvector.can_bus import manager

    monkeypatch.setattr(manager, "PCAN_CLOSE_TIMEOUT_S", 0.05)
    coordinator = _coordinator(api)
    await coordinator.start_measurement()
    driver.hold("Uninitialize")
    assert (await coordinator.stop_measurement())["running"] is False

    monkeypatch.setattr(manager, "PCAN_OPEN_TIMEOUT_S", 0.05)
    started = await coordinator.start_measurement()
    assert started["channels"]["CAN1"]["status"] == "error"
    assert "did not answer" in started["channels"]["CAN1"]["error_message"]
    assert driver.names("Initialize") == ["Initialize"]


async def test_stop_wins_over_a_reconnect_that_hangs(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    coordinator = _coordinator(api)
    await coordinator.start_measurement()
    driver.hold("Initialize")
    reconnect = asyncio.create_task(api.post("/api/channels/CAN1/reconnect"))
    await driver.reached("Initialize")
    assert (await coordinator.stop_measurement())["running"] is False
    assert (await reconnect).status_code == 409
    driver.release()
    opened = ["Initialize", "Uninitialize"]
    await _until(lambda: driver.names(*opened) == opened * 2)


async def test_a_channel_change_during_a_start_restarts_with_the_new_settings(
    api: httpx.AsyncClient, driver: FakeDriver
) -> None:
    coordinator = _coordinator(api)
    driver.hold("Initialize")
    start = asyncio.create_task(coordinator.start_measurement())
    await driver.reached("Initialize")
    change = asyncio.create_task(
        api.post("/api/channels", json=_pcan_channel(hardware_channel="PCAN_USBBUS2").model_dump())
    )
    await start
    driver.release()
    assert (await change).json()["status"]["running"] is True
    assert coordinator._transports["CAN1"].config.hardware_channel == "PCAN_USBBUS2"
