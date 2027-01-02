# ETS2 telemetry on macOS (#1301)

**Live data requires a compatible plug-in already loaded by Euro Truck Simulator 2.**
The SDK describes in-process callbacks and supplies no standalone local feed.
With an untouched game installation and no compatible producer, show “Waiting for ETS2”
and use explicitly labelled fixtures for development.

## Official sources and pin

- [SCS Telemetry SDK](https://modding.scssoft.com/wiki/Documentation/Engine/SDK/Telemetry) lists **1.17 stable**, including OSX, for player vehicle telemetry.
- [SCS SDK 1.17 archive](https://download.eurotrucksimulator2.com/scs_sdk_1_17.zip) has measured SHA-256 `9bf8e893b669ddc153fa9ca71aec465eed2efce933dff4e106ecac28ce8a35c0`. File references below are inside this ZIP. The digest is a local pin, not a publisher signature.
- `include/scssdk_telemetry.h` selects telemetry API **1.01** (`SCS_TELEMETRY_VERSION_1_01`). The ETS2 telemetry schema in `include/eurotrucks2/scssdk_telemetry_eut2.h` is **1.22**. Neither identifies the installed game release.
- **License** under `sdk_license.txt` is MIT-style, Copyright (C) 2016 SCS Software. Use, modification, redistribution, sublicensing and sale are permitted free of charge. Include the copyright and permission notices in all copies or substantial portions. Preserve the full license including the warranty and liability disclaimer when bundling SDK material. This covers the SDK and its documentation. No rights to redistribute the game are assumed.

## macOS loading and architecture

- **Discovery.** Under “Plugin modules”, `readme.txt` specifies `<directory containing the game executable>/plugins/`. For an executable in `<game>.app/Contents/MacOS/`, this implies `<game>.app/Contents/MacOS/plugins/`. The registry alternative is Windows-only. No external macOS search path was verified.
- **Format.** `examples/telemetry/Makefile` builds `telemetry.so` using `--shared` and Darwin's `-install_name`. A local Apple Clang driver check (`-### -arch x86_64 --shared`) selects `-dylib`, a Mach-O dynamic library with the sample's `.so` filename. Accepted filename extensions in current ETS2 remain untested.
- **Intel.** The non-Windows GNU C++ branch of `include/scssdk.h:54–62` recognizes x86_64 and i386 only. Local `clang++ -arch x86_64 -fsyntax-only -x c++ -` on that header passed. The arm64 check failed at line 61 with “Unknown architecture.” Target x86_64 for an Intel game process.
- **Apple silicon.** [Apple's Rosetta documentation](https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment) requires one architecture throughout a process. An x86_64 game could load an x86_64 plug-in under Rosetta 2 where available. A native arm64 game would require an arm64 plug-in, unsupported by the unmodified header. A separate MacVector receiver can run natively.
- **Unverified in game.** Check the actual executable slices with `lipo -archs` and the running process architecture before claiming compatibility. Current ETS2 slices, bundle location, signing restrictions, Rosetta operation and successful callback delivery were not tested. Do not alter the bundle, re-sign it or disable platform protections.

## Verified fields

The ETS2 header includes both channel headers below. Types are defined in `include/scssdk_value.h`. The first two registrations also appear in `examples/telemetry/telemetry.cpp`.

| SDK identifier | Wire name | SDK type | Meaning and MacVector conversion |
| --- | --- | --- | --- |
| `SCS_TELEMETRY_TRUCK_CHANNEL_engine_rpm` | `truck.engine.rpm` | `SCS_VALUE_TYPE_float` | Engine rpm, unchanged for `Vehicle.Powertrain.CombustionEngine.Speed` |
| `SCS_TELEMETRY_TRUCK_CHANNEL_speed` | `truck.speed` | `SCS_VALUE_TYPE_float` | Signed speedometer m/s, negative in reverse. Multiply by 3.6 for `Vehicle.Speed` in km/h |
| `SCS_TELEMETRY_CHANNEL_game_time` | `game.time` | `SCS_VALUE_TYPE_u32` | Optional in-game minutes since midnight on day one |

Sources are `include/common/scssdk_telemetry_truck_common_channels.h:107–123`,
`include/common/scssdk_telemetry_common_channels.h:25–33` and [MacVector VSS units](VSS_SOURCES.md).

**Frame clocks** arrive on `SCS_TELEMETRY_EVENT_frame_start` in `scs_telemetry_frame_start_t`.
All three are `scs_timestamp_t` (unsigned 64-bit microseconds) per `include/scssdk.h:87–91`
and `include/scssdk_telemetry_event.h:92–139`.

| Member | Meaning |
| --- | --- |
| `render_time` | Visualization clock, varies with frame rate |
| `simulation_time` | Physics clock, usually fixed steps, continues during pause |
| `paused_simulation_time` | Physics clock that freezes during pause. Use for driving sample intervals |

Start a new time segment on `SCS_TELEMETRY_FRAME_START_FLAG_timer_restart` or reconnect.
These clocks supply no UTC epoch or per-channel capture time. Measure freshness separately
with the receiver's monotonic clock. No fixed sample rate is guaranteed.

**Unavailable from this interface.** The pinned channel lists expose no raw CAN identifier,
DLC, payload bytes, bus timestamp, J1939 PGN, SPN or source address. Keep simulated
signals separate from captured traffic. Any later DBC encoding would be synthetic.
A declared channel may be missing at runtime. Never substitute zero for missing data.

## Proposed read-only bridge (#1302–#1304)

1. **Producer contract.** An existing compatible producer must supply the agreed local format. For an SDK adapter, export `scs_telemetry_init` and `scs_telemetry_shutdown`, check API and `SCS_GAME_ID_EUT2` (`eut2`), and register both floats with `SCS_U32_NIL` and `SCS_TELEMETRY_CHANNEL_FLAG_each_frame | SCS_TELEMETRY_CHANNEL_FLAG_no_value`. Check registration results. Clear values at frame start and treat null callbacks as unavailable. Keep SDK calls on the game's callback thread.
2. **Local transport.** At `SCS_TELEMETRY_EVENT_frame_end`, send one nonblocking Unix-domain datagram to a socket in a user-only directory (0700). Drop on backpressure. Proposed JSON keys are `version` (1), `source` (eut2), `sequence`, `paused_simulation_us`, `timer_restart`, `paused`, `rpm` and `speed_mps`. Allow null measurements. Track `SCS_TELEMETRY_EVENT_paused` and `SCS_TELEMETRY_EVENT_started` because frame events continue in menus. Close on shutdown and allow reinitialization.
3. **Receiver.** Validate size, schema, source, sequence and finite numbers. Mark paused or timed-out data inactive. Test reverse, zero, missing values, pause, clock reset and disconnect with a local fixture sender. No network listener, game input, installation writes or vehicle transmission. An arbitrary third-party plug-in needs a verified protocol match or a separate local adapter.

Callback references are `readme.txt`, `include/scssdk_telemetry_channel.h`,
`include/scssdk_telemetry_event.h` and `include/eurotrucks2/scssdk_eut2.h`.

## Phase 4.1 Local Receiver & Fixture Sender

MacVector implements the read-only local receiver in `backend/macvector/ets2/receiver.py` with an isolated FastAPI router in `backend/macvector/ets2/router.py`:

- **Socket location & permissions:** Binds only a local `AF_UNIX` `SOCK_DGRAM` socket at `<tempdir>/macvector-ets2-<uid>/telemetry.sock` (directory `0700`, socket `0600`). No network/TCP/UDP listener is opened, no CAN TX jobs are created, and no synthetic CAN frames are injected into CAN Trace or the bus monitor.
- **JSON datagram schema (max 4096 bytes):**
  ```json
  {
    "version": 1,
    "source": "eut2",
    "sequence": 1,
    "paused_simulation_us": 1050000,
    "timer_restart": false,
    "paused": false,
    "rpm": 1250.0,
    "speed_mps": 5.0,
    "fixture": true
  }
  ```
  `fixture` is optional (default `false`) and explicitly marks local development/test fixture data.
- **VSS conversion:** `speed_mps * 3.6` maps to `Vehicle.Speed` (`km/h`, preserving `0.0` and negative reverse speeds); `rpm` maps unchanged to `Vehicle.Powertrain.CombustionEngine.Speed` (`rpm`). `null` values stay `null` with `available: false` and are never coerced to `0`.
- **Read-only REST endpoints:**
  - `GET /api/ets2/status` — returns state (`stopped`, `waiting`, `live`, `paused`, `disconnected`, `error`), VSS signals, segment/sequence metadata, and bounded history (max 600 samples).
  - `POST /api/ets2/start` — starts the receiver (optional `{ "stale_timeout_s": 2.0 }`; arbitrary socket paths are rejected).
  - `POST /api/ets2/stop` — stops the receiver and unlinks the socket.
  - `POST /api/ets2/reset` — clears bounded history and counters.
- **Local fixture sender CLI:**
  ```bash
  python3 scripts/ets2_fixture_sender.py --scenario drive
  python3 scripts/ets2_fixture_sender.py --scenario reverse
  python3 scripts/ets2_fixture_sender.py --scenario missing
  python3 scripts/ets2_fixture_sender.py --scenario pause
  python3 scripts/ets2_fixture_sender.py --scenario timer_restart
  ```
- **Verification scope:** Local Unix-domain receiver behavior, VSS conversion, state transitions, CAN isolation, and fixture sender delivery are verified by `backend/tests/test_ets2_telemetry.py`. Live in-game ETS2 x86_64 plug-in callback delivery remains unverified on Apple Silicon without Rosetta 2.

## Phase 4.2 Read-Only SCS 1.17 Bridge (#1303)

`bridge/ets2/` provides a minimal, clean-room, strictly read-only SCS Telemetry SDK 1.17 (API 1.01, `game_id == "eut2"`) bridge exporting `scs_telemetry_init` and `scs_telemetry_shutdown`:

- `scs_telemetry_abi.h` — clean-room ABI structs/constants verified against SDK 1.17 (MIT-style license notice preserved).
- `ets2_bridge.cpp` — registers `truck.engine.rpm` and `truck.speed` (`SCS_TELEMETRY_CHANNEL_FLAG_each_frame | SCS_TELEMETRY_CHANNEL_FLAG_no_value`), clears per-frame values on `frame_start`, emits JSON `null` for missing/non-finite values, tracks `paused`/`started` and `timer_restart`, sends nonblocking `AF_UNIX` `SOCK_DGRAM` on `frame_end` (socket override via `MACVECTOR_ETS2_SOCKET`), drops on backpressure, and supports clean shutdown/reinit.
- Build & local verification:
  ```bash
  make -C bridge/ets2 all
  file bridge/ets2/macvector_ets2_bridge_x86_64.so
  lipo -archs bridge/ets2/macvector_ets2_bridge_x86_64.so
  python3 bridge/ets2/verify_bridge.py
  ```
- **Unverified in game:** Live ETS2 bundle loading, Rosetta 2 execution, signing constraints, and in-game callback delivery remain untested.

## Phase 4.3 ETS2 DBC (#1305)

`sample_dbc/ets2_telemetry.dbc` describes two simulated ETS2 signals with the same IDs, layout, scaling and SPNs as `sample_dbc/j1939_heavy_duty.dbc`. It is not loaded by default, and nothing sends these messages yet.

| Signal | Message | Source | Resolution | Range |
| --- | --- | --- | --- | --- |
| `EngineSpeed` (SPN 190) | `EEC1`, `0x0CF00400` | `rpm` | 0.125 rpm | 0 to 8031.875 rpm |
| `WheelBasedVehicleSpeed` (SPN 84) | `CCVS1`, `0x18FEF100` | `speed_mps * 3.6` | 1/256 km/h (0.00390625) | 0 to 250.996 km/h |

Limits:

- **Reverse speed cannot be represented.** The CCVS1 speed is unsigned. Do not clamp a negative speed, take its absolute value or replace it with 0.
- **Values outside the range must be refused.** cantools does this with `strict=True`. `DbcEngine.encode_frame` uses `strict=False`: it refuses only values that do not fit in 16 bits. It encodes 251 km/h into the J1939 reserved range and rounds a very small negative speed to 0. Check the range before calling it.
- **Missing values need separate handling.** `DbcEngine.encode_frame` fills a signal that is left out with its minimum, here 0. Do not call it for a `null` value.
- How to send reverse and missing values is decided in #1306. The DBC sets no cycle time.
