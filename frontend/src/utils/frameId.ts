import type { CanFrameRecord } from '../types';

type FrameIdFields = Pick<
  CanFrameRecord,
  'arbitration_id' | 'id_hex' | 'is_error' | 'data_hex'
>;

/**
 * An error frame logged without a CAN ID. Its zero ID is a placeholder, not message 0x0.
 * Same rule as `is_unidentified_error()` in `backend/macvector/logging_io/recorder.py`.
 */
export function isUnidentifiedErrorFrame(frame: Omit<FrameIdFields, 'id_hex'>): boolean {
  return Boolean(frame.is_error) && !frame.arbitration_id && !frame.data_hex?.trim();
}

/** The CAN ID as text, or `—` for an error frame that has none. */
export function formatFrameId(frame: FrameIdFields, format: 'hex' | 'dec' = 'hex'): string {
  if (isUnidentifiedErrorFrame(frame)) return '—';
  return format === 'hex' ? frame.id_hex : String(frame.arbitration_id);
}

export function describeFrameId(frame: FrameIdFields): string {
  return isUnidentifiedErrorFrame(frame)
    ? 'Error frame without a CAN ID'
    : `${frame.id_hex} (${frame.arbitration_id})`;
}
