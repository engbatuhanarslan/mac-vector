import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  AutomationScriptSummary,
  AutomationScriptTemplate,
  LogFileMetadata,
  ScriptDiagnostic,
  ScriptRunResponse,
  ScriptValidateResponse,
} from '../types';
import {
  collectErrorLines,
  computeLineNumbers,
  DEFAULT_NEW_SCRIPT_CODE,
  formatRunStatusBadge,
  insertTabIndentation,
  SCRIPT_TIMEOUT_OPTIONS,
  validateScriptFilename,
} from '../utils/scriptEditor';
import { IconPlay, IconPlus, IconTrash } from './Icons';
import './ScriptEditorPanel.css';

export interface ScriptEditorPanelProps {
  initialScripts?: AutomationScriptSummary[];
  initialTemplates?: AutomationScriptTemplate[];
  initialLogFiles?: LogFileMetadata[];
  initialCode?: string;
  initialFilename?: string;
  initialValidation?: ScriptValidateResponse | null;
  initialRunResult?: ScriptRunResponse | null;
}

export const ScriptEditorPanel: React.FC<ScriptEditorPanelProps> = ({
  initialScripts,
  initialTemplates,
  initialLogFiles,
  initialCode,
  initialFilename,
  initialValidation = null,
  initialRunResult = null,
}) => {
  const [scripts, setScripts] = useState<AutomationScriptSummary[]>(initialScripts ?? []);
  const [templates, setTemplates] = useState<AutomationScriptTemplate[]>(initialTemplates ?? []);
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>(initialLogFiles ?? []);
  const [activeScriptName, setActiveScriptName] = useState<string>(initialFilename ?? '');
  const [filenameDraft, setFilenameDraft] = useState<string>(
    initialFilename ?? 'bus_audit.py'
  );
  const [code, setCode] = useState<string>(
    initialCode ?? initialTemplates?.[0]?.code ?? DEFAULT_NEW_SCRIPT_CODE
  );
  const [selectedLog, setSelectedLog] = useState<string>('');
  const [timeoutSec, setTimeoutSec] = useState<number>(5);
  const [validation, setValidation] = useState<ScriptValidateResponse | null>(initialValidation);
  const [runResult, setRunResult] = useState<ScriptRunResponse | null>(initialRunResult);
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
      if (!initialCode && !activeScriptName && scriptList.templates.length > 0 && code === DEFAULT_NEW_SCRIPT_CODE) {
        setCode(scriptList.templates[0].code);
        setFilenameDraft(scriptList.templates[0].name);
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

  const handleLoadScript = async (name: string) => {
    setFilenameError(null);
    setNotice(null);
    try {
      const detail = await api.getScript(name);
      setActiveScriptName(detail.name);
      setFilenameDraft(detail.name);
      setCode(detail.code);
      setValidation(null);
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'Failed to load script');
    }
  };

  const handleLoadTemplate = (tpl: AutomationScriptTemplate) => {
    setActiveScriptName('');
    setFilenameDraft(tpl.name);
    setCode(tpl.code);
    setValidation(null);
    setRunResult(null);
    setFilenameError(null);
    setNotice(`Loaded template "${tpl.title}"`);
  };

  const handleNewScript = () => {
    setActiveScriptName('');
    setFilenameDraft('custom_check.py');
    setCode(DEFAULT_NEW_SCRIPT_CODE);
    setValidation(null);
    setRunResult(null);
    setFilenameError(null);
    setNotice(null);
  };

  const handleSaveScript = async () => {
    const check = validateScriptFilename(filenameDraft);
    if (!check.valid) {
      setFilenameError(check.error);
      return;
    }
    setFilenameError(null);
    setNotice(null);
    setBusyAction('save');
    try {
      const saved = await api.saveScript(check.normalized, code);
      setActiveScriptName(saved.name);
      setFilenameDraft(saved.name);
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
      if (activeScriptName === name) {
        setActiveScriptName('');
      }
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
      setValidation(res);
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
      setRunResult(res);
      if (res.diagnostics && res.diagnostics.length > 0) {
        setValidation({ valid: false, errors: res.diagnostics });
      } else {
        setValidation(null);
      }
    } catch (err) {
      setRunResult({
        status: 'runtime_error',
        duration_ms: 0,
        stdout: '',
        truncated: false,
        metrics: [],
        alerts: [],
        error: err instanceof Error ? err.message : 'Script execution request failed',
        error_line: null,
        diagnostics: [],
      });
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
      setCode(nextValue);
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

  const statusBadge = runResult ? formatRunStatusBadge(runResult.status) : null;

  return (
    <div className="script-editor-workspace" id="script-editor-panel">
      <aside className="script-sidebar" aria-label="Scripts and Templates">
        <div className="script-save-box">
          <div className="script-sidebar-heading">
            <span>Script File</span>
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
                setFilenameDraft(e.target.value);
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
                onChange={(e) => setSelectedLog(e.target.value)}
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
                onChange={(e) => setTimeoutSec(Number(e.target.value))}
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
              disabled={busyAction !== null}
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
            onChange={(e) => setCode(e.target.value)}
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
                setRunResult(null);
                setValidation(null);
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
                : 'Click Validate or Run Script to execute inside the read-only sandbox.'}
            </pre>
          </div>
        </section>
      </div>
    </div>
  );
};
