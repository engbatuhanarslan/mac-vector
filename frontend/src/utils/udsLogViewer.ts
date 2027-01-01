import type { UdsLogRecord, UdsRecordStatus } from '../types';
import { LOG_FORMAT_CHOICE } from './logImport';

export interface ParsedCanIdResult {
  value: number | null;
  error: string | null;
}

export interface UdsInspectFormInput {
  filename: string;
  channel: string;
  requestIdText: string;
  responseIdText: string;
  isExtended: boolean;
}

export interface UdsInspectFormValidation {
  valid: boolean;
  error: string | null;
  channel: string;
  requestId: number | null;
  responseId: number | null;
}

export interface UdsRecordFilterOptions {
  query: string;
  status: 'all' | UdsRecordStatus;
  role: 'all' | 'request' | 'response';
}

export function parseUdsCanId(raw: string, isExtended: boolean, label: string): ParsedCanIdResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      value: null,
      error: `Enter a ${label} (e.g. ${isExtended ? '0x18DA10F1' : '0x7E0'}).`,
    };
  }

  let parsed: number;
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    parsed = Number.parseInt(trimmed.slice(2), 16);
  } else if (/^\d+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed, 10);
  } else {
    return {
      value: null,
      error: `Invalid ${label} "${trimmed}". Use hex with 0x prefix (e.g. 0x7E0) or decimal digits.`,
    };
  }

  const maxId = isExtended ? 0x1fffffff : 0x7ff;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxId) {
    return {
      value: null,
      error: isExtended
        ? `${label} must be between 0x00000000 and 0x1FFFFFFF for 29-bit extended CAN.`
        : `${label} must be between 0x000 and 0x7FF for 11-bit standard CAN.`,
    };
  }

  return { value: parsed, error: null };
}

export function validateUdsInspectForm(input: UdsInspectFormInput): UdsInspectFormValidation {
  const filename = input.filename.trim();
  const channel = input.channel.trim();

  if (!filename) {
    return {
      valid: false,
      error: `Select a recorded log file (${LOG_FORMAT_CHOICE}) to inspect.`,
      channel,
      requestId: null,
      responseId: null,
    };
  }

  if (!channel) {
    return {
      valid: false,
      error: 'Specify a CAN channel (e.g. CAN1) to avoid cross-channel false matches.',
      channel,
      requestId: null,
      responseId: null,
    };
  }

  const req = parseUdsCanId(input.requestIdText, input.isExtended, 'Request CAN ID');
  if (req.error || req.value === null) {
    return {
      valid: false,
      error: req.error,
      channel,
      requestId: null,
      responseId: null,
    };
  }

  const res = parseUdsCanId(input.responseIdText, input.isExtended, 'Response CAN ID');
  if (res.error || res.value === null) {
    return {
      valid: false,
      error: res.error,
      channel,
      requestId: req.value,
      responseId: null,
    };
  }

  if (req.value === res.value) {
    return {
      valid: false,
      error: 'Request CAN ID and Response CAN ID must be different.',
      channel,
      requestId: req.value,
      responseId: res.value,
    };
  }

  return {
    valid: true,
    error: null,
    channel,
    requestId: req.value,
    responseId: res.value,
  };
}

export function filterUdsRecords(
  records: ReadonlyArray<UdsLogRecord>,
  filter: UdsRecordFilterOptions
): UdsLogRecord[] {
  const q = filter.query.trim().toLowerCase();
  return records.filter((rec) => {
    if (filter.status !== 'all' && rec.status !== filter.status) {
      return false;
    }
    if (filter.role !== 'all' && rec.role !== filter.role) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      rec.id_hex,
      rec.service_hex ?? '',
      rec.service_name ?? '',
      rec.did_hex ?? '',
      rec.did_name ?? '',
      rec.dids.join(' '),
      rec.nrc_hex ?? '',
      rec.nrc_name ?? '',
      rec.summary,
      rec.issue ?? '',
      rec.payload_hex,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function formatUdsTimestamp(
  timestamp: number,
  relativeTime: number,
  mode: 'rel' | 'abs'
): string {
  if (mode === 'rel') {
    return `+${relativeTime.toFixed(6)}s`;
  }
  return timestamp.toFixed(6);
}

export function getUdsStatusBadgeClass(status: UdsRecordStatus): string {
  switch (status) {
    case 'decoded':
      return 'badge-emerald';
    case 'negative_response':
      return 'badge-coral';
    case 'malformed':
    case 'incomplete':
      return 'badge-amber';
    case 'unsupported':
    default:
      return '';
  }
}

export function formatUdsStatusLabel(status: UdsRecordStatus): string {
  switch (status) {
    case 'decoded':
      return 'Decoded';
    case 'negative_response':
      return 'Negative Resp';
    case 'unsupported':
      return 'Unsupported';
    case 'malformed':
      return 'Malformed';
    case 'incomplete':
      return 'Incomplete';
  }
}

export function formatIsoTpBadge(isotpType: UdsLogRecord['isotp_type'], frameCount: number): string {
  switch (isotpType) {
    case 'single_frame':
      return 'SF';
    case 'multi_frame':
      return `MF (${frameCount})`;
    case 'first_frame':
      return 'FF';
    case 'consecutive_frame':
      return 'CF';
    case 'flow_control':
      return 'FC';
    default:
      return 'RAW';
  }
}
