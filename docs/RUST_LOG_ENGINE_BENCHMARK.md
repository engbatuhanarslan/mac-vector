# Phase 2 Rust Log Engine Benchmarks (>50 MiB/File)

Performance and memory benchmarks for the Phase 2 Rust log I/O, async recording, and Rayon parallel log comparison engine on `feature/rust-log-engine` (base `28d1ead` + Phase 2 release `macvector_rust_core`), comparing `MACVECTOR_USE_RUST=1` against equivalent full-work `MACVECTOR_USE_RUST=0` Python baselines in isolated fresh processes.

## Executive Summary (3 Isolated Repeats, Medians)

### 1. Offline Multi-Log Comparison (`WorkspaceSessionCoordinator.compare_logs`)

Headline workloads exceed **50 MiB per file** (`>105 MiB` per 2-file comparison) for CSV and ASC, supplemented by a 250k-frame/file multi-container compressed BLF workload. Both modes scan 100% of frames to end-of-file (verified via unique final-frame sentinels), decode 72 signals/file (EV Powertrain + J1939 + BAM/RTS-CTS Transport Protocol), and downsample to `<=2,000` points/series preserving endpoints and late extrema.

| Format | Workload Size (Per File / Total) | Total Frames | Series (A/B) & Points | Python Fallback Wall (Median) | Rust Rayon Wall (Median) | Wall Delta (Speedup) | Python Fallback RSS (Median) | Rust Rayon RSS (Median) | RSS Delta vs Py Fallback | RSS Delta vs Full Materializing Py Reader |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **CSV** | **52.55 MiB** × 2 (**105.10 MiB**) | 1,640,000 | 72 / 72 (`164,332` pts, max `1,604`) | 34.0049 s (48,228 fps) | **0.4711 s** (3,481,496 fps) | **-98.61% (72.18×)** | 102.61 MiB | 120.27 MiB | **+17.21%** (+17.66 MiB) | **-79.59%** vs 589.20 MiB |
| **ASC** | **53.55 MiB** × 2 (**107.10 MiB**) | 2,160,000 | 72 / 72 (`165,732` pts, max `1,690`) | 48.3104 s (44,711 fps) | **0.5128 s** (4,212,161 fps) | **-98.94% (94.21×)** | 95.97 MiB | 121.61 MiB | **+26.72%** (+25.64 MiB) | **-82.92%** vs 711.94 MiB |
| **BLF** *(compressed)* | 2.93 MiB × 2 (5.86 MiB) | 500,000 | 72 / 72 (`200,404` pts, max `1,956`) | 10.1052 s (49,480 fps) | **0.1399 s** (3,574,526 fps) | **-98.62% (72.23×)** | 110.12 MiB | 133.59 MiB | **+21.31%** (+23.47 MiB) | **-31.94%** vs 196.30 MiB |

### 2. Standalone Readers & Async Recorder (`BusSessionLogger`)

| Operation | Format | Exact Bytes / Frames | Python Median Wall | Rust Median Wall | Wall Delta (Speedup) | Python Median RSS | Rust Median RSS | RSS Delta |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `full_read` (`read_log_frames`) | **CSV** | 110,208,319 B / 1,640,000 | 4.8190 s | **1.6152 s** | **-66.48% (2.98×)** | 589.20 MiB | 590.39 MiB | +0.20% |
| `full_read` (`read_log_frames`) | **ASC** | 112,300,428 B / 2,160,000 | 8.5524 s | **1.9689 s** | **-76.98% (4.34×)** | 711.94 MiB | 762.73 MiB | **+7.13%** |
| `full_read` (`read_log_frames`) | **BLF** | 6,143,672 B / 500,000 | 1.0952 s | **0.4298 s** | **-60.76% (2.55×)** | 196.30 MiB | 208.98 MiB | **+6.46%** |
| `stream_read` (`iter_log_frames`) | **CSV** | 110,208,319 B / 1,640,000 | 4.5645 s | **1.4046 s** | **-69.23% (3.25×)** | 44.05 MiB | 45.33 MiB | +2.91% |
| `stream_read` (`iter_log_frames`) | **ASC** | 112,300,428 B / 2,160,000 | 8.4285 s | **1.6940 s** | **-79.90% (4.98×)** | 44.06 MiB | 45.39 MiB | +3.02% |
| `stream_read` (`iter_log_frames`) | **BLF** | 6,143,672 B / 500,000 | 1.0848 s | **0.3726 s** | **-65.65% (2.91×)** | 44.16 MiB | 45.45 MiB | +2.92% |
| `async_write` (start→drain→stop) | **CSV** | 55,104,130 B / 820,000 (0 drops) | 2.6501 s | **1.6670 s** | **-37.10% (1.59×)** | 176.50 MiB | 178.86 MiB | +1.34% |
| `async_write` (start→drain→stop) | **ASC** | 68,246,183 B (Py) vs 56,150,177 B (Rs) / 1,080,000 | 4.3661 s | **2.0884 s** | **-52.17% (2.09×)** | 218.75 MiB | 221.20 MiB | +1.12% |
| `async_write` (start→drain→stop) | **BLF** | 2,228,478 B (Py) vs 3,073,690 B (Rs) / 250,000 | 0.8836 s | **0.4402 s** | **-50.18% (2.01×)** | 82.19 MiB | 85.53 MiB | +4.06% |

