# Phase 3 Rust WebSocket Serialization, Periodic TX Scheduler & Frontend FPS Benchmarks

Performance, timing precision, memory, and 60 FPS headroom benchmarks for Phase 3 on `feature/rust-ws-tx` (base `d9168e1` + Phase 3 release `macvector_rust_core` + `streamIngestion.ts`), comparing `MACVECTOR_USE_RUST=1` against `MACVECTOR_USE_RUST=0` in isolated fresh subprocesses with strict native verification (zero silent fallback).

## Executive Summary (3 Isolated Repeats, Medians)

### 1. WebSocket 250-Frame Batch Serialization (`ws_batch_250`)

Realistic 250-frame mixed batch (EV Powertrain `Std` + J1939 `Ext` + BAM 17-byte TP reassembly, 200 measured iterations = 50,000 frames per repeat, 3 fresh-subprocess repeats):

| Path | Mode | Wire Payload Size | Median Latency (ms) | p95 Latency (ms) | Throughput (frames/s) | Speedup vs Python | Peak RSS (MiB) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `CanFrameRecord.model_dump()` + `json.dumps` | Python (`USE_RUST=0`) | 290,357 B | 2.7273 | 2.7936 | 90,458 | 1.00× | 49.05 |
| `pack_ws_batch(records)` *(snapshot / record path)* | Rust (`USE_RUST=1`) | 258,475 B (-11.0%) | **0.8398** | **0.8594** | **293,575** | **3.25×** | 49.70 |
| `250× serialize_ws_frame` + `pack_ws_batch` *(end-to-end 1-client)* | Rust (`USE_RUST=1`) | 258,475 B (-11.0%) | **0.8859** | **0.9034** | **278,518** | **3.08×** | 49.70 |
| `pack_ws_batch(pre_serialized)` *(`/ws/stream` per-client hot path)* | Rust (`USE_RUST=1`) | 258,475 B (-11.0%) | **0.0385** | **0.0393** | **5,777,008** | **70.84×** | 49.70 |

> Compact `serde_json` encoding (no inter-token spaces) also trims wire JSON bandwidth by **11.0%** (`258.5 KiB` vs `290.4 KiB` per 250-frame batch) while preserving exact schema and `int` vs `float` wire types.

### 2. Live 5,000 fps Virtual-Bus Engine + 33 Hz `/ws/stream` Consumer (`ws_live_5000fps`)

Real `WorkspaceSessionCoordinator` across `CAN1` (EV Powertrain) + `CAN2` (J1939 Heavy Duty) over a 4.0 s window (20,000 frames targeted, 3 isolated repeats):

