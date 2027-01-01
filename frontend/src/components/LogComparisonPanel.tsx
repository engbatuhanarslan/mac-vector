import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { LogCompareEntry, LogCompareResponse, LogFileMetadata } from '../types';
import { hexToRgba, isLightColor, type GraphicsDisplaySettings } from './graphicsConfig';
import {
  buildLogCompareOverlayTraces,
  computeCompareBounds,
  extractComparableSignals,
  validateLogCompareSelection,
  type ComparedOverlayTrace,
} from '../utils/logCompare';

import { describeLostData } from '../utils/logReadScope';
import { RecordingSourceInfo } from './RecordingReadNotices';

interface LogComparisonPanelProps {
  settings: GraphicsDisplaySettings;
}

/** Missing frames and facts of each imported .trc or .log file. */
export const LogCompareReadNotices: React.FC<{ logs: LogCompareEntry[] }> = ({ logs }) => (
  <>
    {logs.map((log, index) => {
      const lostData = log.reading ? describeLostData({ reading: log.reading }) : '';
      return (
        <React.Fragment key={log.filename}>
          {lostData && (
            <div id={`compare-lost-data-${index}`} className="notice-banner notice-banner-warn text-xs">
              <strong>{log.filename}: frames are missing.</strong> {lostData} A straight line can hide a gap.
            </div>
          )}
          <RecordingSourceInfo id={`compare-source-info-${index}`} reading={log.reading} filename={log.filename} />
        </React.Fragment>
      );
    })}
  </>
);

