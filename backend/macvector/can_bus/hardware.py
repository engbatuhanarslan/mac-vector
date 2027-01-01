"""macOS-compatible python-can hardware & driver discovery.

Explicitly avoids Windows-only Vector XL DLLs and enumerates native macOS
and cross-platform python-can backends:
- virtual (Built-in Virtual CAN + Automotive Traffic Simulator)
- slcan (Serial / USB-CDC LAWICEL, CANable, Cantact via /dev/cu.* on macOS)
- pcan (PEAK-System PCAN-USB via MacCAN PCBUSB dylib on macOS)
- gs_usb (Geschwister Schneider / Candlelight USB CAN via libusb)
- canalystii (Chuangle / ZLG CANalyst-II USB via libusb)
- udp_multicast (Zero-driver local/LAN virtual CAN bus over UDP multicast)
- socketcan (Network / Linux bridge / remote socketcand)
- iscan (Thorsis Technologies isCAN, Windows/Linux only)
"""

from __future__ import annotations

from concurrent.futures import Future, TimeoutError as FutureTimeoutError
import ctypes.util
import glob
import importlib.util
import platform
import threading
from typing import Any

import can
from serial.tools import list_ports

from ..models import HardwareInterfaceInfo
from .pcan_driver import PCAN_DRIVER

PCAN_SCAN_TIMEOUT_S = 5.0

_pcan_scan_lock = threading.Lock()
_pcan_scan: Future[tuple[bool, list[str], str]] | None = None

CAN_FD_SUPPORTED_INTERFACES = frozenset({"virtual", "pcan", "udp_multicast", "socketcan"})

_EXCLUDED_SERIAL_TOKENS = (
    "bluetooth",
    "bthenum",
    "rfcomm",
    "debug-console",
    "wlan-debug",
)

_DARWIN_USB_SERIAL_TOKENS = (
    "usbmodem",
    "usbserial",
    "slab_usbtouart",
    "wchusbserial",
)


def _is_usable_serial_port(port: Any, sys_name: str | None = None) -> bool:
    """Return True if a serial port info object represents a real (non-Bluetooth) serial adapter."""
    device = str(getattr(port, "device", "") or "")
    if not device:
        return False
    desc = str(getattr(port, "description", "") or "")
    hwid = str(getattr(port, "hwid", "") or "")
    combined = f"{device} {desc} {hwid}".lower()
    if any(tok in combined for tok in _EXCLUDED_SERIAL_TOKENS):
        return False

    os_name = platform.system() if sys_name is None else sys_name
    if os_name == "Darwin":
        # macOS exposes paired Bluetooth SPP devices as /dev/cu.<DeviceName> with
        # vid=None and hwid='n/a' (often without 'bluetooth' in the name). Keep
        # real USB-serial adapters via USB VID, USB HWID, or standard USB device names.
        vid = getattr(port, "vid", None)
        dev_lower = device.lower()
        has_usb_id = vid is not None or "usb" in hwid.lower()
        has_usb_name = any(tok in dev_lower for tok in _DARWIN_USB_SERIAL_TOKENS)
        return has_usb_id or has_usb_name

    return True


def _detect_serial_ports() -> list[str]:
    sys_name = platform.system()
    ports: list[str] = []
    try:
        for p in list_ports.comports():
            if _is_usable_serial_port(p, sys_name=sys_name):
                dev = str(p.device)
                if dev not in ports:
                    ports.append(dev)
    except Exception:
        pass
    if sys_name == "Darwin":
        for pat in (
            "/dev/cu.usbmodem*",
            "/dev/cu.usbserial*",
            "/dev/cu.SLAB_USBtoUART*",
            "/dev/cu.wchusbserial*",
        ):
            for dev in sorted(glob.glob(pat)):
                if dev not in ports:
                    ports.append(dev)
    return ports


def _missing_libusb_hint(sys_name: str) -> str:
    if sys_name == "Darwin":
        return "native libusb library (`brew install libusb` on macOS)"
    if sys_name == "Windows":
        return "native libusb library (install a libusb-1.0 DLL and WinUSB driver)"
    return "native libusb library (install libusb-1.0 from your distribution package manager)"


