#!/usr/bin/env bash
# Run on macOS after scripts/generate_macos_icon.sh. Uses the same artwork.
set -euo pipefail
cd "$(dirname "$0")/.."

master="assets/mac/MacVector.iconset/icon_512x512@2x.png"
mkdir -p assets/linux/icons assets/win
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for size in 16 24 32 48 64 128 256 512; do
  sips -z "$size" "$size" "$master" --out "$work/$size.png" >/dev/null
done
for size in 16 32 48 64 128 256 512; do
  cp "$work/$size.png" "assets/linux/icons/${size}x${size}.png"
done

# An .ico file is a small directory followed by PNG images.
python3 - "$work" assets/win/MacVector.ico <<'PY'
from pathlib import Path
import struct
import sys

work, output = Path(sys.argv[1]), Path(sys.argv[2])
sizes = (16, 24, 32, 48, 64, 128, 256)
images = [(work / f"{size}.png").read_bytes() for size in sizes]
offset = 6 + 16 * len(sizes)
directory = struct.pack("<HHH", 0, 1, len(sizes))
for size, image in zip(sizes, images):
    # 256 is stored as 0.
    directory += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset)
    offset += len(image)
output.write_bytes(directory + b"".join(images))
PY
