# MacVector — Architecture & IPC/API Contract

## 1. Architectural Overview

**MacVector** is a native macOS automotive bus analysis suite (comparable to **Vector CANalyzer / CANoe + CANdb++**) engineered for **Apple Silicon (`arm64`) and Intel (`x86_64`)** macOS desktops while maintaining zero dependency on Windows-only Vector XL DLLs and 100% compatibility with **`neuhai/UXAgent`**'s Universal Web Connector.

```mermaid
flowchart LR
    subgraph Hardware["macOS CAN Hardware & Virtual Bus"]
        HW1["PCAN-USB / MacCAN (pcan)"]
        HW2["Lawicel / CANable (slcan)"]
        HW3["Candlelight / Geschwister Schneider (gs_usb)"]
        HW4["Network / Bridge (socketcan / udp_multicast)"]
        HW5["CANalyst-II / IXXAT (canalystii / iscan)"]
        SIM["Built-in Virtual CAN + J1939 + TP Simulator (virtual)"]
    end

    subgraph Backend["Python Async Engine (FastAPI + python-can + cantools)"]
        ABS["Modular Bus Abstraction Layer (CAN / CAN FD; future LIN / Ethernet)"]
        DBC["cantools DBC Studio Engine (Multi-DBC, 8x8 Bit Matrix, Multiplexing)"]
        J1939["SAE J1939 Decoder + TP Reassembler (BAM & RTS/CTS)"]
        TX["Interactive & Cyclic Transmit Scheduler"]
        LOG["Bus Recorder & Offline Replayer (.asc, .blf, .csv; reads .trc, .log)"]
        WS["REST + Batched Real-Time WebSocket Stream (/ws/stream)"]
    end

    subgraph Desktop["MacVector.app (Electron Native Shell + Vite/TS Engineering UI)"]
        CFG["Bus & Hardware Config Manager"]
        TRC["Virtualized Trace Window (Scroll & Overwrite)"]
        GRP["60 FPS Canvas Graphics Oscilloscope"]
        CDB["CANdb++ Inspector & 8x8 Bit-Layout Editor"]
        TXU["Transmit & Replay Console"]
    end

    subgraph UX["UXAgent Automated Evaluation (ux-evaluation/)"]
        UXA["neuhai/UXAgent Playwright Universal Web Connector"]
        PER["Automotive Engineer Personas & SUS Survey"]
    end

    Hardware --> ABS
    ABS --> J1939
    J1939 --> DBC
    DBC --> WS
    TX --> ABS
    ABS <--> LOG
    WS <--> Desktop
    UXA <--> Desktop
    PER --> UXA
```

---

## 2. Folder Structure

