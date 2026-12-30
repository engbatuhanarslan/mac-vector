#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# MacVector — Reproducible Standalone macOS .app, .dmg & Signed Update Packager
# Supports Apple Silicon (arm64) and Intel (x86_64) macOS builds.
# Automatically signs, notarizes, and staples when Apple Developer secrets are
# configured; cleanly falls back to unsigned builds otherwise.
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

HOST_OS="$(uname -s)"
TARGET_ARCH="${MACVECTOR_ARCH:-all}" # arm64 | x64 | all
BUILD_DMG="${MACVECTOR_DMG:-auto}"   # 1 | 0 | auto
APP_VERSION="$(node -p "require('./package.json').version")"

SIGNING_ENABLED=0
if [ -n "${CSC_LINK:-}" ] && [ -n "${CSC_KEY_PASSWORD:-}" ] && [ "${MACVECTOR_ALLOW_UNSIGNED:-0}" != "1" ]; then
  SIGNING_ENABLED=1
fi

NOTARIZE_ENABLED=0
if [ "$SIGNING_ENABLED" = "1" ] && [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  NOTARIZE_ENABLED=1
fi

echo "==> Build mode: version=v${APP_VERSION}, arch=${TARGET_ARCH}, signing=${SIGNING_ENABLED}, notarization=${NOTARIZE_ENABLED}"

echo "==> [1/5] Building Frontend Production Assets (Vite + TypeScript)..."
npm --prefix frontend install --no-audit --no-fund
npm --prefix frontend run build

echo "==> [2/5] Bundling Standalone Python CAN & J1939 Runtime (PyInstaller)..."
if [ ! -d "backend/.venv" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv backend/.venv
    uv pip install --python backend/.venv/bin/python -e "backend[dev]"
  else
    python3 -m venv backend/.venv
    backend/.venv/bin/pip install -e "backend[dev]"
  fi
fi

backend/.venv/bin/pyinstaller \
  --noconfirm \
  --clean \
  --onedir \
  --name macvector-engine \
  --distpath backend/dist \
  --workpath backend/build \
  --specpath backend \
  --collect-data macvector.vss \
  --hidden-import can.interfaces.virtual \
  --hidden-import can.interfaces.slcan \
  --hidden-import can.interfaces.pcan \
  --hidden-import can.interfaces.gs_usb \
  --hidden-import can.interfaces.canalystii \
  --hidden-import can.interfaces.udp_multicast \
  --hidden-import can.interfaces.socketcan \
  --hidden-import can.interfaces.iscan \
  --hidden-import uvicorn.logging \
  --hidden-import uvicorn.loops.auto \
  --hidden-import uvicorn.protocols.http.auto \
  --hidden-import uvicorn.protocols.websockets.auto \
  --hidden-import uvicorn.lifespan.on \
  backend/macvector_server.py

echo "==> [3/5] Installing Electron & Packaging MacVector.app..."
npm install --no-audit --no-fund

ARCH_FLAGS=(--arm64 --x64)
if [ "$TARGET_ARCH" = "arm64" ]; then
  ARCH_FLAGS=(--arm64)
elif [ "$TARGET_ARCH" = "x64" ]; then
  ARCH_FLAGS=(--x64)
fi

SIGN_FLAGS=()
if [ "$SIGNING_ENABLED" = "1" ]; then
  export CSC_IDENTITY_AUTO_DISCOVERY=true
else
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  SIGN_FLAGS=(-c.mac.identity=null)
fi

# The workflow uploads build artifacts separately. Never publish a draft release here.
if [ "$HOST_OS" = "Darwin" ] && [ "$BUILD_DMG" != "0" ]; then
  npx electron-builder --mac dir dmg zip "${ARCH_FLAGS[@]}" "${SIGN_FLAGS[@]}" --publish never
else
  # On non-macOS hosts (or when DMG=0), build unpacked MacVector.app bundle directories
  npx electron-builder --mac dir "${ARCH_FLAGS[@]}" "${SIGN_FLAGS[@]}" --publish never
fi

if [ "$HOST_OS" = "Darwin" ] && [ "$SIGNING_ENABLED" = "1" ]; then
  echo "==> [4/5] Verifying Developer ID Signatures & Notarization..."
  for app_bundle in release/mac*/MacVector.app; do
    [ -d "$app_bundle" ] || continue
    echo "Verifying codesign for $app_bundle"
    codesign --verify --deep --strict --verbose=2 "$app_bundle"
  done

  if [ "$NOTARIZE_ENABLED" = "1" ]; then
    for arch in arm64 x64; do
      zip_file="release/MacVector-${APP_VERSION}-${arch}.zip"
      dmg_file="release/MacVector-${APP_VERSION}-${arch}.dmg"
      app_dir="release/mac-${arch}/MacVector.app"
      if [ "$arch" = "x64" ] && [ ! -d "$app_dir" ] && [ -d "release/mac/MacVector.app" ]; then
        app_dir="release/mac/MacVector.app"
      fi

      if [ -f "$zip_file" ] && [ -d "$app_dir" ]; then
        echo "Submitting $zip_file for Apple notarization..."
        xcrun notarytool submit "$zip_file" \
          --apple-id "$APPLE_ID" \
          --password "$APPLE_APP_SPECIFIC_PASSWORD" \
          --team-id "$APPLE_TEAM_ID" \
          --wait
        xcrun stapler staple "$app_dir"
        rm -f "$zip_file"
        ditto -c -k --sequesterRsrc --keepParent "$app_dir" "$zip_file"
        spctl --assess --type execute --verbose=2 "$app_dir"
      fi

      if [ -f "$dmg_file" ]; then
        echo "Submitting $dmg_file for Apple notarization..."
        xcrun notarytool submit "$dmg_file" \
          --apple-id "$APPLE_ID" \
          --password "$APPLE_APP_SPECIFIC_PASSWORD" \
          --team-id "$APPLE_TEAM_ID" \
          --wait
        xcrun stapler staple "$dmg_file"
      fi
    done
  else
    echo "Skipping Apple notarization (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not all set)."
  fi
else
  echo "==> [4/5] Unsigned build mode (skipping Developer ID codesign & notarization)."
fi

echo "==> [5/5] Generating Update Manifests & Verifying MacVector.app Bundle Integrity..."
for arch in arm64 x64; do
  zip_file="release/MacVector-${APP_VERSION}-${arch}.zip"
  dmg_file="release/MacVector-${APP_VERSION}-${arch}.dmg"
  if [ -f "$zip_file" ]; then
    manifest_args=(
      --version "$APP_VERSION"
      --arch "$arch"
      --zip "$zip_file"
      --out-dir release
    )
    if [ -f "$dmg_file" ]; then
      manifest_args+=(--dmg "$dmg_file")
    fi
    node scripts/generate_update_manifest.cjs "${manifest_args[@]}"
  fi
done

backend/.venv/bin/python scripts/verify_app_bundle.py

echo "✅ MacVector macOS .app bundle build complete! Output in: $ROOT_DIR/release/"
