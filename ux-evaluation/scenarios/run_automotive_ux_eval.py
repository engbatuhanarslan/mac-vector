#!/usr/bin/env python3
"""Automated UXAgent Usability Evaluation Runner for MacVector.

Executes UXAgent's Persona Generator, Universal Web Connector (Playwright + parser.js),
and Post-Run SUS Questionnaire across three Automotive Engineer Personas performing
four realistic CAN / CANdb++ / J1939 / Graphics / Periodic Transmit tasks.
"""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import shutil
import sys
import yaml

# Ensure uxagent root is importable
THIS_DIR = Path(__file__).resolve().parent
UX_EVAL_DIR = THIS_DIR.parent
UXAGENT_DIR = UX_EVAL_DIR / "uxagent"
if str(UXAGENT_DIR) not in sys.path:
    sys.path.insert(0, str(UXAGENT_DIR))

from src.simulated_web_agent.main.experiment import experiment_async
from src.simulated_web_agent.main.persona import generate_personas
from src.simulated_web_agent.main.survey import run_survey


AUTOMOTIVE_SCENARIOS = [
    {
        "role": "Embedded CAN Firmware Engineer (Dr. Marcus Vance)",
        "demographics": [
            {"name": "Role", "choices": [{"name": "Embedded CAN Firmware Engineer (Dr. Marcus Vance)", "weight": 1}]},
            {"name": "Experience", "choices": [{"name": "11 years", "weight": 1}]},
            {"name": "Primary Protocol", "choices": [{"name": "High-Speed CAN 500k & Motorola/Multiplexed DBC Design", "weight": 1}]},
        ],
        "intent": (
            "Open CANdb++ Studio, inspect the loaded powertrain_ev.dbc database, select ABS_WheelSpeeds "
            "to inspect its 8x8 Motorola bit layout matrix and signal definitions, and export the .dbc file."
        ),
    },
    {
        "role": "J1939 Heavy-Duty Fleet Diagnostics Engineer (Elena Rostova)",
        "demographics": [
            {"name": "Role", "choices": [{"name": "J1939 Heavy-Duty Fleet Diagnostics Engineer (Elena Rostova)", "weight": 1}]},
            {"name": "Experience", "choices": [{"name": "9 years", "weight": 1}]},
            {"name": "Primary Protocol", "choices": [{"name": "SAE J1939 250k PGN & Multi-Packet BAM/RTS-CTS Transport Protocol", "weight": 1}]},
        ],
        "intent": (
            "Start the virtual CAN bus measurement, filter the Trace Monitor for SAE J1939 PGN 61444 "
            "(EEC1), switch Trace to Overwrite mode, and expand the row to inspect decoded SPN signals."
        ),
    },
    {
        "role": "Vehicle Calibration & Controls Engineer (Kenji Takahashi)",
        "demographics": [
            {"name": "Role", "choices": [{"name": "Vehicle Calibration & Controls Engineer (Kenji Takahashi)", "weight": 1}]},
            {"name": "Experience", "choices": [{"name": "8 years", "weight": 1}]},
            {"name": "Primary Protocol", "choices": [{"name": "Real-Time Signal Oscilloscope Plotting, Delta Cursors & Cyclic CAN TX", "weight": 1}]},
        ],
        "intent": (
            "Start the virtual CAN bus, open the Graphics Plotter window to plot two signals and "
            "measure a Cursor A/B delta, then open the Transmit panel to start a periodic CAN message "
            "and record an .asc log."
        ),
    },
]


async def run_evaluation(round_name: str, start_url: str, max_steps: int) -> Path:
    cfg_path = UX_EVAL_DIR / "configs" / "runConfig.yaml"
    run_cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    shutil.copyfile(cfg_path, UXAGENT_DIR / "conf" / "runConfig.yaml")

    personas_with_intents: list[dict[str, str]] = []
    for scen in AUTOMOTIVE_SCENARIOS:
        generated = await generate_personas(
            demographics=scen["demographics"],
            general_intent=scen["intent"],
            n=1,
            example_text=run_cfg["example_persona"],
        )
        persona_text = generated[0]["persona"]
        personas_with_intents.append(
            {
                "role": scen["role"],
                "persona": persona_text,
                "intent": scen["intent"],
            }
        )

    personas_out = UX_EVAL_DIR / "personas" / "automotive_personas.json"
    personas_out.write_text(json.dumps(personas_with_intents, indent=2), encoding="utf-8")
    print(f"✓ Generated {len(personas_with_intents)} automotive personas -> {personas_out}")

    trace_dirs = await experiment_async(
        agents=personas_with_intents,
        start_url=start_url,
        max_steps=max_steps,
        config_name="base",
        config_path=str(UXAGENT_DIR / "conf"),
        concurrency=1,
        headless=True,
    )

    await run_survey(
        trace_dirs=trace_dirs,
        questionnaire=run_cfg["questionnaire"],
    )

    # Summarize findings across all UXAgent trace folders
    sessions_summary = []
    all_frictions: list[str] = []
    for idx, tdir in enumerate(trace_dirs):
        tpath = Path(tdir)
        actions = []
        act_file = tpath / "action_trace.json"
        if act_file.exists():
            actions = json.loads(act_file.read_text(encoding="utf-8"))

        memories = []
        mem_file = tpath / "memory_trace.json"
        if mem_file.exists():
            try:
                memories = json.loads(mem_file.read_text(encoding="utf-8"))
            except Exception:
                memories = []

        for m in memories:
            text = str(m)
            for note in [line.strip() for line in text.split("UX Friction:") if line.strip()]:
                if "UX Friction:" in text and note and len(note) < 280:
                    pass
            if "UX Friction:" in text:
                idx_pos = text.find("UX Friction:")
                snippet = text[idx_pos : idx_pos + 240].split(".")[0] + "."
                if snippet not in all_frictions:
                    all_frictions.append(snippet)

        survey_data = {}
        for sfile in tpath.glob("*survey*.json"):
            try:
                survey_data = json.loads(sfile.read_text(encoding="utf-8"))
            except Exception:
                pass

        screenshots = sorted(p.name for p in (tpath / "screenshot").glob("*.png")) if (tpath / "screenshot").exists() else []
        sessions_summary.append(
            {
                "role": personas_with_intents[idx]["role"],
                "intent": personas_with_intents[idx]["intent"],
                "trace_dir": str(tpath.relative_to(UX_EVAL_DIR)),
                "steps_executed": len(actions),
                "actions": actions,
                "screenshots": screenshots,
                "survey": survey_data,
            }
        )

    report_json = {
        "round": round_name,
        "start_url": start_url,
        "persona_count": len(personas_with_intents),
        "identified_ux_frictions": all_frictions,
        "sessions": sessions_summary,
    }
    out_file = UX_EVAL_DIR / "reports" / f"eval_summary_{round_name}.json"
    out_file.write_text(json.dumps(report_json, indent=2), encoding="utf-8")
    print(f"✅ UXAgent round '{round_name}' complete -> {out_file}")
    return out_file


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--round", default="baseline")
    parser.add_argument("--url", default="http://127.0.0.1:8765/")
    parser.add_argument("--max-steps", type=int, default=6)
    args = parser.parse_args()
    asyncio.run(run_evaluation(args.round, args.url, args.max_steps))


if __name__ == "__main__":
    main()
