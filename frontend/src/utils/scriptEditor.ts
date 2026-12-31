import type {
  AutomationScriptDetail,
  AutomationScriptTemplate,
  ScriptDiagnostic,
  ScriptRunResponse,
  ScriptRunStatus,
  ScriptValidateResponse,
} from '../types';

export const SCRIPT_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.py$/;
export const SCRIPT_TIMEOUT_OPTIONS = [1, 3, 5, 10, 15] as const;

export const DEFAULT_NEW_SCRIPT_CODE = `"""Read-only MacVector automation script."""

channels = mv.list_channels()
mv.log(f"Channels available: {len(channels)}")
mv.emit_metric("channels", len(channels), "ch")
`;

export interface ScriptDraftState {
  activeScriptName: string;
  filenameDraft: string;
  code: string;
  savedBaselineCode: string | null;
  savedBaselineFilename: string | null;
  selectedLog: string;
  timeoutSec: number;
  validation: ScriptValidateResponse | null;
  runResult: ScriptRunResponse | null;
  initializedFromServer: boolean;
}

export type PendingScriptDraftAction =
  | { kind: 'load_script'; name: string }
  | { kind: 'load_template'; template: AutomationScriptTemplate }
  | { kind: 'new_script' };

export function createInitialScriptDraft(options?: {
  code?: string;
  filename?: string;
  activeScriptName?: string;
  validation?: ScriptValidateResponse | null;
  runResult?: ScriptRunResponse | null;
  initializedFromServer?: boolean;
}): ScriptDraftState {
  const filename = options?.filename ?? 'bus_audit.py';
  const code = options?.code ?? DEFAULT_NEW_SCRIPT_CODE;
  return {
    activeScriptName: options?.activeScriptName ?? options?.filename ?? '',
    filenameDraft: filename,
    code,
    savedBaselineCode: code,
    savedBaselineFilename: filename,
    selectedLog: '',
    timeoutSec: 5,
    validation: options?.validation ?? null,
    runResult: options?.runResult ?? null,
    initializedFromServer: options?.initializedFromServer ?? false,
  };
}

export function isScriptDraftDirty(draft: ScriptDraftState): boolean {
  if (draft.savedBaselineCode === null || draft.savedBaselineFilename === null) {
    return draft.code.length > 0;
  }
  return (
    draft.code !== draft.savedBaselineCode ||
    draft.filenameDraft.trim() !== draft.savedBaselineFilename.trim()
  );
}

export function applyLoadedScriptToDraft(
  draft: ScriptDraftState,
  detail: Pick<AutomationScriptDetail, 'name' | 'code'>
): ScriptDraftState {
  return {
    ...draft,
    activeScriptName: detail.name,
    filenameDraft: detail.name,
    code: detail.code,
    savedBaselineCode: detail.code,
    savedBaselineFilename: detail.name,
    validation: null,
    initializedFromServer: true,
  };
}

export function applyTemplateToDraft(
  draft: ScriptDraftState,
  template: Pick<AutomationScriptTemplate, 'name' | 'code'>
): ScriptDraftState {
  return {
    ...draft,
    activeScriptName: '',
    filenameDraft: template.name,
    code: template.code,
    savedBaselineCode: template.code,
    savedBaselineFilename: template.name,
    validation: null,
    runResult: null,
    initializedFromServer: true,
  };
}

export function applyNewScriptToDraft(draft: ScriptDraftState): ScriptDraftState {
  const filename = 'custom_check.py';
  return {
    ...draft,
    activeScriptName: '',
    filenameDraft: filename,
    code: DEFAULT_NEW_SCRIPT_CODE,
    savedBaselineCode: DEFAULT_NEW_SCRIPT_CODE,
    savedBaselineFilename: filename,
    validation: null,
    runResult: null,
    initializedFromServer: true,
  };
}

export function applySavedScriptToDraft(
  draft: ScriptDraftState,
  savedName: string,
  savedCode: string,
  submittedFilename?: string
): ScriptDraftState {
  const filenameStillMatchesSubmitted =
    submittedFilename === undefined || draft.filenameDraft === submittedFilename;
  return {
    ...draft,
    activeScriptName: savedName,
    filenameDraft: filenameStillMatchesSubmitted ? savedName : draft.filenameDraft,
    savedBaselineCode: savedCode,
    savedBaselineFilename: savedName,
    initializedFromServer: true,
  };
}

export function applyDeletedScriptToDraft(
  draft: ScriptDraftState,
  deletedName: string
): ScriptDraftState {
  if (draft.activeScriptName !== deletedName) {
    return draft;
  }
  return {
    ...draft,
    activeScriptName: '',
    savedBaselineCode: null,
    savedBaselineFilename: null,
  };
}

export function describePendingScriptAction(action: PendingScriptDraftAction): {
  summary: string;
  confirmLabel: string;
} {
  switch (action.kind) {
    case 'load_script':
      return {
        summary: `load "${action.name}"`,
        confirmLabel: 'Discard & Load Script',
      };
    case 'load_template':
      return {
        summary: `load template "${action.template.title}"`,
        confirmLabel: 'Discard & Load Template',
      };
    case 'new_script':
      return {
        summary: 'start a new script',
        confirmLabel: 'Discard & Start New',
      };
  }
}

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
