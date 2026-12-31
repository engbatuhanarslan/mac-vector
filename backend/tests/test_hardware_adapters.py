"""Regression tests for MacVector hardware adapter packages, honest discovery,
SLCAN port filtering, PCAN CAN FD bit timing, UI stream queue drop accounting,
trace dt standard/extended separation, and RX timing interval evaluation.

Strictly uses virtual buses, localhost multicast, and mocked/fake drivers —
never opens or transmits on physical CAN hardware.
"""

from __future__ import annotations

import asyncio
import errno
import json
from pathlib import Path
import re
import socket
import tomllib
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import can
import pytest

import macvector.can_bus.hardware as hw_mod
from macvector.can_bus.manager import (
    WorkspaceSessionCoordinator,
    build_pcan_fd_timing,
)
from macvector.can_bus.monitor import LiveBusMonitor
from macvector.models import ChannelConfig
from macvector.protocol_base import BusProtocolFamily, RawBusEvent


class _FakeBus(can.BusABC):
    def __init__(self, *, listen_only: bool | None = None, **kwargs: Any) -> None:
        self.kwargs = {
            **kwargs,
            **({"listen_only": listen_only} if listen_only is not None else {}),
        }
        self.channel_info = str(kwargs.get("channel", "PCAN_USBBUS1"))
        super().__init__(channel=self.channel_info)

    def send(self, msg: can.Message, timeout: float | None = None) -> None:
        pass

    def _recv_internal(self, timeout: float | None = None):
        return None, False

    def shutdown(self) -> None:
        super().shutdown()


# ---------------------------------------------------------------------------
# 1. Missing adapter packages (gs_usb, canalystii, udp_multicast)
# ---------------------------------------------------------------------------


def test_adapter_packages_importable_and_udp_multicast_opens_locally() -> None:
    import canalystii  # noqa: F401
    import gs_usb  # noqa: F401
    import msgpack  # noqa: F401
    import usb  # noqa: F401
    import can.interfaces.canalystii  # noqa: F401
    import can.interfaces.gs_usb  # noqa: F401
    import can.interfaces.udp_multicast  # noqa: F401

    bus = can.Bus(
        interface="udp_multicast",
        channel="239.74.163.2",
        port=43199,
        hop_limit=0,
    )
    try:
        assert bus is not None
    finally:
        bus.shutdown()


def test_pyproject_declares_required_adapter_packages() -> None:
    pyproject_path = Path(__file__).resolve().parents[1] / "pyproject.toml"
    data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
    deps = data["project"]["dependencies"]
    pkg_names = {
        re.split(r"[<>=!~;\[\s]", dep, maxsplit=1)[0].strip().lower().replace("_", "-")
        for dep in deps
    }
    for required in ("pyusb", "gs-usb", "canalystii", "msgpack"):
        assert required in pkg_names, f"{required!r} missing from backend/pyproject.toml dependencies"


