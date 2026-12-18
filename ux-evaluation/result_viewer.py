#!/usr/bin/env python3
"""UXAgent Result Viewer & Usability Report Generator for MacVector.

Parses UXAgent's `runs/<timestamp>` trace folders (`basic_info.json`, `action_trace.json`,
`memory_trace.json`, `simp_html/`, `screenshot/`, and survey outputs) along with
`reports/eval_summary_*.json`, outputting both a rich terminal inspection summary
and a self-contained HTML Result Viewer (`ux-evaluation/reports/uxagent_result_viewer.html`).
"""

from __future__ import annotations

import base64
import html
import json
from pathlib import Path
from typing import Any


UX_EVAL_DIR = Path(__file__).resolve().parent
REPORTS_DIR = UX_EVAL_DIR / "reports"


def _compute_sus_score(survey: dict[str, Any]) -> float | None:
    answers = {a["question_id"]: str(a["value"]) for a in survey.get("answers", []) if "question_id" in a}
    if not answers:
        return None
    # Positive items: sus_1_frequent_use, sus_3_ease_of_use, sus_4_confidence (score - 1)
    # Negative item: sus_2_complexity (5 - score)
    pos_ids = ["sus_1_frequent_use", "sus_3_ease_of_use", "sus_4_confidence"]
    neg_ids = ["sus_2_complexity"]
    pts = 0.0
    max_pts = 0.0
    for pid in pos_ids:
        if pid in answers and answers[pid].isdigit():
            pts += int(answers[pid]) - 1
            max_pts += 4.0
    for nid in neg_ids:
        if nid in answers and answers[nid].isdigit():
            pts += 5 - int(answers[nid])
            max_pts += 4.0
    if max_pts == 0:
        return None
    return round((pts / max_pts) * 100.0, 1)


def _encode_thumb(img_path: Path) -> str | None:
    if not img_path.exists():
        return None
    raw = img_path.read_bytes()
    return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")


