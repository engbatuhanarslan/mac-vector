# Optional Rust extension for DBC, J1939 and CAN logs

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
  passive observations. Timeout runs from the last session activity
  (announcement or valid DT packet). If a native call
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

## Recording and playback

With the flag enabled, `LogWriter(path)` selects the codec by suffix and
`write(row)` serializes one frame. Always call `stop()` to flush buffers and
finish the BLF header. `LogReader(path).read_batch(n)` returns up to 4,096
rows per call and an empty list at EOF. The tuple fields in order are
timestamp (seconds), channel, direction, arbitration ID, payload bytes,
extended, FD, remote, error, BRS and ESI. The Python logger uses the same
queue and status contract with or without the extension.

- Each session has a FIFO worker. The default capacity is 65,536 frames.
  The receive path copies the payload and tries to enqueue once. When full,
  the newest frame is dropped. Stop and restart close admission, drain accepted
  frames in order and wait for finalization. Stop can take time on slow disks.
- `frame_count` counts accepted frames. `written_frames` counts successful
  writer calls, including buffered data. `dropped_frames` counts overflow
  and frames abandoned after a write failure. A failed write stops admission.
  Check `error` even when counts match because flushing can fail. The status
  snapshot exposes `recording_written`, `recording_dropped` and `recording_error`.
- Replay makes one count pass to preserve total progress, then reads bounded
  batches off the event loop. Use stable, finalized recordings. The legacy
  `read_log_frames` API still materializes its result. Use `iter_log_frames`
  or `read_log_frames_bounded` for large files.
- ASC uses python-can's default relative reader semantics, numeric CAN channels
  and millisecond trigger dates with microsecond offsets. Unrecognized events
  and empty ID-zero Vector error markers are skipped. ASC ErrorFrame lines
  cannot represent a full CAN payload. BLF writes zlib containers with
  nanosecond offsets and a UTC start time. Like python-can, pre-1990 timestamps
  have a zero BLF date. The native reader accepts uncompressed or zlib
  containers, split objects, v1/v2 headers and types 1, 73, 86, 100, 101 and 104.
  CSV preserves named channels and six fractional digits. The original eight
  columns are followed by is_remote, is_error, bitrate_switch and
  error_state_indicator. Missing flag columns default to false.

## Offline comparison

The coordinator validates both paths and converts the ordered DBC bindings
to exact-ID and PGN indexes. `compare_logs((path_a, path_b), bindings)`
detaches from Python and uses Rayon join. Each scan owns its reader, time
origin, TP sessions and graph. If an encountered message requires cantools,
that log returns a fallback marker and Python streams it again from the start.
The other log keeps its native result. With the extension off both scans
use Python. No replay callbacks, live TP state or recording writers are used.

Limits apply per log. Files over 512 MiB, more than 20 million frames or
more than 1,024 simultaneous TP sessions fail explicitly. The native reader
also limits ASC lines to 64 KiB, decoded CSV records to 8 KiB and 64 fields,
BLF objects and containers to 16 MiB each and total BLF expansion to 8 GiB.
Python-only readers rely on python-can and the standard CSV parser for
individual record and container allocation.

The first 200 numeric series in encounter order are kept and sorted by key.
Up to 2,000 points per series are exact. Above that, the first and last
samples remain separate. Adjacent interior buckets merge as the log grows,
keeping the earliest minimum and latest maximum in sample order. Final points
are sorted by elapsed time. This preserves global peaks but can omit smaller
local features in the same bucket. The log's `truncated` flag means series
or samples were omitted. Crossing 50,000 input frames alone does not set it.

## WebSocket batch packaging (`/ws/stream`)

With `MACVECTOR_USE_RUST=1`, `serialize_ws_frame(...)` serializes each emitted
frame once via `serde_json` whenever WebSocket subscribers are connected, and
`pack_ws_batch(msg_type, server_time, stats, frames)` assembles the complete
UTF-8 JSON envelope (`snapshot` or `frame_batch`) in a single pass for
`await ws.send_text(...)` without per-frame Pydantic `.model_dump()` loops.
Exact `CanFrameRecord` / `J1939FrameInfo` / `DecodedSignalValue` wire schemas
and `int` vs `float` types are preserved; non-finite floats (`NaN`, `Inf`) are
sanitized to `null` so invalid JSON is never emitted. `coordinator.subscribe()`
remains unchanged for callers expecting `CanFrameRecord` instances. With
`MACVECTOR_USE_RUST=0` or a missing/older extension, `/ws/stream` falls back
cleanly to Python JSON serialization.

## High-priority periodic TX scheduler

With `MACVECTOR_USE_RUST=1`, cyclic transmit jobs run on a dedicated Rust OS
thread (`PeriodicTxJob`) rather than `asyncio.sleep(...)`:

- On macOS, the TX thread requests `QOS_CLASS_USER_INTERACTIVE` via
  `libc::pthread_set_qos_class_self_np`.
- Scheduling is monotonic deadline-aligned (`Instant`) for zero cumulative
  period drift; on severe overrun or near-boundary late wakeups, slots closer
  than `period / 2` are skipped to stay phase-aligned without burst-flooding
  the CAN bus.
- Waiting uses `Condvar::wait_timeout` until ~1.5 ms before the deadline,
  followed by a bounded yield/spin finish (GIL released during all waits).
- Wire-level `bus.send(msg)` runs directly from the TX thread (guarded by a
  per-transport `RLock` against concurrent `disconnect()`), while frame
  processing, bus monitoring, and PCAN loss handling are dispatched back to
  the asyncio event loop via `call_soon_threadsafe`.
- `cancel()` wakes sleeping jobs immediately (e.g. on bus-off or PCAN loss);
  `stop()` releases the GIL while joining the thread so zero additional
  `bus.send` calls can occur after stop returns.
- Transient error backoff (`0.1s`, `0.25s`, `0.5s`, clamped to `>= period_ms`),
  3-failure stop limit, 1-attempt hard-failure stop, and `listen_only` guards
  match the Python fallback (`MACVECTOR_USE_RUST=0`). Minimum native period is
  1 ms (coordinator enforces `>= 5 ms`).