---

## Why Old `main` (`1774010`) Is Not Used Directly as a Timing Baseline

Verified directly against `git show 1774010:backend/macvector/can_bus/manager.py`:
- `1774010` enforces `max_file_bytes = 50 * 1024 * 1024` (`52,428,800` bytes) and rejects both CSV (`55,104,161` B / `55,104,158` B) and ASC (`56,150,217` B / `56,150,211` B) files with `ValueError("... exceeds the 50 MB comparison limit.")` before parsing.
- `1774010` also caps `max_frames = 50_000` per log (`BusSessionLogger.read_log_frames_bounded(path, max_frames=50_000)`), which would read only the first 4.6%–6.1% of these files and truncate series at the first 2,000 points rather than scanning to EOF.

To measure an **equivalent full-work Python baseline** (identical files, identical frame counts, identical EOF sentinel verification, never rejected or prefix-only runs), this benchmark records **two explicit Python baselines**:
1. **Same-work Python streaming fallback (`MACVECTOR_USE_RUST=0` on `WorkspaceSessionCoordinator.compare_logs`)**: executes the full Python scan (`comparison._python_scan` + `csv.DictReader` / `can.ASCReader` / `can.BLFReader` + Python `J1939TransportReassembler` + Python `DbcEngine.decode_frame` + Python `_Samples` streaming min-max downsampling) across 100% of frames to EOF.
2. **Original full-materializing Python reader (`MACVECTOR_USE_RUST=0` on `BusSessionLogger.read_log_frames`)**: reflects the original `1774010` memory model where `read_log_frames_bounded` materializes every parsed frame into a Python `list[dict]`, demonstrating both reader throughput (`2.55×–4.34×` Rust speedup) and peak memory (`589–712 MiB` materialized vs `120–122 MiB` in Rust Rayon streaming `compare_logs`).

---

## Environment & Native Verification

- **Timestamp (UTC)**: `2026-12-30T17:40:56Z`
- **Branch / Commit**: `feature/rust-log-engine` (`3f217de`, measured on identical Phase 2 release build and working tree)
- **Native Extension**: `macvector_rust_core` compiled with `maturin develop --release` (`Finished release profile [optimized]`)
- **Native Exports Verified**: `DbcDecoder`, `LogReader`, `LogWriter`, `TransportReassembler`, `compare_logs`, `extract_pgn`
- **Python Executable**: `backend/.venv/bin/python` (`Python 3.12.13`)
- **Key Libraries**: `python-can 4.7.0`, `cantools 46.0.0`, `pydantic 2.14.4`
- **Host Hardware**: Apple M2 (8 cores), 16 GiB RAM (`17,179,869,184` bytes), `arm64`
- **OS**: macOS `27.0.1` (build `26A434`)

### Reproducibility Command

```bash
backend/.venv/bin/python scripts/benchmark_log_engine.py \
  --repeats 3 \
  --formats csv,asc,blf
```

### Verification Guarantees Enforced in Every Worker Process
- **Fresh Process Isolation**: Every `(mode, workload, repeat)` runs in a fresh Python subprocess with `MACVECTOR_USE_RUST` set prior to importing `macvector`. Peak RSS uses `resource.getrusage(RUSAGE_SELF).ru_maxrss` (bytes on macOS, converted via `/ 1024^2`).
- **No Silent Fallback**: Under `MACVECTOR_USE_RUST=1`, every worker wraps native entry points and poisons Python fallback paths (`can.ASCReader`, `can.BLFReader`, `can.ASCWriter`, `can.BLFWriter`, `csv.DictReader`, `csv.writer`, and `comparison._python_scan`) so any unexpected fallback fails immediately.
- **End-of-File & Extrema Verification**: Every generated file embeds unique sentinels on `CAN1.Inverter_Status.MotorRPM` (normal pool stays in `[0, 12000]`):
  - First frame (`i = 0`): `1111.0` (File A) / `2222.0` (File B)
  - Late high spike (`85%` of file): `17555.0` (File A) / `17666.0` (File B)
  - Late low trough (`87%` of file): `-11555.0` (File A) / `-11666.0` (File B)
  - Final frame (`i = N - 1`): `17777.0` (File A) / `17888.0` (File B) at exact `rel_t = round((N - 1) * 0.0002, 6)`
  - Plus multi-packet J1939 BAM (`VI_FleetIdent`, 17 B) and RTS/CTS (`EC1_EngineConfig`, 24 B) bursts on `CAN2`
  - Every `compare_logs` repeat verified exact EOF `(t, v)`, both late spikes, both J1939 TP messages, `truncated == [True, True]`, and `max_points_per_series <= 2000`:
    - CSV EOF verified: `{'t': 163.9998, 'v': 17777.0}` / `{'t': 163.9998, 'v': 17888.0}`
    - ASC EOF verified: `{'t': 215.9998, 'v': 17777.0}` / `{'t': 215.9998, 'v': 17888.0}`
    - BLF EOF verified: `{'t': 49.9998, 'v': 17777.0}` / `{'t': 49.9998, 'v': 17888.0}`

