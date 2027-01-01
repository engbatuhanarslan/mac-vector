import type { RecordingReadReport } from '../types';

/** What an imported .trc or .log file says about itself. Empty for the other formats. */
export function describeRecordingSource(reading: RecordingReadReport | undefined): string[] {
  const source = reading?.source;
  if (!source) return [];
  const names = Object.keys(source.channel_names)
    .filter((channel) => source.channel_names[channel])
    .map((channel) => `${channel} = ${source.channel_names[channel]}`);
  return [
    source.recording_start
      ? `Started ${source.recording_start.replace('T', ' ')}, local time of the recording computer.`
      : '',
    source.time_base === 'epoch' ? 'Absolute times are seconds since 1 January 1970 UTC.' : '',
    names.length ? `Channels: ${names.join(', ')}.` : '',
  ].filter(Boolean);
}

/** "CAN1 (can0)" when the file names the channel, else "CAN1". */
export function formatSourceChannel(channel: string, reading: RecordingReadReport | undefined): string {
  const name = reading?.source?.channel_names[channel];
  return name ? `${channel} (${name})` : channel;
}

/** Frames without a direction are counted as Rx, so Rx and Tx totals do not show who sent them. */
export function describeUnknownDirections(reading: RecordingReadReport | undefined): string {
  const frames = reading?.source?.undirected_frame_count ?? 0;
  if (!frames) return '';
  return (
    `RX and TX are not reliable: the file gives no direction for ${frames.toLocaleString('en-US')} ` +
    `${frames === 1 ? 'frame, and it counts' : 'frames, and they count'} as RX.`
  );
}