```text
mac-vector/
├── docs/
│   └── ARCHITECTURE.md              # Architecture, tech stack, and REST/WS IPC contract
├── sample_dbc/
│   ├── powertrain_ev.dbc            # Standard 11-bit CAN / EV Powertrain & Chassis DBC (with enums & multiplexing)
│   └── j1939_heavy_duty.dbc         # SAE J1939 29-bit Heavy-Duty Fleet DBC (EEC1, CCVS1, ET1, EC1/VIN multi-packet TP)
├── backend/
│   ├── pyproject.toml               # Python package & dependencies (python-can, cantools, fastapi, uvicorn, websockets)
│   ├── macvector_server.py          # PyInstaller / standalone CLI entrypoint for bundled macOS .app sidecar
│   ├── macvector/
│   │   ├── __init__.py
│   │   ├── models.py                # Pydantic schemas for channels, frames, signals, J1939, DBCs, TX jobs, logs
│   │   ├── protocol_base.py         # Modular BusTransport abstraction (CAN/CAN-FD v1; extensible to LIN/Ethernet)
│   │   ├── can_bus/
│   │   │   ├── hardware.py          # macOS python-can driver discovery (pcan, slcan, gs_usb, canalystii, virtual...)
│   │   │   ├── hardware_scan.py     # Runs one hardware scan at a time, off the event loop
│   │   │   ├── pcan_driver.py       # One thread for every call that can start or stop the PCAN driver
│   │   │   └── manager.py           # Multi-channel async CAN receiver/transmitter, bus load & error statistics
│   │   ├── dbc/
│   │   │   └── engine.py            # cantools DBC parser, channel binder, 8x8 bit-layout calculator, signal editor & saver
│   │   ├── j1939/
│   │   │   └── decoder.py           # 29-bit J1939 ID parser (Priority, EDP, DP, PF, PS, SA, DA, PGN) + TP.CM/TP.DT BAM & RTS/CTS
│   │   ├── sim/
│   │   │   └── traffic.py           # Realistic automotive Standard CAN + Extended CAN + J1939 + Multi-packet BAM/RTS-CTS simulator
│   │   ├── logging_io/
│   │   │   ├── recorder.py          # python-can .asc, .blf, and .csv session logger and offline timed replayer
│   │   │   └── text_formats.py      # Read-only import of PEAK .trc and candump .log files
│   │   └── api/
│   │       └── server.py            # FastAPI REST endpoints + high-throughput batched WebSocket broadcaster
│   └── tests/
│       ├── test_j1939.py            # J1939 PDU1/PDU2 PGN extraction & BAM/RTS-CTS Transport Protocol unit tests
│       ├── test_dbc_engine.py       # cantools DBC loading, 8x8 bit layout Intel/Motorola math, editing & export tests
│       ├── test_logging_replay.py   # .asc, .blf, .csv round-trip recording & replay tests
│       └── test_api_flow.py         # End-to-end REST + WebSocket virtual CAN simulation & TX verification
├── frontend/
│   ├── index.html
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   └── src/
│       ├── main.tsx
│       ├── App.tsx                  # Dockable/split + tabbed Vector-style workspace & macOS shortcut dispatcher
│       ├── types/index.ts           # TypeScript mirror of backend IPC models
│       ├── api/client.ts            # REST client + high-frequency ring-buffered WebSocket frame consumer
│       ├── styles/index.css         # Dark-mode automotive instrument design system (Vanilla CSS, zero purple)
│       └── components/
│           ├── TopToolbar.tsx       # Start/Stop Measurement, Bus Load %, FPS, Error Counter, Quick Workspace Presets
│           ├── BusConfigPanel.tsx   # Multi-channel CAN1/CAN2 setup, bitrate/FD, hardware detection, DBC bindings
│           ├── TraceWindow.tsx      # Virtualized Scroll & Overwrite modes, J1939 PGN/TP view, signal expansion, regex filter
│           ├── GraphicsWindow.tsx   # 60 FPS Canvas oscilloscope, multi-Y-axis, pan/zoom, Cursor A/B Δt & ΔY, PNG/CSV export
│           ├── CanDbStudio.tsx      # CANdb++ equivalent: Nodes/Messages/Signals/Enums/Attributes + 8x8 Bit Matrix + Editor
│           ├── TxMessageList.tsx    # Messages to send: select, start, stop, edit in place (start rules in utils/txBatch.ts)
│           └── TransmitReplay.tsx   # Message editor (DBC signals or raw data) + .asc/.blf/.csv Recorder & Offline Replay
├── electron/
│   ├── main.cjs                     # macOS native BrowserWindow, Menu Bar, native dialogs, bundled Python sidecar lifecycle
│   ├── preload.cjs                  # Secure contextBridge IPC for macOS file dialogs & menu shortcuts
│   └── entitlements.mac.plist       # macOS hardened runtime & USB/network entitlements for CAN interfaces
├── scripts/
│   ├── build_macos_app.sh           # Reproducible PyInstaller + Vite + electron-builder standalone MacVector.app & .dmg builder
│   └── verify_app_bundle.py         # Structural verifier for MacVector.app bundle layout & Info.plist
├── .github/workflows/
│   └── build-macos.yml              # GitHub Actions CI building universal/arm64/x64 MacVector.app & .dmg on macos-latest
└── ux-evaluation/
    ├── .env.example                 # Documented LLM & UXAgent configuration variables
    ├── uxagent/                     # Cloned neuhai/uxagent repository + Universal Web Connector integration
    ├── configs/                     # Automotive runConfig.yaml & SUS questionnaire configs
    ├── personas/                    # Generated Automotive Engineer Personas JSON
    ├── scenarios/                   # Automated UXAgent task runner & Universal Web Connector harness
    └── reports/                     # Usability findings & UX iteration changelog
```