def _check_pcan_driver() -> tuple[bool, list[str], str]:
    """Starts the driver. Call it on the driver thread only, see _scan_pcan_driver()."""
    sys_name = platform.system()
    try:
        from can.interfaces.pcan.basic import PCANBasic

        PCANBasic()
    except Exception as exc:
        if sys_name == "Darwin":
            note = (
                f"PCAN driver unavailable ({exc}). "
                "Install MacCAN PCBUSB (libPCBUSB.dylib) for PEAK PCAN-USB on macOS."
            )
        elif sys_name == "Windows":
            note = (
                f"PCAN driver unavailable ({exc}). "
                "Install PEAK PCAN-Basic (PCANBasic.dll) and the PEAK Windows driver."
            )
        else:
            note = (
                f"PCAN driver unavailable ({exc}). "
                "On Linux, use the mainline kernel peak_usb driver via SocketCAN, "
                "or install PEAK's chardev driver and libpcanbasic."
            )
        return False, [], note

    try:
        # Not can.detect_available_configs(): it uses a thread of its own and leaves that running
        # after 5 s, so the next driver call could overlap with it.
        from can.interfaces.pcan.pcan import PcanBus

        detected_cfgs: list[dict[str, Any]] = list(PcanBus._detect_available_configs())
    except Exception as exc:
        return True, [], f"PCAN driver loaded, but channel discovery failed ({exc})."

    channels: list[str] = []
    for cfg in detected_cfgs:
        ch = str(cfg.get("channel", "")).strip()
        if ch and ch not in channels:
            channels.append(ch)

    if channels:
        note = f"PCAN driver loaded; detected {len(channels)} channel(s): {', '.join(channels)}."
    else:
        note = (
            "PCAN driver loaded, but no PEAK CAN channels detected. "
            "Connect a PCAN adapter and ensure it is not exclusively opened by another app."
        )
    return True, channels, note


def _scan_pcan_driver() -> tuple[bool, list[str], str]:
    """Run _check_pcan_driver on the driver thread. Scans that overlap share one check."""
    global _pcan_scan
    with _pcan_scan_lock:
        if _pcan_scan is None or _pcan_scan.done():
            _pcan_scan = PCAN_DRIVER.submit(lambda: _check_pcan_driver())
        scan = _pcan_scan
    try:
        return scan.result(timeout=PCAN_SCAN_TIMEOUT_S)
    except FutureTimeoutError:
        return False, [], (
            f"The PCAN driver did not answer within {PCAN_SCAN_TIMEOUT_S:g} s. "
            "Reconnect the adapter and scan again. If this does not help, restart MacVector."
        )


def _check_module(mod_name: str) -> bool:
    return importlib.util.find_spec(mod_name) is not None


def _check_libusb_backend() -> bool:
    """Return True if pyusb can load a native libusb/openusb backend."""
    if not _check_module("usb"):
        return False
    try:
        from usb.backend import libusb0, libusb1, openusb
    except Exception:
        return False

    for backend_mod in (libusb1, libusb0, openusb):
        try:
            if backend_mod.get_backend() is not None:
                return True
        except Exception:
            continue
    return False


def _detect_channels_safe(interface: str) -> list[str]:
    channels: list[str] = []
    try:
        detected: list[dict[str, Any]] = can.detect_available_configs(interfaces=[interface])
        for cfg in detected:
            ch = str(cfg.get("channel", "")).strip()
            if ch and ch not in channels:
                channels.append(ch)
    except Exception:
        pass
    return channels


def _enumerate_gs_usb_devices() -> list[Any]:
    """Enumerate attached gs_usb USB devices without opening or claiming them."""
    import usb.core
    from gs_usb.gs_usb import GsUsb

    return list(usb.core.find(find_all=True, custom_match=GsUsb.is_gs_usb_device) or [])


def _enumerate_canalystii_devices() -> list[Any]:
    """Enumerate attached CANalyst-II USB devices without opening or claiming them."""
    import usb.core
    from canalystii.protocol import USB_ID_PRODUCT, USB_ID_VENDOR

    return list(
        usb.core.find(find_all=True, idVendor=USB_ID_VENDOR, idProduct=USB_ID_PRODUCT) or []
    )


