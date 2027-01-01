# MacVector

**Trace CAN traffic, decode SAE J1939 messages and plot signals on macOS.** MacVector includes two virtual buses, so you can explore an electric powertrain and a heavy-duty engine without a CAN adapter.

[Run from source](#run-from-source) · [Follow an engine speed signal](#follow-an-engine-speed-signal) · [Connect hardware](#connect-hardware) · [Build the desktop app](#build-the-desktop-app)

![MacVector in light mode with the CAN trace and live speed plots side by side](docs/screenshots/workspace.png)

*Split: Trace + Graphics (⌘3) shows incoming frames alongside motor and engine speed. All screenshots use the built-in simulators.*

## Run from source

Use macOS with Python 3.12, Node.js 22 and npm. These are the Python and Node.js versions used by the [macOS build workflow](.github/workflows/build-macos.yml).

```bash
git clone https://github.com/engbatuhanarslan/mac-vector.git
cd mac-vector
python3.12 -m venv backend/.venv
backend/.venv/bin/python -m pip install -e "backend[dev]"
npm ci --prefix frontend
npm ci
npm start
```

`npm start` builds the interface (`frontend/dist`) and opens the Electron desktop app. The app starts its local Python engine automatically.

For optional Rust acceleration of DBC decoding, J1939 processing, ASC/BLF/CSV recording and replay, and parallel log comparison, follow the [build instructions](backend/rust_core/README.md) and run `MACVECTOR_USE_RUST=1 npm start`. Python remains the default.

To launch the latest changes after pulling updates, close any older MacVector or Electron windows and re-run from the repository root:

```bash
git pull origin main
npm start
```

Running `npm start` always rebuilds the interface before opening. Standalone `.app` bundles under `release/` or `/Applications/MacVector.app` stay on their previous build until you rebuild them (see [Build the desktop app](#build-the-desktop-app)).

## Follow an engine speed signal

To match the screenshots, select **Light theme** at the bottom of the left sidebar. If the button says **Dark theme**, light mode is already on.

Under **Quick Access**, click **Start Measurement** (⌘R). In **Bus Status** on the right, look for **SIM** on both channels and check that the **RX** counters are climbing. A CAN database (DBC) tells MacVector how to turn each message's bytes into named values with units.

| Channel | Simulated traffic | Sample database | Signal to watch |
| --- | --- | --- | --- |
| CAN1 · 500 kbit/s | Electric powertrain | [powertrain_ev.dbc](sample_dbc/powertrain_ev.dbc) | `Inverter_Status.MotorRPM` |
| CAN2 · 250 kbit/s | SAE J1939 heavy-duty engine | [j1939_heavy_duty.dbc](sample_dbc/j1939_heavy_duty.dbc) | `EEC1.EngineSpeed` |

### 1. Find the message in Trace Monitor

Open **Trace Monitor** (⌘1), select **PGN 61444 (EEC1)** under **Quick Presets** and expand the row with the arrow in the **Sig** column. The parameter group number (PGN) identifies the J1939 message. Inside it, SPN 190 identifies the engine speed signal.

![Trace Monitor filtered to PGN 61444 with the EEC1 row expanded to show EngineSpeed in rpm](docs/screenshots/trace-eec1.png)

**Overwrite Mode** updates one row in place so you can watch the cycle time and changing bytes. Switch to **Chronological Mode** to see arrival order. **Pause / Freeze** holds the view for inspection.

### 2. Check how the bytes become rpm

Open **CANdb++ Studio** (⌘4), choose `j1939_heavy_duty.dbc`, select **EEC1** and click an **EngineSpeed** cell. The highlighted rows are bytes 3 and 4, counting from zero.

![The EEC1 bit matrix highlights EngineSpeed at start bit 24, with length 16, Intel byte order and a scale of 0.125](docs/screenshots/dbc-engine-speed.png)

In the trace above, those bytes are `46 1C`. The DBC specifies little-endian order, so the raw value is `0x1C46`, or 7,238. Multiply by the scale of 0.125 to get **904.75 rpm**, displayed as **904.8 rpm**.

To edit a definition, review the start bit, length, byte order, scale and unit. Use **Apply Signal Changes**, then **Export / Save .dbc** to keep a copy. The editor checks for overlapping signals and accounts for multiplexed layouts.

### 3. Measure the change over time

Open **Graphics Plotter** (⌘2). The default plots show **MotorRPM** in blue and **EngineSpeed** in green. Add another signal with **+ Plot** in Trace Monitor or the active signal catalog.

![Separate motor and engine speed plots with two draggable time cursors and the Signal Watch table](docs/screenshots/graphics.png)

- **Cursors A/B** measure elapsed time and the change in each signal between two points.
- **Signal Watch** reports current, minimum, maximum and mean values for the selected sample range.
- **Derived Math** combines signals, for example voltage × current for power. **Limits & Alarms** highlights values outside your chosen range.
- **PNG** saves a chart image. **CSV** exports samples for analysis.

### 4. Check message timing

Open **Bus Statistics** and select **Late or missing** to focus on delayed messages. Check the channel, CAN ID, expected cycle and time since the last frame. Starting a new measurement resets these statistics.

![Bus Statistics with per-channel frame rates, estimated bus load, message frequency and receive timing](docs/screenshots/bus-statistics.png)

<details>
<summary>How MacVector detects late and missing messages</summary>

MacVector uses the DBC cycle when available. Otherwise it learns the period from at least three stable receive intervals. A message is **late** at the greater of 1.5 cycles or one cycle plus 50 ms. It is **missing** at the greater of three cycles or one cycle plus 150 ms.

The live counters exclude replayed frames and synthetic messages assembled from multiple packets. The error history retains up to 200 entries.

</details>

## Record, replay and compare

In **Transmit & Logging** (⌘5), choose ASC, BLF or CSV and select **Start Recording**. To capture an event automatically, set a signal, crossing direction and threshold under **Auto-Record Signal Trigger**, then select **Arm Trigger**.

MacVector never replaces a recording. If you enter a filename that is already in use, choose another one.

![Transmit and Logging with five messages on virtual CAN1, four of them running, above the recording controls](docs/screenshots/transmit-logging.png)

- **Replay a recording** from the file list at the selected speed. Keep the matching DBCs loaded to decode signals. If the recording uses a channel that is not set up, add the channel or choose one under **Replay Channel**.
- **Import a log** in ASC, BLF or CSV format, PEAK TRC (`.trc`, versions 1.0 to 2.1) or SocketCAN candump log format (`.log`, recorded with `candump -l`). MacVector reads TRC and candump files but does not write them. In a candump file, `can0` becomes CAN1 and `can1` becomes CAN2. MacVector says when frames are missing in such a file, for example because the recorder lost them.
- **Compare two runs** in **Graphics Plotter → Compare 2 Logs**. Select two different files and choose signals to overlay by elapsed time. Each file can contain up to 512 MiB and 20 million frames. The plot shows up to 200 series per file and 2,000 points per series. Longer series retain their endpoints and the minimum and maximum in each group of samples.
- **Add messages to send** with **New message**, from a DBC or as raw data. Saving a message does not send it. Change a name or cycle time in the list, or select **Edit** for the rest. Stop a running message before you change it.
- **Send several messages** by selecting them and choosing **Start selected**, with measurement running. Cyclic messages start and the others are sent once. If one fails, the rest still start and the result names the failed one. **Stop all** stops every cyclic message. On a real CAN bus, one dialog lists every selected message and nothing is sent until you confirm it.

## Connect hardware

Stop measurement and open **Bus & Hardware Config**. Choose an available adapter and channel, match the bus bitrate, configure the data bitrate for CAN FD where supported, and bind the appropriate DBC. Interface availability depends on the adapter and its installed driver.

- **Listen Only** blocks transmission on supported PCAN and virtual channels. It also pauses the virtual simulator. A PCAN channel will fail to open if its driver cannot enable passive mode.
- **Hardware transmission** requires confirmation. The engine accepts one confirmation for one send of that exact message, and it expires after two minutes. Editing the message or reconnecting the channel cancels it. **TX accepted** means the driver accepted the write. It does not confirm that another device received the frame.
- **Reconnect** a disconnected PCAN channel after the adapter returns. Its previous transmit jobs stay stopped until you explicitly restart them.

### PEAK PCAN-USB driver on macOS (MacCAN PCBUSB)

PEAK-System PCAN-USB and PCAN-USB FD adapters use the third-party [MacCAN PCBUSB library](https://github.com/mac-can/PCBUSB-Library/releases) (`libPCBUSB.dylib`, universal Apple Silicon + Intel) on macOS.

1. Download and extract the latest `macOS_Library_for_PCANUSB_v*.tar.gz` release archive (for example `v0.13.1`):

   ```bash
   curl -fSL -o /tmp/pcbusb.tar.gz \
     https://github.com/mac-can/PCBUSB-Library/releases/download/v0.13.1/macOS_Library_for_PCANUSB_v0.13.1.tar.gz
   mkdir -p /tmp/pcbusb && tar -xzf /tmp/pcbusb.tar.gz -C /tmp/pcbusb
   ```

2. Install the library into Homebrew's library path (no `sudo` required for MacVector's Homebrew Python environment) and expose symlinks in `~/lib`:

   ```bash
   cp /tmp/pcbusb/PCBUSB/libPCBUSB.0.13.1.dylib /opt/homebrew/lib/libPCBUSB.0.13.1.dylib
   chmod 755 /opt/homebrew/lib/libPCBUSB.0.13.1.dylib
   ln -sf /opt/homebrew/lib/libPCBUSB.0.13.1.dylib /opt/homebrew/lib/libPCBUSB.dylib
   cp /tmp/pcbusb/PCBUSB/PCBUSB.h /opt/homebrew/include/PCBUSB.h
   mkdir -p ~/lib
   ln -sf /opt/homebrew/lib/libPCBUSB.0.13.1.dylib ~/lib/libPCBUSB.0.13.1.dylib
   ln -sf /opt/homebrew/lib/libPCBUSB.dylib ~/lib/libPCBUSB.dylib
   ```

3. *(Optional, for external tools that hardcode `/usr/local/lib`)* Install system-wide with administrator privileges:

   ```bash
   sudo /tmp/pcbusb/PCBUSB/install.sh
   ```

   If you downloaded the archive with a browser instead of `curl`, macOS attaches a `com.apple.quarantine` attribute that can cause Gatekeeper to pause or block loading `/usr/local/lib/libPCBUSB.dylib`. Approve `libPCBUSB.0.13.1.dylib` in **System Settings → Privacy & Security**, or remove and replace it with the `curl`-downloaded copy (`sudo rm -f /usr/local/lib/libPCBUSB.0.13.1.dylib && sudo cp /opt/homebrew/lib/libPCBUSB.0.13.1.dylib /usr/local/lib/libPCBUSB.0.13.1.dylib`).

4. In MacVector, open **Bus & Hardware Config** and click **Rescan USB / Serial Hardware** (no app restart required). Verify `pcan` reports **Loaded / Ready** and lists your channel (such as `PCAN_USBBUS1`).

## Save a workspace

**Save Project** creates a portable `.mvproj` file with channels, embedded DBCs, saved transmit definitions, plot selections, chart appearance and trace filters. Save recordings separately. Live samples, running jobs and hardware confirmations stay out of the project.

Stop measurement, recording and replay before using **Open Project**. Confirming the import replaces the current workspace and clears the trace.

## Build the desktop app

After installing the dependencies above, run the command for your Mac. Build each architecture on a matching host so the bundled Python engine matches the app.

```bash
# Apple Silicon
MACVECTOR_ARCH=arm64 ./scripts/build_macos_app.sh

# Intel
MACVECTOR_ARCH=x64 ./scripts/build_macos_app.sh
```

The script packages the interface, Python engine and sample DBCs under `release/` and checks the app bundle. To update your installed standalone app, replace `/Applications/MacVector.app` with the newly built `MacVector.app` from `release/`. Set `MACVECTOR_DMG=0` to skip the disk image. The [GitHub Actions workflow](https://github.com/engbatuhanarslan/mac-vector/actions/workflows/build-macos.yml) builds both architectures in separate jobs and uploads the disk images as workflow artifacts. The default configuration skips code signing.

To keep the MacVector icon on the disk image file in Finder, open the workflow artifact’s `.dmg.zip` with macOS Archive Utility. Downloading the raw `.dmg` can strip the file icon. The mounted disk and the app retain their icons either way.

### Linux and Windows (x64)

These packages are new. CI builds, installs and starts them, but they have not been tried on real PCs or with CAN adapters. User scripts and the ETS2 bridge work on macOS only, and there is no automatic update.

Build on the system you want the package for. Install libusb first, because the engine bundles the copy it finds: `sudo apt install libusb-1.0-0` on Linux, or a folder on `PATH` with the MinGW64 `libusb-1.0.dll` from a [libusb release](https://github.com/libusb/libusb/releases) on Windows.

```bash
npm ci
npm --prefix frontend ci
npm run build:frontend

# Linux
python3 -m venv backend/.venv
backend/.venv/bin/python -m pip install -e "backend[dev]"
backend/.venv/bin/python scripts/build_engine.py
npm run dist:linux

# Windows
py -3.12 -m venv backend/.venv
backend/.venv/Scripts/python -m pip install -e "backend[dev]"
backend/.venv/Scripts/python scripts/build_engine.py
npm run dist:win
```

The [Linux and Windows workflow](https://github.com/engbatuhanarslan/mac-vector/actions/workflows/build-linux-windows.yml) uploads the packages as artifacts. They need Ubuntu 22.04, Debian 12 or newer, or Windows 10 or newer.

- **Use the `.deb` on Ubuntu 23.10 and newer.** These versions stop an AppImage from starting its browser sandbox, and MacVector does not turn that sandbox off. The AppImage also needs `libfuse2`.
- **Windows shows an unknown publisher warning**, because the installer is not signed.

## Development checks

```bash
backend/.venv/bin/python -m pytest backend/tests -q
node --test frontend/tests/*.test.mjs electron/*.test.cjs
npm --prefix frontend run build
```

To work on the interface with live reload, run `npm run dev:backend` and `npm run dev:frontend` in two terminals and open `http://127.0.0.1:5173`.

The engine only answers requests for a loopback address, and refuses requests from other websites. The desktop app also protects its engine with a token that changes at every launch, so other programs cannot use it. See [API access](docs/ARCHITECTURE.md#api-access) for the settings.

See the [architecture and API guide](docs/ARCHITECTURE.md) for the Electron shell, Python engine, HTTP endpoints and live WebSocket stream.

<details>
<summary>Optional usability evaluation with UXAgent</summary>

The [UX evaluation project](ux-evaluation/) includes automotive scenarios and a report viewer. Review the [environment template](ux-evaluation/.env.example) for provider settings. With the frontend built, start the local server in one terminal.

```bash
backend/.venv/bin/python backend/macvector_server.py --port 8765
```

In a second terminal, start from the repository root with `uv` installed.

```bash
cd ux-evaluation/uxagent
uv sync
uv run python ../scenarios/run_automotive_ux_eval.py --round polished --url http://127.0.0.1:8765/ --max-steps 6
uv run python ../result_viewer.py
```

The [UXAgent integration](https://github.com/neuhai/uxagent) writes run data to `ux-evaluation/uxagent/runs/` and the HTML viewer to `ux-evaluation/reports/uxagent_result_viewer.html`.

</details>

## License

[MIT](LICENSE)
