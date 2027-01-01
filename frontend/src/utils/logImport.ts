/** Every format that can be opened. MacVector records only .asc, .blf and .csv. */
export const SUPPORTED_LOG_EXTENSIONS = ['.asc', '.blf', '.csv', '.trc', '.log'] as const;
export const LOG_IMPORT_ACCEPT = SUPPORTED_LOG_EXTENSIONS.join(',');
export const LOG_FORMAT_LIST = SUPPORTED_LOG_EXTENSIONS.join(', ');
/** For a sentence: ".asc, .blf, .csv, .trc or .log". */
export const LOG_FORMAT_CHOICE = LOG_FORMAT_LIST.replace(/, (?=[^,]*$)/, ' or ');
export const LOG_SELECT_PROMPT = `— Select ${SUPPORTED_LOG_EXTENSIONS.join(' / ')} —`;
export const MAX_LOG_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2048 MiB (matches backend MAX_LOG_UPLOAD_BYTES)

export type LogUploadErrorKind = 'conflict' | 'unsupported_type' | 'too_large' | 'unknown';

export class LogUploadError extends Error {
  readonly status: number;
  readonly kind: LogUploadErrorKind;

  constructor(kind: LogUploadErrorKind, message: string, status = 0) {
    super(message);
    this.name = 'LogUploadError';
    this.kind = kind;
    this.status = status;
  }
}

export interface LogImportValidationResult {
  valid: boolean;
  kind?: LogUploadErrorKind;
  error?: string;
}

export function formatLogByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function validateLogImportFile(
  file: { name: string; size?: number },
  maxBytes: number = MAX_LOG_UPLOAD_BYTES
): LogImportValidationResult {
  const rawName = (file?.name || '').trim();
  const baseName = rawName.split(/[\\/]/).pop() || '';
  if (!baseName) {
    return {
      valid: false,
      kind: 'unsupported_type',
      error: `Select a CAN log file (${LOG_FORMAT_CHOICE}) to import.`,
    };
  }

  const dotIdx = baseName.lastIndexOf('.');
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : '';
  const ext = dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : '';
  if (
    !stem ||
    !(SUPPORTED_LOG_EXTENSIONS as readonly string[]).includes(ext)
  ) {
    return {
      valid: false,
      kind: 'unsupported_type',
      error: `Unsupported file type "${baseName}". Only ${LOG_FORMAT_CHOICE} CAN log files can be imported.`,
    };
  }

  if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    return {
      valid: false,
      kind: 'too_large',
      error: `"${baseName}" (${formatLogByteSize(file.size)}) exceeds the ${limitMb} MB log upload limit.`,
    };
  }

  return { valid: true };
}

export function formatLogUploadHttpError(
  status: number,
  detail: string | null | undefined,
  filename: string
): LogUploadError {
  const trimmedDetail = typeof detail === 'string' ? detail.trim() : '';

  if (status === 409) {
    return new LogUploadError(
      'conflict',
      trimmedDetail
        ? `Name conflict: ${trimmedDetail} Existing recordings are never overwritten.`
        : `Name conflict: a log named "${filename}" already exists. Rename the file before importing so existing recordings are kept.`,
      409
    );
  }

  if (status === 413) {
    return new LogUploadError(
      'too_large',
      trimmedDetail
        ? `File too large: ${trimmedDetail}.`
        : `File too large: "${filename}" exceeds the maximum log upload size limit.`,
      413
    );
  }

  if (status === 400) {
    return new LogUploadError(
      'unsupported_type',
      trimmedDetail
        ? `"${filename}" was not imported: ${trimmedDetail}`
        : `Unsupported file type for "${filename}". Only ${LOG_FORMAT_CHOICE} log files are allowed.`,
      400
    );
  }

  return new LogUploadError(
    'unknown',
    trimmedDetail
      ? `Log import failed: ${trimmedDetail}`
      : `Log import failed (HTTP ${status || 'error'}).`,
    status
  );
}
