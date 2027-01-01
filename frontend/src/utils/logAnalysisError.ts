/** What a log analysis panel shows after a failed request. */
export interface LogAnalysisErrorInfo {
  title: string;
  hint?: string;
  detail?: string;
}

const DAMAGED_HINT =
  'The file is probably damaged or cut off, for example because recording stopped before the file was closed. ' +
  'Try another recording, or export this one again from the tool that made it.';

const SERVER_HINT =
  'The engine failed while reading it. The file is probably damaged or cut off. ' +
  'If other recordings fail too, restart MacVector.';

/** Messages the backend writes for people. Anything else with status 400 comes from a file parser. */
const CLEAR_BACKEND_MESSAGE =
  /analysis limit|^Bitrate must be|^bucket_count must be|recording filename|Recording path|Unsupported log format|candump|PEAK TRC|TRC file has no valid|columns of TRC|^The recording (is empty|has (more than )?\d+ interfaces)/i;

/**
 * Turns a failed analysis request into a readable message. The original text stays in `detail`.
 * The same damaged BLF can arrive as HTTP 500 without a reason or as HTTP 400 with parser text,
 * depending on which log reader the backend uses.
 */
export function describeLogAnalysisError(err: unknown, filename: string): LogAnalysisErrorInfo {
  const message = (err instanceof Error ? err.message : String(err)).trim();
  const status = (err as { status?: unknown } | null)?.status;
  const title = `Could not analyze “${filename}”.`;

  if (typeof status !== 'number') {
    return {
      title,
      hint: 'The MacVector engine did not answer. Check that it is running and try again.',
      detail: message || undefined,
    };
  }
  if (status >= 500) {
    return { title, hint: SERVER_HINT, detail: `HTTP ${status} ${message}`.trim() };
  }
  if (status === 404) {
    return {
      title,
      hint: 'The recording no longer exists. Refresh the file list and select another one.',
    };
  }
  if (status === 400 && !CLEAR_BACKEND_MESSAGE.test(message)) {
    return { title, hint: DAMAGED_HINT, detail: message || undefined };
  }
  return { title, hint: message || `HTTP ${status}` };
}
