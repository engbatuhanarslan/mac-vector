# MacVector v1.1 Receive-Only CAN Hardware Smoke Check (`#1108` / `#1109`)

This runbook documents the **100% simulated receive-only CAN hardware smoke check** prepared for `#1108`, its expected deterministic results, and the **remaining physical hardware verification steps** handed off to TestExpert (`#1109`).

## 1. Scope & Safety Boundary

- **`#1108` (Completed in Simulation Only):** Exercises MacVector's full backend receive pipeline (`FastAPI` REST API → `WorkspaceSessionCoordinator` → `PythonCanChannelTransport` → `can.Notifier` / `AsyncBufferedReader` → `DbcEngine` → `J1939TransportReassembler` → `LiveBusMonitor`) using in-memory `FakeListenOnlyPcanBus` instances and deterministic fake CAN/J1939 inputs.
- **No Physical Hardware Touched:** `scripts/can_rx_smoke.py` and `backend/tests/test_can_rx_smoke.py` patch `can.Bus` and force `MACVECTOR_AUTOSTART=0` so no real adapter (`pcan`, `slcan`, `gs_usb`, `canalystii`, `socketcan`, `iscan`, `udp_multicast`) or default virtual bus is ever opened.
- **Zero Transmission Guarantee (Simulation Only):** `FakeListenOnlyPcanBus` asserts `listen_only=True` at open and raises `TransmitAttemptError` on any `bus.send()` call. Negative TX API tests (single-shot, periodic, and saved-message transmit rejections) run **exclusively inside this fake simulation** and must never be run against physical hardware.

## 2. Reproducible Simulated Commands

Run from the repository root using the project's backend Python environment (`backend/.venv/bin/python` or your active virtualenv `python`):

```bash
# Human-readable simulated receive-only smoke report
PYTHONPATH=backend backend/.venv/bin/python scripts/can_rx_smoke.py

# Machine-readable JSON report (exits 0 on PASS, non-zero on FAIL)
PYTHONPATH=backend backend/.venv/bin/python scripts/can_rx_smoke.py --json

# Focused pytest suite for the receive-only smoke check & fail-closed guards
cd backend && PYTHONPATH=. .venv/bin/pytest -q tests/test_can_rx_smoke.py
```

## 3. Expected Simulated Results

| Check | Expected Outcome |
| --- | --- |
| Execution mode | `mode: "simulation_only"`, `physical_hardware_touched: false` |
| Bus open flags | `PCAN_USBBUS1` (500 kbps) and `PCAN_USBBUS2` (250 kbps) opened with `listen_only=True` |
| Injected fake RX frames | `7` raw frames (`2` Classic EV on `CAN1`, `5` SAE J1939 on `CAN2`: 1× `EEC1` + 1× `TP.CM` BAM + 3× `TP.DT`) |
| Observed frame records | Exactly `8` records (`7` raw `Rx` frames + `1` synthetic reassembled 17-byte `VI_FleetIdent` J1939 TP frame); all `direction == "Rx"` |
| Decoded signal spot-checks | `VCU_DriveCommand.TorqueRequestNm = 120.0 Nm`, `BMS_PackTelemetry.PackVoltageV = 400.0 V`, `BMS_PackTelemetry.StateOfChargePct = 80.0 %`, `EEC1.EngineSpeed = 1500.0 rpm`, `VI_FleetIdent.ModelYear = 2026`, `VI_FleetIdent.EngineRatedPowerKw = 450.0 kW` |
| Simulated-only TX block checks | Single-shot & periodic `POST /api/transmit/send` return `HTTP 400`, saved TX start returns `HTTP 409`, `GET /api/transmit/jobs == []` |
| Transmit counters & driver calls | `tx_attempts == 0` on all fake buses; `tx_count == 0`, `tx_attempt_count == 0`, `tx_failed_count == 0` in `/api/health`; zero `direction == "Tx"` entries and empty `errors` in `/api/statistics` |
| PCAN status polling | `bus.status()` polled `>= 1` time per opened channel (`PCAN_USBBUS1` and `PCAN_USBBUS2`) without error or TX |
| Clean shutdown | `POST /api/measurement/stop` reports `running: false` and shuts down every bus |
| Fail-closed behavior (pytest) | Driver rejection of `listen_only=True` leaves channel in `error` with zero fallback to active mode; unsupported interfaces (e.g. `slcan`) return `HTTP 400` before `can.Bus` is called |

