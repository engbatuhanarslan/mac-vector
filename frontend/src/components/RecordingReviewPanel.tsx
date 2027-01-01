import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  CanFrameRecord,
  LogFileMetadata,
  RecordingReviewCursorValue,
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
  createSingleFlightFrameScheduler,
  cursorForTimestamp,
  cursorTimeToRatio,
  findCursorFrameIndex,
  formatCursorReadout,
  formatReviewFileSize,
  formatReviewTime,
  formatReviewValue,
  locateGap,
  ratioToCursorTime,
  type RecordingGap,
} from '../utils/recordingReview';
import { describeFrameId, formatFrameId } from '../utils/frameId';
import { LOG_FORMAT_LIST, LOG_IMPORT_ACCEPT, LOG_SELECT_PROMPT } from '../utils/logImport';
import { describeLostData } from '../utils/logReadScope';
import { formatSourceChannel } from '../utils/recordingSource';
import { RecordingSourceInfo } from './RecordingReadNotices';
import './RecordingReview.css';

/** Asks the panel to open a recording at an absolute log time. Each object is handled once. */
export interface RecordingReviewOpenRequest {
  filename: string;
  timestamp: number;
  /** The interval that ends at `timestamp`. It is marked, and the cursor goes to its start. */
  gap?: RecordingGap;
}

interface RecordingReviewPanelProps {
  isActive?: boolean;
  dbcSignature?: string;
  openRequest?: RecordingReviewOpenRequest | null;
}

const PLOT_PAD_LEFT = 48;
const PLOT_PAD_RIGHT = 28;
const PLOT_PAD_TOP = 10;
const PLOT_PAD_BOTTOM = 20;

