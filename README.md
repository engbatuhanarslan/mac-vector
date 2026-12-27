# MacVector — Automotive CAN, CANdb++ & SAE J1939 Suite for macOS

**MacVector** is a native **macOS desktop application suite** (packaged as a standalone `.app` bundle and `.dmg` for **Apple Silicon `arm64` and Intel `x86_64`**) powered by **`python-can`** and **`cantools`**, delivering a Vector **CANalyzer / CANoe + CANdb++** automotive engineering workflow without relying on Windows-only Vector XL DLLs.

It also integrates **[`neuhai/UXAgent`](https://github.com/neuhai/uxagent)** inside [`ux-evaluation/`](file:///home/antigravity/engbatuhanarslan/mac-vector/ux-evaluation) to run automated multi-persona usability testing via UXAgent's Playwright Universal Web Connector.

---

## Core Capabilities

1. **Bus & Hardware Configuration Manager**
   - Simultaneous multi-channel configuration (`CAN1`, `CAN2`, `CAN3`…), bitrates (`125k`, `250k`, `500k`, `1M`), **CAN FD** data bitrates (`2M`–`8M`), and multi-DBC channel bindings.
   - Out-of-the-box macOS `python-can` hardware support: `virtual`, `slcan` (`/dev/cu.usbmodem*`), `pcan` (MacCAN PCBUSB), `gs_usb` (Candlelight/libusb), `canalystii`, `udp_multicast`, `socketcan`, and `iscan`.
   - Built-in **Virtual CAN + SAE J1939 + Multi-Packet Transport Protocol Simulator** so every feature works without physical CAN hardware.

2. **Trace Window (CAN & J1939 Bus Monitor)**
   - Virtualized high-throughput table displaying Relative/Absolute Timestamp, `Δt` (ms), Channel, Direction (`Rx`/`Tx`), CAN ID (`Hex`/`Dec`), Frame Type (`Std`/`Ext`/`FD`/`RTR`/`ERR`), DLC, Raw Data (`Hex` + `ASCII`), and Decoded Message + Signal Values.
   - Both **Chronological (Scroll) Mode** and **Fixed / Overwrite Mode** (grouped in place by CAN ID / SAE J1939 PGN).
   - Expandable rows showing individual physical signal values, units, enum value-table labels, SPNs, and one-click **"Plot"** triggers.
   - Instant filtering by CAN ID, J1939 PGN, message/signal name, channel, quick-filter presets, or `/regex/`, plus **Pause / Freeze** buffer inspection.

3. **Graphics Window (60 FPS Real-Time Signal Oscilloscope)**
   - Hardware-accelerated 60 FPS `<canvas>` oscilloscope with drag-and-drop or one-click multi-signal selection onto dual Y-axes (`Y1` & `Y2`).
   - Pan, wheel-zoom, auto-scale, pause/resume, **Cursor A & Cursor B `Δt` and `ΔY` delta measurement readout table**, and **PNG / CSV** export.

4. **CANdb++ Studio (DBC Viewer, 8×8 Bit Matrix & Editor)**
   - Load multiple `.dbc` files, bind them to channels, and browse **Messages**, **Signals**, **Nodes (ECUs)**, **Value Tables (Enums)**, **Attributes**, and **Comments**.
   - Interactive **8×8 Byte/Bit Matrix Layout Grid** supporting both **Intel (Little-Endian `@1`)** and **Motorola (Big-Endian `@0`)** bit ordering plus **Multiplexed (`M` / `m0`, `m1`)** signals.
   - Edit or create signals with multiplex-aware bit-overlap validation and export modified `.dbc` files cleanly.

5. **SAE J1939 + Transport Protocol (`TP.CM` / `TP.DT`)**
   - Automatic 29-bit J1939 ID breakdown into **Priority**, **EDP/DP**, **PDU1/PDU2**, **PGN**, **Source Address (SA)**, and **Destination Address (DA)**.
   - Full stateful multi-packet reassembly for both **BAM (`0x20` broadcast)** and **peer-to-peer `RTS/CTS` (`0x10`/`0x11`/`0x13`)** sessions (`> 8` bytes decoded seamlessly in Trace and Graphics).

6. **Interactive Transmit Generator & `.asc` / `.blf` / `.csv` Logging + Offline Replay**
   - Single-shot and cyclic periodic CAN frame transmission in **DBC Engineering Signals Mode** (physical units & enum dropdowns) or **Raw Hex Mode**.
   - Native Vector-compatible `.asc`, binary `.blf`, and `.csv` recording and timed offline log replay.

## Everyday measurement workflow

1. In **Transmit & Logging**, choose a raw frame or DBC message and use **Add to TX List**. Saving a row sends nothing. With measurement running, send a row once or start its cycle. Stop a running row before editing or removing it. Hardware sends require confirmation. Accepted TX counts indicate driver submissions only.
2. **Save Project** downloads a portable `.mvproj` containing channel settings, embedded DBCs, saved TX definitions, plot selections, chart appearance and trace filters. **Open Project** replaces the workspace after confirmation. Stop measurement, recording and replay first. Trace samples, recordings, active jobs and hardware confirmations are excluded.
3. Enable **Listen Only** before starting measurement on PCAN or a virtual channel. This blocks transmission and pauses that channel's virtual simulator. PCAN requires explicit driver support and fails to open if passive mode is unsupported.
4. **Bus Statistics** shows per-channel rates and estimated load, message frequency over the last second and the latest 200 errors. Replay and synthetic reassemblies are excluded. Starting a measurement resets the statistics.
5. RX timing uses the DBC cycle if present, otherwise at least three stable intervals from observed messages. **Late** starts at the larger of 1.5 cycles and one cycle plus 50 ms. **Missing** starts at the larger of three cycles and one cycle plus 150 ms. Filter these in Bus Statistics or check the Cycle column in live Trace overwrite mode.
6. **Bus & Hardware Config** scans for adapters every three seconds while visible. If a PCAN channel is lost, its jobs stop. After the adapter returns, use **Reconnect** on that channel and restart any required transmissions explicitly.

---

## Quick Start (Development & Desktop App)

```bash
# 1. Backend Python environment & unit/integration tests
uv venv backend/.venv
uv pip install --python backend/.venv/bin/python -e "backend[dev]"
backend/.venv/bin/pytest backend/tests -v

# 2. Frontend build
npm --prefix frontend install
npm --prefix frontend run build

# 3. Launch native Electron desktop window (spawns Python CAN engine automatically)
npm install
npm start
```

### Build Standalone `MacVector.app` (& `.dmg` on macOS)

```bash
chmod +x scripts/build_macos_app.sh
./scripts/build_macos_app.sh
```

Produces verified Apple Silicon (`release/mac-arm64/MacVector.app`) and Intel (`release/mac/MacVector.app`) bundles containing the standalone PyInstaller `python-can` + `cantools` runtime and bundled sample DBCs (`sample_dbc/powertrain_ev.dbc` and `sample_dbc/j1939_heavy_duty.dbc`). See [docs/ARCHITECTURE.md](file:///home/antigravity/engbatuhanarslan/mac-vector/docs/ARCHITECTURE.md) for the full IPC contract.

---

## UXAgent Automated Usability Evaluation (`ux-evaluation/`)

1. Configure optional cloud LLM API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or default offline `UXAGENT_LLM_PROVIDER=local_automotive`) by copying `ux-evaluation/.env.example` to `ux-evaluation/.env`.
2. Start the MacVector UI server and run the UXAgent multi-persona evaluation + HTML Result Viewer:

```bash
backend/.venv/bin/python backend/macvector_server.py --port 8765 &
cd ux-evaluation/uxagent
uv sync
uv run python ../scenarios/run_automotive_ux_eval.py --round polished --url http://127.0.0.1:8765/ --max-steps 6
uv run python ../result_viewer.py
```

Inspect generated traces, DOM snapshots, screenshots, and SUS usability reports in `ux-evaluation/uxagent/runs/` and `ux-evaluation/reports/uxagent_result_viewer.html`.