def _check_gs_usb() -> tuple[bool, list[str], str]:
    sys_name = platform.system()
    pyusb_ok = _check_module("usb")
    gs_usb_ok = _check_module("gs_usb")
    libusb_ok = _check_libusb_backend() if pyusb_ok else False

    missing: list[str] = []
    if not pyusb_ok:
        missing.append("Python package 'pyusb'")
    if not gs_usb_ok:
        missing.append("Python package 'gs-usb'")
    if not libusb_ok:
        missing.append(_missing_libusb_hint(sys_name))

    if missing:
        return False, [], f"gs_usb unavailable: missing {', '.join(missing)}."

    try:
        devices = _enumerate_gs_usb_devices()
    except Exception as exc:
        udev_hint = " On Linux, check udev permissions for non-root USB access." if sys_name == "Linux" else ""
        return True, [], f"gs_usb driver ready, but USB device scan failed ({exc}).{udev_hint}"

    channels = [str(idx) for idx in range(len(devices))]
    if channels:
        note = f"gs_usb driver ready; detected {len(channels)} device(s): {', '.join(channels)}."
    elif sys_name == "Linux":
        note = (
            "gs_usb driver ready (pyusb + gs-usb + libusb); no gs_usb adapter detected. "
            "On Linux, check udev permissions for non-root USB access, or use the kernel gs_usb driver via SocketCAN."
        )
    else:
        note = "gs_usb driver ready (pyusb + gs-usb + libusb); no gs_usb adapter detected."
    return True, channels, note


def _check_canalystii() -> tuple[bool, list[str], str]:
    sys_name = platform.system()
    canalystii_ok = _check_module("canalystii")
    pyusb_ok = _check_module("usb")
    libusb_ok = _check_libusb_backend() if pyusb_ok else False

    missing: list[str] = []
    if not canalystii_ok:
        missing.append("Python package 'canalystii'")
    if not pyusb_ok:
        missing.append("Python package 'pyusb'")
    if not libusb_ok:
        missing.append(_missing_libusb_hint(sys_name))

    if missing:
        return False, [], f"CANalyst-II unavailable: missing {', '.join(missing)}."

    try:
        devices = _enumerate_canalystii_devices()
    except Exception as exc:
        udev_hint = " On Linux, check udev permissions for non-root USB access." if sys_name == "Linux" else ""
        return True, [], f"CANalyst-II driver ready, but USB device scan failed ({exc}).{udev_hint}"

    count = len(devices)
    if count == 0:
        if sys_name == "Linux":
            return (
                True,
                [],
                "CANalyst-II driver ready (canalystii + pyusb + libusb); no CANalyst-II adapter detected. "
                "On Linux, check udev permissions for non-root USB access.",
            )
        return (
            True,
            [],
            "CANalyst-II driver ready (canalystii + pyusb + libusb); no CANalyst-II adapter detected.",
        )

    # CANalystIIBus takes CAN channel numbers ("0", "1") on device 0; connect() has no device selector.
    channels = ["0", "1"]
    if count == 1:
        note = "CANalyst-II driver ready; detected 1 adapter (device 0, CAN channels 0 and 1)."
    else:
        note = (
            f"CANalyst-II driver ready; detected {count} adapters, but only device 0 "
            "(CAN channels 0 and 1) can be selected because multi-device selection is not supported."
        )
    return True, channels, note


def _check_udp_multicast() -> tuple[bool, list[str], str]:
    if not _check_module("msgpack"):
        return False, [], "UDP Multicast unavailable: missing Python package 'msgpack'."
    channels = ["239.74.163.2", "239.74.163.3"]
    return (
        True,
        channels,
        "IPv4/IPv6 multicast bus for inter-process & remote ECU simulation (msgpack ready).",
    )


def _check_iscan() -> tuple[bool, str]:
    sys_name = platform.system()
    if sys_name == "Darwin":
        return (
            False,
            "Thorsis isCAN driver (iscandrv) is not supported on macOS (Windows/Linux only).",
        )
    if ctypes.util.find_library("iscandrv") is not None:
        return True, "Thorsis isCAN driver library (iscandrv) found."
    return False, "Thorsis isCAN unavailable: missing vendor 'iscandrv' shared library."