---

## 4. Remaining Physical Verification Steps for TestExpert (`#1109`)

Physical hardware verification **must not start** until all mandatory safety preconditions below are satisfied. **Stop immediately if any wiring, bitrate, silent-mode, or authorization detail is uncertain.**

### Mandatory Safety Preconditions

1. **Explicit Authorization:** Obtain explicit user approval before connecting any physical CAN adapter, loading real CAN drivers, or starting measurement on physical hardware. Never run physical tests implicitly or automatically in CI.
2. **Isolated Bench Only:** Connect only to an existing, authorized, isolated lab/bench CAN bus with proper 120 Ω termination and known bitrate. **Never connect to a live vehicle, powertrain, or production CAN network.**
3. **Silent / Listen-Only Mode Only:** Configure the MacVector channel with `interface: "pcan"`, `listen_only: true`, and `simulator_profile: "none"`. Do **not** disable `listen_only`, do **not** generate traffic, and do **not** submit any transmit requests (not even negative TX API probes) against the physical channel. Negative TX tests remain exclusively in the `#1108` fake simulation.

### Step-by-Step Passive Physical Observation Checklist (`#1109`)

1. **Driver & Channel Discovery (Read-Only):**
   - Verify MacCAN `libPCBUSB.dylib` is installed on the macOS host.
   - Start MacVector with `MACVECTOR_AUTOSTART=0` and call `GET /api/hardware/interfaces`.
   - Confirm `pcan` reports `driver_available: true` and lists the expected bench channel (e.g., `PCAN_USBBUS1`). Stop if the channel or driver state is unexpected.
2. **Configure Receive-Only Channel:**
   - Call `POST /api/channels` for `CAN1` with `interface: "pcan"`, `hardware_channel: "PCAN_USBBUS1"`, the bench's known bitrate (e.g., `500000` or `250000`), `listen_only: true`, `simulator_profile: "none"`, and disable `CAN2`.
3. **Connect & Passively Observe Existing Bench Traffic:**
   - Call `POST /api/measurement/start` and confirm `CAN1` reaches `status: "connected"` with `bus_warning: null`. If connection fails or `listen_only` is rejected, stop and record the fail-closed error.
   - Passively observe **existing** traffic already present on the authorized isolated bench (do not generate or inject traffic).
   - Confirm observed frames appear in `GET /api/frames/recent` and `/ws/stream` with `direction: "Rx"`, expected IDs, DLC, payload bytes, and decoded DBC signals.
   - Confirm `GET /api/health` shows `tx_count == 0`, `tx_attempt_count == 0`, `tx_failed_count == 0`, `GET /api/transmit/jobs == []`, and `GET /api/statistics` has zero `Tx` entries.
   - Using the bench's existing monitoring setup (e.g., oscilloscope or passive analyzer), confirm MacVector remains electrically silent (zero TX frames and no ACK bits driven onto the bus).
4. **Clean Stop & Evidence Capture:**
   - Call `POST /api/measurement/stop` and confirm `running: false` and `CAN1` is `disconnected`.
   - Record macOS version, `libPCBUSB.dylib` version, adapter model/firmware, bitrate, captured `/api/health`, `/api/statistics`, and `/api/frames/recent` excerpts, and confirmation that no TX or ACK activity occurred.

### What Remains Unverified Until `#1109` Runs Physically

- Real macOS `libPCBUSB.dylib` dynamic library loading and `can.detect_available_configs(interfaces=["pcan"])` hardware enumeration.
- Real PEAK PCAN-USB / PCAN-USB FD firmware honoring `PCAN_LISTEN_ONLY` electrically (passive bus monitoring with no ACK or TX dominant bits).
- Physical transceiver electrical behavior (termination, sample point, bitrate accuracy, and real CAN error frames / `BUSHEAVY` / `BUSOFF` status registers).
- Real macOS USB hot-unplug and manual reconnect recovery timing with a physical PEAK adapter.
