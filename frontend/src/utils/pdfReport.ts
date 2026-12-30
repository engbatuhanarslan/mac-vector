import type { LogFileMetadata, PdfReportRequest } from '../types';

export const PDF_REPORT_MAX_TITLE_LENGTH = 120;
export const PDF_REPORT_MAX_NOTES_LENGTH = 500;
export const PDF_REPORT_MAX_CHANNEL_LENGTH = 64;

export const PDF_REPORT_SUPPORTED_EXTENSIONS = ['.asc', '.blf', '.csv'] as const;

export interface PdfBitrateOption {
  value: string;
  label: string;
}

export const PDF_REPORT_BITRATE_OPTIONS: readonly PdfBitrateOption[] = [
  { value: '', label: 'None (omit load %)' },
  { value: '125000', label: '125k (125 kbps)' },
  { value: '250000', label: '250k (250 kbps)' },
  { value: '500000', label: '500k (500 kbps)' },
  { value: '1000000', label: '1M (1000 kbps)' },
];

export interface PdfReportFormState {
  filename: string;
  title: string;
  notes: string;
  channel: string;
  bitrateStr: string;
  includeTimeline: boolean;
  includeTopIds: boolean;
  includeAnomalies: boolean;
}

export function createDefaultPdfReportForm(initialFilename = ''): PdfReportFormState {
  return {
    filename: initialFilename,
    title: '',
    notes: '',
    channel: '',
    bitrateStr: '',
    includeTimeline: true,
    includeTopIds: true,
    includeAnomalies: true,
  };
}

export function isSupportedLogFilename(filename: string): boolean {
  const trimmed = filename.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) return false;
  const lower = trimmed.toLowerCase();
  return PDF_REPORT_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function filterReportableLogFiles(
  files: readonly LogFileMetadata[]
): LogFileMetadata[] {
  return files.filter((f) => isSupportedLogFilename(f.filename));
}

/**
 * Generates a safe ASCII `.pdf` basename suitable for both Electron's
 * `dialog:save-signal-export` validation and browser downloads.
 */
export function buildPdfReportFilename(sourceFilename: string): string {
  const base = sourceFilename.trim().split(/[\\/]/).pop() ?? '';
  const withoutExt = base.replace(/\.(asc|blf|csv)$/i, '');
  const sanitized = withoutExt
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80)
    .replace(/[._-]+$/g, '');
  const stem = sanitized || 'macvector_log';
  return `${stem}_report.pdf`;
}

export function formatLogFileSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return '0 B';
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validatePdfReportForm(form: PdfReportFormState): string | null {
  const filename = form.filename.trim();
  if (!filename) {
    return 'Select a recorded .asc, .blf, or .csv log file before generating a PDF report.';
  }
  if (!isSupportedLogFilename(filename)) {
    return 'Selected recording must be a valid .asc, .blf, or .csv filename.';
  }

  const title = form.title.trim();
  if (title.length > PDF_REPORT_MAX_TITLE_LENGTH) {
    return `Report title must be at most ${PDF_REPORT_MAX_TITLE_LENGTH} characters.`;
  }

  const notes = form.notes.trim();
  if (notes.length > PDF_REPORT_MAX_NOTES_LENGTH) {
    return `Report notes must be at most ${PDF_REPORT_MAX_NOTES_LENGTH} characters.`;
  }

  const channel = form.channel.trim();
  if (channel.length > PDF_REPORT_MAX_CHANNEL_LENGTH) {
    return `Channel filter must be at most ${PDF_REPORT_MAX_CHANNEL_LENGTH} characters.`;
  }

  const bitrateStr = form.bitrateStr.trim();
  if (bitrateStr !== '') {
    if (!/^\d+$/.test(bitrateStr)) {
      return 'Bitrate must be a positive integer in bps (or omit to report N/A).';
    }
    const parsed = Number(bitrateStr);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return 'Bitrate must be a positive integer in bps (or omit to report N/A).';
    }
  }

  return null;
}

export function buildPdfReportRequest(form: PdfReportFormState): PdfReportRequest {
  const title = form.title.trim();
  const notes = form.notes.trim();
  const channel = form.channel.trim();
  const bitrateStr = form.bitrateStr.trim();

  return {
    filename: form.filename.trim(),
    title: title ? title : null,
    notes: notes ? notes : null,
    channel: channel ? channel : null,
    bitrate: bitrateStr ? Number(bitrateStr) : null,
    include_timeline: form.includeTimeline,
    include_top_ids: form.includeTopIds,
    include_anomalies: form.includeAnomalies,
  };
}
