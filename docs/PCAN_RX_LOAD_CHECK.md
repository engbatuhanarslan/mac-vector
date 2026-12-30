# MacVector PCAN Receive-Only Load & Regression Check

This runbook documents the reproducible **PCAN receive-only load and regression check** (`scripts/pcan_rx_load_check.py` and `backend/tests/test_pcan_rx_load_check.py`), complementing the baseline smoke check in [CAN_RX_SMOKE_CHECK.md](CAN_RX_SMOKE_CHECK.md).

## 1. Scope & Safety Boundary

- **Simulated Load & Regression (CI + Local):** Exercises MacVector's full receive pipeline (`FastAPI` REST + `/ws/stream` WebSocket -> `WorkspaceSessionCoordinator` -> `PythonCanChannelTransport` -> `can.Notifier` / `AsyncBufferedReader` -> `DbcEngine` -> `J1939TransportReassembler` -> `LiveBusMonitor`) using in-memory `FakeListenOnlyPcanBus` instances.
- **No Physical Hardware Opened Automatically:** `scripts/pcan_rx_load_check.py` patches `can.Bus` and forces `MACVECTOR_AUTOSTART=0` for all simulated load cycles.
- **Zero Transmission Guarantee (Simulation):** Every fake PCAN bus enforces `interface == "pcan"` and `listen_only=True` at open and raises `TransmitAttemptError` on any `bus.send()` call. Negative TX API rejections (`POST /api/transmit/send` single-shot and periodic) run **exclusively in simulation**.
- **Read-Only Hardware Discovery (`--probe-hardware`):** Queries `discover_hardware_interfaces()` and `PCANBasic.GetValue()` (condition/version/part number) without ever calling `PCANBasic.Initialize()`, opening `can.Bus`, altering hardware settings, interrupting another connection, or transmitting.

## 2. Reproducible Commands

Run from the repository root:

```bash
# Default simulated multi-channel load/regression check (human-readable)
PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py

# Machine-readable JSON output (exits 0 on PASS, non-zero on FAIL)
PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py --json

# Heavier local sustained load (200 batches/cycle across 2 stop/restart cycles)
PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py \
  --cycles 2 --batches 200 --batch-interval-ms 5 --json

# Include non-invasive read-only PCAN driver/adapter discovery on a macOS host
PYTHONPATH=backend backend/.venv/bin/python scripts/pcan_rx_load_check.py \
  --probe-hardware --json

# Deterministic CI pytest suite
cd backend && PYTHONPATH=. .venv/bin/pytest -v tests/test_pcan_rx_load_check.py
```

## 3. What the Simulated Load Check Verifies

| Area | Verification |
| --- | --- |
| Multi-channel listen-only | `CAN1` (`PCAN_USBBUS1`, 500 kbps, Classic EV DBC) and `CAN2` (`PCAN_USBBUS2`, 250 kbps, SAE J1939 DBC) opened with `listen_only=True` |
| Mixed standard + extended/J1939 RX | 11-bit standard frames (`0x100 VCU_DriveCommand`, `0x200 BMS_PackTelemetry`, `0x311`, `0x412`) + 29-bit extended/J1939 frames (`0x18F0010B`, `0x0CF00400 EEC1`, `0x18FEF100 CCVS1`) + repeated multi-packet J1939 BAM TP (`VI_FleetIdent`, 17 bytes) |
| Counters & drop detection | Measures `input_raw_frames`, `health_rx_total`, `statistics_rx_total`, `ws_stream_received_records`, `pipeline_dropped_raw`, `ws_stream_dropped_records`, and `recording_dropped` |
| Exact loss & duplication detection | Every injected raw frame and reassembled TP message carries a unique deterministic `(channel, id, is_extended, payload)` fingerprint; checks `missing_raw_frames == 0`, `missing_reassembled_tp_frames == 0`, `duplicate_or_unexpected_records == 0`, and monotonic `seq` continuity (`seq_gaps == 0`, `seq_duplicates == 0`) |
| Timings & throughput | Records `start_duration_s`, `injection_duration_s`, `drain_duration_s`, `stop_duration_s`, `effective_input_fps`, `effective_rx_fps`, and `/ws/stream` delivery latency (`min`, `p50`, `p95`, `max` ms) |
| Stop/restart isolation | Injects an incomplete J1939 BAM TP prefix before Cycle 1 stop, verifies clean shutdown and zero post-stop ingestion of stale frames, then restarts into Cycle 2 with fresh bus instances, reset counters (`rx_count == 0`, `seq` restarts at `1`), empty initial WS snapshot, and zero cross-cycle frame leakage |
| Zero TX & status polling | `bus_tx_attempts == 0`, `health_tx_* == 0`, zero `Tx` entries in `/api/statistics`, empty `/api/transmit/jobs`, HTTP 400 listen-only rejections for simulated-only TX probes, and `>= 1` `bus.status()` poll per channel per cycle |

## 4. Result Separation: Simulated vs. Physical vs. Unverified

All JSON and human reports strictly separate three categories:

1. **`simulated`**: Deterministic CI-safe results using `FakeListenOnlyPcanBus` (`physical_hardware_touched: false`).
2. **`physical_discovery`**: Non-invasive read-only driver/channel check (`--probe-hardware`; `status: "not_run"` in CI). Never initializes or configures hardware.
3. **`physical_passive_rx`**: Remains `status: "unverified"` until explicitly authorized on an identified isolated bench with known bitrate, 120-ohm termination, active passive traffic source, and verified electrical listen-only behavior (zero TX/ACK bits). Follow Section 4 of [CAN_RX_SMOKE_CHECK.md](CAN_RX_SMOKE_CHECK.md) before any physical passive session.
