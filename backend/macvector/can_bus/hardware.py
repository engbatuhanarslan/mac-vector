"""macOS-compatible python-can hardware & driver discovery.

Explicitly avoids Windows-only Vector XL DLLs and enumerates native macOS
and cross-platform python-can backends:
- virtual (Built-in Virtual CAN + Automotive Traffic Simulator)
- slcan (Serial / USB-CDC LAWICEL, CANable, Cantact via /dev/cu.* on macOS)
- pcan (PEAK-System PCAN-USB via MacCAN PCBUSB dylib on macOS)
- gs_usb (Geschwister Schneider / Candlelight USB CAN via libusb)
- canalystii (Chuangle / ZLG CANalyst-II USB)
- udp_multicast (Zero-driver local/LAN virtual CAN bus over UDP multicast)
- socketcan (Network / Linux bridge / remote socketcand)
- iscan (IXXAT / ESD USB-CAN adapters)
"""

from __future__ import annotations

import ctypes.util
import glob
import importlib.util
import platform
from typing import Any

import can
from serial.tools import list_ports

from ..models import HardwareInterfaceInfo


def _detect_serial_ports() -> list[str]:
    ports: list[str] = []
    try:
        for p in list_ports.comports():
            ports.append(p.device)
    except Exception:
        pass
    if platform.system() == "Darwin":
        for pat in ("/dev/cu.usbmodem*", "/dev/cu.usbserial*", "/dev/tty.usbmodem*"):
            for dev in sorted(glob.glob(pat)):
                if dev not in ports:
                    ports.append(dev)
    return ports


def _check_pcan_driver() -> tuple[bool, list[str], str]:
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
        else:
            note = f"PCAN driver unavailable ({exc}). Install PEAK PCAN-Basic driver."
        return False, [], note

    try:
        detected_cfgs: list[dict[str, Any]] = can.detect_available_configs(interfaces=["pcan"])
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


def _check_module(mod_name: str) -> bool:
    return importlib.util.find_spec(mod_name) is not None


def discover_hardware_interfaces() -> list[HardwareInterfaceInfo]:
    """Probe available macOS-compatible python-can interfaces and hardware channels."""
    serial_ports = _detect_serial_ports()
    pcan_ok, pcan_channels, pcan_note = _check_pcan_driver()
    usb_ok = _check_module("usb")  # pyusb for gs_usb / canalystii

    interfaces: list[HardwareInterfaceInfo] = [
        HardwareInterfaceInfo(
            interface="virtual",
            title="Virtual CAN Bus + Built-in Traffic Simulator",
            macos_supported=True,
            driver_available=True,
            detected_channels=["vcan_bus_1", "vcan_bus_2", "vcan_j1939"],
            notes="Zero-hardware loopback bus with EV Powertrain & SAE J1939 + TP traffic generator",
        ),
        HardwareInterfaceInfo(
            interface="slcan",
            title="SLCAN / LAWICEL USB-Serial (CANable, Cantact, USBtin)",
            macos_supported=True,
            driver_available=True,
            detected_channels=serial_ports or ["/dev/cu.usbmodemCAN0", "/dev/cu.usbserial-0001"],
            notes=(
                f"Detected {len(serial_ports)} serial port(s)"
                if serial_ports
                else "Plug in USB-CDC CAN adapter (/dev/cu.usbmodem*)"
            ),
        ),
        HardwareInterfaceInfo(
            interface="pcan",
            title="PEAK-System PCAN-USB / PCAN-USB FD (MacCAN PCBUSB)",
            macos_supported=True,
            driver_available=pcan_ok,
            detected_channels=pcan_channels,
            notes=pcan_note,
        ),
        HardwareInterfaceInfo(
            interface="gs_usb",
            title="Geschwister Schneider / Candlelight USB CAN (gs_usb)",
            macos_supported=True,
            driver_available=usb_ok,
            detected_channels=["0", "1"],
            notes="Native libusb user-space driver on macOS (Apple Silicon & Intel)"
            if usb_ok
            else "Install pyusb + libusb (`brew install libusb`) to enable gs_usb",
        ),
        HardwareInterfaceInfo(
            interface="canalystii",
            title="CANalyst-II Dual-Channel USB CAN",
            macos_supported=True,
            driver_available=_check_module("canalystii") or usb_ok,
            detected_channels=["0", "1"],
            notes="Cross-platform USB user-space driver for dual-channel CANalyst-II",
        ),
        HardwareInterfaceInfo(
            interface="udp_multicast",
            title="UDP Multicast CAN Bridge (Local / Network Bus)",
            macos_supported=True,
            driver_available=True,
            detected_channels=["239.74.163.2", "239.74.163.3"],
            notes="macOS-native IPv4/IPv6 multicast bus for inter-process & remote ECU simulation",
        ),
        HardwareInterfaceInfo(
            interface="socketcan",
            title="SocketCAN (Linux / VM Bridge / Container)",
            macos_supported=False,
            driver_available=(platform.system() == "Linux"),
            detected_channels=["can0", "vcan0"],
            notes="Available when connected to Linux SocketCAN bridge or container",
        ),
        HardwareInterfaceInfo(
            interface="iscan",
            title="esd / IXXAT USB-CAN (iscan)",
            macos_supported=True,
            driver_available=(ctypes.util.find_library("ntcan") is not None),
            detected_channels=["0", "1"],
            notes="Requires vendor NTCAN shared library",
        ),
    ]

    # Try python-can's detect_available_configs safely for virtual/udp_multicast enrichment
    try:
        detected: list[dict[str, Any]] = can.detect_available_configs(interfaces=["virtual"])
        for cfg in detected:
            ch = str(cfg.get("channel", ""))
            if ch and ch not in interfaces[0].detected_channels:
                interfaces[0].detected_channels.append(ch)
    except Exception:
        pass

    return interfaces