| Mode | Actual Processed FPS | Engine Drops | WS Delivered / Drops | WS Batches (4 s) | WS Payload (4 s) | `/ws/stream` Batch Pack Median (ms) | `/ws/stream` Batch Pack p95 (ms) | Total Process CPU % | Peak RSS (MiB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Python (`USE_RUST=0`) | 4,999.1 | 0 (0.0%) | 19,890 / 0 | 112 (~28.0 Hz) | 22.29 MiB | 4.6757 | 8.2666 | 51.53% | 88.95 |
| Rust (`USE_RUST=1`) | **4,999.2** | **0 (0.0%)** | **19,990 / 0** | **125 (~31.3 Hz)** | **19.97 MiB (-10.4%)** | **0.7561 (6.18×)** | **1.5089 (5.48×)** | 63.50% *(see Tradeoffs)* | 90.77 (+2.0%) |

### 3. Periodic TX Jitter & Cumulative Drift (`tx_jitter`)

Wire-level `bus.send(msg)` monotonic timestamps (`time.perf_counter_ns()`) across `5 ms` (250 intervals), `10 ms` (150 intervals), and `20 ms` (100 intervals), both idle (`0 fps`) and under active `5,000 fps` virtual RX + 33 Hz `/ws/stream` consumer load (3 isolated repeats per cell, medians shown):

#### Idle Bus (`0 fps`)

| Period | Mode | Median \|Err\| (ms) | p95 \|Err\| (ms) | p99 \|Err\| (ms) | Max \|Err\| (ms) | Mean Drift / Tick (ms) | Cumulative Drift (ms) | Process CPU % | Peak RSS (MiB) |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **5 ms** | Python (`USE_RUST=0`) | 1.0608 | 1.5262 | 1.5904 | 1.7237 | +1.0055 | +251.364 | 4.19% | 45.91 |
| **5 ms** | Rust (`USE_RUST=1`) | **0.0065 (163×)** | **0.0316 (48×)** | **0.0476 (33×)** | **0.1954 (8.8×)** | **+0.0001** | **+0.032** | 28.59% | 46.56 |
| **10 ms** | Python (`USE_RUST=0`) | 2.0793 | 2.1716 | 2.1989 | 2.2277 | +1.7956 | +269.340 | 2.36% | 45.69 |
| **10 ms** | Rust (`USE_RUST=1`) | **0.0114 (182×)** | **0.0422 (51×)** | **0.0847 (26×)** | **0.1177 (19×)** | **+0.0003** | **+0.041** | 13.87% | 46.06 |
| **20 ms** | Python (`USE_RUST=0`) | 1.7818 | 2.3555 | 2.4378 | 2.4446 | +1.6038 | +160.382 | 2.14% | 45.28 |
| **20 ms** | Rust (`USE_RUST=1`) | **0.0151 (118×)** | **0.0892 (26×)** | 2.8923 *(see note)* | 3.0344 *(see note)* | **+0.0005** | **+0.045** | 8.17% | 46.16 |

#### Loaded Bus (`5,000 fps` Virtual RX + 33 Hz `/ws/stream` Consumer)

| Period | Mode | Actual RX FPS | Median \|Err\| (ms) | p95 \|Err\| (ms) | p99 \|Err\| (ms) | Max \|Err\| (ms) | Mean Drift / Tick (ms) | Cumulative Drift (ms) | Process CPU % | Peak RSS (MiB) |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **5 ms** | Python (`USE_RUST=0`) | 5,027.4 | 0.3223 | 3.8797 | 6.4947 | 30.8319 | +0.9670 | +241.747 | 52.95% | 88.20 |
| **5 ms** | Rust (`USE_RUST=1`) | 5,035.8 | **0.3121** | **0.7299 (5.3×)** | **0.9658 (6.7×)** | **1.3092 (23.5×)** | **+0.0000** | **+0.006** | 74.83% | 88.97 |
| **10 ms** | Python (`USE_RUST=0`) | 5,024.3 | 0.4068 | 5.5547 | 8.3981 | 30.6454 | +1.9466 | +291.990 | 52.58% | 88.64 |
| **10 ms** | Rust (`USE_RUST=1`) | 5,030.1 | **0.1426 (2.9×)** | **0.9212 (6.0×)** | **1.6050 (5.2×)** | **1.8113 (16.9×)** | **+0.0020** | **+0.300** | 74.76% | 89.67 |
| **20 ms** | Python (`USE_RUST=0`) | 5,020.5 | 0.3429 | 6.0676 | 9.2796 | 18.2669 | +1.2278 | +122.783 | 53.04% | 88.61 |
| **20 ms** | Rust (`USE_RUST=1`) | 5,020.2 | **0.1343 (2.6×)** | **0.6493 (9.3×)** | **1.9816 (4.7×)** | **2.0285 (9.0×)** | **+0.0003** | **+0.033** | 71.02% | 90.22 |

### 4. Frontend High-Traffic 60 FPS Verification (`graphicsPerformanceBenchmark.mjs` + `streamIngestion.ts`)

#### Canvas Render Baseline (`node frontend/tests/graphicsPerformanceBenchmark.mjs`, Full Mode: 8 Signals × 3,600 Samples = 28,800 Points @ 1280×720)

- **Plotted-Data Correctness**: **100% PASS** in both `separate` (8/8 signals, 4/4 spikes, 16/16 cursors, 16 polylines) and `overlay` (8/8 signals, 4/4 spikes, 16/16 cursors, 8 polylines).

| Scenario | Rounds × Frames | Frame Median (ms) | Frame p95 (ms) | Frame Max (ms) | Equiv. FPS @ Median | Canvas Ops / Frame | 5 Hz React Readout Median / p95 (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `separate_8sig_3600pts` | 3 × 120 | **0.0551** | **0.0997** | 0.1500 | 18,141 | 12,917 (`12,530 lineTo`) | — |
| `overlay_8sig_3600pts` | 3 × 120 | **0.0475** | **0.0503** | 0.0709 | 21,053 | 12,531 (`12,414 lineTo`) | — |
| `separate_8sig_live_rollover_5hz_readout` | 3 × 60 | **0.0615** | **0.0775** | 0.1995 | 16,249 | 12,917 (`12,530 lineTo`) | **2.2853 / 3.0666** |

#### Combined 33 Hz × 250-Frame Real Rust-Serialized WS Ingestion + `GraphicsWindow` Render (~8,333 fps Equivalent, 115,705 B Avg Batch)

3 rounds × 60 measured bursts feeding authentic `MACVECTOR_USE_RUST=1` `pack_ws_batch("frame_batch", ...)` JSON strings directly through `parseStreamWsPacket` → `appendScrollFramesBuffer` → `updateOverwriteMapBatch` → `ingestFrameBatchSignals` → `ingestActiveSignalsFromBatch` → real `GraphicsWindow` canvas frame render (full 3,000-frame scroll buffer + 8 × 3,600 steady-state signal buffers):

| Metric | Repeat 1 (ms) | Repeat 2 (ms) | Repeat 3 (ms) | Median Across Repeats (ms) | 60 FPS Budget (`16.67 ms`) Margin |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `streamIngestion.ts` batch median | 0.3803 | 0.3510 | 0.3802 | **0.3802** | — |
| `streamIngestion.ts` batch p95 | 0.4437 | 0.3749 | 0.6179 | **0.4437** | — |
| `streamIngestion.ts` batch max | 1.2487 | 0.3866 | 1.4483 | **1.2487** | — |
| `GraphicsWindow` canvas render median | 0.1264 | 0.1167 | 0.1218 | **0.1218** | — |
| **Combined ingest + render median** | 0.5061 | 0.4731 | 0.5070 | **0.5061** | **+16.1639 ms (97.0% free)** |
| **Combined ingest + render p95** | 0.6912 | 0.5187 | 0.7945 | **0.6912** | **+15.9788 ms (95.9% free)** |
| **Combined ingest + render max** | 1.4718 | 1.0890 | 1.6094 | **1.4718** | **+15.1982 ms (91.2% free)** |

---

## Environment & Reproducibility

- **Timestamp (UTC)**: `2026-12-30T18:19:42Z`
- **Branch / Base Commit**: `feature/rust-ws-tx` (`d9168e1` + Phase 3 working tree)
- **Native Extension**: `macvector_rust_core` release build (`DbcDecoder`, `LogReader`, `LogWriter`, `PeriodicTxJob`, `TransportReassembler`, `compare_logs`, `extract_pgn`, `pack_ws_batch`, `serialize_ws_frame`, `serialize_ws_frame_record`)
- **Python**: `backend/.venv/bin/python` (`Python 3.12.13`, `python-can 4.7.0`, `cantools 46.0.0`, `pydantic 2.14.4`)
- **Node.js**: `v26.12.1`
- **Host Hardware**: Apple M2 (8 cores), 16 GiB RAM (`17,179,869,184` B), `arm64`
- **OS**: macOS `27.0.1` (build `26A434`)

### Reproducibility Commands

```bash
# 1. Full Phase 3 backend + TX + frontend benchmark suite (3 isolated repeats)
backend/.venv/bin/python scripts/benchmark_phase3_ws_tx.py \
  --repeats 3 \
  --duration 4.0 \
  --json-out /tmp/phase3_benchmark.json

# 2. Standalone full GraphicsWindow benchmark
node frontend/tests/graphicsPerformanceBenchmark.mjs

# 3. Strict Phase 3 verification tests (Rust off & Rust on)
MACVECTOR_USE_RUST=0 backend/.venv/bin/python -m pytest -q backend/tests
MACVECTOR_USE_RUST=1 MACVECTOR_REQUIRE_PHASE3_RUST=1 backend/.venv/bin/python -m pytest -q backend/tests
node --test frontend/tests/*.test.mjs
```

### Verification Guarantees Enforced in Every Benchmark Worker
- **Isolated Subprocesses**: Each `(mode, workload, repeat)` runs in a fresh Python interpreter with `MACVECTOR_USE_RUST` set prior to importing `macvector`, isolating wall time, CPU time, and macOS `ru_maxrss`.
- **Zero Silent Fallback**: Under `MACVECTOR_USE_RUST=1`, every worker spies on `serialize_ws_frame`, `pack_ws_batch`, and `PeriodicTxJob` while poisoning `CanFrameRecord.model_dump` and `WorkspaceSessionCoordinator._periodic_tx_loop` so any unexpected fallback aborts the run immediately.

---

## Detailed Per-Repeat Spread

### `tx_jitter` Per-Repeat p99 & Max Interval Errors (ms)

| Workload | Mode | Repeat 1 p99 / Max (ms) | Repeat 2 p99 / Max (ms) | Repeat 3 p99 / Max (ms) |
| :--- | :--- | :---: | :---: | :---: |
| `5ms_0fps` | Python | 1.5910 / 1.6689 | 1.5904 / 1.9941 | 1.5871 / 1.7237 |
| `5ms_0fps` | Rust | 0.0476 / 0.1954 | 1.5480 / 2.3368 | 0.0470 / 0.0626 |
| `10ms_0fps` | Python | 2.1989 / 2.2277 | 2.1873 / 2.2026 | 2.2319 / 2.2625 |
| `10ms_0fps` | Rust | 0.0837 / 0.1177 | 0.0847 / 0.1381 | 0.0981 / 0.1062 |
| `20ms_0fps` | Python | 2.4851 / 2.5196 | 2.4378 / 2.4446 | 2.3816 / 2.4186 |
| `20ms_0fps` | Rust | 2.8923 / 3.0344 | 0.4767 / 0.4967 | 4.3939 / 7.5937 |
| `5ms_5000fps` | Python | 6.4947 / 31.1948 | 6.3663 / 30.1467 | 7.3209 / 30.8319 |
| `5ms_5000fps` | Rust | 0.6019 / 1.0857 | 1.1347 / 3.5483 | 0.9658 / 1.3092 |
| `10ms_5000fps` | Python | 8.3981 / 34.0505 | 9.6384 / 30.6454 | 8.1116 / 30.5345 |
| `10ms_5000fps` | Rust | 2.4129 / 3.8008 | 1.4735 / 1.7216 | 1.6050 / 1.8113 |
| `20ms_5000fps` | Python | 9.4701 / 23.1442 | 9.2796 / 15.5977 | 8.5156 / 18.2669 |
| `20ms_5000fps` | Rust | 1.9816 / 2.0285 | 2.6112 / 2.7550 | 1.5601 / 1.7044 |

---

## Tradeoffs, Remaining Tail Spikes & Known Limits

1. **Remaining CPython GIL & GC Tail Spikes in `PeriodicTxJob` Under 5,000 fps Load (`1.1–3.8 ms`)**:
   - Although `PeriodicTxJob` runs its timer on a dedicated `QOS_CLASS_USER_INTERACTIVE` Rust OS thread with the GIL released during all sleeps and spins, each tick must still acquire the CPython GIL (`Python::attach`) to execute `_tick()` → `transport.send_frame_wire()` → `python-can`'s `bus.send(msg)`.
   - Under heavy 5,000 fps RX + WS traffic, GIL handoffs and CPython GC pauses still cause occasional single-tick tail spikes of **1.1–3.8 ms** (down from Python `asyncio.sleep`'s **15.6–34.1 ms** stalls — a **9×–23.5×** worst-case reduction). Because deadlines are monotonic-aligned, any late tick immediately resynchronizes to the nominal phase grid without cumulative drift (`+0.006` to `+0.300 ms` total vs `+122.8` to `+292.0 ms` in Python). True sub-100 µs hard real-time tail bounds under heavy Python load would require moving the hardware CAN send driver itself out of Python.
2. **macOS `Condvar::wait_timeout` Wake-Coalescing Outliers on Longer Periods (`20 ms` Idle)**:
   - On `20 ms` idle, `PeriodicTxJob` achieved `0.0151 ms` median error (`118×` tighter than Python) and `0.0892 ms` p95 (`26×` tighter), with `+0.045 ms` cumulative drift over 100 ticks. However, 2 of 3 repeats experienced a single macOS scheduler/timer-coalescing wake overshoot (`3.03 ms` and `7.59 ms`) during the coarse `Condvar::wait_timeout` step before entering the `1.5 ms` yield/spin lead window. Monotonic deadline alignment immediately recovered phase lock on the next tick.
3. **Dedicated TX Thread Spin-Wait CPU Cost (`SPIN_LEAD = 1.5 ms`)**:
   - To avoid macOS timer coalescing on every tick, `PeriodicTxJob` yields/spins during the final `1.5 ms` before each deadline (`YIELD_LEAD = 200 µs`). On an idle bus, one periodic job therefore consumes ~`28.6%` of one CPU core at `5 ms` (`1.5 / 5.0`), ~`13.9%` at `10 ms`, and ~`8.2%` at `20 ms` (compared to `2.1–4.2%` for Python `asyncio.sleep`). On Apple Silicon (8 cores), running many simultaneous 5 ms periodic TX jobs scales this spin-wait CPU linearly with active job count.
4. **Live 5,000 fps Whole-Process CPU vs `/ws/stream` Latency (`63.5%` vs `51.5%` Single-Client)**:
   - In `ws_live_5000fps`, Rust slashed `/ws/stream` batch build time by **6.18×** (`0.7561 ms` vs `4.6757 ms` median; `1.5089 ms` vs `8.2666 ms` p95) and sustained ~31.3 Hz cadence vs Python's ~28.0 Hz. However, total multi-thread process CPU (`ru_utime + ru_stime` across asyncio + `python-can` `VirtualBus`/`Notifier` threads) was higher in Rust (`63.5%` vs `51.5%`) for a single WS client.
   - Profiling (`cProfile`) confirmed Rust eliminated `json.encoder.iterencode` and `pydantic SchemaSerializer.to_python` and reduced total Python function calls by **19.6%** (`3.14M` vs `3.91M`), while whole-process CPU at 5,000 fps is dominated by `python-can` `VirtualBus`/`Notifier` cross-thread GIL lock acquisitions, `copy.deepcopy`, and Pydantic `CanFrameRecord`/`DecodedSignalValue` model instantiation on ingest — plus `build_ws_packet_json` calling `get_status_snapshot()` → `_WindowCounter.prune()` in Python on every 33 Hz tick (which explains why live `ws_pack_median_ms` is `0.756 ms` vs `0.0385 ms` on a quiet coordinator). With `N` simultaneous WebSocket clients, Rust pre-serializes each frame once on ingest and pays only `~0.0385 ms` per client in `pack_ws_batch`, whereas Python repeats `model_dump() + json.dumps()` `N` times.
5. **Headless Canvas Timing Note**:
   - `graphicsPerformanceBenchmark.mjs` and `phase3WsFrontendCompat.test.mjs` run the real React `GraphicsWindow` component and 2D canvas draw pipeline against a deterministic instrumented canvas mock in Node.js (capturing all 12,500+ draw calls/frame and verifying pixel geometry). Real Chromium/WebKit GPU rasterization adds compositor overhead outside JS execution, but the `15.98–16.16 ms` (`95.9–97.0%`) JS/DOM budget margin leaves ample headroom for browser rasterization inside 60 FPS (`16.67 ms`).
