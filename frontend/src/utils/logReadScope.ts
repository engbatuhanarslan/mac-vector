export interface LogReadScope {
  filename: string;
  channel_filter: string | null;
  frame_limit_reached: boolean;
}

/**
 * Where a statement about a recording applies, for example "on CAN1 in “drive.asc”". Only the frame
 * limit leaves a part of the file unread. Other limits shorten a list after the whole file was read.
 */
export function describeReadScope({ filename, channel_filter, frame_limit_reached }: LogReadScope): string {
  const on = channel_filter ? `on ${channel_filter} ` : '';
  return frame_limit_reached ? `${on}in the part of “${filename}” that was read` : `${on}in “${filename}”`;
}
