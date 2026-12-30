#!/usr/bin/env python3
"""Deterministic local fixture sender for MacVector ETS2 telemetry (#1302-#1304).

Sends explicitly marked ``"fixture": true`` JSON datagrams over the local user-private
Unix-domain datagram socket (AF_UNIX, SOCK_DGRAM). Requires no ETS2 installation or Rosetta 2.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import time
from typing import Any

PROTOCOL_VERSION = 1
EXPECTED_SOURCE = "eut2"
SOCKET_FILENAME = "telemetry.sock"

SCENARIOS = ("drive", "reverse", "missing", "pause", "timer_restart", "all")


def default_socket_path() -> Path:
    uid = os.getuid() if hasattr(os, "getuid") else 0
    return Path(tempfile.gettempdir()) / f"macvector-ets2-{uid}" / SOCKET_FILENAME


def _make_packet(
    *,
    sequence: int,
    paused_simulation_us: int,
    rpm: float | None,
    speed_mps: float | None,
    paused: bool = False,
    timer_restart: bool = False,
) -> dict[str, Any]:
    return {
        "version": PROTOCOL_VERSION,
        "source": EXPECTED_SOURCE,
        "sequence": sequence,
        "paused_simulation_us": paused_simulation_us,
        "timer_restart": timer_restart,
        "paused": paused,
        "rpm": rpm,
        "speed_mps": speed_mps,
        "fixture": True,
    }


def build_scenario_packets(scenario: str) -> list[dict[str, Any]]:
    """Build deterministic fixture packets for a named scenario."""
    if scenario == "drive":
        return [
            _make_packet(sequence=1, paused_simulation_us=1_000_000, rpm=700.0, speed_mps=0.0),
            _make_packet(sequence=2, paused_simulation_us=1_050_000, rpm=1250.0, speed_mps=5.0),
            _make_packet(sequence=3, paused_simulation_us=1_100_000, rpm=1550.0, speed_mps=15.0),
            _make_packet(sequence=4, paused_simulation_us=1_150_000, rpm=1400.0, speed_mps=22.222),
        ]
    if scenario == "reverse":
        return [
            _make_packet(sequence=1, paused_simulation_us=2_000_000, rpm=650.0, speed_mps=0.0),
            _make_packet(sequence=2, paused_simulation_us=2_050_000, rpm=920.0, speed_mps=-1.5),
            _make_packet(sequence=3, paused_simulation_us=2_100_000, rpm=1050.0, speed_mps=-2.5),
            _make_packet(sequence=4, paused_simulation_us=2_150_000, rpm=650.0, speed_mps=0.0),
        ]
    if scenario == "missing":
        return [
            _make_packet(sequence=1, paused_simulation_us=3_000_000, rpm=None, speed_mps=10.0),
            _make_packet(sequence=2, paused_simulation_us=3_050_000, rpm=1350.0, speed_mps=None),
            _make_packet(sequence=3, paused_simulation_us=3_100_000, rpm=None, speed_mps=None),
        ]
    if scenario == "pause":
        return [
            _make_packet(sequence=1, paused_simulation_us=4_000_000, rpm=1450.0, speed_mps=18.0, paused=False),
            _make_packet(sequence=2, paused_simulation_us=4_050_000, rpm=1450.0, speed_mps=18.0, paused=True),
            _make_packet(sequence=3, paused_simulation_us=4_050_000, rpm=1450.0, speed_mps=18.0, paused=True),
            _make_packet(sequence=4, paused_simulation_us=4_100_000, rpm=1500.0, speed_mps=19.0, paused=False),
        ]
    if scenario == "timer_restart":
        return [
            _make_packet(sequence=10, paused_simulation_us=5_000_000, rpm=1300.0, speed_mps=12.0),
            _make_packet(sequence=11, paused_simulation_us=5_050_000, rpm=1350.0, speed_mps=12.5),
            _make_packet(
                sequence=0,
                paused_simulation_us=100_000,
                rpm=680.0,
                speed_mps=0.0,
                timer_restart=True,
            ),
            _make_packet(sequence=1, paused_simulation_us=150_000, rpm=1100.0, speed_mps=4.0),
        ]
    if scenario == "all":
        combined: list[dict[str, Any]] = []
        seq = 1
        sim_us = 1_000_000
        for name in ("drive", "reverse", "missing", "pause"):
            for pkt in build_scenario_packets(name):
                item = dict(pkt)
                item["sequence"] = seq
                if not item["paused"]:
                    sim_us += 50_000
                item["paused_simulation_us"] = sim_us
                combined.append(item)
                seq += 1
        for pkt in build_scenario_packets("timer_restart")[2:]:
            combined.append(dict(pkt))
        return combined
    raise ValueError(f"Unknown scenario {scenario!r}; expected one of {', '.join(SCENARIOS)}")


def send_scenario(
    socket_path: Path,
    scenario: str,
    *,
    interval_ms: float = 50.0,
) -> int:
    """Send all fixture datagrams for ``scenario`` to ``socket_path``. Returns count sent."""
    if interval_ms < 0:
        raise ValueError("interval_ms must be non-negative")
    packets = build_scenario_packets(scenario)
    sent = 0
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        for idx, pkt in enumerate(packets):
            encoded = json.dumps(pkt, separators=(",", ":")).encode("utf-8")
            sock.sendto(encoded, str(socket_path))
            sent += 1
            if interval_ms > 0 and idx + 1 < len(packets):
                time.sleep(interval_ms / 1000.0)
    return sent


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Send deterministic ETS2 telemetry fixture datagrams over local AF_UNIX SOCK_DGRAM."
    )
    parser.add_argument(
        "--socket",
        type=Path,
        default=default_socket_path(),
        help="Path to the MacVector ETS2 Unix-domain datagram socket.",
    )
    parser.add_argument(
        "--scenario",
        choices=SCENARIOS,
        default="drive",
        help="Deterministic fixture scenario to transmit (default: drive).",
    )
    parser.add_argument(
        "--interval-ms",
        type=float,
        default=50.0,
        help="Delay in milliseconds between datagrams (default: 50.0).",
    )
    args = parser.parse_args(argv)
    try:
        count = send_scenario(args.socket, args.scenario, interval_ms=args.interval_ms)
    except OSError as exc:
        print(f"Failed to send ETS2 fixture datagrams to {args.socket}: {exc}", file=sys.stderr)
        return 1
    print(f"Sent {count} ETS2 fixture datagrams ({args.scenario}) to {args.socket}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
