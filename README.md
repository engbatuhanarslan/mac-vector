# MacVector

**Trace CAN traffic, decode SAE J1939 messages and plot signals on macOS.** MacVector includes two virtual buses, so you can explore an electric powertrain and a heavy-duty engine without a CAN adapter.

[Download](#download) · [Run from source](#run-from-source) · [Follow an engine speed signal](#follow-an-engine-speed-signal) · [Analyze a recording](#analyze-a-recording) · [Connect hardware](#connect-hardware) · [Build the desktop app](#build-the-desktop-app) · [Contribute](#contribute)

![MacVector in light mode with the CAN trace and live speed plots side by side](docs/screenshots/workspace.png)

*Split: Trace + Graphics (⌘3) shows incoming frames alongside motor and engine speed. Unless noted otherwise, the live screenshots use the built-in simulators.*

## What you can do

| Screen | Use it to |
| --- | --- |
| **Trace Monitor** (⌘1) | Filter, freeze and expand CAN, CAN FD and J1939 frames |
| **Graphics Plotter** (⌘2) | Plot signals, measure with cursors and compare two recordings |
| **Split: Trace + Graphics** (⌘3) | Watch frames and plots side by side |
| **DBC Studio** (⌘4) | View and edit DBC files, and find changing bits that no signal covers |
| **Transmit & Logging** (⌘5) | Send messages, record, replay and read UDS traffic in a recording |
| **Signal Dashboard** (⌘6) | Show live signal values as cards |
| **Scripts** (⌘7) | Check live statistics and recordings with read-only Python scripts (macOS only) |
| **ETS2 Telemetry** (⌘8) | Show speed and rpm from Euro Truck Simulator 2 (macOS only) |
| **Recording Review** (⌘9) | Move through a recording with its trace and plots on one timeline |
| **Bus Statistics** | Check bus load and timing, and analyze a recording for late messages and J1939 faults |
| **VSS Signals** | Map DBC signals to the COVESA Vehicle Signal Specification and plot them in VSS units |
| **Bus & Hardware Config** | Set up channels, adapters and DBC files |

On Linux and Windows, use Ctrl instead of ⌘. The **+** next to **Trace Monitor** and **Graphics Plotter** adds another view with its own filters or signals.

## Download

Get the package for your computer from the [latest release](https://github.com/engbatuhanarslan/mac-vector/releases/latest). You don't need Python, Node.js or a CAN adapter.

| Computer | Package |
| --- | --- |
| Mac with Apple silicon | `MacVector-<version>-arm64.dmg` |
| Mac with an Intel processor | `MacVector-<version>-x64.dmg` |
| Windows 10 or newer (x64) | `MacVector-Setup-<version>-x64.exe` |
| Ubuntu 22.04, Debian 12 or newer (x64) | `MacVector-<version>-amd64.deb` |
| Other Linux systems (x64) | `MacVector-<version>-x86_64.AppImage` |

**First start on a Mac:** the app is not notarized by Apple, so macOS blocks it the first time. Drag MacVector to **Applications** and open it once. Close the warning, then go to **System Settings → Privacy & Security** and click **Open Anyway** next to the MacVector message.

On Windows, the installer shows an unknown publisher warning because it is not signed. The Windows and Linux packages are new and [have not been tried on real PCs yet](#linux-and-windows-x64), so reports are welcome.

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

Open **DBC Studio** (⌘4), choose `j1939_heavy_duty.dbc`, select **EEC1** and click an **EngineSpeed** cell. The highlighted rows are bytes 3 and 4, counting from zero.

![The EEC1 bit matrix highlights EngineSpeed at start bit 24, with length 16, Intel byte order and a scale of 0.125](docs/screenshots/dbc-engine-speed.png)

In the trace above, those bytes are `4C 1B`. The DBC specifies little-endian order, so the raw value is `0x1B4C`, or 6,988. Multiply by the scale of 0.125 to get **873.5 rpm**.

To edit a definition, review the start bit, length, byte order, scale and unit. Use **Apply Signal Changes**, then **Export / Save .dbc** to keep a copy. The editor checks for overlapping signals and accounts for multiplexed layouts.

To look for signals that the DBC does not describe, select a message and choose **Scan RX Frames** under **Observed RX Signal Discovery**. It lists changing bits that belong to no signal. Nothing is saved until you apply it in the signal editor.

### 3. Measure the change over time

Open **Graphics Plotter** (⌘2). The default plots show **MotorRPM** in blue and **EngineSpeed** in green. Add another signal with **+ Plot** in Trace Monitor or under **Add signals** on the left.

![Separate motor and engine speed plots with two time cursors, the value change between them and the Signal Watch table](docs/screenshots/graphics.png)

- **Plot size** sets the height of all plots at once. **Y scale** gives each plot its own range, one common range, or a minimum and maximum that you set for all plots.
- Click the chart to place one **cursor** and read every signal at that time. **Shift+click** adds a second one and shows the elapsed time and the change in each signal. **Esc** removes them.
- **Signal Watch** reports current, minimum, maximum and mean values for the selected sample range.
- **Derived Math** combines signals, for example voltage × current for power. **Limits & Alarms** highlights values outside your chosen range.
- **More** in the toolbar saves the chart as an image (PNG) or the samples as **CSV**.

### 4. Check message timing

Open **Bus Statistics** and select **Late or missing** to focus on delayed messages. Check the channel, CAN ID, expected cycle and time since the last frame. Starting a new measurement resets these statistics. The simulators send a few messages more slowly than their DBC cycle, so some show **LATE**.

![Bus Statistics with per-channel frame rates, estimated bus load, message frequency and receive timing](docs/screenshots/bus-statistics.png)

<details>
<summary>How MacVector detects late and missing messages</summary>

MacVector uses the DBC cycle when available. Otherwise it learns the period from at least three stable receive intervals. A message is **late** at the greater of 1.5 cycles or one cycle plus 50 ms since its last frame. It is also late when the median of its recent intervals reaches the greater of 1.5 cycles or one cycle plus 5 ms. It is **missing** at the greater of three cycles or one cycle plus 150 ms.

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

## Analyze a recording

These tools read ASC, BLF and CSV recordings. They never send CAN messages or change the recording. Use **Import Log** in **Transmit & Logging** or **Recording Review** to add a file from another tool.

### Find J1939 faults

Open **Bus Statistics → J1939 Faults**, choose a recording and select **Analyze J1939**. The result lists the control units with their NAME, active (DM1) and previously active (DM2) faults, and a timeline of faults and address claims. Select a fault to open that moment in **Recording Review**.

![J1939 Faults listing three control units, two DM1 faults with SPN and FMI, and a fault timeline](docs/screenshots/j1939-faults.png)

*This example and the next one use a generated 60-second recording, not data from a vehicle.*

A unit that sent no DM1 is not reported as free of faults. A fault counts as cleared only when a later DM1 from the same unit no longer contains it. If its DM1 messages stop, or the recording ends, the fault is shown as **last seen**.

### Check cycle times

Open **Bus Statistics → Log Traffic Analysis** and select **Analyze Traffic**. Each message in the loaded DBCs is compared with its DBC cycle time. The default tolerance is 20%.

![Cycle Times with one late message, two missing messages and the longest interval of the late message](docs/screenshots/cycle-times.png)

- **Late** means that at least one interval was longer than the limit. Select it to open the longest interval in **Recording Review**.
- **Missing** means that the DBC defines a cycle time but the message was never received. The DBC may belong to another network.
- **Not checked** means that no statement is possible, for example because there are too few frames or the recording is cut off. The **Details** column gives the reason.

The same view shows the frame rate over time, the busiest CAN IDs, bursts and unusual gaps. **Export IDs CSV** saves the table.

### More ways to read a recording

- **Recording Review** (⌘9) moves one cursor through the trace and up to 12 signals, without affecting the live views.
- **UDS Log Viewer**, in **Transmit & Logging** and **Graphics Plotter**, decodes diagnostic requests and responses for one pair of CAN IDs. It supports classic CAN with normal addressing, not CAN FD.
- **PDF Report**, in the header, saves a summary with a traffic chart, the top CAN IDs and the anomalies found.
- **Scripts** (⌘7) runs Python checks in a sandbox. They can read recordings and live statistics, but cannot open other files, use the network or send CAN messages. Start from one of the built-in templates.

<details>
<summary>Limits, and recordings that are damaged or incomplete</summary>

The traffic, J1939, UDS and PDF tools accept files up to 512 MiB and read the first 500,000 frames. The result says when only a part was read.

Traffic and J1939 analysis also read a BLF file that is cut off and an ASC file with damaged lines. They use the readable part and say what is missing. Cycle times are not measured across recording pauses, and are not checked when an ASC file uses relative times.

</details>

## Connect hardware

Stop measurement and open **Bus & Hardware Config**. Choose an available adapter and channel, match the bus bitrate, configure the data bitrate for CAN FD where supported, and bind the appropriate DBC. Interface availability depends on the adapter and its installed driver.

| Interface | Adapters | CAN FD |
| --- | --- | --- |
| `pcan` | PEAK PCAN-USB and PCAN-USB FD | With an FD adapter |
| `gs_usb` | candleLight and compatible USB adapters, through libusb | No |
| `canalystii` | CANalyst-II, first connected adapter only | No |
| `slcan` | Serial adapters such as CANable with slcan firmware | No |
| `socketcan` | Linux kernel CAN drivers | Depends on the adapter |

![Graphics Plotter with one minute of engine speed, vehicle speed and oil pressure received through a PCAN-USB adapter](docs/screenshots/pcan-live.png)

*MacVector 1.0.1 on macOS with a PCAN-USB adapter at 500 kbit/s. An STM32F407 board sends simulated J1939 truck data, not data from a vehicle.*

`gs_usb`, CANalyst-II and PCAN FD have not yet been tested with real adapters.

- **Listen Only** blocks transmission on supported PCAN and virtual channels. It also pauses the virtual simulator. A PCAN channel will fail to open if its driver cannot enable passive mode. A passive adapter does not acknowledge frames, so leave **Listen Only** off when MacVector and one other device are the only nodes on the bus.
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

## Show ETS2 telemetry

**ETS2 Telemetry** (⌘8) shows speed and engine rpm from Euro Truck Simulator 2. It is read-only and separate from CAN traffic. The game needs the plug-in from [`bridge/ets2`](bridge/ets2), which is built for Intel (`x86_64`) and has not yet been tested in the running game. See the [build notes and a test sender](docs/ETS2_TELEMETRY_SDK.md).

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

The script packages the interface, Python engine and sample DBCs under `release/` and checks the app bundle. To update your installed standalone app, replace `/Applications/MacVector.app` with the newly built `MacVector.app` from `release/`. Set `MACVECTOR_DMG=0` to skip the disk image. The [GitHub Actions workflow](https://github.com/engbatuhanarslan/mac-vector/actions/workflows/build-macos.yml) builds both architectures in separate jobs and uploads the disk images as workflow artifacts. The default configuration signs the app ad hoc, without an Apple certificate. **MacVector → Check for Updates…** can install an update only in a [signed build](docs/SIGNED_AUTO_UPDATES.md). An unsigned build can only check for a newer release.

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

## Contribute

Bug reports, adapter tests and pull requests are welcome. Real-hardware reports for `gs_usb`, CANalyst-II, PCAN FD, Linux and Windows help the most. Start with the [contribution guide](CONTRIBUTING.md) or [open an issue](https://github.com/engbatuhanarslan/mac-vector/issues/new/choose).

If MacVector is useful to you, a star helps other CAN engineers find it.

## License

[MIT](LICENSE)
