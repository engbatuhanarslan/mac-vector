# COVESA Vehicle Signal Specification (VSS) Sources & Pinned Reference

This document records the verified official COVESA Vehicle Signal Specification (VSS) sources, licensing terms, pinned release metadata, and canonical signal definitions used by MacVector 1.2 (`#1201`).

## Official Sources

| Resource | URL |
| --- | --- |
| Official GitHub Repository | https://github.com/COVESA/vehicle_signal_specification |
| Official Documentation | https://covesa.github.io/vehicle_signal_specification/ |
| Official Releases | https://github.com/COVESA/vehicle_signal_specification/releases |
| Pinned Release (`v6.1`) | https://github.com/COVESA/vehicle_signal_specification/releases/tag/v6.1 |
| Pinned Release JSON Asset (`vss.json`) | https://github.com/COVESA/vehicle_signal_specification/releases/download/v6.1/vss.json |
| Pinned Units Specification (`units.yaml`) | https://github.com/COVESA/vehicle_signal_specification/blob/v6.1/spec/units.yaml |

## Pinned Release

- **Release Tag:** `v6.1`
- **Commit SHA:** `2817646d1808fc7c470c0432fc7f4ed685e5c9e3`
- **Published:** `2026-09-17T07:00:34Z`
- **Verification Method:** Verified directly against the GitHub Releases API, tag ref API, raw `.vspec` files, `spec/units.yaml`, and the `vss.json` release asset for tag `v6.1`.

## Licensing

- **License:** Mozilla Public License Version 2.0 (**MPL-2.0**)
- **License Text:** https://github.com/COVESA/vehicle_signal_specification/blob/v6.1/LICENSE
- **Compatibility & Attribution Notes:**
  - MPL-2.0 is an OSI-approved, file-level weak copyleft license.
  - Any bundled VSS specification subset or derived `.json`/`.vspec` file retains MPL-2.0 attribution and source reference to COVESA VSS `v6.1`.
  - Separate MacVector source files that load or reference the VSS catalog (e.g., Python loader, converter, DBC mapper, UI components) are not required to be relicensed under MPL-2.0.

## Verified Sample Signal Definitions (`v6.1`)

Both sample signals are verified in the pinned `v6.1` `.vspec` sources, `spec/units.yaml`, and the `vss.json` tree artifact:

| VSS Path | Node Type | Datatype | Unit | Quantity | Description | Source (`v6.1`) |
| --- | --- | --- | --- | --- | --- | --- |
| `Vehicle.Speed` | `sensor` | `float` | `km/h` | `velocity` | Vehicle speed. | [`spec/Vehicle/Vehicle.vspec`](https://github.com/COVESA/vehicle_signal_specification/blob/v6.1/spec/Vehicle/Vehicle.vspec#L200-L204) |
| `Vehicle.Powertrain.CombustionEngine.Speed` | `sensor` | `float` | `rpm` | `rotational-speed` | Engine speed measured as rotations per minute. | [`spec/Powertrain/CombustionEngine.vspec`](https://github.com/COVESA/vehicle_signal_specification/blob/v6.1/spec/Powertrain/CombustionEngine.vspec) |

### Unit Metadata (`spec/units.yaml` at `v6.1`)

- **`km/h`**
  - Definition: `Velocity measured in kilometers per hours`
  - Unit name: `kilometer per hour`
  - Quantity: `velocity`
  - Allowed datatypes: `['numeric']`
  - QUDT URI: `http://qudt.org/vocab/unit/KiloM-PER-HR`
- **`rpm`**
  - Definition: `Rotational speed measured in revolutions per minute`
  - Unit name: `revolutions per minute`
  - Quantity: `rotational-speed`
  - Allowed datatypes: `['numeric']`
  - QUDT URI: `http://qudt.org/vocab/unit/REV-PER-MIN`

### Version Note on `Vehicle.Powertrain.CombustionEngine.Speed`

Earlier VSS releases defined `Vehicle.Powertrain.CombustionEngine.Speed` as `uint16`. As verified in `v6.1` (`2817646d1808fc7c470c0432fc7f4ed685e5c9e3`), its canonical datatype is `float` with unit `rpm`. MacVector 1.2 targets `v6.1` (`float`, `rpm`) for this path.
