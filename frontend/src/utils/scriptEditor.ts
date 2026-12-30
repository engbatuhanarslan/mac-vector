import type { ScriptDiagnostic, ScriptRunResponse, ScriptRunStatus } from '../types';

export const SCRIPT_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.py$/;
export const SCRIPT_TIMEOUT_OPTIONS = [1, 3, 5, 10, 15] as const;

export const DEFAULT_NEW_SCRIPT_CODE = `"""Read-only MacVector automation script."""

channels = mv.list_channels()
mv.log(f"Channels available: {len(channels)}")
mv.emit_metric("channels", len(channels), "ch")
`;

export function normalizeScriptFilename(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('.py') ? trimmed : `${trimmed}.py`;
}

export function validateScriptFilename(raw: string): {
  valid: boolean;
  normalized: string;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      normalized: '',
      error: 'Enter a script filename (e.g. bus_audit.py).',
    };
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return {
      valid: false,
      normalized: trimmed,
      error: 'Filename must not contain path separators or "..".',
    };
  }
  const normalized = normalizeScriptFilename(trimmed);
  if (!SCRIPT_FILENAME_REGEX.test(normalized)) {
    return {
      valid: false,
      normalized,
      error:
        'Use 1–64 alphanumeric, ".", "_", or "-" characters starting with a letter/digit and ending in ".py".',
    };
  }
  return { valid: true, normalized, error: null };
}

export function computeLineNumbers(code: string): number[] {
  const count = Math.max(1, code.split('\n').length);
  const lines: number[] = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push(i);
  }
  return lines;
}

export function formatRunStatusBadge(status: ScriptRunStatus): {
  label: string;
  tone: 'ok' | 'warn' | 'error';
} {
  switch (status) {
    case 'ok':
      return { label: 'OK', tone: 'ok' };
    case 'policy_error':
      return { label: 'POLICY BLOCKED', tone: 'error' };
    case 'syntax_error':
      return { label: 'SYNTAX ERROR', tone: 'error' };
    case 'runtime_error':
      return { label: 'RUNTIME ERROR', tone: 'error' };
    case 'timeout':
      return { label: 'TIMEOUT', tone: 'warn' };
  }
}

export function collectErrorLines(
  diagnostics: ReadonlyArray<ScriptDiagnostic>,
  runResult: ScriptRunResponse | null
): Set<number> {
  const lines = new Set<number>();
  for (const diag of diagnostics) {
    if (diag.line > 0) lines.add(diag.line);
  }
  if (runResult) {
    if (runResult.error_line && runResult.error_line > 0) {
      lines.add(runResult.error_line);
    }
    for (const diag of runResult.diagnostics || []) {
      if (diag.line > 0) lines.add(diag.line);
    }
  }
  return lines;
}

export function insertTabIndentation(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  spaces = '    '
): { nextValue: string; nextCursor: number } {
  const nextValue =
    value.slice(0, selectionStart) + spaces + value.slice(selectionEnd);
  return {
    nextValue,
    nextCursor: selectionStart + spaces.length,
  };
}