export const LogComparisonPanel: React.FC<LogComparisonPanelProps> = ({ settings }) => {
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>([]);
  const [fileA, setFileA] = useState<string>('');
  const [fileB, setFileB] = useState<string>('');
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [comparing, setComparing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [compareResult, setCompareResult] = useState<LogCompareResponse | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [signalFilter, setSignalFilter] = useState<string>('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState<number>(680);

  const refreshFiles = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const files = await api.listLogFiles();
      setLogFiles(files);
      setFileA((prev) => (prev && files.some((f) => f.filename === prev) ? prev : files[0]?.filename || ''));
      setFileB((prev) =>
        prev && files.some((f) => f.filename === prev)
          ? prev
          : files[1]?.filename || files[0]?.filename || ''
      );
    } catch (err) {
      setError(`Could not load recorded log files: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const sync = () => {
      if (el.clientWidth > 0) setCanvasWidth(el.clientWidth);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleRunCompare = async () => {
    const validationErr = validateLogCompareSelection(fileA, fileB);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setComparing(true);
    setError(null);
    try {
      const res = await api.compareLogs([fileA, fileB]);
      setCompareResult(res);
      const options = extractComparableSignals(res);
      if (options.length === 0) {
        setSelectedKeys([]);
        setError(
          'Neither recording yielded decoded numeric signals. Ensure a matching DBC database is loaded for the logged channels/messages.'
        );
      } else {
        setSelectedKeys((prev) => {
          const stillValid = prev.filter((k) => options.some((o) => o.key === k));
          if (stillValid.length > 0) return stillValid;
          return options.slice(0, Math.min(2, options.length)).map((o) => o.key);
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setComparing(false);
    }
  };

  const availableOptions = useMemo(
    () => extractComparableSignals(compareResult),
    [compareResult]
  );

  const filteredOptions = useMemo(() => {
    const q = signalFilter.trim().toLowerCase();
    if (!q) return availableOptions;
    return availableOptions.filter(
      (o) => o.key.toLowerCase().includes(q) || o.unit.toLowerCase().includes(q)
    );
  }, [availableOptions, signalFilter]);

  const overlayTraces = useMemo<ComparedOverlayTrace[]>(
    () => buildLogCompareOverlayTraces(compareResult?.logs ?? [], selectedKeys),
    [compareResult, selectedKeys]
  );

  const truncatedFiles = useMemo(
    () => (compareResult?.logs ?? []).filter((l) => l.truncated).map((l) => l.filename),
    [compareResult]
  );

  // Render dedicated isolated Relative-Time Log Comparison Chart (keeps live oscilloscope buffers untouched)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(320, canvasWidth);
    const height = 260;

    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const lightBg = isLightColor(settings.canvasBgColor);
    const labelColor = lightBg ? '#334155' : '#94a3b8';
    const padL = 64;
    const padR = 20;
    const padT = 18;
    const padB = 28;
    const plotW = Math.max(100, width - padL - padR);
    const plotH = height - padT - padB;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = settings.canvasBgColor;
    ctx.fillRect(0, 0, width, height);

    // Grid
    ctx.strokeStyle = hexToRgba(settings.gridColor, settings.gridOpacity);
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
    }
    for (let i = 0; i <= 6; i++) {
      const x = padL + (plotW * i) / 6;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
    }

    if (overlayTraces.length === 0) {
      ctx.fillStyle = labelColor;
      ctx.font = '12px "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        compareResult
          ? 'Select one or more decoded signals below to overlay Recording A (solid) vs Recording B (dashed)'
          : 'Choose two recorded log files above and click "Compare Logs" (isolated from live bus plots)',
        padL + plotW / 2,
        padT + plotH / 2
      );
      ctx.restore();
      return;
    }

    const bounds = computeCompareBounds(overlayTraces);
    const tSpan = Math.max(1e-3, bounds.tMax - bounds.tMin);
    const ySpan = Math.max(1e-6, bounds.yMax - bounds.yMin);

    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillStyle = labelColor;
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH * i) / 4;
      const val = bounds.yMax - (ySpan * i) / 4;
      ctx.fillText(val.toFixed(Math.abs(val) >= 100 ? 1 : 2), padL - 6, y + 3);
    }

    ctx.textAlign = 'center';
    for (let i = 0; i <= 6; i++) {
      const x = padL + (plotW * i) / 6;
      const tVal = bounds.tMin + (tSpan * i) / 6;
      ctx.fillText(`+${tVal.toFixed(1)}s`, x, padT + plotH + 18);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();

    for (const tr of overlayTraces) {
      if (!tr.points.length) continue;
      ctx.strokeStyle = tr.color;
      ctx.lineWidth = tr.logIndex === 0 ? 2 : 1.8;
      ctx.setLineDash(tr.dash);
      ctx.beginPath();
      tr.points.forEach((pt, idx) => {
        const x = padL + ((pt.t - bounds.tMin) / tSpan) * plotW;
        const y = padT + (1 - (pt.v - bounds.yMin) / ySpan) * plotH;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
    ctx.restore();
  }, [overlayTraces, canvasWidth, settings, compareResult]);

  const toggleSignalKey = (key: string) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  return (
    <div
      role="region"
      aria-label="Two-Log Relative Time Comparison"
      style={{
        background: 'var(--bg-canvas)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        padding: '10px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h3 className="section-heading">Log A vs Log B Relative-Time Overlay</h3>
          <span className="badge badge-teal">Isolated from Live Stream</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <select
            id="sel-compare-file-a"
            aria-label="Recording A"
            className="select select-xs mono"
            value={fileA}
            onChange={(e) => setFileA(e.target.value)}
          >
            <option value="">— Recording A (Solid) —</option>
            {logFiles.map((f) => (
              <option key={`a-${f.filename}`} value={f.filename}>
                A: {f.filename}
              </option>
            ))}
          </select>

          <select
            id="sel-compare-file-b"
            aria-label="Recording B"
            className="select select-xs mono"
            value={fileB}
            onChange={(e) => setFileB(e.target.value)}
          >
            <option value="">— Recording B (Dashed) —</option>
            {logFiles.map((f) => (
              <option key={`b-${f.filename}`} value={f.filename}>
                B: {f.filename}
              </option>
            ))}
          </select>

          <button
            id="btn-compare-refresh-files"
            type="button"
            className="btn btn-xs"
            disabled={loadingFiles}
            onClick={() => void refreshFiles()}
            title="Refresh recorded log file list"
          >
            ↻ Files ({logFiles.length})
          </button>

          <button
            id="btn-run-log-compare"
            type="button"
            className="btn btn-xs btn-primary"
            disabled={comparing || logFiles.length < 2}
            onClick={() => void handleRunCompare()}
          >
            {comparing ? 'Comparing…' : 'Compare Logs'}
          </button>
        </div>
      </div>

      {logFiles.length < 2 && !error && (
        <div className="notice-banner notice-banner-warn text-xs">
          At least two recorded log files are required in Transmit &amp; Logging to run an A/B overlay comparison
          (currently {logFiles.length} file{logFiles.length === 1 ? '' : 's'} available).
        </div>
      )}

      {error && <div className="notice-banner notice-banner-error text-xs">{error}</div>}

      {truncatedFiles.length > 0 && (
        <div className="notice-banner notice-banner-warn text-xs">
          Large log downsampled/truncated by server for responsive plotting:{' '}
          <strong className="mono">{truncatedFiles.join(', ')}</strong>.
        </div>
      )}

      <LogCompareReadNotices logs={compareResult?.logs ?? []} />

      <div
        ref={wrapRef}
        style={{
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-xs)',
          overflow: 'hidden',
          background: settings.canvasBgColor,
        }}
      >
        <canvas
          ref={canvasRef}
          style={{ width: '100%', height: '260px', display: 'block' }}
        />
      </div>

      {overlayTraces.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {overlayTraces.map((tr) => (
            <span
              key={tr.traceId}
              className="badge mono"
              style={{
                borderColor: hexToRgba(tr.color, 0.6),
                color: tr.color,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  width: '14px',
                  borderTop: `2px ${tr.logIndex === 0 ? 'solid' : 'dashed'} ${tr.color}`,
                }}
              />
              {tr.label} {tr.unit ? `(${tr.unit})` : ''} · {tr.points.length} pts
            </span>
          ))}
        </div>
      )}

      {compareResult && availableOptions.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <span className="text-xs" style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
              Signals in Compared Logs ({selectedKeys.length} selected of {availableOptions.length} · X-axis = seconds since each log started)
            </span>
            <input
              id="inp-compare-signal-filter"
              type="text"
              className="input input-xs"
              style={{ width: '210px' }}
              placeholder="Filter compared signals…"
              value={signalFilter}
              onChange={(e) => setSignalFilter(e.target.value)}
            />
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '5px',
              maxHeight: '110px',
              overflowY: 'auto',
            }}
          >
            {filteredOptions.map((opt) => {
              const active = selectedKeys.includes(opt.key);
              const presence =
                opt.presentInLogA && opt.presentInLogB
                  ? 'A+B'
                  : opt.presentInLogA
                  ? 'A only'
                  : 'B only';
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`btn btn-xs mono ${active ? 'btn-primary' : ''}`}
                  onClick={() => toggleSignalKey(opt.key)}
                  title={`${opt.key} (${presence})`}
                >
                  {opt.key} {opt.unit ? `(${opt.unit})` : ''}{' '}
                  <span style={{ opacity: 0.75 }}>[{presence}]</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
