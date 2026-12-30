import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { LogFileMetadata } from '../types';
import {
  buildPdfReportFilename,
  buildPdfReportRequest,
  createDefaultPdfReportForm,
  filterReportableLogFiles,
  formatLogFileSize,
  PDF_REPORT_BITRATE_OPTIONS,
  PDF_REPORT_MAX_NOTES_LENGTH,
  PDF_REPORT_MAX_TITLE_LENGTH,
  validatePdfReportForm,
  type PdfReportFormState,
} from '../utils/pdfReport';
import { saveExportBytes } from '../utils/signalExport';
import { IconFileText, IconRefresh, IconX } from './Icons';
import './PdfReportDialog.css';

export interface PdfReportStatusFeedback {
  kind: 'ok' | 'info';
  message: string;
}

export interface PdfReportDialogProps {
  open: boolean;
  onClose: () => void;
  channelOptions?: string[];
  initialFiles?: LogFileMetadata[];
  initialError?: string | null;
  initialStatus?: PdfReportStatusFeedback | null;
  onReportSaved?: (filename: string) => void;
}

export const PdfReportDialog: React.FC<PdfReportDialogProps> = ({
  open,
  onClose,
  channelOptions = [],
  initialFiles,
  initialError = null,
  initialStatus = null,
  onReportSaved,
}) => {
  const initialReportable = useMemo(
    () => (initialFiles ? filterReportableLogFiles(initialFiles) : []),
    [initialFiles]
  );

  const [files, setFiles] = useState<LogFileMetadata[]>(() => initialReportable);
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [generating, setGenerating] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(initialError);
  const [statusFeedback, setStatusFeedback] = useState<PdfReportStatusFeedback | null>(
    initialStatus
  );
  const [form, setForm] = useState<PdfReportFormState>(() =>
    createDefaultPdfReportForm(initialReportable[0]?.filename ?? '')
  );

  const fileSelectRef = useRef<HTMLSelectElement | null>(null);

  const refreshFiles = useCallback(async () => {
    setLoadingFiles(true);
    setError(null);
    try {
      const listed = await api.listLogFiles();
      const reportable = filterReportableLogFiles(listed);
      setFiles(reportable);
      setForm((prev) => {
        const stillValid =
          prev.filename && reportable.some((item) => item.filename === prev.filename);
        return {
          ...prev,
          filename: stillValid ? prev.filename : reportable[0]?.filename ?? '',
        };
      });
    } catch (err) {
      setError(
        `Could not load recorded logs: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setStatusFeedback(null);
    setError(null);
    void refreshFiles();
  }, [open, refreshFiles]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !generating) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, generating, onClose]);

  useEffect(() => {
    if (open && fileSelectRef.current) {
      fileSelectRef.current.focus();
    }
  }, [open]);

  if (!open) return null;

  const outputPreview = form.filename
    ? buildPdfReportFilename(form.filename)
    : 'macvector_log_report.pdf';

  const handleGenerate = async (event: React.FormEvent) => {
    event.preventDefault();
    const validationError = validatePdfReportForm(form);
    if (validationError) {
      setError(validationError);
      setStatusFeedback(null);
      return;
    }

    setGenerating(true);
    setError(null);
    setStatusFeedback(null);
    try {
      const pdfBytes = await api.generatePdfReport(buildPdfReportRequest(form));
      const targetFilename = buildPdfReportFilename(form.filename);
      const saveResult = await saveExportBytes(targetFilename, pdfBytes, 'application/pdf');
      if (saveResult.cancelled) {
        setStatusFeedback({
          kind: 'info',
          message: 'Save cancelled — PDF report was not written to disk.',
        });
      } else {
        setStatusFeedback({
          kind: 'ok',
          message: `Saved PDF report: ${targetFilename} (${formatLogFileSize(pdfBytes.byteLength)})`,
        });
        onReportSaved?.(targetFilename);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div
      className="pdf-report-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !generating) {
          onClose();
        }
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div
        id="pdf-report-dialog"
        className="pdf-report-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pdf-report-dialog-title"
      >
        <div className="pdf-report-header">
          <div className="pdf-report-header-title-wrap">
            <h2 id="pdf-report-dialog-title" className="pdf-report-title">
              <IconFileText size={17} />
              <span>Export PDF Analysis Report</span>
            </h2>
            <p className="pdf-report-subtitle">
              Read-only offline multi-page CAN log summary — zero impact on active measurement or TX.
            </p>
          </div>
          <button
            id="btn-pdf-report-close"
            type="button"
            className="pdf-report-close-btn"
            onClick={onClose}
            disabled={generating}
            aria-label="Close PDF Report dialog"
            title="Close (Esc)"
          >
            <IconX size={14} />
          </button>
        </div>

        <form onSubmit={handleGenerate} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div className="pdf-report-body">
            <div className="pdf-report-field">
              <div className="pdf-report-label-row">
                <label className="pdf-report-label" htmlFor="sel-pdf-report-file">
                  Recorded CAN Log (.asc, .blf, .csv)
                </label>
                <span className="pdf-report-counter">
                  {loadingFiles ? 'Refreshing…' : `${files.length} file${files.length === 1 ? '' : 's'}`}
                </span>
              </div>
              <div className="pdf-report-file-row">
                <select
                  ref={fileSelectRef}
                  id="sel-pdf-report-file"
                  className="pdf-report-select mono"
                  value={form.filename}
                  disabled={loadingFiles || generating || files.length === 0}
                  onChange={(e) => {
                    setForm((prev) => ({ ...prev, filename: e.target.value }));
                    setError(null);
                  }}
                >
                  {files.length === 0 ? (
                    <option value="">No recorded logs available</option>
                  ) : (
                    files.map((item) => (
                      <option key={item.filename} value={item.filename}>
                        {item.filename} ({item.format.toUpperCase()} · {formatLogFileSize(item.size_bytes)})
                      </option>
                    ))
                  )}
                </select>
                <button
                  id="btn-pdf-report-refresh"
                  type="button"
                  className="btn"
                  onClick={() => void refreshFiles()}
                  disabled={loadingFiles || generating}
                  title="Refresh recorded log files"
                >
                  <IconRefresh size={13} />
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            {!loadingFiles && files.length === 0 && (
              <div
                id="pdf-report-empty-notice"
                className="notice-banner notice-banner-warn"
                role="status"
              >
                No recorded <code>.asc</code>, <code>.blf</code>, or <code>.csv</code> log files were
                found in the recordings folder. Record a session in <strong>Transmit &amp; Logging</strong>{' '}
                first, then click <strong>Refresh</strong>.
              </div>
            )}

            <div className="pdf-report-field">
              <div className="pdf-report-label-row">
                <label className="pdf-report-label" htmlFor="input-pdf-report-title">
                  Report Title (optional)
                </label>
                <span className="pdf-report-counter">
                  {form.title.length}/{PDF_REPORT_MAX_TITLE_LENGTH}
                </span>
              </div>
              <input
                id="input-pdf-report-title"
                type="text"
                className="pdf-report-input"
                maxLength={PDF_REPORT_MAX_TITLE_LENGTH}
                placeholder={
                  form.filename ? `CAN Log Analysis: ${form.filename}` : 'CAN Log Analysis Report'
                }
                value={form.title}
                disabled={generating}
                onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
              />
            </div>

            <div className="pdf-report-field">
              <div className="pdf-report-label-row">
                <label className="pdf-report-label" htmlFor="input-pdf-report-notes">
                  Operator Notes (optional)
                </label>
                <span className="pdf-report-counter">
                  {form.notes.length}/{PDF_REPORT_MAX_NOTES_LENGTH}
                </span>
              </div>
              <textarea
                id="input-pdf-report-notes"
                className="pdf-report-textarea"
                maxLength={PDF_REPORT_MAX_NOTES_LENGTH}
                placeholder="Test vehicle, harness revision, bench conditions, or test run observations…"
                value={form.notes}
                disabled={generating}
                onChange={(e) => setForm((prev) => ({ ...prev, notes: e.target.value }))}
              />
            </div>

            <div className="pdf-report-grid-2">
              <div className="pdf-report-field">
                <label className="pdf-report-label" htmlFor="input-pdf-report-channel">
                  Channel Filter (optional)
                </label>
                <input
                  id="input-pdf-report-channel"
                  type="text"
                  list="pdf-report-channel-datalist"
                  className="pdf-report-input mono"
                  placeholder="All channels"
                  value={form.channel}
                  disabled={generating}
                  onChange={(e) => setForm((prev) => ({ ...prev, channel: e.target.value }))}
                />
                <datalist id="pdf-report-channel-datalist">
                  {channelOptions.map((ch) => (
                    <option key={ch} value={ch} />
                  ))}
                </datalist>
                <p className="pdf-report-hint">Leave blank to include all recorded channels.</p>
              </div>

              <div className="pdf-report-field">
                <label className="pdf-report-label" htmlFor="sel-pdf-report-bitrate">
                  Classic CAN Bitrate (for Est. Load %)
                </label>
                <select
                  id="sel-pdf-report-bitrate"
                  className="pdf-report-select mono"
                  value={form.bitrateStr}
                  disabled={generating}
                  onChange={(e) => setForm((prev) => ({ ...prev, bitrateStr: e.target.value }))}
                >
                  {PDF_REPORT_BITRATE_OPTIONS.map((opt) => (
                    <option key={opt.value || 'none'} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <p className="pdf-report-hint">
                  When omitted, bus load is reported as N/A (never guessed).
                </p>
              </div>
            </div>

            <fieldset className="pdf-report-sections">
              <legend>Included Report Sections</legend>
              <div className="pdf-report-checkbox-grid">
                <label className="pdf-report-checkbox" htmlFor="chk-pdf-include-timeline">
                  <input
                    id="chk-pdf-include-timeline"
                    type="checkbox"
                    checked={form.includeTimeline}
                    disabled={generating}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, includeTimeline: e.target.checked }))
                    }
                  />
                  <span>Traffic Timeline Chart</span>
                </label>

                <label className="pdf-report-checkbox" htmlFor="chk-pdf-include-top-ids">
                  <input
                    id="chk-pdf-include-top-ids"
                    type="checkbox"
                    checked={form.includeTopIds}
                    disabled={generating}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, includeTopIds: e.target.checked }))
                    }
                  />
                  <span>Top CAN IDs &amp; Timing</span>
                </label>

                <label className="pdf-report-checkbox" htmlFor="chk-pdf-include-anomalies">
                  <input
                    id="chk-pdf-include-anomalies"
                    type="checkbox"
                    checked={form.includeAnomalies}
                    disabled={generating}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, includeAnomalies: e.target.checked }))
                    }
                  />
                  <span>Factual Anomalies</span>
                </label>
              </div>
            </fieldset>

            {error && (
              <div id="pdf-report-error" className="notice-banner notice-banner-error" role="alert">
                <strong>Error:</strong> {error}
              </div>
            )}

            {statusFeedback && (
              <div
                id="pdf-report-status"
                className={`notice-banner ${
                  statusFeedback.kind === 'ok' ? 'notice-banner-ok' : ''
                }`}
                role="status"
              >
                {statusFeedback.message}
              </div>
            )}
          </div>

          <div className="pdf-report-footer">
            <span className="pdf-report-output-preview" title={`Output filename: ${outputPreview}`}>
              Output: {outputPreview}
            </span>
            <div className="pdf-report-footer-actions">
              <button
                id="btn-pdf-report-cancel"
                type="button"
                className="btn"
                onClick={onClose}
                disabled={generating}
              >
                Close
              </button>
              <button
                id="btn-pdf-report-generate"
                type="submit"
                className="btn btn-primary"
                disabled={generating || loadingFiles || files.length === 0 || !form.filename}
              >
                {generating ? 'Generating PDF…' : 'Generate & Save PDF'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
