import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  AutomationScriptSummary,
  AutomationScriptTemplate,
  LogFileMetadata,
  PlatformCapabilities,
  ScriptDiagnostic,
  ScriptRunResponse,
  ScriptValidateResponse,
} from '../types';
import { getFeatureAvailability } from '../utils/platformGuidance';
import {
  applyDeletedScriptToDraft,
  applyLoadedScriptToDraft,
  applyNewScriptToDraft,
  applySavedScriptToDraft,
  applyTemplateToDraft,
  collectErrorLines,
  computeLineNumbers,
  createInitialScriptDraft,
  DEFAULT_NEW_SCRIPT_CODE,
  describePendingScriptAction,
  formatRunStatusBadge,
  insertTabIndentation,
  isScriptDraftDirty,
  SCRIPT_TIMEOUT_OPTIONS,
  validateScriptFilename,
  type PendingScriptDraftAction,
  type ScriptDraftState,
} from '../utils/scriptEditor';
import { IconPlay, IconPlus, IconTrash } from './Icons';
import './ScriptEditorPanel.css';

export interface ScriptEditorPanelProps {
  draft?: ScriptDraftState;
  onChangeDraft?: React.Dispatch<React.SetStateAction<ScriptDraftState>>;
  platformCapabilities?: PlatformCapabilities;
  initialScripts?: AutomationScriptSummary[];
  initialTemplates?: AutomationScriptTemplate[];
  initialLogFiles?: LogFileMetadata[];
  initialCode?: string;
  initialFilename?: string;
  initialValidation?: ScriptValidateResponse | null;
  initialRunResult?: ScriptRunResponse | null;
  initialPendingAction?: PendingScriptDraftAction | null;
}

