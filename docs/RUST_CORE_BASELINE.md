# Phase 0 Python Baseline — Core Engine Benchmarks

Baseline measurements for the unmodified Python backend (`main` @ `1774010`) with `MACVECTOR_USE_RUST=0`, establishing the reference point for the `feature/rust-core-engine` workstream.

## Summary (5 Isolated Repeats per Workload)

| Workload | Target / Size | Actual Throughput (Median) | Drops (Median) | Wall Time (Median) | Process CPU (Median) | CPU % (Median) | Peak RSS (Median) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `engine_sim_5000fps` | 5,000 fps × 5.0 s (25,000 frames) | **4,999.42 fps** (25,000 / 25,000) | **0** engine (0.0%), **0** WS | **5.0006 s** | **2.9440 s** (2.5766 u / 0.3674 s) | **58.87%** | **86.02 MiB** |
| `compare_logs_50000_csv` | 50,000 frames/log × 2 (100,000 frames) | **59,314.44 frames/s** | N/A (260,000 pts, truncated=True) | **1.6859 s** | **1.6845 s** (1.6681 u / 0.0147 s) | **99.80%** | **132.30 MiB** |
| `compare_logs_50000_asc` | 50,000 frames/log × 2 (100,000 frames) | **53,395.02 frames/s** | N/A (260,000 pts, truncated=True) | **1.8728 s** | **1.8702 s** (1.8539 u / 0.0148 s) | **99.86%** | **129.88 MiB** |

## Import Verification & Environment

Every worker subprocess verified its import path before running:

- **Timestamp (UTC)**: `2026-12-30T16:38:41Z`
- **Backend Target Commit**: `1774010` (`main`, unchanged)
- **Verified `macvector.__file__`**: `backend/macvector/__init__.py`
- **Python Executable**: `backend/.venv/bin/python`
- **Python Version**: `3.12.13`
- **`MACVECTOR_USE_RUST`**: `0`
- **Key Libraries**: `python-can 4.7.0`, `cantools 46.0.0`, `pydantic 2.14.4`
- **Host Hardware**: Apple M2 (8 cores), 16 GiB RAM (`17,179,869,184` bytes), `arm64`
- **OS**: macOS `27.0.1` (build `26A434`)

---

## Methodology & Reproducibility

### Command

Run from the repository root. To reproduce the original baseline, point `--backend-dir` at the backend directory of a separate checkout of `1774010`. The benchmark uses the sample databases from that checkout.

```bash
MACVECTOR_USE_RUST=0 backend/.venv/bin/python \
  scripts/benchmark_core_engine.py \
  --backend-dir backend \
  --repeats 5 \
  --sim-rate 5000 \
  --sim-duration 5.0 \
  --compare-frames 50000 \
  --compare-formats csv,asc
```

### Isolation & Accounting
- **Fresh Worker Subprocess per Repeat**: The parent harness spawns a clean subprocess (`sys.executable --worker ...`) for each `(workload, repeat)`. This guarantees that macOS `resource.getrusage(resource.RUSAGE_SELF).ru_maxrss` (bytes, converted to MiB via `/ 1024^2`) reflects the true per-workload peak RSS without high-water mark carry-over from prior workloads or fixture generation.
- **CPU & Wall Timing**: `gc.collect()` runs immediately before the timed region. Wall time uses `time.perf_counter()`, and process CPU time uses `resource.getrusage(resource.RUSAGE_SELF)` (`ru_utime` + `ru_stime`).
- **Repeats**: 5 isolated repeats per workload; summary statistics report median, mean, min, max, and sample standard deviation (`stdev`).

