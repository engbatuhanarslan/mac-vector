# Contributing to MacVector

Bug reports, adapter tests and pull requests are all welcome. You don't need a CAN adapter for most of the work: two simulated buses are built in.

## Where help is needed most

- **Adapter tests.** `gs_usb`, CANalyst-II and PCAN FD have not been tested with real adapters yet. Send an [adapter report](https://github.com/engbatuhanarslan/mac-vector/issues/new?template=adapter-report.yml), whether it worked or not.
- **Linux and Windows.** CI builds, installs and starts the packages, but they have not been tried on real PCs.
- **Euro Truck Simulator 2.** The [plug-in](bridge/ets2) has not been tested in the running game.
- **Recordings that don't open or decode correctly.** A short ASC, BLF, CSV, TRC or candump file that shows the problem helps the most.

## Before you share a recording

GitHub issues are public. Recordings can contain a VIN, a serial number or the contents of a confidential DBC. Share only data that you are allowed to publish, and cut the file down to the frames that show the problem.

## Test on a real bus safely

Start with **Listen Only** where your adapter supports it, on a test bench or a parked vehicle. Sending messages on a vehicle bus can change how the vehicle behaves.

## Send a pull request

1. For a larger change, open an issue first so we can agree on the approach.
2. Set up the project with [Run from source](README.md#run-from-source).
3. Create a branch from `main` and keep the change to one topic.
4. Run the checks:

   ```bash
   backend/.venv/bin/python -m pytest backend/tests -q
   node --test frontend/tests/*.test.mjs electron/*.test.cjs
   npm --prefix frontend run build
   ```

5. Say in the pull request what you tested, and whether you used the simulator or a real adapter. Add a screenshot if the interface changed.

The [architecture guide](docs/ARCHITECTURE.md) explains how the parts fit together. Contributions are released under the [MIT license](LICENSE).
