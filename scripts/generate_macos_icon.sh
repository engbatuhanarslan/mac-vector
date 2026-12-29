#!/usr/bin/env bash
# Run on macOS after updating the approved SVG.
set -euo pipefail
cd "$(dirname "$0")/.."

output=assets/mac
icons="$output/MacVector.iconset"
mkdir -p "$icons"
master="$icons/icon_512x512@2x.png"
sips -s format png docs/assets/macvector-icon.svg --out "$master" >/dev/null

for size in 16 32 128 256 512; do
  for scale in 1 2; do
    pixels=$((size * scale))
    suffix=""
    if [[ $scale == 2 ]]; then suffix="@2x"; fi
    file="$icons/icon_${size}x${size}${suffix}.png"
    if [[ "$file" != "$master" ]]; then
      sips -z "$pixels" "$pixels" "$master" --out "$file" >/dev/null
    fi
  done
done
iconutil -c icns "$icons" -o "$output/MacVector.icns"