def discover_hardware_interfaces() -> list[HardwareInterfaceInfo]:
    """Probe available macOS-compatible python-can interfaces and hardware channels."""
    sys_name = platform.system()
    serial_ok = _check_module("serial")
    serial_ports = _detect_serial_ports() if serial_ok else []
    pcan_ok, pcan_channels, pcan_note = _scan_pcan_driver()
    gs_usb_ok, gs_usb_channels, gs_usb_note = _check_gs_usb()
    canalystii_ok, canalystii_channels, canalystii_note = _check_canalystii()
    udp_ok, udp_channels, udp_note = _check_udp_multicast()
    iscan_ok, iscan_note = _check_iscan()
    socketcan_ok = sys_name == "Linux"
    socketcan_channels = _detect_channels_safe("socketcan") if socketcan_ok else []

    if not serial_ok:
        slcan_note = "SLCAN unavailable: missing Python package 'pyserial'."
    elif serial_ports:
        slcan_note = f"Detected {len(serial_ports)} USB serial port(s)."
    elif sys_name == "Windows":
        slcan_note = "No USB serial CAN adapters detected. Plug in a USB-CDC adapter (for example COM3)."
    elif sys_name == "Linux":
        slcan_note = (
            "No USB serial CAN adapters detected. Plug in a USB-CDC adapter "
            "(for example /dev/ttyACM0 or /dev/ttyUSB0)."
        )
    else:
        slcan_note = "No USB serial CAN adapters detected. Plug in a USB-CDC adapter (/dev/cu.usbmodem*)."

    pcan_title = (
        "PEAK-System PCAN-USB / PCAN-USB FD (MacCAN PCBUSB)"
        if sys_name == "Darwin"
        else "PEAK-System PCAN-USB / PCAN-USB FD (PCAN-Basic)"
        if sys_name == "Windows"
        else "PEAK-System PCAN-USB / PCAN-USB FD"
    )

    socketcan_note = (
        "Linux SocketCAN interface available (kernel CAN drivers such as vcan, peak_usb, and gs_usb)."
        if socketcan_ok
        else (
            "SocketCAN is Linux-only and not supported on Windows."
            if sys_name == "Windows"
            else "SocketCAN is Linux-only and not natively supported on macOS."
        )
    )

    interfaces: list[HardwareInterfaceInfo] = [
        HardwareInterfaceInfo(
            interface="virtual",
            title="Virtual CAN Bus + Built-in Traffic Simulator",
            macos_supported=True,
            driver_available=True,
            supports_fd="virtual" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=["vcan_bus_1", "vcan_bus_2", "vcan_j1939"],
            notes="Zero-hardware loopback bus with EV Powertrain & SAE J1939 + TP traffic generator",
        ),
        HardwareInterfaceInfo(
            interface="slcan",
            title="SLCAN / LAWICEL USB-Serial (CANable, Cantact, USBtin)",
            macos_supported=True,
            driver_available=serial_ok,
            supports_fd="slcan" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=serial_ports,
            notes=slcan_note,
        ),
        HardwareInterfaceInfo(
            interface="pcan",
            title=pcan_title,
            macos_supported=True,
            driver_available=pcan_ok,
            supports_fd="pcan" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=pcan_channels,
            notes=pcan_note,
        ),
        HardwareInterfaceInfo(
            interface="gs_usb",
            title="Geschwister Schneider / Candlelight USB CAN (gs_usb)",
            macos_supported=True,
            driver_available=gs_usb_ok,
            supports_fd="gs_usb" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=gs_usb_channels,
            notes=gs_usb_note,
        ),
        HardwareInterfaceInfo(
            interface="canalystii",
            title="CANalyst-II Dual-Channel USB CAN",
            macos_supported=True,
            driver_available=canalystii_ok,
            supports_fd="canalystii" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=canalystii_channels,
            notes=canalystii_note,
        ),
        HardwareInterfaceInfo(
            interface="udp_multicast",
            title="UDP Multicast CAN Bridge (Local / Network Bus)",
            macos_supported=True,
            driver_available=udp_ok,
            supports_fd="udp_multicast" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=udp_channels,
            notes=udp_note,
        ),
        HardwareInterfaceInfo(
            interface="socketcan",
            title="SocketCAN (Linux / VM Bridge / Container)",
            macos_supported=False,
            driver_available=socketcan_ok,
            supports_fd="socketcan" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=socketcan_channels,
            notes=socketcan_note,
        ),
        HardwareInterfaceInfo(
            interface="iscan",
            title="Thorsis isCAN (iscan)",
            macos_supported=False,
            driver_available=iscan_ok,
            supports_fd="iscan" in CAN_FD_SUPPORTED_INTERFACES,
            detected_channels=[],
            notes=iscan_note,
        ),
    ]

    # Enrich built-in virtual channels from python-can if any active virtual channels exist
    for ch in _detect_channels_safe("virtual"):
        if ch not in interfaces[0].detected_channels:
            interfaces[0].detected_channels.append(ch)

    return interfaces
