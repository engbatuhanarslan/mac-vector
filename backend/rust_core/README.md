# Optional J1939 Rust extension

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
maturin develop --uv --locked
python -c 'import macvector_rust_core as core; assert core.extract_pgn(0x18EFAB12) == 0xEF00; print(core.__file__)'
```

For incremental builds, rerun `maturin develop --uv --locked` after Rust
changes and restart the Python process. Add `--release` for optimized builds.
Keep Cargo.lock under version control.

## Enable or disable

The backend reads `MACVECTOR_USE_RUST` when the J1939 decoder loads.
Set it to exactly `1` before startup to opt in. Leave it unset or set it
to `0` to skip the native import. Restart after changing the flag.

Only DBC frame ID to PGN extraction uses Rust in Phase 0. Python checks
each native result against the expected PGN bits. If loading fails, the
function is unavailable, or a call raises an exception or returns an invalid
result, Python handles the current and subsequent calls. The simulator and
`compare_logs` remain Python workloads.

To verify the running path from the repository root after installation:

```sh
cd backend
MACVECTOR_USE_RUST=1 .venv/bin/python - <<'PY'
from macvector.j1939 import decoder
import macvector_rust_core as core
assert decoder.extract_pgn_from_dbc_frame_id(0x98EFAB12) == 0xEF00
assert decoder._rust_extract_pgn is core.extract_pgn
PY
```