### Workload Definitions
1. **`engine_sim_5000fps`**:
   - Instantiates the real `WorkspaceSessionCoordinator` with preloaded `sample_dbc/powertrain_ev.dbc` (`CAN1`) and `sample_dbc/j1939_heavy_duty.dbc` (`CAN2`).
   - Disables the built-in low-rate simulator (`simulator_profile="none"`) and runs `start_measurement()` so real `PythonCanChannelTransport` (`can.Bus(interface="virtual")`, `can.AsyncBufferedReader`, `can.Notifier`, `_consume_loop`, `_handle_raw_event`, `LiveBusMonitor`, `J1939TransportReassembler`, `DbcEngine.decode_frame`, `CanFrameRecord`, `_recent_frames`, `_ws_queues`, and `_evaluate_logging_trigger`) processes every frame.
   - A dedicated producer thread injects pre-encoded realistic frames (matching `AutomotiveTrafficSimulator` message IDs: `CAN1` `0x100`, `0x110`, `0x200`, `0x210`, `0x300`; `CAN2` `0x0CF00400`, `0x0CF00303`, `0x18FEF100`, `0x18FEEE00`, `0x18FEEF00`, 50/50 split) over `python-can` virtual buses paced to **5,000 frames/s** for **5.0 s** (25,000 target frames).
   - A subscriber task mirrors `macvector/api/server.py`'s `/ws/stream` loop (`asyncio.sleep(0.030)`, draining up to 250 frames/tick and calling `CanFrameRecord.model_dump()`).
   - At `t = 5.0 s`, processed counts (`CAN1.rx_count + CAN2.rx_count`) and subscriber queue state are captured before shutdown. `engine_dropped_frames = max(0, sent_frames - processed_frames)`; `ws_dropped_frames = max(0, processed_frames - ws_delivered_frames - ws_queued_at_end)`.

2. **`compare_logs_50000_csv` & `compare_logs_50000_asc`**:
   - Two distinct deterministic recordings of **50,000 frames each** (100,000 frames total; 25,000 `CAN1` EV + 25,000 `CAN2` J1939 per file, 65 unique numeric signals per log) are generated via `BusSessionLogger` in the parent process before launching worker subprocesses.
   - Each worker instantiates `WorkspaceSessionCoordinator` and times `coord.compare_logs([file_a, file_b])` directly.
   - Both CSV (`2,960,079` bytes/file) and ASC (`3,085,183` bytes/file) formats are measured because they exercise distinct parsers (`csv.DictReader` vs `can.ASCReader`).

---

CPU percentages use one logical core as 100%. Each column reports its own median. A positive gap between sent and processed frames at cutoff can include frames still in flight.

## Detailed Results

### 1. `engine_sim_5000fps` (Target: 5,000 fps × 5.0 s = 25,000 frames)

| Repeat | Wall (s) | Sent | Processed (`CAN1`/`CAN2`) | Actual fps | Engine Drops | WS Delivered / Queued / Drops | CPU User / Sys / Total (s) | CPU % | Peak RSS (MiB) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | 5.0007 | 25,000 | 25,000 (12,500 / 12,500) | 4,999.30 | 0 (0.0%) | 24,887 / 113 / 0 | 2.5766 / 0.3674 / 2.9440 | 58.87% | 86.08 |
| 2 | 5.0003 | 25,000 | 25,000 (12,500 / 12,500) | 4,999.66 | 0 (0.0%) | 24,930 / 70 / 0 | 2.6164 / 0.3695 / 2.9859 | 59.71% | 86.08 |
| 3 | 5.0006 | 25,000 | 25,000 (12,500 / 12,500) | 4,999.42 | 0 (0.0%) | 24,962 / 38 / 0 | 2.5336 / 0.3517 / 2.8853 | 57.70% | 85.98 |
| 4 | 5.0004 | 25,000 | 25,000 (12,500 / 12,500) | 4,999.62 | 0 (0.0%) | 24,950 / 50 / 0 | 2.4885 / 0.3512 / 2.8397 | 56.79% | 85.95 |
| 5 | 5.0007 | 25,000 | 25,000 (12,500 / 12,500) | 4,999.28 | 0 (0.0%) | 24,900 / 100 / 0 | 2.6614 / 0.3708 / 3.0322 | 60.64% | 86.02 |
| **Median** | **5.0006** | **25,000** | **25,000** | **4,999.42** | **0 (0.0%)** | **24,930 / 70 / 0** | **2.5766 / 0.3674 / 2.9440** | **58.87%** | **86.02** |

### 2. `compare_logs_50000_csv` (50,000 frames/log × 2 = 100,000 frames, 2.96 MB/file)

