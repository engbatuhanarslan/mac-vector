#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# MacVector — Reproducible Standalone macOS .app (& optional .dmg) Packager
# Supports Apple Silicon (arm64) and Intel (x86_64) macOS builds.
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

HOST_OS="$(uname -s)"
TARGET_ARCH="${MACVECTOR_ARCH:-all}" # arm64 | x64 | all
BUILD_DMG="${MACVECTOR_DMG:-auto}"   # 1 | 0 | auto

echo "==> [1/4] Building Frontend Production Assets (Vite + TypeScript)..."
npm --prefix frontend install --no-audit --no-fund
npm --prefix frontend run build

echo "==> [2/4] Bundling Standalone Python CAN & J1939 Runtime (PyInstaller)..."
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

echo "==> [3/4] Installing Electron & Packaging MacVector.app..."
npm install --no-audit --no-fund

ARCH_FLAGS="--arm64 --x64"
if [ "$TARGET_ARCH" = "arm64" ]; then
  ARCH_FLAGS="--arm64"
elif [ "$TARGET_ARCH" = "x64" ]; then
  ARCH_FLAGS="--x64"
fi

# The workflow uploads build artifacts separately. Never publish a draft release here.
if [ "$HOST_OS" = "Darwin" ] && [ "$BUILD_DMG" != "0" ]; then
  npx electron-builder --mac dir dmg $ARCH_FLAGS --publish never
else
  # On non-macOS hosts (or when DMG=0), build unpacked MacVector.app bundle directories for arm64 & x64
  npx electron-builder --mac dir $ARCH_FLAGS --publish never
fi

echo "==> [4/4] Verifying MacVector.app Bundle Integrity..."
backend/.venv/bin/python scripts/verify_app_bundle.py

echo "✅ MacVector macOS .app bundle build complete! Output in: $ROOT_DIR/release/"