@pytest.mark.asyncio
@pytest.mark.parametrize("fd", [False, True], ids=["classic", "fd"])
async def test_udp_multicast_coordinator_receives_frame_classic_and_fd(
    tmp_path: Path, fd: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from can.interfaces.udp_multicast.bus import GeneralPurposeUdpMulticastBus

    # Pin test multicast traffic to loopback (127.0.0.1) so hosts/CI runners
    # without a default multicast route do not fail sendto() with EHOSTUNREACH.
    orig_create_socket = GeneralPurposeUdpMulticastBus._create_socket

    def _create_loopback_socket(
        bus_self: GeneralPurposeUdpMulticastBus,
        address_family: socket.AddressFamily,
    ) -> socket.socket:
        sock = orig_create_socket(bus_self, address_family)
        if address_family == socket.AF_INET:
            try:
                loopback = socket.inet_aton("127.0.0.1")
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, loopback)
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
                group_bin = socket.inet_aton(bus_self.group)
                try:
                    sock.setsockopt(
                        socket.IPPROTO_IP,
                        socket.IP_ADD_MEMBERSHIP,
                        group_bin + loopback,
                    )
                except OSError as exc:
                    if exc.errno not in (
                        errno.EADDRINUSE,
                        getattr(errno, "WSAEADDRINUSE", 10048),
                    ) and getattr(exc, "winerror", None) != 10048:
                        raise
            except Exception:
                sock.close()
                raise
        return sock

    monkeypatch.setattr(
        GeneralPurposeUdpMulticastBus, "_create_socket", _create_loopback_socket
    )

    group = "239.74.163.3" if fd else "239.74.163.2"
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="udp_multicast",
            hardware_channel=group,
            bitrate=500_000,
            fd=fd,
            data_bitrate=2_000_000,
            simulator_profile="none",
        )
    )
    coord.channels["CAN2"].enabled = False

    q = coord.subscribe()
    sender = can.Bus(
        interface="udp_multicast",
        channel=group,
        hop_limit=0,
        fd=fd,
    )
    try:
        snap = await coord.start_measurement()
        assert snap["channels"]["CAN1"]["status"] == "connected", snap["channels"]["CAN1"]

        payload = bytes(range(12)) if fd else b"\x11\x22\x33\x44\x55\x66\x77\x88"
        arb_id = 0x321 if fd else 0x123
        msg = can.Message(
            arbitration_id=arb_id,
            data=payload,
            is_extended_id=False,
            is_fd=fd,
        )

        # Retry send briefly in case the receiver thread is still entering recv()
        received = None
        for _ in range(10):
            sender.send(msg)
            try:
                rec = await asyncio.wait_for(q.get(), timeout=0.2)
                if rec.arbitration_id == arb_id:
                    received = rec
                    break
            except asyncio.TimeoutError:
                continue

        assert received is not None, f"Coordinator did not receive udp_multicast frame (fd={fd})"
        assert received.channel == "CAN1"
        assert received.is_fd is fd
        assert received.dlc == len(payload)
        assert received.data_hex == payload.hex(" ").upper()
    finally:
        coord.unsubscribe(q)
        sender.shutdown()
        await coord.stop_measurement()