---

## 3. Technology Stack Rationale

1. **Python 3.12 Backend (`python-can` + `cantools` + `FastAPI` + `uvicorn`):**
   - Native support for macOS CAN adapters (`pcan`, `slcan`, `gs_usb`, `canalystii`, `socketcan`/`udp_multicast`, `virtual`) without Windows Vector XL DLLs.
   - `cantools` handles industry-standard `.dbc` parsing, Intel/Motorola endianness, signed/float scaling, multiplexed signals, value tables, and `.dbc` serialization.
   - `python-can`'s `ASCWriter`/`ASCReader`, `BLFWriter`/`BLFReader`, and `CSVWriter` provide genuine Vector-compatible `.asc` and `.blf` binary logging out of the box.
2. **Vite + React + TypeScript + Vanilla CSS Frontend:**
   - Custom virtualized Trace viewport renders only visible rows (~35 DOM nodes) even with 50,000+ buffered frames at 2,000+ frames/sec.
   - Dedicated 60 FPS `requestAnimationFrame` `<canvas>` oscilloscope paired with semantic ARIA readouts and controls so both human engineers and `UXAgent`'s `parser.js` DOM stripper can inspect every signal and cursor delta.
3. **Electron macOS `.app` Wrapper + PyInstaller Bundled Python Runtime:**
   - Packages cleanly into `MacVector.app` for both Apple Silicon (`arm64`) and Intel (`x64`).
   - Exposes the exact same UI over a local HTTP port during development/testing so `neuhai/UXAgent`'s Playwright Universal Web Connector can evaluate the live application directly.

---

## 4. REST & WebSocket IPC Contract

Base URL: `http://127.0.0.1:8765` (configurable via `MACVECTOR_PORT`)

### API access

Every HTTP and WebSocket request passes `backend/macvector/api/guard.py` first.

- The `Host` header must be a loopback name (`127.0.0.1`, `localhost` or `[::1]`). `MACVECTOR_ALLOWED_HOSTS` adds names, separated by commas.
- Requests from another website are refused. `MACVECTOR_ALLOWED_ORIGINS` adds trusted origins, such as the Vite dev server in `npm run dev:backend`.
- If `MACVECTOR_API_TOKEN` is set, every request must send it in the `X-MacVector-Token` header. The desktop app sets a new one at every launch. The engine does not listen on a non-loopback `--host` without a token.

Sending on a physical interface also needs a `confirmation_token`. Without a matching one, the engine answers `409` and sends nothing. Virtual and UDP multicast channels do not need it.