---

## Detailed Per-Repeat Results

### 1. `compare_csv` — 820,000 frames/file × 2 = 1,640,000 frames (`55,104,161` B + `55,104,158` B = `105.10 MiB`)

| Mode | Repeat | Wall (s) | Throughput (fps / MiB/s) | CPU Total (s) / % | Peak RSS (MiB) | Series (A/B) | Total Points | EOF & Native |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Python Fallback (`USE_RUST=0`) | 1 | 34.0446 | 48,172 / 3.09 | 33.9987 / 99.87% | 102.61 | 72 / 72 | 164,332 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 2 | 33.8949 | 48,385 / 3.10 | 33.8550 / 99.88% | 103.47 | 72 / 72 | 164,332 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 3 | 34.0049 | 48,228 / 3.09 | 33.9533 / 99.85% | 102.58 | 72 / 72 | 164,332 | EOF=True, Native=False |
| **Python Fallback Median** | — | **34.0049** | **48,228 / 3.09** | **33.9533 / 99.87%** | **102.61** | **72 / 72** | **164,332** | — |
| Rust Rayon (`USE_RUST=1`) | 1 | 0.4711 | 3,481,496 / 223.12 | 0.8990 / 190.85% | 120.69 | 72 / 72 | 164,332 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 2 | 0.4571 | 3,588,112 / 229.95 | 0.8908 / 194.89% | 120.27 | 72 / 72 | 164,332 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 3 | 0.4894 | 3,351,130 / 214.76 | 0.9318 / 190.40% | 119.47 | 72 / 72 | 164,332 | EOF=True, Native=True |
| **Rust Rayon Median** | — | **0.4711** | **3,481,496 / 223.12** | **0.8990 / 190.85%** | **120.27** | **72 / 72** | **164,332** | — |

### 2. `compare_asc` — 1,080,000 frames/file × 2 = 2,160,000 frames (`56,150,217` B + `56,150,211` B = `107.10 MiB`)

| Mode | Repeat | Wall (s) | Throughput (fps / MiB/s) | CPU Total (s) / % | Peak RSS (MiB) | Series (A/B) | Total Points | EOF & Native |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Python Fallback (`USE_RUST=0`) | 1 | 48.4372 | 44,594 / 2.21 | 48.3433 / 99.81% | 90.55 | 72 / 72 | 165,732 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 2 | 48.3104 | 44,711 / 2.22 | 48.1244 / 99.61% | 95.97 | 72 / 72 | 165,732 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 3 | 47.9185 | 45,076 / 2.24 | 47.8136 / 99.78% | 101.38 | 72 / 72 | 165,732 | EOF=True, Native=False |
| **Python Fallback Median** | — | **48.3104** | **44,711 / 2.22** | **48.1244 / 99.78%** | **95.97** | **72 / 72** | **165,732** | — |
| Rust Rayon (`USE_RUST=1`) | 1 | 0.5244 | 4,118,895 / 204.22 | 1.0169 / 193.92% | 121.61 | 72 / 72 | 165,732 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 2 | 0.5117 | 4,221,587 / 209.32 | 0.9995 / 195.35% | 122.08 | 72 / 72 | 165,732 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 3 | 0.5128 | 4,212,161 / 208.85 | 1.0009 / 195.17% | 121.33 | 72 / 72 | 165,732 | EOF=True, Native=True |
| **Rust Rayon Median** | — | **0.5128** | **4,212,161 / 208.85** | **1.0009 / 195.17%** | **121.61** | **72 / 72** | **165,732** | — |

### 3. `compare_blf` — 250,000 frames/file × 2 = 500,000 frames (`3,073,730` B + `3,069,942` B = `5.86 MiB` compressed)