@pytest.mark.asyncio
async def test_notifier_falls_back_to_thread_when_loop_lacks_add_reader(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Simulate Windows ProactorEventLoop where loop.add_reader raises NotImplementedError."""
    loop = asyncio.get_running_loop()

    def _no_add_reader(*_args: Any, **_kwargs: Any) -> None:
        raise NotImplementedError("ProactorEventLoop does not support add_reader")

    monkeypatch.setattr(loop, "add_reader", _no_add_reader)

    class _FdFakeBus(_FakeBus):
        def __init__(self, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self._emitted = False

        def fileno(self) -> int:
            return 42

        def _recv_internal(self, timeout: float | None = None):
            if not self._emitted:
                self._emitted = True
                return (
                    can.Message(
                        timestamp=123.0,
                        arbitration_id=0x246,
                        data=b"\xAA\xBB",
                        is_extended_id=False,
                    ),
                    False,
                )
            return None, False

    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN2"].enabled = False
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="udp_multicast",
            hardware_channel="239.74.163.2",
            bitrate=500_000,
            fd=False,
            simulator_profile="none",
        )
    )
    q = coord.subscribe()
    try:
        with patch("macvector.can_bus.manager.can.Bus", side_effect=lambda **kw: _FdFakeBus(**kw)):
            snap = await coord.start_measurement()
            assert snap["channels"]["CAN1"]["status"] == "connected", snap["channels"]["CAN1"]
            rec = await asyncio.wait_for(q.get(), timeout=2.0)
            assert rec.arbitration_id == 0x246
            assert rec.data_hex == "AA BB"
    finally:
        coord.unsubscribe(q)
        await coord.stop_measurement()


# ---------------------------------------------------------------------------
# 2. Honest discovery in can_bus/hardware.py
# ---------------------------------------------------------------------------


def test_hardware_discovery_honest_availability_and_no_invented_channels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(hw_mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(hw_mod, "_check_pcan_driver", lambda: (False, [], "PCAN unavailable"))
    monkeypatch.setattr(hw_mod, "_detect_serial_ports", lambda: [])
    monkeypatch.setattr(hw_mod, "_detect_channels_safe", lambda iface: [])
    monkeypatch.setattr(hw_mod, "_enumerate_gs_usb_devices", lambda: [])
    monkeypatch.setattr(hw_mod, "_enumerate_canalystii_devices", lambda: [])

    # Case A: only pyusb exists (canalystii, gs_usb, msgpack missing, libusb missing)
    monkeypatch.setattr(hw_mod, "_check_module", lambda name: name in ("usb", "serial"))
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: False)

    by_name = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}

    assert by_name["udp_multicast"].driver_available is False
    assert by_name["udp_multicast"].detected_channels == []
    assert "msgpack" in by_name["udp_multicast"].notes.lower()

    assert by_name["canalystii"].driver_available is False
    assert by_name["canalystii"].detected_channels == []
    assert "canalystii" in by_name["canalystii"].notes.lower()
    assert "libusb" in by_name["canalystii"].notes.lower()

    assert by_name["gs_usb"].driver_available is False
    assert by_name["gs_usb"].detected_channels == []
    assert "gs-usb" in by_name["gs_usb"].notes.lower()
    assert "libusb" in by_name["gs_usb"].notes.lower()

    # No invented hardware channels for physical/unconnected adapters
    assert by_name["slcan"].detected_channels == []
    assert by_name["socketcan"].driver_available is False
    assert by_name["socketcan"].detected_channels == []

    # Case B: all Python packages exist, but native libusb is missing -> still unavailable
    monkeypatch.setattr(
        hw_mod,
        "_check_module",
        lambda name: name in ("usb", "gs_usb", "canalystii", "msgpack", "serial"),
    )
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: False)
    by_name_no_libusb = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}
    assert by_name_no_libusb["gs_usb"].driver_available is False
    assert "libusb" in by_name_no_libusb["gs_usb"].notes.lower()
    assert by_name_no_libusb["canalystii"].driver_available is False
    assert "libusb" in by_name_no_libusb["canalystii"].notes.lower()
    assert by_name_no_libusb["udp_multicast"].driver_available is True

    # Case C: all Python packages + libusb present, but no hardware plugged in -> available=True, channels=[]
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: True)
    by_name_ready = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}
    assert by_name_ready["gs_usb"].driver_available is True
    assert by_name_ready["gs_usb"].detected_channels == []
    assert by_name_ready["canalystii"].driver_available is True
    assert by_name_ready["canalystii"].detected_channels == []


def test_gs_usb_enumeration_zero_one_two_devices_and_scan_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import usb.core
    from gs_usb.gs_usb import GS_USB_ID_PRODUCT, GS_USB_ID_VENDOR

    monkeypatch.setattr(hw_mod, "_check_module", lambda name: True)
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: True)

    fake_gs = SimpleNamespace(idVendor=GS_USB_ID_VENDOR, idProduct=GS_USB_ID_PRODUCT)
    fake_other = SimpleNamespace(idVendor=0x1234, idProduct=0x5678)

    def make_finder(pool: list[Any]):
        def fake_find(*, find_all: bool = False, custom_match: Any = None, **kwargs: Any):
            assert find_all is True
            assert callable(custom_match)
            return [d for d in pool if custom_match(d)]

        return fake_find

    # Zero matching devices (even if another USB device exists)
    monkeypatch.setattr(usb.core, "find", make_finder([fake_other]))
    ok, channels, note = hw_mod._check_gs_usb()
    assert ok is True
    assert channels == []
    assert "no gs_usb adapter detected" in note.lower()

    # One gs_usb device -> channel "0"
    monkeypatch.setattr(usb.core, "find", make_finder([fake_other, fake_gs]))
    ok, channels, note = hw_mod._check_gs_usb()
    assert ok is True
    assert channels == ["0"]
    assert "1 device" in note.lower()

    # Two gs_usb devices -> channels "0", "1"
    monkeypatch.setattr(usb.core, "find", make_finder([fake_gs, fake_other, fake_gs]))
    ok, channels, note = hw_mod._check_gs_usb()
    assert ok is True
    assert channels == ["0", "1"]
    assert "2 device" in note.lower()

    # Scan error -> note reports scan failure, NOT "no adapter detected"
    def failing_find(**kwargs: Any):
        raise PermissionError("USB access denied")

    monkeypatch.setattr(usb.core, "find", failing_find)
    ok, channels, note = hw_mod._check_gs_usb()
    assert ok is True
    assert channels == []
    assert "scan failed" in note.lower()
    assert "no gs_usb adapter" not in note.lower()


def test_canalystii_enumeration_zero_one_two_devices_and_scan_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import usb.core
    from canalystii.protocol import USB_ID_PRODUCT, USB_ID_VENDOR

    monkeypatch.setattr(hw_mod, "_check_module", lambda name: True)
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: True)

    fake_dev = SimpleNamespace(idVendor=USB_ID_VENDOR, idProduct=USB_ID_PRODUCT)

    def make_finder(devices: list[Any]):
        def fake_find(*, find_all: bool = False, idVendor: int | None = None, idProduct: int | None = None, **kwargs: Any):
            assert find_all is True
            assert idVendor == USB_ID_VENDOR
            assert idProduct == USB_ID_PRODUCT
            return list(devices)

        return fake_find

    # Zero devices -> []
    monkeypatch.setattr(usb.core, "find", make_finder([]))
    ok, channels, note = hw_mod._check_canalystii()
    assert ok is True
    assert channels == []
    assert "no canalyst-ii adapter detected" in note.lower()

    # One device -> CAN channels "0", "1" on device 0
    monkeypatch.setattr(usb.core, "find", make_finder([fake_dev]))
    ok, channels, note = hw_mod._check_canalystii()
    assert ok is True
    assert channels == ["0", "1"]
    assert "1 adapter" in note.lower()

    # Two devices -> still only device 0 channels "0", "1", with note explaining limitation
    monkeypatch.setattr(usb.core, "find", make_finder([fake_dev, fake_dev]))
    ok, channels, note = hw_mod._check_canalystii()
    assert ok is True
    assert channels == ["0", "1"]
    assert "2 adapters" in note.lower()
    assert "device 0" in note.lower()

    # Scan error -> note reports scan failure, NOT "no adapter detected"
    def failing_find(**kwargs: Any):
        raise PermissionError("USB permission error")

    monkeypatch.setattr(usb.core, "find", failing_find)
    ok, channels, note = hw_mod._check_canalystii()
    assert ok is True
    assert channels == []
    assert "scan failed" in note.lower()
    assert "no canalyst-ii adapter" not in note.lower()


# ---------------------------------------------------------------------------
# 3. Thorsis isCAN label, iscandrv library check, and macos_supported=False
# ---------------------------------------------------------------------------


def test_iscan_label_library_check_and_macos_support(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(hw_mod, "_check_pcan_driver", lambda: (False, [], "PCAN unavailable"))
    monkeypatch.setattr(hw_mod, "_detect_serial_ports", lambda: [])
    monkeypatch.setattr(hw_mod, "_detect_channels_safe", lambda iface: [])

    # On macOS: macos_supported=False, driver_available=False, Thorsis label, never checks ntcan
    monkeypatch.setattr(hw_mod.platform, "system", lambda: "Darwin")
    find_calls: list[str] = []

    def fake_find_lib(name: str) -> str | None:
        find_calls.append(name)
        return "/usr/lib/libntcan.so" if name == "ntcan" else None

    monkeypatch.setattr(hw_mod.ctypes.util, "find_library", fake_find_lib)
    by_name = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}
    iscan = by_name["iscan"]
    assert "thorsis" in iscan.title.lower()
    assert "esd" not in iscan.title.lower()
    assert "ixxat" not in iscan.title.lower()
    assert iscan.macos_supported is False
    assert iscan.driver_available is False
    assert iscan.detected_channels == []
    assert "ntcan" not in find_calls

    # On Linux: checks iscandrv (not ntcan)
    monkeypatch.setattr(hw_mod.platform, "system", lambda: "Linux")
    find_calls.clear()
    monkeypatch.setattr(
        hw_mod.ctypes.util,
        "find_library",
        lambda name: (find_calls.append(name) or ("/usr/lib/libiscandrv.so" if name == "iscandrv" else None)),
    )
    by_name_linux = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}
    assert by_name_linux["iscan"].driver_available is True
    assert by_name_linux["iscan"].macos_supported is False
    assert "iscandrv" in find_calls
    assert "ntcan" not in find_calls

    find_calls.clear()
    ok, _note = hw_mod._check_iscan()
    assert ok is True
    assert find_calls == ["iscandrv"]


# ---------------------------------------------------------------------------
# 4. SLCAN excludes Bluetooth ports without hiding real USB serial adapters
# ---------------------------------------------------------------------------


def test_slcan_excludes_bluetooth_and_keeps_usb_serial_adapters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(hw_mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(hw_mod.glob, "glob", lambda pat: [])

    fake_ports = [
        SimpleNamespace(
            device="/dev/cu.Bluetooth-Incoming-Port",
            description="n/a",
            hwid="n/a",
            vid=None,
            pid=None,
        ),
        SimpleNamespace(
            device="/dev/cu.BatuhansBuds2Pro",
            description="n/a",
            hwid="n/a",
            vid=None,
            pid=None,
        ),
        SimpleNamespace(
            device="/dev/cu.debug-console",
            description="n/a",
            hwid="n/a",
            vid=None,
            pid=None,
        ),
        SimpleNamespace(
            device="/dev/cu.usbmodem14101",
            description="CANable USB-CDC",
            hwid="USB VID:PID=1D50:606F SER=0001",
            vid=0x1D50,
            pid=0x606F,
        ),
        SimpleNamespace(
            device="/dev/cu.usbserial-FT12345",
            description="FT232R USB UART",
            hwid="USB VID:PID=0403:6001",
            vid=0x0403,
            pid=0x6001,
        ),
        SimpleNamespace(
            device="/dev/cu.SLAB_USBtoUART",
            description="CP2102 USB to UART",
            hwid="USB VID:PID=10C4:EA60",
            vid=0x10C4,
            pid=0xEA60,
        ),
        SimpleNamespace(
            device="/dev/cu.CANtact0",
            description="CANtact Pro",
            hwid="USB VID:PID=AD50:60C4",
            vid=0xAD50,
            pid=0x60C4,
        ),
    ]
    monkeypatch.setattr(hw_mod.list_ports, "comports", lambda: fake_ports)

    detected = hw_mod._detect_serial_ports()
    assert detected == [
        "/dev/cu.usbmodem14101",
        "/dev/cu.usbserial-FT12345",
        "/dev/cu.SLAB_USBtoUART",
        "/dev/cu.CANtact0",
    ]


# ---------------------------------------------------------------------------
# 5. PCAN CAN FD bit timing and validation
# ---------------------------------------------------------------------------


def test_pcan_fd_timing_passes_non_empty_string_to_initialize_fd(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from can.interfaces.pcan import pcan as pcan_mod

    timing = build_pcan_fd_timing(500_000, 2_000_000)
    assert isinstance(timing, can.BitTimingFd)
    assert timing.f_clock == 80_000_000
    assert timing.nom_bitrate == 500_000
    assert timing.data_bitrate == 2_000_000

    init_fd_calls: list[tuple[Any, bytes]] = []

    class _MockPCANBasic:
        def GetValue(self, handle: Any, param: Any) -> tuple[int, Any]:
            if param == pcan_mod.PCAN_API_VERSION:
                return (pcan_mod.PCAN_ERROR_OK, b"4.6.0")
            return (pcan_mod.PCAN_ERROR_OK, 0)

        def SetValue(self, handle: Any, param: Any, value: Any) -> int:
            return pcan_mod.PCAN_ERROR_OK

        def InitializeFD(self, handle: Any, bitrate_fd: bytes) -> int:
            init_fd_calls.append((handle, bitrate_fd))
            return pcan_mod.PCAN_ERROR_OK

        def Uninitialize(self, handle: Any) -> int:
            return pcan_mod.PCAN_ERROR_OK

    monkeypatch.setattr(pcan_mod, "PCANBasic", _MockPCANBasic)
    bus = pcan_mod.PcanBus(channel="PCAN_USBBUS1", fd=True, timing=timing)
    try:
        assert len(init_fd_calls) == 1
        fd_bytes = init_fd_calls[0][1]
        assert fd_bytes != b""
        text = fd_bytes.decode("ascii")
        assert "f_clock=80000000" in text
        assert "nom_brp=" in text
        assert "data_brp=" in text
    finally:
        bus.shutdown()


@pytest.mark.asyncio
async def test_pcan_fd_connect_uses_bit_timing_and_rejects_unsupported(
    tmp_path: Path,
) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN2"].enabled = False

    # Valid PCAN FD + listen_only passes BitTimingFd and listen_only=True
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="pcan",
            hardware_channel="PCAN_USBBUS1",
            bitrate=500_000,
            fd=True,
            data_bitrate=2_000_000,
            listen_only=True,
        )
    )
    created: list[_FakeBus] = []

    def fake_bus(**kwargs: Any) -> _FakeBus:
        b = _FakeBus(**kwargs)
        created.append(b)
        return b

    with patch("macvector.can_bus.manager.can.Bus", side_effect=fake_bus):
        snap = await coord.start_measurement()
        try:
            assert snap["channels"]["CAN1"]["status"] == "connected"
            assert len(created) == 1
            assert created[0].kwargs.get("fd") is True
            assert created[0].kwargs.get("listen_only") is True
            assert isinstance(created[0].kwargs.get("timing"), can.BitTimingFd)
            assert "bitrate" not in created[0].kwargs
        finally:
            await coord.stop_measurement()

    # Classic PCAN (fd=False) keeps classic bitrate kwargs without BitTimingFd
    created.clear()
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface="pcan",
            hardware_channel="PCAN_USBBUS1",
            bitrate=500_000,
            fd=False,
            data_bitrate=2_000_000,
            listen_only=False,
        )
    )
    with patch("macvector.can_bus.manager.can.Bus", side_effect=fake_bus):
        snap = await coord.start_measurement()
        try:
            assert snap["channels"]["CAN1"]["status"] == "connected"
            assert created[0].kwargs.get("bitrate") == 500_000
            assert "timing" not in created[0].kwargs
            assert "fd" not in created[0].kwargs
        finally:
            await coord.stop_measurement()

    # Unsupported PCAN FD bitrate combinations are rejected BEFORE opening can.Bus
    for nom, data in [(500_000, 250_000), (500_000, 20_000_000), (0, 2_000_000), (2_000_000, 4_000_000)]:
        bus_spy = MagicMock(side_effect=AssertionError("can.Bus must not be called for invalid FD timing"))
        coord.upsert_channel(
            ChannelConfig(
                id="CAN1",
                enabled=True,
                interface="pcan",
                hardware_channel="PCAN_USBBUS1",
                bitrate=nom,
                fd=True,
                data_bitrate=data,
            )
        )
        with patch("macvector.can_bus.manager.can.Bus", bus_spy):
            snap = await coord.start_measurement()
            try:
                assert snap["channels"]["CAN1"]["status"] == "error"
                assert "PCAN CAN FD" in (snap["channels"]["CAN1"]["error_message"] or "")
                bus_spy.assert_not_called()
            finally:
                await coord.stop_measurement()


@pytest.mark.asyncio
@pytest.mark.parametrize("iface", ["gs_usb", "canalystii", "slcan", "iscan"])
async def test_can_fd_rejected_on_classic_only_interfaces_before_opening_bus(
    tmp_path: Path, iface: str
) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN2"].enabled = False
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface=iface,
            hardware_channel="0",
            bitrate=500_000,
            fd=True,
            data_bitrate=2_000_000,
        )
    )
    bus_spy = MagicMock(side_effect=AssertionError(f"can.Bus must not open {iface} with fd=True"))
    with patch("macvector.can_bus.manager.can.Bus", bus_spy):
        snap = await coord.start_measurement()
        try:
            assert snap["channels"]["CAN1"]["status"] == "error"
            err = (snap["channels"]["CAN1"]["error_message"] or "").lower()
            assert "can fd is not supported" in err
            assert iface in err
            bus_spy.assert_not_called()
        finally:
            await coord.stop_measurement()


@pytest.mark.asyncio
@pytest.mark.parametrize("iface", ["virtual", "pcan", "udp_multicast", "socketcan"])
async def test_can_fd_allowed_on_supported_interfaces(tmp_path: Path, iface: str) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN2"].enabled = False
    coord.upsert_channel(
        ChannelConfig(
            id="CAN1",
            enabled=True,
            interface=iface,
            hardware_channel="vcan_fd_test" if iface == "virtual" else "PCAN_USBBUS1",
            bitrate=500_000,
            fd=True,
            data_bitrate=2_000_000,
            simulator_profile="none",
        )
    )
    created: list[_FakeBus] = []

    def fake_bus(**kwargs: Any) -> _FakeBus:
        b = _FakeBus(**kwargs)
        created.append(b)
        return b

    with patch("macvector.can_bus.manager.can.Bus", side_effect=fake_bus):
        snap = await coord.start_measurement()
        try:
            assert snap["channels"]["CAN1"]["status"] == "connected"
            assert len(created) == 1
            if iface == "virtual":
                assert created[0].kwargs.get("protocol") == can.CanProtocol.CAN_FD
            else:
                assert created[0].kwargs.get("fd") is True
        finally:
            await coord.stop_measurement()


# ---------------------------------------------------------------------------
# 6. Dropped frames in UI queue counted, exposed, and reset
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ui_stream_queue_drops_counted_exposed_and_reset(tmp_path: Path) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)
    coord.channels["CAN1"].simulator_profile = "none"
    coord.channels["CAN2"].enabled = False

    await coord.start_measurement()
    try:
        q_ws = coord.subscribe_ws()
        for i in range(6002):
            coord._handle_raw_event(
                RawBusEvent(
                    protocol=BusProtocolFamily.CAN,
                    channel="CAN1",
                    timestamp=1000.0 + i * 0.001,
                    direction="Rx",
                    identifier=0x100,
                    payload=b"\x01\x02",
                    is_extended=False,
                ),
                record_to_logger=False,
            )

        assert q_ws.qsize() == 4096
        status = coord.get_status_snapshot()
        assert status["stream_dropped"] == 6002 - 4096
        assert status["recording_dropped"] == 0

        ws_packet = json.loads(coord.build_ws_packet_json("frame_batch", []))
        assert ws_packet["stats"]["stream_dropped"] == 1906
        coord.unsubscribe_ws(q_ws)
    finally:
        await coord.stop_measurement()

    # Persists after stop so user can inspect the completed run
    assert coord.get_status_snapshot()["stream_dropped"] == 1906

    # Resets on next measurement start
    await coord.start_measurement()
    try:
        assert coord.get_status_snapshot()["stream_dropped"] == 0
    finally:
        await coord.stop_measurement()


# ---------------------------------------------------------------------------
# 7. Trace dt separates standard and extended frames with same numeric ID
# ---------------------------------------------------------------------------


def test_trace_dt_separates_standard_and_extended_same_numeric_id(tmp_path: Path) -> None:
    coord = WorkspaceSessionCoordinator(sample_dbc_dir=tmp_path, recordings_dir=tmp_path)

    r1 = coord._emit_processed_frame("CAN1", [], 100.00, "Rx", 0x100, b"\x00", False, False, False, False, None)
    r2 = coord._emit_processed_frame("CAN1", [], 100.01, "Rx", 0x100, b"\x00", True, False, False, False, None)
    r3 = coord._emit_processed_frame("CAN1", [], 100.10, "Rx", 0x100, b"\x00", False, False, False, False, None)
    r4 = coord._emit_processed_frame("CAN1", [], 100.15, "Rx", 0x100, b"\x00", True, False, False, False, None)
    r5 = coord._emit_processed_frame("CAN2", [], 100.12, "Rx", 0x100, b"\x00", False, False, False, False, None)

    assert r1.dt == 0.0
    assert r2.dt == 0.0
    assert r3.dt == pytest.approx(0.10, abs=1e-6)
    assert r4.dt == pytest.approx(0.14, abs=1e-6)
    assert r5.dt == 0.0


# ---------------------------------------------------------------------------
# 8. RX Timing judges measured interval without flapping on normal jitter
# ---------------------------------------------------------------------------


def test_rx_timing_judges_measured_interval_without_jitter_flapping() -> None:
    mon = LiveBusMonitor()

    # 0x110 expected every 10 ms (100 Hz), arriving at 30 Hz (33.33 ms) -> must be "late" even with small age_ms
    t = 10.0
    for _ in range(10):
        mon.record_frame("CAN1", 0x110, False, "Rx", now_mono=t)
        t += 1.0 / 30.0
    last_ts = t - (1.0 / 30.0)
    snap_slow = mon.snapshot(
        running=True,
        channel_active_fn=lambda _: True,
        dbc_cycle_fn=lambda c, i, e: 10.0,
        now_mono=last_ts + 0.004,
    )
    assert snap_slow["messages"][0]["state"] == "late"

    # Recovery back to 100 Hz (10 ms) returns to "ok"
    t = last_ts
    for _ in range(6):
        t += 0.010
        mon.record_frame("CAN1", 0x110, False, "Rx", now_mono=t)
    snap_recovered = mon.snapshot(
        running=True,
        channel_active_fn=lambda _: True,
        dbc_cycle_fn=lambda c, i, e: 10.0,
        now_mono=t + 0.004,
    )
    assert snap_recovered["messages"][0]["state"] == "ok"

    # Normal jitter around 10 ms plus a single isolated 40 ms spike must stay "ok" (no flapping)
    mon_jitter = LiveBusMonitor()
    t = 20.0
    mon_jitter.record_frame("CAN1", 0x111, False, "Rx", now_mono=t)
    for dt_ms in (8.0, 12.0, 9.0, 11.0, 40.0, 10.0, 9.0, 11.0):
        t += dt_ms / 1000.0
        mon_jitter.record_frame("CAN1", 0x111, False, "Rx", now_mono=t)
    snap_jitter = mon_jitter.snapshot(
        running=True,
        channel_active_fn=lambda _: True,
        dbc_cycle_fn=lambda c, i, e: 10.0,
        now_mono=t + 0.005,
    )
    assert snap_jitter["messages"][0]["state"] == "ok"

    # Stalled frame still escalates to "missing"
    snap_missing = mon_jitter.snapshot(
        running=True,
        channel_active_fn=lambda _: True,
        dbc_cycle_fn=lambda c, i, e: 10.0,
        now_mono=t + 0.250,
    )
    assert snap_missing["messages"][0]["state"] == "missing"


# ---------------------------------------------------------------------------
# 9. HardwareInterfaceInfo.supports_fd matches manager CAN FD allowlist
# ---------------------------------------------------------------------------


def test_hardware_interface_info_exposes_supports_fd_from_single_source() -> None:
    import macvector.can_bus.manager as mgr_mod

    assert mgr_mod._CAN_FD_SUPPORTED_INTERFACES is hw_mod.CAN_FD_SUPPORTED_INTERFACES

    infos = hw_mod.discover_hardware_interfaces()
    by_name = {item.interface: item for item in infos}

    for iface in ("virtual", "pcan", "udp_multicast", "socketcan"):
        assert by_name[iface].supports_fd is True, f"Expected supports_fd=True for {iface}"
    for iface in ("gs_usb", "canalystii", "slcan", "iscan"):
        assert by_name[iface].supports_fd is False, f"Expected supports_fd=False for {iface}"


@pytest.mark.parametrize("os_name", ["Linux", "Windows"])
def test_hardware_notes_adapt_to_linux_and_windows_without_brew(
    os_name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(hw_mod.platform, "system", lambda: os_name)
    monkeypatch.setattr(hw_mod, "_detect_serial_ports", lambda: [])
    monkeypatch.setattr(hw_mod, "_detect_channels_safe", lambda iface: [])
    monkeypatch.setattr(hw_mod, "_check_module", lambda name: name in ("serial", "usb", "gs_usb", "canalystii", "msgpack"))
    monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: False)
    monkeypatch.setattr(hw_mod, "_enumerate_gs_usb_devices", lambda: [])
    monkeypatch.setattr(hw_mod, "_enumerate_canalystii_devices", lambda: [])

    # Force PCAN unavailable so we verify the install hint per OS.
    with patch("can.interfaces.pcan.basic.PCANBasic", side_effect=OSError("missing")):
        by_name = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}

    for info in by_name.values():
        assert "brew" not in info.notes.lower(), (os_name, info.interface, info.notes)
        assert "/dev/cu." not in info.notes, (os_name, info.interface, info.notes)

    # macos_supported stays compatible across OSes.
    assert by_name["pcan"].macos_supported is True
    assert by_name["socketcan"].macos_supported is False
    assert by_name["iscan"].macos_supported is False

    if os_name == "Windows":
        assert "COM" in by_name["slcan"].notes
        assert "PCAN-Basic" in by_name["pcan"].notes
        assert "MacCAN" not in by_name["pcan"].title
        assert by_name["socketcan"].driver_available is False
    else:
        assert "/dev/ttyACM0" in by_name["slcan"].notes
        assert "peak_usb" in by_name["pcan"].notes
        assert "SocketCAN" in by_name["pcan"].notes
        assert by_name["socketcan"].driver_available is True

        # With libusb ready on Linux, gs_usb and CANalyst-II include udev permission hints.
        monkeypatch.setattr(hw_mod, "_check_libusb_backend", lambda: True)
        ready_linux = {item.interface: item for item in hw_mod.discover_hardware_interfaces()}
        assert "udev" in ready_linux["gs_usb"].notes.lower()
        assert "udev" in ready_linux["canalystii"].notes.lower()