### REST Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Engine readiness, active measurement state, uptime |
| `GET` | `/api/hardware/interfaces` | Detect available macOS `python-can` interfaces & serial/USB ports |
| `GET` | `/api/channels` | List configured channels (`CAN1`, `CAN2`), bitrates, DBC bindings, live bus stats |
| `POST` | `/api/channels` | Add or update a channel configuration (`interface`, `channel`, `bitrate`, `fd`, `data_bitrate`, `dbc_ids`, `simulator_profile`) |
| `POST` | `/api/measurement/start` | Start CAN bus measurement across enabled channels (and optional virtual traffic simulator) |
| `POST` | `/api/measurement/stop` | Stop measurement and cyclic transmitters cleanly |
| `GET` | `/api/dbc` | List loaded `.dbc` databases and summary counts (nodes, messages, signals) |
| `POST` | `/api/dbc/upload` | Upload/load a `.dbc` file (multipart or raw text + filename) and optionally bind to a channel |
| `POST` | `/api/dbc/load-sample` | Load bundled `powertrain_ev.dbc` or `j1939_heavy_duty.dbc` |
| `GET` | `/api/dbc/{dbc_id}` | Full CANdb++ schema: nodes, messages, signals, value tables, attributes, comments, 8x8 bit matrix |
| `PUT` | `/api/dbc/{dbc_id}/messages/{frame_id}/signals/{signal_name}` | Edit signal definition (start bit, length, byte order, signed/float, scale, offset, min/max, unit, mux, comment) with overlap validation |
| `POST` | `/api/dbc/{dbc_id}/messages/{frame_id}/signals` | Add a new signal to a DBC message |
| `GET` | `/api/dbc/{dbc_id}/export` | Export modified `.dbc` file text cleanly |
| `GET` | `/api/transmit/jobs` | List single-shot / active periodic transmit jobs |
| `POST` | `/api/transmit/confirm` | Confirm one physical send of this exact message. Returns a single-use `confirmation_token` and sends nothing |
| `POST` | `/api/transmit/messages/{id}/confirm` | The same for a saved message, used with `/api/transmit/messages/{id}/start` |
| `POST` | `/api/transmit/send` | Transmit single-shot or start/update cyclic periodic frame (via raw hex or physical signal dictionary) |
| `DELETE` | `/api/transmit/jobs/{job_id}` | Stop and remove a periodic transmit job |
| `POST` | `/api/logging/start` | Start recording live frames to `.asc`, `.blf`, or `.csv`. An existing filename returns `409`, and any current recording continues |
| `POST` | `/api/logging/stop` | Stop recording and return file path & frame count |
| `POST` | `/api/logging/upload` | Add an `.asc`, `.blf`, `.csv`, PEAK `.trc` (1.0 to 2.1) or candump `.log` file of up to 2 GB. `.trc` and `.log` content is checked and other text returns `400`. An existing filename returns `409` |
| `GET` | `/api/logging/files` | List recorded and imported log files (`.asc`, `.blf`, `.csv`, `.trc`, `.log`) |
| `GET` | `/api/logging/download/{filename}` | Download a recorded or imported log file |
| `POST` | `/api/replay/start` | Replay an existing or uploaded log into Trace & Graphics (with speed multiplier). A `.trc` or `.log` file with a channel that is not set up returns `400`, unless `channel_override` is set |
| `POST` | `/api/replay/stop` | Stop active offline log replay |

### Real-Time WebSocket Stream (`WS /ws/stream`)

To achieve glitch-free 60 FPS UI updates under heavy bus load (thousands of frames/sec), the backend batches incoming/outgoing CAN frames every `25 ms` into a compact JSON envelope:

```json
{
  "type": "frame_batch",
  "server_time": 1766097800.125,
  "stats": {
    "running": true,
    "replaying": false,
    "recording": false,
    "channels": {
      "CAN1": { "bus_load_pct": 24.6, "fps": 412.0, "rx_count": 18420, "tx_count": 120, "error_count": 0, "status": "connected" },
      "CAN2": { "bus_load_pct": 14.2, "fps": 185.0, "rx_count": 8210, "tx_count": 45, "error_count": 0, "status": "connected" }
    }
  },
  "frames": [
    {
      "seq": 18540,
      "timestamp": 1766097800.121402,
      "rel_time": 14.281402,
      "dt": 0.010004,
      "channel": "CAN1",
      "direction": "Rx",
      "arbitration_id": 217056256,
      "id_hex": "0x0CF00400",
      "is_extended": true,
      "is_fd": false,
      "is_remote": false,
      "is_error": false,
      "dlc": 8,
      "data_hex": "F0 7D 84 4E 13 00 F0 FF",
      "data_ascii": ".}.N....",
      "message_name": "EEC1",
      "sender": "Engine_ECU",
      "signals": {
        "EngineSpeed": { "raw": 20046, "value": 2505.75, "unit": "rpm", "label": null },
        "EngineTorqueMode": { "raw": 0, "value": 0, "unit": "", "label": "LowIdleGovernor" }
      },
      "j1939": {
        "priority": 3,
        "edp": 0,
        "dp": 0,
        "pf": 240,
        "ps": 4,
        "pdu_format": "PDU2",
        "pgn": 61444,
        "pgn_hex": "0x0F004",
        "pgn_label": "EEC1",
        "sa": 0,
        "sa_hex": "0x00",
        "da": 255,
        "da_hex": "0xFF",
        "is_tp_reassembled": false,
        "tp_protocol": null,
        "tp_total_bytes": null
      }
    }
  ]
}
```
