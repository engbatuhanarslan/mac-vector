# MacVector UX Findings (UXAgent)

> **Caveat:** No cloud LLM keys were used. The run used the offline `local_automotive`
> provider (DOM-grounded, deterministic). SUS scores and friction notes are
> heuristic DOM checks, not real LLM judgments. Re-run with an API key in
> `ux-evaluation/.env` for a real evaluation.

Personas: Embedded CAN Firmware Engineer, J1939 Fleet Diagnostics Engineer, Vehicle Calibration Engineer.

| Round    | Aggregate SUS | Frictions |
|----------|---------------|-----------|
| Baseline | 75.0          | 3         |
| Polished | 87.5          | 1         |

## Baseline frictions -> fixes
1. Trace filter needs a remembered numeric PGN -> **Quick Filter Presets** (All, PGN 61444, PGN 65265, TP, EV 0x100) in `TraceWindow.tsx`.
2. Graphics adds signals one by one, with no shortcut hints -> **plot presets** (EV RPM + Torque, J1939 RPM + Speed) in `GraphicsWindow.tsx`, plus **⌘ badges** (⌘R/⌘O/⌘K, ⌘1–5) in `TopToolbar.tsx`.
3. 8x8 bit-matrix cells should be clickable -> cells are `btn-bitcell-*` buttons. **Still flagged** by the heuristic. Open item: add a visible hint or legend.

## Not verified
Real macOS hardware, real CAN adapters, DMG signing.