| Repeat | Wall (s) | Throughput (frames/s) | Series (Log A / B) | Total Points | Truncated | CPU User / Sys / Total (s) | CPU % | Peak RSS (MiB) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | 1.6852 | 59,341.64 | 65 / 65 | 260,000 | True / True | 1.6662 / 0.0183 / 1.6845 | 99.96% | 132.34 |
| 2 | 1.6887 | 59,218.74 | 65 / 65 | 260,000 | True / True | 1.6709 / 0.0143 / 1.6852 | 99.80% | 132.30 |
| 3 | 1.6859 | 59,314.44 | 65 / 65 | 260,000 | True / True | 1.6681 / 0.0137 / 1.6818 | 99.75% | 132.27 |
| 4 | 1.6758 | 59,672.45 | 65 / 65 | 260,000 | True / True | 1.6611 / 0.0147 / 1.6758 | 100.00% | 132.34 |
| 5 | 1.7064 | 58,601.79 | 65 / 65 | 260,000 | True / True | 1.6843 / 0.0160 / 1.7003 | 99.64% | 132.19 |
| **Median** | **1.6859** | **59,314.44** | **65 / 65** | **260,000** | **True / True** | **1.6681 / 0.0147 / 1.6845** | **99.80%** | **132.30** |

### 3. `compare_logs_50000_asc` (50,000 frames/log × 2 = 100,000 frames, 3.09 MB/file)

| Repeat | Wall (s) | Throughput (frames/s) | Series (Log A / B) | Total Points | Truncated | CPU User / Sys / Total (s) | CPU % | Peak RSS (MiB) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | 1.8684 | 53,521.95 | 65 / 65 | 260,000 | True / True | 1.8502 / 0.0153 / 1.8655 | 99.85% | 129.88 |
| 2 | 1.8830 | 53,106.35 | 65 / 65 | 260,000 | True / True | 1.8682 / 0.0148 / 1.8830 | 100.00% | 129.97 |
| 3 | 1.8904 | 52,898.34 | 65 / 65 | 260,000 | True / True | 1.8757 / 0.0147 / 1.8904 | 100.00% | 129.67 |
| 4 | 1.8728 | 53,395.02 | 65 / 65 | 260,000 | True / True | 1.8539 / 0.0164 / 1.8702 | 99.86% | 130.12 |
| 5 | 1.8708 | 53,454.18 | 65 / 65 | 260,000 | True / True | 1.8518 / 0.0147 / 1.8665 | 99.77% | 129.81 |
| **Median** | **1.8728** | **53,395.02** | **65 / 65** | **260,000** | **True / True** | **1.8539 / 0.0148 / 1.8702** | **99.86%** | **129.88** |

---

## Limitations & Measurement Notes

1. **In-process producer CPU in `engine_sim_5000fps`**: Because `python-can`'s `virtual` bus is in-process, the paced producer thread and the two `can.Notifier` reader threads run inside the same Python process as `WorkspaceSessionCoordinator`. Reported process CPU (`2.94 s` median) therefore covers the full end-to-end virtual-bus + engine + WebSocket `model_dump()` path rather than pure decode-only CPU.
2. **No live network/JSON socket I/O in `engine_sim_5000fps`**: The subscriber task drains `coordinator.subscribe()` at the exact 30 ms / 250-frame cadence and runs `CanFrameRecord.model_dump()`, but does not serialize JSON over a real TCP/WebSocket connection or drive an Electron renderer.
3. **`compare_logs` truncation behavior**: `compare_logs` enforces `max_frames=50_000` per log and `max_points_per_series=2_000`. With 10 distinct message IDs (5,000 frames per message ID per log), all 65 signal series reach the 2,000-point cap (`65 × 2,000 × 2 = 260,000` points, `truncated=[True, True]`), while `DbcEngine.decode_frame` is still executed for all 100,000 frames.
4. **No J1939 multi-packet TP bursts in benchmark pool**: The frame pool exercises standard 11-bit EV Powertrain (including multiplexed `0x210`) and 29-bit extended J1939 PGN lookup (`tp_reassembler.feed` runs on every `CAN2` frame), but does not include BAM/RTS-CTS multi-packet reassembly payloads.
