import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  CanFrameRecord,
  LogFileMetadata,
  RecordingReviewSeries,
  RecordingReviewSummary,
} from '../types';
import {
  REVIEW_MAX_SELECTED_SIGNALS,
  REVIEW_SERIES_COLORS,
  REVIEW_SIGNAL_BUCKETS,
  REVIEW_TRACE_WINDOW_LIMIT,
  clampCursorTime,
  computeSeriesYBounds,
  computeTimelineKeyboardTime,
  createRequestGate,
  cursorTimeToRatio,
  findNearestFrameIndex,
  findNearestPointValue,
  formatReviewFileSize,
  formatReviewTime,
  formatReviewValue,
  ratioToCursorTime,
} from '../utils/recordingReview';
import './RecordingReview.css';

interface RecordingReviewPanelProps {
  isActive?: boolean;
}

export const RecordingReviewPanel: React.FC<RecordingReviewPanelProps> = ({ isActive = true }) => {
  const [files, setFiles] = useState<LogFileMetadata[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [summary, setSummary] = useState<RecordingReviewSummary | null>(null);
  const [cursorTimeS, setCursorTimeS] = useState<number>(0);
  const [frames, setFrames] = useState<CanFrameRecord[]>([]);
  const [windowInfo, setWindowInfo] = useState<{
    startIndex: number;
    endIndex: number;
    totalFrames: number;
    truncated: boolean;
  } | null>(null);
  const [selectedSignalKeys, setSelectedSignalKeys] = useState<string[]>([]);
  const [signalSearch, setSignalSearch] = useState<string>('');
  const [series, setSeries] = useState<RecordingReviewSeries[]>([]);
  const [signalsTruncated, setSignalsTruncated] = useState<boolean>(false);
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);
  const [opening, setOpening] = useState<boolean>(false);
  const [loadingFrames, setLoadingFrames] = useState<boolean>(false);
  const [loadingSignals, setLoadingSignals] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const activeRowRef = useRef<HTMLTableRowElement | null>(null);

  const openGateRef = useRef(createRequestGate());
  const framesGateRef = useRef(createRequestGate());
  const signalsGateRef = useRef(createRequestGate());
  const draggingTimelineRef = useRef(false);
  const draggingPlotRef = useRef(false);
  const fetchFramesTimerRef = useRef<number | null>(null);

  const refreshFiles = useCallback(async (preferFilename?: string) => {
    setLoadingFiles(true);
    try {
      const list = await api.listLogFiles();
      setFiles(list);
      setSelectedFile((prev) => {
        if (preferFilename && list.some((f) => f.filename === preferFilename)) {
          return preferFilename;
        }
        if (prev && list.some((f) => f.filename === prev)) return prev;
        return list[0]?.filename ?? '';
      });
    } catch (err) {
      setError(`Could not list recordings: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    if (isActive) {
      void refreshFiles();
    }
  }, [isActive, refreshFiles]);

  const loadFramesWindow = useCallback(async (filename: string, timeS: number) => {
    const token = framesGateRef.current.next();
    setLoadingFrames(true);
    try {
      const res = await api.getRecordingReviewFrames({
        filename,
        time_s: timeS,
        limit: REVIEW_TRACE_WINDOW_LIMIT,
      });
      if (!framesGateRef.current.isLatest(token)) return;
      setFrames(res.frames);
      setWindowInfo({
        startIndex: res.window_start_index,
        endIndex: res.window_end_index,
        totalFrames: res.total_frames,
        truncated: res.truncated,
      });
    } catch (err) {
      if (!framesGateRef.current.isLatest(token)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (framesGateRef.current.isLatest(token)) {
        setLoadingFrames(false);
      }
    }
  }, []);

  const scheduleFramesWindow = useCallback(
    (filename: string, timeS: number) => {
      if (fetchFramesTimerRef.current !== null) {
        window.clearTimeout(fetchFramesTimerRef.current);
      }
      fetchFramesTimerRef.current = window.setTimeout(() => {
        void loadFramesWindow(filename, timeS);
      }, 45);
    },
    [loadFramesWindow]
  );

  useEffect(() => {
    return () => {
      if (fetchFramesTimerRef.current !== null) {
        window.clearTimeout(fetchFramesTimerRef.current);
      }
    };
  }, []);

  const loadSignals = useCallback(async (filename: string, keys: string[], durationS: number) => {
    const token = signalsGateRef.current.next();
    if (keys.length === 0 || durationS <= 0) {
      setSeries([]);
      setSignalsTruncated(false);
      setLoadingSignals(false);
      return;
    }
    setLoadingSignals(true);
    try {
      const res = await api.getRecordingReviewSignals({
        filename,
        signal_keys: keys,
        start_s: 0,
        end_s: durationS,
        buckets: REVIEW_SIGNAL_BUCKETS,
      });
      if (!signalsGateRef.current.isLatest(token)) return;
      setSeries(res.series);
      setSignalsTruncated(res.truncated);
    } catch (err) {
      if (!signalsGateRef.current.isLatest(token)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (signalsGateRef.current.isLatest(token)) {
        setLoadingSignals(false);
      }
    }
  }, []);

  const handleOpenRecording = useCallback(
    async (filename: string) => {
      if (!filename) return;
      const token = openGateRef.current.next();
      framesGateRef.current.invalidate();
      signalsGateRef.current.invalidate();
      setOpening(true);
      setError(null);
      setSelectedFile(filename);
      try {
        const res = await api.openRecordingReview(filename);
        if (!openGateRef.current.isLatest(token)) return;
        setSummary(res);
        setCursorTimeS(0);
        setFrames([]);
        setWindowInfo(null);
        setSeries([]);
        setSignalsTruncated(false);
        const initialKeys = res.signals.slice(0, Math.min(3, res.signals.length)).map((s) => s.key);
        setSelectedSignalKeys(initialKeys);
        if (!res.empty) {
          void loadFramesWindow(res.filename, 0);
          if (initialKeys.length > 0) {
            void loadSignals(res.filename, initialKeys, res.duration_s);
          }
        }
      } catch (err) {
        if (!openGateRef.current.isLatest(token)) return;
        setSummary(null);
        setFrames([]);
        setWindowInfo(null);
        setSeries([]);
        setSelectedSignalKeys([]);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (openGateRef.current.isLatest(token)) {
          setOpening(false);
        }
      }
    },
    [loadFramesWindow, loadSignals]
  );

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const uploaded = await api.uploadLogFile(file);
      await refreshFiles(uploaded.filename);
      await handleOpenRecording(uploaded.filename);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const setSharedCursor = useCallback(
    (nextTimeS: number, options?: { fetchWindow?: boolean; immediate?: boolean }) => {
      if (!summary || summary.empty) return;
      const clamped = clampCursorTime(nextTimeS, summary.duration_s);
      setCursorTimeS(clamped);
      if (options?.fetchWindow !== false) {
        if (options?.immediate) {
          void loadFramesWindow(summary.filename, clamped);
        } else {
          scheduleFramesWindow(summary.filename, clamped);
        }
      }
    },
    [summary, loadFramesWindow, scheduleFramesWindow]
  );

  const handleToggleSignal = (key: string) => {
    if (!summary) return;
    setSelectedSignalKeys((prev) => {
      let next: string[];
      if (prev.includes(key)) {
        next = prev.filter((k) => k !== key);
      } else {
        if (prev.length >= REVIEW_MAX_SELECTED_SIGNALS) return prev;
        next = [...prev, key];
      }
      void loadSignals(summary.filename, next, summary.duration_s);
      return next;
    });
  };

  const handleTimelinePointer = useCallback(
    (clientX: number) => {
      if (!summary || summary.empty || !timelineRef.current) return;
      const rect = timelineRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = (clientX - rect.left) / rect.width;
      const next = ratioToCursorTime(ratio, 0, summary.duration_s, summary.duration_s);
      setSharedCursor(next);
    },
    [summary, setSharedCursor]
  );

  const handlePlotPointer = useCallback(
    (clientX: number) => {
      if (!summary || summary.empty || !canvasWrapRef.current) return;
      const rect = canvasWrapRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const padLeft = 48;
      const padRight = 14;
      const plotWidth = Math.max(1, rect.width - padLeft - padRight);
      const ratio = (clientX - rect.left - padLeft) / plotWidth;
      const next = ratioToCursorTime(ratio, 0, summary.duration_s, summary.duration_s);
      setSharedCursor(next);
    },
    [summary, setSharedCursor]
  );

  const handleTimelineKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!summary || summary.empty) return;
    const next = computeTimelineKeyboardTime(e.key, e.shiftKey, cursorTimeS, summary.duration_s);
    if (next !== null) {
      e.preventDefault();
      setSharedCursor(next, { immediate: true });
    }
  };

  const nearestFrameIndex = useMemo(
    () => findNearestFrameIndex(frames, cursorTimeS),
    [frames, cursorTimeS]
  );

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [nearestFrameIndex]);

  const filteredSignals = useMemo(() => {
    const all = summary?.signals ?? [];
    const q = signalSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (s) =>
        s.signal_name.toLowerCase().includes(q) ||
        s.message_name.toLowerCase().includes(q) ||
        s.channel.toLowerCase().includes(q) ||
        s.id_hex.toLowerCase().includes(q)
    );
  }, [summary, signalSearch]);

  const colorMap = useMemo(() => {
    const map = new Map<string, string>();
    selectedSignalKeys.forEach((k, idx) => {
      map.set(k, REVIEW_SERIES_COLORS[idx % REVIEW_SERIES_COLORS.length]);
    });
    return map;
  }, [selectedSignalKeys]);

  // Draw synchronized signal plot onto canvas (theme-aware via computed CSS variables).
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = canvasWrapRef.current;
    if (!canvas || !wrap) return;

    const draw = () => {
      const rect = wrap.getBoundingClientRect();
      const width = Math.max(100, Math.floor(rect.width));
      const height = Math.max(90, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const styles = getComputedStyle(document.documentElement);
      const bg = styles.getPropertyValue('--bg-scope').trim() || '#090d12';
      const gridColor = styles.getPropertyValue('--border-subtle').trim() || 'rgba(148,163,184,0.16)';
      const textMuted = styles.getPropertyValue('--text-muted').trim() || '#768599';
      const cursorColor = styles.getPropertyValue('--accent-sky').trim() || '#38bdf8';

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      const padLeft = 48;
      const padRight = 14;
      const padTop = 10;
      const padBottom = 20;
      const plotW = Math.max(1, width - padLeft - padRight);
      const plotH = Math.max(1, height - padTop - padBottom);

      // Grid lines
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i += 1) {
        const y = padTop + (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
        ctx.stroke();
      }
      for (let i = 0; i <= 5; i += 1) {
        const x = padLeft + (plotW * i) / 5;
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
      }

      const durationS = summary?.duration_s ?? 0;
      const bounds = computeSeriesYBounds(series);

      if (bounds && durationS > 0) {
        // Axis labels
        ctx.fillStyle = textMuted;
        ctx.font = '10px JetBrains Mono, SF Mono, Menlo, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (let i = 0; i <= 2; i += 1) {
          const val = bounds.max - ((bounds.max - bounds.min) * i) / 2;
          const y = padTop + (plotH * i) / 2;
          ctx.fillText(formatReviewValue(val), padLeft - 6, y);
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        for (let i = 0; i <= 5; i += 1) {
          const t = (durationS * i) / 5;
          const x = padLeft + (plotW * i) / 5;
          ctx.fillText(formatReviewTime(t, durationS < 10 ? 2 : 1), x, padTop + plotH + 4);
        }

        // Series lines
        for (const s of series) {
          if (s.points.length === 0) continue;
          ctx.strokeStyle = colorMap.get(s.key) || '#38bdf8';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          for (let i = 0; i < s.points.length; i += 1) {
            const p = s.points[i];
            const x = padLeft + cursorTimeToRatio(p.t, 0, durationS) * plotW;
            const yNorm = (p.v - bounds.min) / (bounds.max - bounds.min);
            const y = padTop + plotH - yNorm * plotH;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }

      // Shared vertical time cursor
      if (summary && !summary.empty && durationS >= 0) {
        const cx = padLeft + cursorTimeToRatio(cursorTimeS, 0, durationS) * plotW;
        ctx.strokeStyle = cursorColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, padTop);
        ctx.lineTo(cx, padTop + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [series, cursorTimeS, summary, colorMap]);

  const timelinePct = summary && summary.duration_s > 0
    ? cursorTimeToRatio(cursorTimeS, 0, summary.duration_s) * 100
    : 0;

  const anyTruncation =
    Boolean(summary?.truncated) ||
    Boolean(summary?.signals_truncated) ||
    Boolean(windowInfo?.truncated) ||
    signalsTruncated;

  return (
    <div className="recording-review" role="region" aria-label="Recording Review">
      <div className="rr-header-bar">
        <div className="rr-title-group">
          <h2 className="rr-title">Recording Review</h2>
          <span
            id="rr-offline-badge"
            className="rr-offline-badge"
            title="Offline read-only review. Never transmits or modifies live Trace, Graphics, alarms, or autosave."
          >
            Read-Only · Offline Log (Not Live)
          </span>
        </div>

        <div className="rr-controls">
          <select
            id="sel-rr-recording"
            aria-label="Recording file"
            className="select select-xs mono rr-file-select"
            value={selectedFile}
            onChange={(e) => setSelectedFile(e.target.value)}
          >
            <option value="">— Select .asc / .blf / .csv —</option>
            {files.map((f) => (
              <option key={f.filename} value={f.filename}>
                {f.filename} ({formatReviewFileSize(f.size_bytes)})
              </option>
            ))}
          </select>

          <button
            id="btn-rr-open"
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!selectedFile || opening}
            onClick={() => void handleOpenRecording(selectedFile)}
          >
            {opening ? 'Opening…' : 'Open'}
          </button>

          <button
            id="btn-rr-refresh"
            type="button"
            className="btn btn-xs"
            disabled={loadingFiles}
            onClick={() => void refreshFiles()}
          >
            ↻ Files
          </button>

          <button
            id="btn-rr-import"
            type="button"
            className="btn btn-xs"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? 'Importing…' : 'Import Log…'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".asc,.blf,.csv"
            style={{ display: 'none' }}
            onChange={(e) => void handleImportFile(e)}
          />
        </div>
      </div>

      {/* Notices */}
      {(error || anyTruncation || (summary && !summary.empty && !summary.has_dbc_match) || summary?.has_out_of_order) && (
        <div className="rr-notice-stack">
          {error && (
            <div id="rr-error-banner" className="rr-notice rr-notice-error" role="alert">
              {error}
            </div>
          )}
          {summary && !summary.empty && !summary.has_dbc_match && (
            <div id="rr-no-dbc-banner" className="rr-notice rr-notice-info">
              No DBC signals matched this recording. Raw Trace is still available below.
            </div>
          )}
          {summary?.has_out_of_order && (
            <div id="rr-ooo-banner" className="rr-notice rr-notice-warn">
              This recording contains out-of-order timestamps. Seeking scans conservatively to keep results accurate.
            </div>
          )}
          {anyTruncation && (
            <div id="rr-truncation-banner" className="rr-notice rr-notice-warn">
              Display limited for responsiveness:
              {summary?.truncated ? ` file scan capped at ${summary.limits.max_scan_frames.toLocaleString()} frames;` : ''}
              {windowInfo?.truncated ? ` Trace shows a window of ${frames.length.toLocaleString()} / ${windowInfo.totalFrames.toLocaleString()} frames;` : ''}
              {signalsTruncated ? ' plotted series are peak-preserving downsampled or capped.' : ''}
              {summary?.signals_truncated ? ` signal catalog capped at ${summary.limits.max_signal_catalog}.` : ''}
            </div>
          )}
        </div>
      )}

      {!summary && !error && (
        <div id="rr-empty-prompt" className="rr-empty-state">
          Select a recording (.asc, .blf, .csv) and click Open, or import a log file to inspect Trace and Graphics together offline.
        </div>
      )}

      {summary?.empty && (
        <div id="rr-empty-file" className="rr-empty-state">
          <strong>{summary.filename}</strong> contains no CAN frames (0 frames).
        </div>
      )}

      {summary && !summary.empty && (
        <>
          {/* Shared Timeline */}
          <div className="rr-timeline-card">
            <div className="rr-timeline-meta">
              <span>
                File: <strong>{summary.filename}</strong> · Frames:{' '}
                <strong>{summary.frame_count.toLocaleString()}</strong> · Channels:{' '}
                <strong>{summary.channels.join(', ') || '—'}</strong>
              </span>
              <span>
                Start <strong>{formatReviewTime(0)}</strong> · Cursor{' '}
                <strong id="rr-cursor-readout">{formatReviewTime(cursorTimeS)}</strong> · End{' '}
                <strong>{formatReviewTime(summary.duration_s)}</strong> (Duration{' '}
                <strong>{formatReviewTime(summary.duration_s)}</strong>)
              </span>
            </div>

            <div
              id="rr-timeline-slider"
              ref={timelineRef}
              className="rr-timeline-track-wrap"
              role="slider"
              tabIndex={0}
              aria-label="Recording timeline cursor"
              aria-valuemin={0}
              aria-valuemax={summary.duration_s}
              aria-valuenow={Number(cursorTimeS.toFixed(3))}
              aria-valuetext={`${formatReviewTime(cursorTimeS)} of ${formatReviewTime(summary.duration_s)}`}
              onKeyDown={handleTimelineKeyDown}
              onPointerDown={(e) => {
                draggingTimelineRef.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
                handleTimelinePointer(e.clientX);
              }}
              onPointerMove={(e) => {
                if (draggingTimelineRef.current) {
                  handleTimelinePointer(e.clientX);
                }
              }}
              onPointerUp={(e) => {
                draggingTimelineRef.current = false;
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              }}
            >
              <div className="rr-timeline-track">
                <div className="rr-timeline-fill" style={{ width: `${timelinePct}%` }} />
                <div className="rr-timeline-thumb" style={{ left: `${timelinePct}%` }} />
              </div>
            </div>
          </div>

          <div className="rr-workspace">
            {/* Synchronized Graphics */}
            <div className="rr-graphics-card">
              <div className="rr-card-header">
                <span className="rr-card-title">Graphics · Peak-Preserving Downsampled View</span>
                <span className="text-muted">
                  {loadingSignals
                    ? 'Loading signals…'
                    : `${selectedSignalKeys.length} / ${REVIEW_MAX_SELECTED_SIGNALS} signals selected`}
                </span>
              </div>

              {summary.signals.length > 0 && (
                <div className="rr-signal-strip">
                  <input
                    id="inp-rr-signal-search"
                    type="text"
                    className="input input-xs rr-signal-search"
                    placeholder="Filter signals…"
                    value={signalSearch}
                    onChange={(e) => setSignalSearch(e.target.value)}
                  />
                  {filteredSignals.map((sig) => {
                    const selected = selectedSignalKeys.includes(sig.key);
                    const color = colorMap.get(sig.key);
                    return (
                      <button
                        key={sig.key}
                        type="button"
                        className={`rr-signal-chip ${selected ? 'is-selected' : ''}`}
                        onClick={() => handleToggleSignal(sig.key)}
                        title={`${sig.channel} · ${sig.message_name} (${sig.id_hex})`}
                      >
                        <span
                          className="rr-signal-dot"
                          style={{ background: color || 'var(--text-muted)' }}
                        />
                        {sig.signal_name}
                        {sig.unit ? ` (${sig.unit})` : ''}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="rr-plot-area">
                <div
                  id="rr-plot-canvas-wrap"
                  ref={canvasWrapRef}
                  className="rr-canvas-wrap"
                  onPointerDown={(e) => {
                    draggingPlotRef.current = true;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    handlePlotPointer(e.clientX);
                  }}
                  onPointerMove={(e) => {
                    if (draggingPlotRef.current) {
                      handlePlotPointer(e.clientX);
                    }
                  }}
                  onPointerUp={(e) => {
                    draggingPlotRef.current = false;
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                  }}
                >
                  <canvas ref={canvasRef} className="rr-canvas" />
                  {selectedSignalKeys.length === 0 && (
                    <div className="rr-canvas-empty">
                      {summary.has_dbc_match
                        ? 'Select one or more decoded signals above to plot.'
                        : 'No DBC signals available for plotting.'}
                    </div>
                  )}
                </div>

                <div className="rr-readout" aria-label="Signal values at cursor">
                  {series.length === 0 ? (
                    <div className="text-xs text-muted" style={{ padding: '4px' }}>
                      Cursor readout shows values when signals are plotted.
                    </div>
                  ) : (
                    series.map((s) => {
                      const pt = findNearestPointValue(s.points, cursorTimeS);
                      const color = colorMap.get(s.key) || '#38bdf8';
                      return (
                        <div key={s.key} className="rr-readout-row">
                          <div className="rr-readout-name" title={s.key}>
                            <span className="rr-signal-dot" style={{ background: color }} />
                            <span>{s.signal_name}</span>
                          </div>
                          <div className="rr-readout-value">
                            {pt ? `${formatReviewValue(pt.v)} ${s.unit}` : '—'}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {/* Synchronized Trace */}
            <div className="rr-trace-card">
              <div className="rr-card-header">
                <span className="rr-card-title">Trace Window</span>
                <span className="text-muted mono">
                  {loadingFrames
                    ? 'Loading window…'
                    : windowInfo
                    ? `Rows ${windowInfo.startIndex + 1}–${windowInfo.endIndex + 1} of ${windowInfo.totalFrames.toLocaleString()}`
                    : '—'}
                </span>
              </div>

              <div className="rr-trace-scroll">
                <table className="rr-trace-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Rel Time</th>
                      <th>Ch</th>
                      <th>Dir</th>
                      <th>ID</th>
                      <th>Message</th>
                      <th>DLC</th>
                      <th>Data (Hex)</th>
                      <th>Decoded Signals</th>
                    </tr>
                  </thead>
                  <tbody>
                    {frames.map((frame, idx) => {
                      const active = idx === nearestFrameIndex;
                      const sigPreview = Object.entries(frame.signals || {})
                        .slice(0, 3)
                        .map(([name, val]) => `${name}: ${val.value ?? '—'}${val.unit ? ` ${val.unit}` : ''}`)
                        .join(' · ');
                      return (
                        <tr
                          key={`${frame.seq}-${frame.rel_time}`}
                          ref={active ? activeRowRef : undefined}
                          className={active ? 'is-active' : undefined}
                          tabIndex={0}
                          onClick={() => setSharedCursor(frame.rel_time, { fetchWindow: false })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSharedCursor(frame.rel_time, { fetchWindow: false });
                            }
                          }}
                        >
                          <td>{frame.seq}</td>
                          <td>{formatReviewTime(frame.rel_time)}</td>
                          <td>{frame.channel}</td>
                          <td>{frame.direction}</td>
                          <td>{frame.id_hex}</td>
                          <td>{frame.message_name || '—'}</td>
                          <td>{frame.dlc}</td>
                          <td>{frame.data_hex || '—'}</td>
                          <td>{sigPreview || '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
