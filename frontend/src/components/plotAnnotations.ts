import type { SignalSamplePoint } from '../types';
import {
  formatDeltaRate,
  formatDeltaTime,
  formatReading,
  formatSignedReading,
  traceValueAt,
} from '../utils/plotInspect';
import { hexToRgba } from './graphicsConfig';

export interface DrawnTrace {
  label: string;
  unit: string;
  color: string;
  points: SignalSamplePoint[];
  yMin: number;
  yMax: number;
}

/** One subplot as it was drawn in the current frame. */
export interface DrawnLane {
  y: number;
  h: number;
  traces: DrawnTrace[];
}

export interface AnnotationTheme {
  background: string;
  text: string;
  mutedText: string;
  border: string;
  canvasBg: string;
}

const FONT = '600 11px "JetBrains Mono", monospace';
const TAG_H = 17;
const LANE_HEADER_H = 28;
/** Height of the row with the A/B handles and the Δt badge. */
const HANDLE_ROW_H = 26;
/** The HTML close button at the right edge of each plot lies above the canvas. */
const PLOT_BUTTONS_W = 40;
const MAX_HOVER_ROWS = 10;
const MAX_LABEL_CHARS = 30;

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function valueToY(lane: DrawnLane, trace: DrawnTrace, v: number): number {
  const span = Math.max(1e-6, trace.yMax - trace.yMin);
  return lane.y + (1 - (v - trace.yMin) / span) * lane.h;
}

function drawBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  border: string
) {
  drawRoundedRect(ctx, x, y, w, h, 4);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** Lane under a canvas Y position. The gap between two lanes belongs to the nearer one. */
export function laneAt(lanes: DrawnLane[], y: number): DrawnLane | null {
  let best: DrawnLane | null = null;
  let bestDistance = Infinity;
  for (const lane of lanes) {
    const distance = Math.max(lane.y - y, y - (lane.y + lane.h), 0);
    if (distance < bestDistance) {
      best = lane;
      bestDistance = distance;
    }
  }
  return best;
}

/** Δt readout between the A and B handles, or beside them when they are too close together. */
export function drawDeltaTimeBadge(
  ctx: CanvasRenderingContext2D,
  o: { xA: number; xB: number; dt: number; top: number; padL: number; plotW: number; theme: AnnotationTheme }
) {
  const rate = formatDeltaRate(o.dt);
  const text = `Δt ${formatDeltaTime(o.dt)}${rate ? ` · ${rate}` : ''}`;
  const left = Math.min(o.xA, o.xB);
  const right = Math.max(o.xA, o.xB);
  ctx.save();
  ctx.font = FONT;
  const w = ctx.measureText(text).width + 16;
  const inside = right - left - 30 >= w;
  let x: number;
  if (inside) x = (left + right) / 2 - w / 2;
  else if (right + 18 + w <= o.padL + o.plotW) x = right + 18;
  else x = Math.max(4, left - 18 - w);

  if (inside) {
    const y = o.top + 9;
    ctx.strokeStyle = o.theme.mutedText;
    ctx.lineWidth = 1;
    for (const [from, to] of [
      [left + 13, x],
      [x + w, right - 13],
    ]) {
      ctx.beginPath();
      ctx.moveTo(from, y);
      ctx.lineTo(to, y);
      ctx.stroke();
    }
  }
  drawBox(ctx, x, o.top, w, 18, o.theme.background, o.theme.border);
  ctx.fillStyle = o.theme.text;
  ctx.textAlign = 'left';
  ctx.fillText(text, x + 8, o.top + 13);
  ctx.restore();
}

/** Handle of a lone cursor. It shows the time, because there is no second cursor to name it against. */
export function drawCursorTimeHandle(
  ctx: CanvasRenderingContext2D,
  o: {
    x: number;
    top: number;
    text: string;
    color: string;
    outline: string | null;
    padL: number;
    plotW: number;
  }
) {
  ctx.save();
  ctx.font = '700 11px "JetBrains Mono", monospace';
  const w = ctx.measureText(o.text).width + 14;
  const x = clamp(o.x - w / 2, 4, Math.max(4, o.padL + o.plotW + 8 - w));
  drawRoundedRect(ctx, x, o.top, w, 18, 4);
  ctx.fillStyle = o.color;
  ctx.fill();
  if (o.outline) {
    ctx.strokeStyle = o.outline;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.fillStyle = '#090d14';
  ctx.textAlign = 'left';
  ctx.fillText(o.text, x + 7, o.top + 12.5);
  ctx.restore();
}

/**
 * Signal values next to the cursors. The B tag also carries ΔY = B − A.
 * With one cursor `second` is null.
 */
export function drawCursorValueTags(
  ctx: CanvasRenderingContext2D,
  o: {
    lanes: DrawnLane[];
    xA: number;
    tA: number;
    second: { x: number; t: number } | null;
    padL: number;
    plotW: number;
    theme: AnnotationTheme;
  }
) {
  const cursors = [
    { x: o.xA, t: o.tA, isB: false, onLeft: o.second !== null && o.xA <= o.second.x },
    ...(o.second ? [{ ...o.second, isB: true, onLeft: o.second.x < o.xA }] : []),
  ];
  const plotRight = o.padL + o.plotW;
  ctx.save();
  ctx.font = FONT;
  ctx.textAlign = 'left';
  for (const lane of o.lanes) {
    const top = lane.y + LANE_HEADER_H;
    const bottom = lane.y + lane.h - 2;
    const capacity = Math.max(0, Math.floor((bottom - top) / TAG_H));
    for (const { x, t, isB, onLeft } of cursors) {
      const tags: Array<{ y: number; text: string; color: string }> = [];
      for (const trace of lane.traces) {
        const v = traceValueAt(trace.points, t);
        if (v === null) continue;
        const vA = isB ? traceValueAt(trace.points, o.tA) : null;
        const delta = vA !== null ? `  Δ ${formatSignedReading(v - vA)}` : '';
        tags.push({
          y: valueToY(lane, trace, v) - TAG_H / 2,
          text: `${formatReading(v, trace.unit)}${delta}`,
          color: trace.color,
        });
      }
      const shown = tags.slice(0, capacity).sort((a, b) => a.y - b.y);
      let nextY = top;
      shown.forEach((tag, i) => {
        const lowest = bottom - (shown.length - i) * TAG_H;
        const y = clamp(tag.y, nextY, Math.max(nextY, lowest));
        nextY = y + TAG_H;
        const w = ctx.measureText(tag.text).width + 12;
        const leftX = x - 9 - w;
        const rightX = x + 9;
        const fitsLeft = leftX >= o.padL;
        const fitsRight = rightX + w <= plotRight;
        // A tag that moves to the left must not cover the tag of the other cursor.
        const hitsOther = cursors.some((c) => c.onLeft && !onLeft && leftX < c.x);
        const tagX =
          (onLeft && fitsLeft) || (!fitsRight && !hitsOther)
            ? Math.max(o.padL, leftX)
            : Math.min(rightX, plotRight - w);
        drawBox(ctx, tagX, y, w, TAG_H - 1, o.theme.background, hexToRgba(tag.color, 0.7));
        ctx.fillStyle = o.theme.text;
        ctx.fillText(tag.text, tagX + 6, y + 12);
      });
    }
  }
  ctx.restore();
}

/** Crosshair under the mouse with the value of every visible signal at that time. */
export function drawHoverReadout(
  ctx: CanvasRenderingContext2D,
  o: {
    lanes: DrawnLane[];
    x: number;
    y: number;
    t: number;
    tA: number | null;
    tB: number | null;
    plotTop: number;
    plotH: number;
    viewTop: number;
    viewH: number;
    padL: number;
    plotW: number;
    theme: AnnotationTheme;
  }
) {
  const hovered = laneAt(o.lanes, o.y);
  if (!hovered) return;
  // Keep the row with the cursor handles and Δt readable while stacked plots are scrolled.
  const top = Math.max(o.plotTop, o.viewTop + HANDLE_ROW_H);
  ctx.save();

  ctx.strokeStyle = o.theme.mutedText;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(o.x, top);
  ctx.lineTo(o.x, o.plotTop + o.plotH);
  ctx.stroke();
  ctx.setLineDash([]);

  // The lane under the mouse comes first, then the rest from top to bottom.
  const rows: Array<{ color: string; label: string; value: string }> = [];
  for (const lane of [hovered, ...o.lanes.filter((l) => l !== hovered)]) {
    for (const trace of lane.traces) {
      const v = traceValueAt(trace.points, o.t);
      rows.push({
        color: trace.color,
        label:
          trace.label.length > MAX_LABEL_CHARS
            ? `${trace.label.slice(0, MAX_LABEL_CHARS - 1)}…`
            : trace.label,
        value: formatReading(v, trace.unit),
      });
      if (v === null) continue;
      const y = valueToY(lane, trace, v);
      if (y < Math.max(lane.y, top) || y > lane.y + lane.h) continue;
      ctx.beginPath();
      ctx.arc(o.x, y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = trace.color;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = o.theme.canvasBg;
      ctx.stroke();
    }
  }

  const shown = rows.slice(0, MAX_HOVER_ROWS);
  const hidden = rows.length - shown.length;
  const title = `t = ${o.t.toFixed(3)} s`;
  const offsets =
    o.tA === null
      ? null
      : o.tB === null
      ? `from cursor ${formatDeltaTime(o.t - o.tA)}`
      : `from A ${formatDeltaTime(o.t - o.tA)} · from B ${formatDeltaTime(o.t - o.tB)}`;

  ctx.font = FONT;
  const width = (s: string) => ctx.measureText(s).width;
  const contentW = Math.max(
    width(title),
    offsets ? width(offsets) : 0,
    ...shown.map((r) => 14 + width(r.label) + 16 + width(r.value))
  );
  const rowH = 16;
  const boxW = contentW + 20;
  const boxH = 10 + rowH * (1 + (offsets ? 1 : 0) + shown.length + (hidden > 0 ? 1 : 0)) + 4;
  const maxX = o.padL + o.plotW - PLOT_BUTTONS_W;
  const boxX =
    o.x + 14 + boxW <= maxX ? o.x + 14 : Math.max(4, Math.min(o.x - 14, maxX) - boxW);
  const boxY = clamp(o.y + 14, top, Math.max(top, o.viewTop + o.viewH - boxH - 4));

  drawBox(ctx, boxX, boxY, boxW, boxH, o.theme.background, o.theme.border);
  let lineY = boxY + 17;
  ctx.textAlign = 'left';
  ctx.fillStyle = o.theme.text;
  ctx.fillText(title, boxX + 10, lineY);
  if (offsets) {
    lineY += rowH;
    ctx.fillStyle = o.theme.mutedText;
    ctx.fillText(offsets, boxX + 10, lineY);
  }
  for (const row of shown) {
    lineY += rowH;
    ctx.fillStyle = row.color;
    ctx.fillRect(boxX + 10, lineY - 8, 8, 8);
    ctx.fillStyle = o.theme.text;
    ctx.textAlign = 'left';
    ctx.fillText(row.label, boxX + 24, lineY);
    ctx.textAlign = 'right';
    ctx.fillText(row.value, boxX + boxW - 10, lineY);
  }
  if (hidden > 0) {
    lineY += rowH;
    ctx.textAlign = 'left';
    ctx.fillStyle = o.theme.mutedText;
    ctx.fillText(`+${hidden} more`, boxX + 24, lineY);
  }
  ctx.restore();
}