export const RecordingReviewPanel: React.FC<RecordingReviewPanelProps> = ({
  isActive = true,
  dbcSignature = '',
  openRequest = null,
}) => {
  const [files, setFiles] = useState<LogFileMetadata[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [summary, setSummary] = useState<RecordingReviewSummary | null>(null);
  const [cursorTimeS, setCursorTimeS] = useState<number>(0);
  const [frames, setFrames] = useState<CanFrameRecord[]>([]);
  const [cursorValues, setCursorValues] = useState<Record<string, RecordingReviewCursorValue>>({});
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
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  const [gap, setGap] = useState<(RecordingGap & { startS: number; endS: number }) | null>(null);
  const [framesError, setFramesError] = useState<string | null>(null);
  const [signalsError, setSignalsError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const activeRowRef = useRef<HTMLTableRowElement | null>(null);

  const openGateRef = useRef(createRequestGate());
  const signalsGateRef = useRef(createRequestGate());
  const clientIdRef = useRef<string>(
    `rr-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`
  );
  const draggingTimelineRef = useRef(false);
  const draggingPlotRef = useRef(false);
  const selectedKeysRef = useRef<string[]>([]);
  const summaryRef = useRef<RecordingReviewSummary | null>(null);
  const cursorTimeRef = useRef<number>(0);
  const needsRefetchOnActiveRef = useRef<boolean>(false);
  const pendingDbcRefreshRef = useRef<boolean>(false);
  const lastDbcSigRef = useRef<string>(dbcSignature);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  selectedKeysRef.current = selectedSignalKeys;
  summaryRef.current = summary;
  cursorTimeRef.current = cursorTimeS;

  const frameSchedulerRef = useRef(
    createSingleFlightFrameScheduler(async (target, reqToken) => {
      setLoadingFrames(true);
      try {
        const res = await api.getRecordingReviewFrames({
          filename: target.filename,
          time_s: target.timeS,
          limit: REVIEW_TRACE_WINDOW_LIMIT,
          signal_keys: target.signalKeys,
          client_id: clientIdRef.current,
        });
        if (res.cancelled || !frameSchedulerRef.current.isLatest(reqToken)) return;
        setFrames(res.frames);
        setCursorValues(res.cursor_values || {});
        setWindowInfo({
          startIndex: res.window_start_index,
          endIndex: res.window_end_index,
          totalFrames: res.total_frames,
          truncated: res.truncated,
        });
        setFramesError(null);
        needsRefetchOnActiveRef.current = false;
      } catch (err) {
        if (!frameSchedulerRef.current.isLatest(reqToken)) return;
        setFramesError(err instanceof Error ? err.message : String(err));
      } finally {
        if (frameSchedulerRef.current.isLatest(reqToken)) {
          setLoadingFrames(false);
        }
      }
    })
  );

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
    const scheduler = frameSchedulerRef.current;
    return () => scheduler.cancel();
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
        client_id: clientIdRef.current,
      });
      if (res.cancelled || !signalsGateRef.current.isLatest(token)) return;
      setSeries(res.series);
      setSignalsTruncated(res.truncated);
      setSignalsError(null);
    } catch (err) {
      if (!signalsGateRef.current.isLatest(token)) return;
      setSignalsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (signalsGateRef.current.isLatest(token)) {
        setLoadingSignals(false);
      }
    }
  }, []);

  const handleOpenRecording = useCallback(
    async (filename: string, options?: { preserveCursor?: boolean; timestamp?: number; gap?: RecordingGap }) => {
      if (!filename) return;
      const token = openGateRef.current.next();
      frameSchedulerRef.current.cancel();
      signalsGateRef.current.invalidate();
      needsRefetchOnActiveRef.current = false;
      setOpening(true);
      setError(null);
      setJumpNotice(null);
      if (!options?.preserveCursor) setGap(null);
      setFramesError(null);
      setSignalsError(null);
      setSelectedFile(filename);
      try {
        const res = await api.openRecordingReview(filename);
        if (!openGateRef.current.isLatest(token)) return;
        const keepCursor = Boolean(options?.preserveCursor);
        let nextCursor = keepCursor ? clampCursorTime(cursorTimeRef.current, res.duration_s) : 0;
        if (options?.timestamp !== undefined) {
          const target = cursorForTimestamp(options.timestamp, res.start_time, res.duration_s);
          const range = options.gap && locateGap(options.gap, res.start_time, res.duration_s);
          nextCursor = range ? range.startS : target.cursorS;
          if (options.gap && range) {
            setGap({ ...options.gap, startS: range.startS, endS: range.endS });
          }
          if (!(range ?? target).inRange) {
            setJumpNotice(
              'The requested moment is outside the part of the recording that was read. The cursor is at the nearest position.'
            );
          }
        }
        const availableKeys = new Set(res.signals.map((s) => s.key));
        const jumpInSameFile =
          options?.timestamp !== undefined && summaryRef.current?.filename === res.filename;
        const keptKeys = keepCursor || jumpInSameFile
          ? selectedKeysRef.current.filter((k) => availableKeys.has(k))
          : [];
        const nextKeys =
          keptKeys.length > 0
            ? keptKeys
            : res.signals.slice(0, Math.min(3, res.signals.length)).map((s) => s.key);
        setSummary(res);
        setCursorTimeS(nextCursor);
        setFrames([]);
        setCursorValues({});
        setWindowInfo(null);
        setSeries([]);
        setSignalsTruncated(false);
        setSelectedSignalKeys(nextKeys);
        selectedKeysRef.current = nextKeys;
        if (!res.empty) {
          frameSchedulerRef.current.requestImmediate({
            filename: res.filename,
            timeS: nextCursor,
            signalKeys: nextKeys,
          });
          if (nextKeys.length > 0) {
            void loadSignals(res.filename, nextKeys, res.duration_s);
          }
        }
      } catch (err) {
        if (!openGateRef.current.isLatest(token)) return;
        setSummary(null);
        setFrames([]);
        setCursorValues({});
        setWindowInfo(null);
        setSeries([]);
        setSelectedSignalKeys([]);
        selectedKeysRef.current = [];
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (openGateRef.current.isLatest(token)) {
          setOpening(false);
        }
      }
    },
    [loadSignals]
  );

  useEffect(() => {
    if (isActive) {
      void refreshFiles();
      const openSummary = summaryRef.current;
      if (pendingDbcRefreshRef.current && openSummary) {
        pendingDbcRefreshRef.current = false;
        needsRefetchOnActiveRef.current = false;
        void handleOpenRecording(openSummary.filename, { preserveCursor: true });
      } else if (needsRefetchOnActiveRef.current && openSummary && !openSummary.empty) {
        needsRefetchOnActiveRef.current = false;
        frameSchedulerRef.current.requestImmediate({
          filename: openSummary.filename,
          timeS: cursorTimeRef.current,
          signalKeys: selectedKeysRef.current,
        });
      }
    } else {
      // Capture both in-flight AND queued (debounced 35 ms) frame requests before cancelling.
      if (frameSchedulerRef.current.hasPending()) {
        needsRefetchOnActiveRef.current = true;
      }
      frameSchedulerRef.current.cancel();
      setLoadingFrames(false);
    }
  }, [isActive, refreshFiles, handleOpenRecording]);

  // Declared after the activation effect, so a requested moment wins over a restored cursor.
  const handledOpenRequestRef = useRef<RecordingReviewOpenRequest | null>(null);
  useEffect(() => {
    if (!isActive || !openRequest || handledOpenRequestRef.current === openRequest) return;
    handledOpenRequestRef.current = openRequest;
    void handleOpenRecording(openRequest.filename, {
      timestamp: openRequest.timestamp,
      gap: openRequest.gap,
    });
  }, [isActive, openRequest, handleOpenRecording]);

  // Refresh the signal catalog when DBCs are added/removed/edited/rebound while a recording is open.
  // If the tab is hidden (the normal flow when uploading/editing DBCs), defer the refresh until active.
  useEffect(() => {
    if (dbcSignature === lastDbcSigRef.current) return;
    lastDbcSigRef.current = dbcSignature;
    const openSummary = summaryRef.current;
    if (!openSummary) return;
    if (isActiveRef.current) {
      pendingDbcRefreshRef.current = false;
      void handleOpenRecording(openSummary.filename, { preserveCursor: true });
    } else {
      pendingDbcRefreshRef.current = true;
    }
  }, [dbcSignature, handleOpenRecording]);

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
    (nextTimeS: number, options?: { immediate?: boolean }) => {
      if (!summary || summary.empty) return;
      const clamped = clampCursorTime(nextTimeS, summary.duration_s);
      setCursorTimeS(clamped);
      const target = {
        filename: summary.filename,
        timeS: clamped,
        signalKeys: selectedKeysRef.current,
      };
      if (options?.immediate) {
        frameSchedulerRef.current.requestImmediate(target);
      } else {
        frameSchedulerRef.current.schedule(target, 35);
      }
    },
    [summary]
  );

  const handleToggleSignal = (key: string) => {
    if (!summary) return;
    const prev = selectedSignalKeys;
    let next: string[];
    if (prev.includes(key)) {
      next = prev.filter((k) => k !== key);
    } else {
      if (prev.length >= REVIEW_MAX_SELECTED_SIGNALS) return;
      next = [...prev, key];
    }
    setSelectedSignalKeys(next);
    selectedKeysRef.current = next;
    void loadSignals(summary.filename, next, summary.duration_s);
    if (!summary.empty) {
      frameSchedulerRef.current.requestImmediate({
        filename: summary.filename,
        timeS: cursorTimeS,
        signalKeys: next,
      });
    }
  };

  const handleTimelinePointer = useCallback(
    (clientX: number) => {
      if (!summary || summary.empty || !timelineRef.current) return;
      const rect = timelineRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = (clientX - rect.left) / rect.width;
      setSharedCursor(ratioToCursorTime(ratio, 0, summary.duration_s, summary.duration_s));
    },
    [summary, setSharedCursor]
  );

  const handlePlotPointer = useCallback(
    (clientX: number) => {
      if (!summary || summary.empty || !canvasWrapRef.current) return;
      const rect = canvasWrapRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const plotWidth = Math.max(1, rect.width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT);
      const ratio = (clientX - rect.left - PLOT_PAD_LEFT) / plotWidth;
      setSharedCursor(ratioToCursorTime(ratio, 0, summary.duration_s, summary.duration_s));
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

  const cursorFrameIndex = useMemo(
    () => findCursorFrameIndex(frames, cursorTimeS),
    [frames, cursorTimeS]
  );

  useEffect(() => {
    if (isActive) {
      activeRowRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [cursorFrameIndex, isActive]);

  const filteredSignals = useMemo(() => {
    const all = summary?.signals ?? [];
    const q = signalSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (s) =>
        s.signal_name.toLowerCase().includes(q) ||
        s.message_name.toLowerCase().includes(q) ||
        s.channel.toLowerCase().includes(q) ||
        s.id_hex.toLowerCase().includes(q) ||
        s.source_label.toLowerCase().includes(q)
    );
  }, [summary, signalSearch]);

  const signalMetaByKey = useMemo(() => {
    const map = new Map<string, RecordingReviewSummary['signals'][number]>();
    for (const s of summary?.signals ?? []) map.set(s.key, s);
    return map;
  }, [summary]);

  const colorMap = useMemo(() => {
    const map = new Map<string, string>();
    selectedSignalKeys.forEach((k, idx) => {
      map.set(k, REVIEW_SERIES_COLORS[idx % REVIEW_SERIES_COLORS.length]);
    });
    return map;
  }, [selectedSignalKeys]);

  // Draw synchronized signal plot onto canvas (theme-aware via computed CSS variables).
  useEffect(() => {
    if (!isActive) return;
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

      const gapColor = styles.getPropertyValue('--accent-amber').trim() || '#f59e0b';

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      const plotW = Math.max(1, width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT);
      const plotH = Math.max(1, height - PLOT_PAD_TOP - PLOT_PAD_BOTTOM);

      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i += 1) {
        const y = PLOT_PAD_TOP + (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(PLOT_PAD_LEFT, y);
        ctx.lineTo(PLOT_PAD_LEFT + plotW, y);
        ctx.stroke();
      }
      for (let i = 0; i <= 5; i += 1) {
        const x = PLOT_PAD_LEFT + (plotW * i) / 5;
        ctx.beginPath();
        ctx.moveTo(x, PLOT_PAD_TOP);
        ctx.lineTo(x, PLOT_PAD_TOP + plotH);
        ctx.stroke();
      }

      const durationS = summary?.duration_s ?? 0;
      if (gap && durationS > 0) {
        const x1 = PLOT_PAD_LEFT + cursorTimeToRatio(gap.startS, 0, durationS) * plotW;
        const x2 = PLOT_PAD_LEFT + cursorTimeToRatio(gap.endS, 0, durationS) * plotW;
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = gapColor;
        ctx.fillRect(x1, PLOT_PAD_TOP, Math.max(2, x2 - x1), plotH);
        ctx.globalAlpha = 1;
      }
      const bounds = computeSeriesYBounds(series);

      if (bounds && durationS > 0) {
        ctx.fillStyle = textMuted;
        ctx.font = '10px JetBrains Mono, SF Mono, Menlo, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (let i = 0; i <= 2; i += 1) {
          const val = bounds.max - ((bounds.max - bounds.min) * i) / 2;
          const y = PLOT_PAD_TOP + (plotH * i) / 2;
          ctx.fillText(formatReviewValue(val), PLOT_PAD_LEFT - 6, y);
        }

        ctx.textBaseline = 'top';
        for (let i = 0; i <= 5; i += 1) {
          const t = (durationS * i) / 5;
          const x = PLOT_PAD_LEFT + (plotW * i) / 5;
          ctx.textAlign = i === 0 ? 'left' : i === 5 ? 'right' : 'center';
          ctx.fillText(formatReviewTime(t, durationS < 10 ? 2 : 1), x, PLOT_PAD_TOP + plotH + 4);
        }

        for (const s of series) {
          if (s.points.length === 0) continue;
          ctx.strokeStyle = colorMap.get(s.key) || '#38bdf8';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          for (let i = 0; i < s.points.length; i += 1) {
            const p = s.points[i];
            const x = PLOT_PAD_LEFT + cursorTimeToRatio(p.t, 0, durationS) * plotW;
            const yNorm = (p.v - bounds.min) / (bounds.max - bounds.min);
            const y = PLOT_PAD_TOP + plotH - yNorm * plotH;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }

      if (summary && !summary.empty && durationS >= 0) {
        const cx = PLOT_PAD_LEFT + cursorTimeToRatio(cursorTimeS, 0, durationS) * plotW;
        ctx.strokeStyle = cursorColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, PLOT_PAD_TOP);
        ctx.lineTo(cx, PLOT_PAD_TOP + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [series, cursorTimeS, summary, colorMap, isActive, gap]);

  const timelinePct =
    summary && summary.duration_s > 0
      ? cursorTimeToRatio(cursorTimeS, 0, summary.duration_s) * 100
      : 0;

  const anyTruncation =
    Boolean(summary?.truncated) ||
    Boolean(summary?.signals_truncated) ||
    Boolean(windowInfo?.truncated) ||
    signalsTruncated;

  const reading = summary?.reading;
  const lostData = reading ? describeLostData({ reading }) : '';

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
            <option value="">{LOG_SELECT_PROMPT}</option>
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
            accept={LOG_IMPORT_ACCEPT}
            style={{ display: 'none' }}
            onChange={(e) => void handleImportFile(e)}
          />
        </div>
      </div>

      {(error ||
        jumpNotice ||
        gap ||
        framesError ||
        signalsError ||
        anyTruncation ||
        reading ||
        (summary && !summary.empty && !summary.has_dbc_match) ||
        summary?.has_out_of_order) && (
        <div className="rr-notice-stack">
          {error && (
            <div id="rr-error-banner" className="rr-notice rr-notice-error" role="alert">
              {error}
            </div>
          )}
          {jumpNotice && (
            <div id="rr-jump-notice" className="rr-notice rr-notice-warn" role="status">
              {jumpNotice}
            </div>
          )}
          {gap && summary && (
            <div id="rr-gap-notice" className="rr-notice rr-notice-warn rr-gap-notice" role="status">
              <span>
                <strong>{gap.title}</strong>: {formatReviewTime(gap.startS)} to{' '}
                {formatReviewTime(gap.endS)}. {gap.note}
              </span>
              <span className="rr-gap-actions">
                <button
                  id="btn-rr-gap-start"
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setSharedCursor(gap.startS, { immediate: true })}
                >
                  Go to start
                </button>
                <button
                  id="btn-rr-gap-end"
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setSharedCursor(gap.endS, { immediate: true })}
                >
                  Go to end
                </button>
                <button id="btn-rr-gap-close" type="button" className="btn btn-xs" onClick={() => setGap(null)}>
                  Hide
                </button>
              </span>
            </div>
          )}
          {framesError && (
            <div id="rr-frames-error-banner" className="rr-notice rr-notice-error" role="alert">
              Trace window error: {framesError}
            </div>
          )}
          {signalsError && (
            <div id="rr-signals-error-banner" className="rr-notice rr-notice-error" role="alert">
              Signal plot error: {signalsError}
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
          {lostData && (
            <div id="rr-lost-data-banner" className="rr-notice rr-notice-warn">
              <strong>Frames are missing in this recording.</strong> {lostData}
            </div>
          )}
          <RecordingSourceInfo
            id="rr-source-info"
            reading={reading}
            className="rr-notice rr-notice-info"
          />
          {anyTruncation && (
            <div id="rr-truncation-banner" className="rr-notice rr-notice-warn">
              Display limited for responsiveness:
              {summary?.truncated
                ? ` file scan capped at ${summary.limits.max_scan_frames.toLocaleString()} frames;`
                : ''}
              {windowInfo?.truncated
                ? ` Trace shows a window of ${frames.length.toLocaleString()} / ${windowInfo.totalFrames.toLocaleString()} frames;`
                : ''}
              {signalsTruncated
                ? ' plotted lines are peak-preserving downsampled (cursor readout uses exact decoded samples).'
                : ''}
              {summary?.signals_truncated
                ? ` signal catalog capped at ${summary.limits.max_signal_catalog}.`
                : ''}
            </div>
          )}
        </div>
      )}

      {!summary && !error && (
        <div id="rr-empty-prompt" className="rr-empty-state">
          Select a recording ({LOG_FORMAT_LIST}) and click Open, or import a log file to inspect Trace and Graphics together offline.
        </div>
      )}

      {summary?.empty && (
        <div id="rr-empty-file" className="rr-empty-state">
          <span>
            <strong>{summary.filename}</strong>{' '}
            {lostData ? 'has no CAN frames that could be read.' : 'contains no CAN frames (0 frames).'}
          </span>
        </div>
      )}

      {summary && !summary.empty && (
        <>
          <div className="rr-timeline-card">
            <div className="rr-timeline-meta">
              <span>
                File: <strong>{summary.filename}</strong> · Frames:{' '}
                <strong>{summary.frame_count.toLocaleString()}</strong> · Channels:{' '}
                <strong>{summary.channels.map((ch) => formatSourceChannel(ch, reading)).join(', ') || '—'}</strong>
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
              onPointerCancel={(e) => {
                draggingTimelineRef.current = false;
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              }}
            >
              <div className="rr-timeline-track">
                <div className="rr-timeline-fill" style={{ width: `${timelinePct}%` }} />
                {gap && summary.duration_s > 0 && (
                  <div
                    className="rr-timeline-gap"
                    style={{
                      left: `${cursorTimeToRatio(gap.startS, 0, summary.duration_s) * 100}%`,
                      width: `${((gap.endS - gap.startS) / summary.duration_s) * 100}%`,
                    }}
                  />
                )}
                <div className="rr-timeline-thumb" style={{ left: `${timelinePct}%` }} />
              </div>
            </div>
          </div>

          <div className="rr-workspace">
            <div className="rr-graphics-card">
              <div className="rr-card-header">
                <span className="rr-card-title">
                  Graphics · Downsampled Lines, Exact Sample Readout (last ≤ cursor)
                </span>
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
                        title={`${sig.channel} · ${sig.source_label} · ${sig.message_name}.${sig.signal_name}`}
                      >
                        <span
                          className="rr-signal-dot"
                          style={{ background: color || 'var(--text-muted)' }}
                        />
                        {sig.signal_name}
                        {sig.is_extended ? ` [${sig.source_label.split(' ')[1]}]` : ''}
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
                  onPointerCancel={(e) => {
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

                <div className="rr-readout" aria-label="Exact signal values at cursor">
                  {selectedSignalKeys.length === 0 ? (
                    <div className="text-xs text-muted" style={{ padding: '4px' }}>
                      Cursor readout shows the last decoded sample at or before the cursor.
                    </div>
                  ) : (
                    selectedSignalKeys.map((key) => {
                      const meta = signalMetaByKey.get(key);
                      const color = colorMap.get(key) || '#38bdf8';
                      const { valueText, note } = formatCursorReadout(
                        cursorValues[key],
                        meta?.unit ?? ''
                      );
                      return (
                        <div key={key} className="rr-readout-row" data-signal-key={key}>
                          <div className="rr-readout-name" title={key}>
                            <span className="rr-signal-dot" style={{ background: color }} />
                            <span>
                              {meta ? meta.signal_name : key}
                              {meta?.is_extended ? ` · ${meta.source_label}` : ''}
                            </span>
                          </div>
                          <div className="rr-readout-value">{valueText}</div>
                          {note && (
                            <div className="text-muted mono" style={{ fontSize: '9px' }}>
                              {note}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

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
                      const active = idx === cursorFrameIndex;
                      const sigPreview = Object.entries(frame.signals || {})
                        .slice(0, 3)
                        .map(
                          ([name, val]) =>
                            `${name}: ${val.value ?? '—'}${val.unit ? ` ${val.unit}` : ''}`
                        )
                        .join(' · ');
                      return (
                        <tr
                          key={`${frame.seq}-${frame.rel_time}`}
                          ref={active ? activeRowRef : undefined}
                          className={active ? 'is-active' : undefined}
                          tabIndex={0}
                          onClick={() => setSharedCursor(frame.rel_time, { immediate: true })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSharedCursor(frame.rel_time, { immediate: true });
                            }
                          }}
                        >
                          <td>{frame.seq}</td>
                          <td>{formatReviewTime(frame.rel_time)}</td>
                          <td>{frame.channel}</td>
                          <td>{frame.direction}</td>
                          <td title={describeFrameId(frame)}>{formatFrameId(frame)}</td>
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