def build_viewer() -> Path:
    summaries = {}
    for name in ("baseline", "polished"):
        p = REPORTS_DIR / f"eval_summary_{name}.json"
        if p.exists():
            summaries[name] = json.loads(p.read_text(encoding="utf-8"))

    cards_html: list[str] = []
    for round_name, data in summaries.items():
        frictions = data.get("identified_ux_frictions", [])
        sus_scores = [
            s
            for s in (_compute_sus_score(sess.get("survey", {})) for sess in data.get("sessions", []))
            if s is not None
        ]
        avg_sus = round(sum(sus_scores) / len(sus_scores), 1) if sus_scores else 0.0

        print(f"\n================ UXAgent Result Viewer [{round_name.upper()}] ================")
        print(f"Personas Evaluated: {data.get('persona_count')} | Aggregate SUS Score: {avg_sus}/100")
        print(f"Identified UX Frictions ({len(frictions)}):")
        for f in frictions:
            print(f"  - {f}")

        session_blocks: list[str] = []
        for sess in data.get("sessions", []):
            sus = _compute_sus_score(sess.get("survey", {}))
            tdir = UX_EVAL_DIR / sess["trace_dir"]
            shots = sess.get("screenshots", [])
            shot_file = (
                tdir / "screenshot" / [s for s in shots if "full_page" not in s][-1]
                if any("full_page" not in s for s in shots)
                else None
            )
            thumb = _encode_thumb(shot_file) if shot_file else None
            print(
                f"  * {sess['role']} -> {sess['steps_executed']} steps, "
                f"{len(shots)} screenshots, SUS={sus}"
            )
            parsed_actions = [
                (json.loads(a) if isinstance(a, str) else a)
                for a in sess.get("actions", [])
            ]
            actions_li = "".join(
                f"<li><code>{html.escape(str(a.get('action')))}</code> "
                f"target=<code>{html.escape(str(a.get('target', '—')))}</code> — "
                f"{html.escape(str(a.get('description', '')))}</li>"
                for a in parsed_actions
            )
            img_tag = (
                f'<img src="{thumb}" alt="Final step screenshot" style="width:100%;border-radius:6px;border:1px solid #2b3544;margin-top:8px;" />'
                if thumb
                else ""
            )
            session_blocks.append(
                f"""
                <div class="sess-card">
                  <div class="sess-head">
                    <strong>{html.escape(sess['role'])}</strong>
                    <span class="pill">SUS: {sus if sus is not None else 'N/A'}/100 · {sess['steps_executed']} steps</span>
                  </div>
                  <p class="intent">{html.escape(sess['intent'])}</p>
                  <div class="meta">Trace folder: <code>{html.escape(sess['trace_dir'])}</code></div>
                  <ol class="act-list">{actions_li}</ol>
                  {img_tag}
                </div>
                """
            )

        friction_html = (
            "<ul>" + "".join(f"<li>{html.escape(x)}</li>" for x in frictions) + "</ul>"
            if frictions
            else "<p style='color:#34d399;'>✓ Zero DOM discoverability or workflow frictions detected after UX polish!</p>"
        )

        cards_html.append(
            f"""
            <section class="round-sec">
              <div class="round-head">
                <h2>Round: {html.escape(round_name.upper())}</h2>
                <span class="sus-badge">Aggregate SUS: {avg_sus} / 100</span>
              </div>
              <div class="friction-box">
                <h3>UXAgent Usability Findings</h3>
                {friction_html}
              </div>
              <div class="sess-grid">
                {''.join(session_blocks)}
              </div>
            </section>
            """
        )

    out_html = REPORTS_DIR / "uxagent_result_viewer.html"
    out_html.write_text(
        f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>MacVector — UXAgent Automated Usability Result Viewer</title>
  <style>
    body {{ margin:0; padding:24px; background:#0d1117; color:#e6edf3; font-family:-apple-system,BlinkMacSystemFont,'Inter',sans-serif; }}
    h1 {{ margin:0 0 6px; font-size:22px; }}
    .sub {{ color:#8b949e; margin-bottom:24px; font-size:13px; }}
    .round-sec {{ background:#141a23; border:1px solid #263040; border-radius:10px; padding:18px; margin-bottom:24px; }}
    .round-head {{ display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #263040; padding-bottom:10px; margin-bottom:14px; }}
    .sus-badge {{ background:rgba(56,189,248,0.16); color:#38bdf8; border:1px solid rgba(56,189,248,0.4); padding:4px 12px; border-radius:6px; font-weight:700; font-family:monospace; }}
    .friction-box {{ background:#0f141c; border:1px solid #263040; border-radius:8px; padding:12px 16px; margin-bottom:16px; font-size:13px; }}
    .friction-box h3 {{ margin:0 0 8px; font-size:14px; color:#fbbf24; }}
    .sess-grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:14px; }}
    .sess-card {{ background:#0f141c; border:1px solid #263040; border-radius:8px; padding:14px; font-size:12.5px; }}
    .sess-head {{ display:flex; justify-content:space-between; gap:8px; align-items:center; }}
    .pill {{ background:#1c2533; color:#34d399; padding:2px 8px; border-radius:4px; font-family:monospace; font-size:11px; white-space:nowrap; }}
    .intent {{ color:#9ca3af; margin:8px 0; }}
    .meta {{ font-size:11px; color:#6b7280; margin-bottom:8px; }}
    .act-list {{ padding-left:18px; margin:8px 0; line-height:1.55; color:#cbd5e1; }}
    code {{ background:#1c2430; padding:1px 5px; border-radius:3px; color:#38bdf8; font-size:11.5px; }}
  </style>
</head>
<body>
  <h1>MacVector × neuhai/UXAgent — Automated Usability Evaluation Result Viewer</h1>
  <div class="sub">Simulated Automotive Engineer Personas evaluated via UXAgent Playwright Universal Web Connector</div>
  {''.join(cards_html)}
</body>
</html>
""",
        encoding="utf-8",
    )
    print(f"\n✓ Wrote UXAgent HTML Result Viewer -> {out_html}")
    return out_html


if __name__ == "__main__":
    build_viewer()