| Mode | Repeat | Wall (s) | Throughput (fps / MiB/s) | CPU Total (s) / % | Peak RSS (MiB) | Series (A/B) | Total Points | EOF & Native |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Python Fallback (`USE_RUST=0`) | 1 | 10.1052 | 49,480 / 0.58 | 10.0935 / 99.89% | 111.12 | 72 / 72 | 200,404 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 2 | 10.1854 | 49,090 / 0.58 | 10.1695 / 99.84% | 110.11 | 72 / 72 | 200,404 | EOF=True, Native=False |
| Python Fallback (`USE_RUST=0`) | 3 | 10.0331 | 49,835 / 0.58 | 10.0255 / 99.92% | 110.12 | 72 / 72 | 200,404 | EOF=True, Native=False |
| **Python Fallback Median** | — | **10.1052** | **49,480 / 0.58** | **10.0935 / 99.89%** | **110.12** | **72 / 72** | **200,404** | — |
| Rust Rayon (`USE_RUST=1`) | 1 | 0.1399 | 3,574,526 / 41.89 | 0.2513 / 179.65% | 133.03 | 72 / 72 | 200,404 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 2 | 0.1406 | 3,555,405 / 41.66 | 0.2529 / 179.80% | 133.59 | 72 / 72 | 200,404 | EOF=True, Native=True |
| Rust Rayon (`USE_RUST=1`) | 3 | 0.1396 | 3,582,217 / 41.98 | 0.2510 / 179.80% | 133.59 | 72 / 72 | 200,404 | EOF=True, Native=True |
| **Rust Rayon Median** | — | **0.1399** | **3,574,526 / 41.89** | **0.2513 / 179.80%** | **133.59** | **72 / 72** | **200,404** | — |

---

## Regressions, Tradeoffs & Known Limits

1. **Peak RSS Overhead on Rust Rayon vs Python Streaming Fallback (`+17.21%` to `+26.72%`)**:
   - Rust Rayon `compare_logs` uses `~18–26 MiB` more Peak RSS than the single-threaded Python streaming fallback (`120.27 MiB` vs `102.61 MiB` on CSV; `121.61 MiB` vs `95.97 MiB` on ASC; `133.59 MiB` vs `110.12 MiB` on BLF). This fixed overhead comes from Rayon's 8-thread pool stacks and native `.so` mapping.
   - Peak RSS stays flat and bounded regardless of file size (`~120–134 MiB` on `>105 MiB` inputs), saving `469–590 MiB` (`-79.6%` to `-82.9%`) compared to materializing all frames into Python dicts (`full_read`: `589–712 MiB`).
2. **Peak RSS Overhead on `full_read` (`+0.20%` CSV, `+7.13%` ASC, `+6.46%` BLF)**:
   - `BusSessionLogger.read_log_frames` still constructs a Python `list[dict]` for every frame. Prefer `BusSessionLogger.iter_log_frames` (`45.3–45.5 MiB` RSS flat across `>105 MiB` inputs) for large files.
3. **Multiplexed DBC Messages Trigger Per-File Fallback in `compare_logs`**:
   - Because Phase 1's `DbcDecoder` skips multiplexed messages (`msg.is_multiplexed()`, such as `0x210 BMS_CellMuxDiag` in `sample_dbc/powertrain_ev.dbc`), any file containing a multiplexed DBC frame causes `macvector_rust_core.compare_logs` to return `None` for that file so `comparison.py` falls back to `_python_scan` (which still accelerates reading/TP/non-mux decode via Rust, but runs the frame loop sequentially in Python). Files without multiplexed messages execute 100% natively in Rayon; in a mixed pair, only the file containing the unsupported message falls back.
4. **Compressed BLF Output Size (`+37.9%` Larger Than `python-can`)**:
   - On 250,000 structured frames, Rust `LogWriter` writes `3,073,690` B (`2.93 MiB`, `2.01×` faster) vs `python-can` `BLFWriter`'s `2,228,478` B (`2.13 MiB`), reflecting faster zlib compression settings. Both files are 100% mutually readable.
5. **Async Write Benchmark Queue Sizing**:
   - To guarantee equal processed counts (`0` dropped frames) under an unpaced tight Python loop, `async_write` configures `queue_size = frame_count + 64`. In live capture (`default queue_size=65536`), `record_frame` stays non-blocking and counts queue overflow in `dropped_frames`. Per-frame Python tuple creation and `Queue.put_nowait` bound the single-producer `async_write` speedup (`1.59×–2.09×`).
6. **BLF File Size vs Frame Count**:
   - Because BLF zlib-compresses structured CAN traffic to `~12 B/frame`, the BLF workload uses `250,000` frames/file (`2.93 MiB` compressed per file, `500,000` frames total) while CSV (`52.55 MiB`/file) and ASC (`53.55 MiB`/file) serve as the `>50 MiB per file` headline workloads.
