import type { CanFrameRecord, SignalSamplePoint, VssTreeNode } from '../types';
import { rotation as rpmUnits, type DbcVssMapping } from './vssMapping';

const factors: Record<string, number> = {
  'm/s': 3.6, mps: 3.6, 'm/sec': 3.6, mph: 1.609344, 'mi/h': 1.609344,
  rps: 60, 'rev/s': 60, 'r/s': 60, hz: 60, '1/s': 60,
  'rad/s': 30 / Math.PI, 'rad/sec': 30 / Math.PI,
};

export function vssPlot(channel: string, row: DbcVssMapping, node: VssTreeNode) {
  const unit = node.unit!.trim();
  const factor = (factors[row.source_unit.toLowerCase()] ?? 1) / (factors[unit.toLowerCase()] ?? 1);
  const rotation = rpmUnits.includes(unit.toLowerCase());
  const engineSpeed = row.dbc_message === 'EEC1' && row.dbc_signal === 'EngineSpeed'
    && row.source_unit.toLowerCase() === 'rpm';
  const key = [channel, 'VSS', node.path, row.dbc_message, row.dbc_signal, row.source_unit, unit].join('.');
  const convert = ({ t, v }: SignalSamplePoint) => {
    // J1939 SPN 190 reserves raw values above 0xFAFF, including error and unavailable.
    if (engineSpeed && v > 0xfaff / 8) return [];
    const value = v * factor;
    if (!Number.isFinite(value) || (rotation && value < 0) ||
      (node.datatype === 'float' && Math.abs(value) > 3.4028234663852886e38) ||
      (node.min != null && value < node.min) || (node.max != null && value > node.max)) return [];
    return [{ t, v: value }];
  };
  return { key, unit, label: channel + ' · ' + node.path, channel, row, node, convert };
}

function pushMappedFrameSample(
  plot: ReturnType<typeof vssPlot>,
  frame: CanFrameRecord,
  buffers: Map<string, SignalSamplePoint[]>
): boolean {
  if (frame.is_error || frame.is_remote || frame.channel !== plot.channel ||
    frame.message_name !== plot.row.dbc_message || !frame.signals) return false;
  const signal = frame.signals[plot.row.dbc_signal];
  if (typeof signal?.value !== 'number' || typeof signal.unit !== 'string' ||
    signal.unit.trim() !== plot.row.source_unit) return false;
  const [point] = plot.convert({ t: frame.rel_time, v: signal.value });
  if (!point) return false;
  let history = buffers.get(plot.key);
  if (!history) {
    history = [];
    buffers.set(plot.key, history);
  }
  history.push(point);
  return true;
}

export function appendMappedFrame(plot: ReturnType<typeof vssPlot>, frame: CanFrameRecord,
  buffers: Map<string, SignalSamplePoint[]>, limit: number) {
  if (!pushMappedFrameSample(plot, frame, buffers)) return;
  const history = buffers.get(plot.key)!;
  if (history.length > limit) history.splice(0, history.length - limit);
}

export function appendMappedFramesBatch(
  plots: Iterable<ReturnType<typeof vssPlot>>,
  frames: readonly CanFrameRecord[],
  buffers: Map<string, SignalSamplePoint[]>,
  limit: number
): Set<string> {
  const plotList = Array.isArray(plots) ? plots : Array.from(plots);
  const touched = new Set<string>();
  if (plotList.length === 0 || frames.length === 0) return touched;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame || frame.is_error || frame.is_remote || !frame.signals) continue;
    for (let j = 0; j < plotList.length; j++) {
      const plot = plotList[j];
      if (pushMappedFrameSample(plot, frame, buffers)) {
        touched.add(plot.key);
      }
    }
  }

  for (const key of touched) {
    const history = buffers.get(key);
    if (history && history.length > limit) {
      history.splice(0, history.length - limit);
    }
  }
  return touched;
}