export const ScriptEditorPanel: React.FC<ScriptEditorPanelProps> = ({
  draft: controlledDraft,
  onChangeDraft,
  platformCapabilities,
  initialScripts,
  initialTemplates,
  initialLogFiles,
  initialCode,
  initialFilename,
  initialValidation = null,
  initialRunResult = null,
  initialPendingAction = null,
}) => {
  const [scripts, setScripts] = useState<AutomationScriptSummary[]>(initialScripts ?? []);
  const [templates, setTemplates] = useState<AutomationScriptTemplate[]>(initialTemplates ?? []);
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>(initialLogFiles ?? []);
  const [internalDraft, setInternalDraft] = useState<ScriptDraftState>(() =>
    createInitialScriptDraft({
      code: initialCode ?? initialTemplates?.[0]?.code ?? DEFAULT_NEW_SCRIPT_CODE,
      filename: initialFilename ?? 'bus_audit.py',
      activeScriptName: initialFilename ?? '',
      validation: initialValidation,
      runResult: initialRunResult,
      initializedFromServer: Boolean(initialCode || initialTemplates),
    })
  );
  const draft = controlledDraft ?? internalDraft;
  const setDraft = onChangeDraft ?? setInternalDraft;

  const {
    activeScriptName,
    filenameDraft,
    code,
    selectedLog,
    timeoutSec,
    validation,
    runResult,
  } = draft;

  const isDirty = useMemo(() => isScriptDraftDirty(draft), [draft]);
  const [pendingAction, setPendingAction] = useState<PendingScriptDraftAction | null>(
    initialPendingAction
  );
  const [busyAction, setBusyAction] = useState<'validate' | 'run' | 'save' | null>(null);
  const [filenameError, setFilenameError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const gutterRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const refreshLists = async () => {
    try {
      const [scriptList, logs] = await Promise.all([api.listScripts(), api.listLogFiles()]);
      setScripts(scriptList.scripts);
      setTemplates(scriptList.templates);
      setLogFiles(logs);
      if (scriptList.templates.length > 0) {
        setDraft((prev) => {
          if (
            prev.initializedFromServer ||
            prev.activeScriptName ||
            isScriptDraftDirty(prev) ||
            prev.code !== DEFAULT_NEW_SCRIPT_CODE
          ) {
            return prev.initializedFromServer ? prev : { ...prev, initializedFromServer: true };
          }
          return applyTemplateToDraft(prev, scriptList.templates[0]);
        });
      } else {
        setDraft((prev) => (prev.initializedFromServer ? prev : { ...prev, initializedFromServer: true }));
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to load scripts');
    }
  };

  useEffect(() => {
    if (initialScripts || initialTemplates || initialLogFiles) {
      return;
    }
    void refreshLists();
  }, []);

  useEffect(() => {
    if (!isDirty && pendingAction) {
      setPendingAction(null);
    }
  }, [isDirty, pendingAction]);

  useEffect(() => {
    if (!pendingAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPendingAction(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingAction]);

  const lineNumbers = useMemo(() => computeLineNumbers(code), [code]);
  const activeDiagnostics: ScriptDiagnostic[] = useMemo(() => {
    if (validation && !validation.valid) return validation.errors;
    if (runResult && runResult.diagnostics && runResult.diagnostics.length > 0) {
      return runResult.diagnostics;
    }
    return [];
  }, [validation, runResult]);

  const errorLines = useMemo(
    () => collectErrorLines(activeDiagnostics, runResult),
    [activeDiagnostics, runResult]
  );

  const executeLoadScript = async (name: string) => {
    setFilenameError(null);
    setNotice(null);
    setPendingAction(null);
    try {
      const detail = await api.getScript(name);
      setDraft((prev) => applyLoadedScriptToDraft(prev, detail));
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'Failed to load script');
    }
  };

  const executeLoadTemplate = (tpl: AutomationScriptTemplate) => {
    setPendingAction(null);
    setDraft((prev) => applyTemplateToDraft(prev, tpl));
    setFilenameError(null);
    setNotice(`Loaded template "${tpl.title}"`);
  };

  const executeNewScript = () => {
    setPendingAction(null);
    setDraft((prev) => applyNewScriptToDraft(prev));
    setFilenameError(null);
    setNotice(null);
  };

  const handleLoadScript = async (name: string) => {
    if (isDirty) {
      setPendingAction({ kind: 'load_script', name });
      return;
    }
    await executeLoadScript(name);
  };

  const handleLoadTemplate = (tpl: AutomationScriptTemplate) => {
    if (isDirty) {
      setPendingAction({ kind: 'load_template', template: tpl });
      return;
    }
    executeLoadTemplate(tpl);
  };

  const handleNewScript = () => {
    if (isDirty) {
      setPendingAction({ kind: 'new_script' });
      return;
    }
    executeNewScript();
  };

  const handleConfirmPendingAction = async () => {
    const action = pendingAction;
    if (!action) return;
    if (action.kind === 'load_script') {
      await executeLoadScript(action.name);
    } else if (action.kind === 'load_template') {
      executeLoadTemplate(action.template);
    } else {
      executeNewScript();
    }
  };

  const handleSaveScript = async () => {
    const submittedFilename = filenameDraft;
    const submittedCode = code;
    const check = validateScriptFilename(submittedFilename);
    if (!check.valid) {
      setFilenameError(check.error);
      return;
    }
    setFilenameError(null);
    setNotice(null);
    setBusyAction('save');
    try {
      const saved = await api.saveScript(check.normalized, submittedCode);
      setDraft((prev) =>
        applySavedScriptToDraft(prev, saved.name, submittedCode, submittedFilename)
      );
      setNotice(`Saved ${saved.name} (${saved.size_bytes} B)`);
      const list = await api.listScripts();
      setScripts(list.scripts);
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'Failed to save script');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteScript = async (name: string) => {
    setFilenameError(null);
    setNotice(null);
    try {
      await api.deleteScript(name);
      setDraft((prev) => applyDeletedScriptToDraft(prev, name));
      setNotice(`Deleted ${name}`);
      const list = await api.listScripts();
      setScripts(list.scripts);
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'Failed to delete script');
    }
  };

  const handleValidate = async () => {
    setBusyAction('validate');
    setNotice(null);
    try {
      const res = await api.validateScript(code);
      setDraft((prev) => ({ ...prev, validation: res }));
      if (res.valid) {
        setNotice('Validation passed: syntax and read-only sandbox policy OK.');
      }
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'Validation request failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRun = async () => {
    setBusyAction('run');
    setNotice(null);
    try {
      const res = await api.runScript(code, timeoutSec, selectedLog || null);
      setDraft((prev) => ({
        ...prev,
        runResult: res,
        validation:
          res.diagnostics && res.diagnostics.length > 0
            ? { valid: false, errors: res.diagnostics }
            : null,
      }));
    } catch (err) {
      setDraft((prev) => ({
        ...prev,
        runResult: {
          status: 'runtime_error',
          duration_ms: 0,
          stdout: '',
          truncated: false,
          metrics: [],
          alerts: [],
          error: err instanceof Error ? err.message : 'Script execution request failed',
          error_line: null,
          diagnostics: [],
        },
      }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const { nextValue, nextCursor } = insertTabIndentation(
        code,
        target.selectionStart,
        target.selectionEnd
      );
      setDraft((prev) => ({ ...prev, code: nextValue }));
      window.requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.selectionStart = nextCursor;
          textareaRef.current.selectionEnd = nextCursor;
        }
      });
    }
  };

  const handleEditorScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    if (gutterRef.current) {
      gutterRef.current.scrollTop = e.currentTarget.scrollTop;
    }
  };

  const scriptsAvailability = getFeatureAvailability(platformCapabilities, 'scripts');
  const scriptsAvailable = scriptsAvailability.available;
  const statusBadge = runResult ? formatRunStatusBadge(runResult.status) : null;
  const pendingSummary = pendingAction ? describePendingScriptAction(pendingAction) : null;

  return (
    <div className="script-editor-workspace" id="script-editor-panel">
      <aside className="script-sidebar" aria-label="Scripts and Templates">
        <div className="script-save-box">
          <div className="script-sidebar-heading">
            <span className="script-heading-with-badge">
              <span>Script File</span>
              {isDirty && (
                <span id="script-dirty-badge" className="badge badge-amber">
                  Unsaved
                </span>
              )}
            </span>
            <button
              id="btn-script-new"
              type="button"
              className="btn btn-xs"
              onClick={handleNewScript}
              title="Start a new script"
            >
              <IconPlus size={12} />
              <span>New</span>
            </button>
          </div>
          <div className="script-save-row">
            <input
              id="input-script-filename"
              type="text"
              className="script-name-input"
              value={filenameDraft}
              onChange={(e) => {
                const nextFilename = e.target.value;
                setDraft((prev) => ({ ...prev, filenameDraft: nextFilename }));
                if (filenameError) setFilenameError(null);
              }}
              placeholder="my_audit.py"
              aria-label="Script filename"
            />
            <button
              id="btn-script-save"
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => void handleSaveScript()}
              disabled={busyAction !== null}
            >
              Save
            </button>
          </div>
          {filenameError && (
            <div className="script-inline-error" role="alert">
              {filenameError}
            </div>
          )}
          {notice && !filenameError && (
            <div className="script-inline-notice" role="status">
              {notice}
            </div>
          )}
        </div>

        <section className="script-sidebar-section" aria-label="Saved Scripts">
          <div className="script-sidebar-heading">
            <span>Saved Scripts</span>
            <span className="mono">{scripts.length}</span>
          </div>
          {scripts.length === 0 ? (
            <div className="script-empty-hint">
              No saved scripts yet. Edit a template and click Save.
            </div>
          ) : (
            <div className="script-list">
              {scripts.map((item) => (
                <div
                  key={item.name}
                  className={`script-list-item ${activeScriptName === item.name ? 'is-active' : ''}`}
                >
                  <button
                    type="button"
                    className="script-list-select"
                    onClick={() => void handleLoadScript(item.name)}
                    title={`Load ${item.name}`}
                  >
                    <span className="script-list-name">{item.name}</span>
                    <span className="script-list-meta">{item.size_bytes} B</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    aria-label={`Delete ${item.name}`}
                    title={`Delete ${item.name}`}
                    onClick={() => void handleDeleteScript(item.name)}
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="script-sidebar-section" aria-label="Built-in Templates">
          <div className="script-sidebar-heading">
            <span>Built-in Templates</span>
            <span className="mono">{templates.length}</span>
          </div>
          <div className="script-list">
            {templates.map((tpl) => (
              <button
                key={tpl.name}
                type="button"
                className="script-template-card"
                onClick={() => handleLoadTemplate(tpl)}
              >
                <span className="script-template-title">{tpl.title}</span>
                <span className="script-template-desc">{tpl.description}</span>
              </button>
            ))}
          </div>
        </section>
      </aside>

      <div className="script-main-column">
        {!scriptsAvailable && (
          <div
            id="script-platform-unavailable-notice"
            role="status"
            className="script-unsaved-banner"
          >
            <span className="script-unsaved-text">
              <strong>Script execution unavailable:</strong>{' '}
              {scriptsAvailability.reason ||
                'Automation scripts are not available on this platform.'}
            </span>
          </div>
        )}

        {pendingAction && pendingSummary && (
          <div
            id="script-unsaved-confirm"
            role="alertdialog"
            aria-label="Unsaved script draft confirmation"
            className="script-unsaved-banner"
          >
            <span className="script-unsaved-text">
              <strong>Unsaved edits</strong> in{' '}
              <code className="mono">{filenameDraft.trim() || 'current script'}</code>. Discard
              draft and {pendingSummary.summary}?
            </span>
            <div className="script-unsaved-actions">
              <button
                id="btn-script-discard-cancel"
                type="button"
                className="btn btn-xs"
                onClick={() => setPendingAction(null)}
              >
                Keep Draft
              </button>
              <button
                id="btn-script-discard-confirm"
                type="button"
                className="btn btn-xs btn-stop"
                onClick={() => void handleConfirmPendingAction()}
              >
                {pendingSummary.confirmLabel}
              </button>
            </div>
          </div>
        )}

        <div className="script-toolbar">
          <div className="script-toolbar-group">
            <span className="script-safety-badge" id="script-readonly-badge">
              Read-Only Sandbox · No CAN TX
            </span>

            <label className="script-control-label">
              <span>mv.selected_log</span>
              <select
                id="sel-script-log-file"
                className="script-select"
                value={selectedLog}
                onChange={(e) => {
                  const nextLog = e.target.value;
                  setDraft((prev) => ({ ...prev, selectedLog: nextLog }));
                }}
                aria-label="Selected log file for mv.selected_log"
              >
                <option value="">None (use mv.list_logs())</option>
                {logFiles.map((f) => (
                  <option key={f.filename} value={f.filename}>
                    {f.filename}
                  </option>
                ))}
              </select>
            </label>

            <label className="script-control-label">
              <span>Timeout</span>
              <select
                id="sel-script-timeout"
                className="script-select"
                value={timeoutSec}
                onChange={(e) => {
                  const nextTimeout = Number(e.target.value);
                  setDraft((prev) => ({ ...prev, timeoutSec: nextTimeout }));
                }}
                aria-label="Script timeout in seconds"
              >
                {SCRIPT_TIMEOUT_OPTIONS.map((sec) => (
                  <option key={sec} value={sec}>
                    {sec}s
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="script-toolbar-group">
            <button
              id="btn-script-validate"
              type="button"
              className="btn btn-sm"
              onClick={() => void handleValidate()}
              disabled={busyAction !== null}
            >
              {busyAction === 'validate' ? 'Validating…' : 'Validate'}
            </button>
            <button
              id="btn-script-run"
              type="button"
              className="btn btn-sm btn-start"
              onClick={() => void handleRun()}
              disabled={busyAction !== null || !scriptsAvailable}
              title={!scriptsAvailable ? scriptsAvailability.reason ?? undefined : undefined}
            >
              <IconPlay size={12} />
              <span>{busyAction === 'run' ? 'Running…' : 'Run Script'}</span>
            </button>
          </div>
        </div>

        <div className="script-editor-card">
          <div ref={gutterRef} className="script-gutter" aria-hidden="true">
            {lineNumbers.map((line) => (
              <div
                key={line}
                className={`script-gutter-line ${errorLines.has(line) ? 'is-error' : ''}`}
              >
                {line}
              </div>
            ))}
          </div>
          <textarea
            ref={textareaRef}
            id="textarea-script-code"
            className="script-textarea"
            value={code}
            onChange={(e) => {
              const nextCode = e.target.value;
              setDraft((prev) => ({ ...prev, code: nextCode }));
            }}
            onKeyDown={handleEditorKeyDown}
            onScroll={handleEditorScroll}
            spellCheck={false}
            aria-label="Python automation script editor"
          />
        </div>

        <section className="script-output-card" aria-label="Script Output">
          <div className="script-output-header">
            <div className="script-output-title-group">
              <strong style={{ fontSize: 'var(--text-xs)' }}>Execution Output</strong>
              {statusBadge && (
                <span
                  id="script-status-badge"
                  className={`script-status-badge tone-${statusBadge.tone}`}
                >
                  {statusBadge.label}
                </span>
              )}
              {runResult && (
                <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  {runResult.duration_ms.toFixed(1)} ms
                </span>
              )}
              {runResult?.truncated && (
                <span className="badge badge-amber">Stdout Truncated (64 KiB cap)</span>
              )}
            </div>
            <button
              id="btn-script-clear-output"
              type="button"
              className="btn btn-xs"
              onClick={() => {
                setDraft((prev) => ({ ...prev, runResult: null, validation: null }));
              }}
            >
              Clear
            </button>
          </div>

          <div className="script-output-body">
            {(activeDiagnostics.length > 0 || runResult?.error) && (
              <div className="script-error-banner" role="alert">
                {activeDiagnostics.length > 0 ? (
                  activeDiagnostics.map((diag, idx) => (
                    <div key={`${diag.line}-${diag.col}-${idx}`}>
                      <strong className="mono">
                        Line {diag.line}:{diag.col} [{diag.kind.toUpperCase()}]
                      </strong>{' '}
                      {diag.message}
                    </div>
                  ))
                ) : (
                  <div>
                    <strong className="mono">
                      {runResult?.error_line ? `Line ${runResult.error_line}: ` : ''}
                    </strong>
                    {runResult?.error}
                  </div>
                )}
              </div>
            )}

            {runResult && runResult.metrics.length > 0 && (
              <div className="script-metrics-row" aria-label="Script Metrics">
                {runResult.metrics.map((m, idx) => (
                  <div key={`${m.name}-${idx}`} className="script-metric-pill">
                    <span className="script-metric-name">{m.name}</span>
                    <span className="script-metric-value">
                      {String(m.value)}
                      {m.unit ? ` ${m.unit}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {runResult && runResult.alerts.length > 0 && (
              <div className="script-alerts-list" aria-label="Script Alerts">
                {runResult.alerts.map((alert, idx) => (
                  <div
                    key={`${alert.severity}-${idx}`}
                    className={`script-alert-item sev-${alert.severity}`}
                  >
                    <span className="script-alert-sev">{alert.severity}</span>
                    <span>{alert.message}</span>
                  </div>
                ))}
              </div>
            )}

            <pre id="script-stdout-console" className="script-stdout-console">
              {runResult
                ? runResult.stdout || '(No stdout output)'
                : !scriptsAvailable
                ? scriptsAvailability.reason || 'Script execution is unavailable on this platform.'
                : 'Click Validate or Run Script to execute inside the read-only sandbox.'}
            </pre>
          </div>
        </section>
      </div>
    </div>
  );
};
