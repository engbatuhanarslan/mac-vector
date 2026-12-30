# Optional DBC and J1939 Rust extension

The Python backend can run without Rust or maturin. This separate PyO3 project
exports `macvector_rust_core.extract_pgn(can_id)`. Pass an unsigned 32-bit
integer. The extension masks it to 29 bits, keeps both page bits and clears
the destination byte for PDU1 (PF below 240).

## Clean rebuild after merging

From the repository root with the existing backend virtual environment,
uv, stable Rust (including rustfmt) and macOS Command Line Tools installed:

```sh
source backend/.venv/bin/activate
uv pip install --python "$VIRTUAL_ENV/bin/python" 'maturin>=1.12,<2'
cd backend/rust_core
cargo clean
cargo fmt --check
cargo test --locked
maturin develop --uv --locked --release
python -c 'import macvector_rust_core as core; assert core.extract_pgn(0x18EFAB12) == 0xEF00; print(core.__file__)'
```

For incremental builds, rerun `maturin develop --uv --locked --release` after Rust
changes and restart the Python process.
Keep Cargo.lock under version control.

## Enable or disable

The backend reads `MACVECTOR_USE_RUST` when the J1939 decoder loads.
Set it to exactly `1` before startup to opt in. Leave it unset or set it
to `0` to skip the native import. Restart after changing the flag.

## Native coverage

- On DBC load or signal edits, the backend builds a `DbcDecoder` for each
  supported message. The decoder stores byte masks and shifts for signed and
  unsigned Intel and Motorola fields from 1 to 64 bits. It extracts each
  raw value once, uses it for enum lookup and applies the scale and offset.
  Python keeps the original four-place rounding, units, SPNs, zero padding
  and frame ID or PGN lookup.
- Multiplexed, container, floating-point, overlapping and unsupported layouts
  use cantools. A missing extension leaves the Python backend usable.
  A native decode error disables acceleration for that message until rebuild.
- `TransportReassembler` tracks BAM and RTS/CTS by channel, source and
  destination. As in the Python receiver, CTS and end acknowledgements are
  passive observations. Timeout runs from the announcement. If a native call
  fails, that receiver drops in-flight native sessions and resumes in Python.
  A new announcement is required to restart an interrupted transfer.

## Verify parity

From the repository root with the extension installed, run both modes.
The differential tests start isolated interpreters, check the active native
path and compare numeric types, float bits, labels, metadata and payloads.

```sh
cd backend
MACVECTOR_USE_RUST=0 .venv/bin/python -m pytest -q tests
MACVECTOR_USE_RUST=1 .venv/bin/python -m pytest -q tests
```
