#!/usr/bin/env python3
"""Structural verifier for packaged MacVector.app bundles (Apple Silicon & Intel)."""

from __future__ import annotations

from pathlib import Path
import plistlib
import sys


def verify_bundle(app_dir: Path) -> None:
    print(f"Inspecting bundle: {app_dir}")
    contents = app_dir / "Contents"
    info_plist = contents / "Info.plist"
    macos_bin = contents / "MacOS" / "MacVector"
    resources = contents / "Resources"

    assert info_plist.exists(), f"Missing Info.plist at {info_plist}"
    assert macos_bin.exists(), f"Missing Mach-O main binary at {macos_bin}"
    assert resources.exists(), f"Missing Resources directory at {resources}"

    with info_plist.open("rb") as f:
        plist = plistlib.load(f)

    assert plist.get("CFBundleIdentifier") == "com.macvector.automotive.analyzer"
    assert plist.get("CFBundleName") == "MacVector"

    icon_name = plist.get("CFBundleIconFile")
    assert icon_name, "Missing CFBundleIconFile"
    icon = resources / Path(icon_name).with_suffix(".icns")
    expected = Path(__file__).resolve().parents[1] / "assets/mac/MacVector.icns"
    assert icon.read_bytes() == expected.read_bytes(), f"Unexpected app icon: {icon}"

    ev_dbc = resources / "sample_dbc" / "powertrain_ev.dbc"
    j1939_dbc = resources / "sample_dbc" / "j1939_heavy_duty.dbc"
    engine_bin = resources / "backend" / "macvector-engine" / "macvector-engine"
    assert ev_dbc.exists(), f"Missing bundled sample DBC: {ev_dbc}"
    assert j1939_dbc.exists(), f"Missing bundled J1939 DBC: {j1939_dbc}"
    assert engine_bin.exists(), f"Missing bundled PyInstaller Python CAN engine: {engine_bin}"

    # Verify Mach-O magic bytes on main macOS executable
    magic = macos_bin.read_bytes()[:4]
    valid_macho = {
        b"\xcf\xfa\xed\xfe",  # MH_MAGIC_64 (arm64 / x86_64 little-endian)
        b"\xfe\xed\xfa\xcf",
        b"\xca\xfe\xba\xbe",  # FAT_MAGIC (universal binary)
        b"\xbe\xba\xfe\xca",
    }
    assert magic in valid_macho, f"Unexpected executable magic header: {magic.hex()}"
    print(
        f"  ✓ Valid macOS .app bundle: {app_dir.parent.name}/{app_dir.name} "
        f"(BundleID={plist['CFBundleIdentifier']}, Mach-O={magic.hex()})"
    )


def main() -> int:
    root = Path(__file__).resolve().parents[1]
    release_dir = root / "release"
    bundles = sorted(release_dir.glob("mac*/MacVector.app"))
    if not bundles:
        print(f"ERROR: No MacVector.app bundles found under {release_dir}", file=sys.stderr)
        return 1
    for b in bundles:
        verify_bundle(b)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
