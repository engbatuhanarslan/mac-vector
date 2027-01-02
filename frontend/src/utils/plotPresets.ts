import type { ChannelConfig, DbcDetail } from '../types';

export interface SignalRef {
  key: string;
  unit: string;
}

export interface PlotPreset {
  id: string;
  label: string;
  signals: SignalRef[];
}

const PLOT_PRESETS: ReadonlyArray<PlotPreset> = [
  {
    id: 'ev',
    label: 'Motor speed + torque request',
    signals: [
      { key: 'CAN1.Inverter_Status.MotorRPM', unit: 'rpm' },
      { key: 'CAN1.VCU_DriveCommand.TorqueRequestNm', unit: 'Nm' },
    ],
  },
  {
    id: 'j1939',
    label: 'Engine speed + vehicle speed',
    signals: [
      { key: 'CAN2.EEC1.EngineSpeed', unit: 'rpm' },
      { key: 'CAN2.CCVS1.WheelBasedVehicleSpeed', unit: 'km/h' },
    ],
  },
];

/** Every signal that the databases bound to a channel can decode. */
export function listDatabaseSignals(
  channels: Record<string, ChannelConfig> | undefined,
  dbcDetails: Record<string, DbcDetail> | undefined
): SignalRef[] {
  const out: SignalRef[] = [];
  for (const ch of Object.values(channels ?? {})) {
    for (const dbcId of ch.dbc_ids || []) {
      for (const msg of dbcDetails?.[dbcId]?.messages ?? []) {
        for (const sig of msg.signals) {
          out.push({ key: `${ch.id}.${msg.name}.${sig.name}`, unit: sig.unit || '' });
        }
      }
    }
  }
  return out;
}

/** Presets whose signals all exist in the bound databases or in the live data. */
export function availablePlotPresets(...sources: ReadonlyArray<{ key: string }>[]): PlotPreset[] {
  const known = new Set(sources.flatMap((list) => list.map((s) => s.key)));
  return PLOT_PRESETS.filter((preset) => preset.signals.every((s) => known.has(s.key)));
}
