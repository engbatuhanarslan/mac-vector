import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getWsUrl } from './api/client';
import { BusConfigPanel } from './components/BusConfigPanel';
import { CanDbStudio } from './components/CanDbStudio';
import {
  GraphicsWindow,
  type PlottedSignalConfig,
  pickSignalColor,
} from './components/GraphicsWindow';
import {
  loadSignalColorOverrides,
  saveSignalColorOverrides,
} from './components/graphicsConfig';
import { TopToolbar, type WorkspaceTab } from './components/TopToolbar';
import { ResizableSplitPane } from './components/ResizableSplitPane';
import { TraceWindow, type OverwriteEntry } from './components/TraceWindow';
import { TransmitReplay } from './components/TransmitReplay';
import type {
  CanFrameRecord,
  ChannelConfig,
  DbcDetail,
  DbcSummary,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
  SignalSamplePoint,
} from './types';
import {
  ACTIVE_SIGNAL_WINDOW_MS,
  ingestActiveSignalsFromBatch,
  pruneExpiredActiveSignals,
  snapshotActiveCatalogSignals,
  type ActiveCatalogSignal,
  type ActiveSignalTrackerEntry,
} from './utils/activeSignalCatalog';

const MAX_SCROLL_BUFFER = 3000;
const MAX_SIGNAL_SAMPLES = 3600;

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('trace');
  const [status, setStatus] = useState<EngineStatusSnapshot>({
    running: false,
    recording: false,
    replaying: false,
    channels: {},
  });
  const [channels, setChannels] = useState<Record<string, ChannelConfig>>({});
  const [interfaces, setInterfaces] = useState<HardwareInterfaceInfo[]>([]);
  const [dbcs, setDbcs] = useState<DbcSummary[]>([]);
  const [dbcDetails, setDbcDetails] = useState<Record<string, DbcDetail>>({});
  const [focusedDbcId, setFocusedDbcId] = useState<string | null>(null);
  const shortcutDbcInputRef = useRef<HTMLInputElement | null>(null);

  const [scrollFrames, setScrollFrames] = useState<CanFrameRecord[]>([]);
  const [overwriteMap, setOverwriteMap] = useState<Map<string, OverwriteEntry>>(new Map());
  const [traceDisplayMode, setTraceDisplayMode] = useState<'overwrite' | 'scroll'>(() => {
    try {
      const saved = window.localStorage.getItem('macvector.traceDisplayMode');
      if (saved === 'scroll' || saved === 'overwrite') return saved;
    } catch {
      // ignore storage errors
    }
    return 'overwrite';
  });
  const [traceFilterText, setTraceFilterText] = useState('');
  const [traceChannelFilter, setTraceChannelFilter] = useState('ALL');
  const signalBuffersRef = useRef<Map<string, SignalSamplePoint[]>>(new Map());
  const activeSignalsTrackerRef = useRef<Map<string, ActiveSignalTrackerEntry>>(new Map());
  const [activeCatalogSignals, setActiveCatalogSignals] = useState<ActiveCatalogSignal[]>([]);
  const channelsRef = useRef<Record<string, ChannelConfig>>({});
  const statusRef = useRef<EngineStatusSnapshot>(status);

  useEffect(() => {
    channelsRef.current = channels;
  }, [channels]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const clearActiveSignalCatalog = useCallback(() => {
    const hadAny = activeSignalsTrackerRef.current.size > 0;
    activeSignalsTrackerRef.current.clear();
    if (hadAny) {
      setActiveCatalogSignals([]);
    } else {
      setActiveCatalogSignals((prev) => (prev.length === 0 ? prev : []));
    }
  }, []);

  const signalColorOverridesRef = useRef<Record<string, string>>(loadSignalColorOverrides());

  const [plottedSignals, setPlottedSignals] = useState<PlottedSignalConfig[]>(() => {
    const savedColors = signalColorOverridesRef.current;
    return [
      {
        key: 'CAN1.Inverter_Status.MotorRPM',
        label: 'CAN1 · MotorRPM',
        unit: 'rpm',
        color: savedColors['CAN1.Inverter_Status.MotorRPM'] || pickSignalColor(0),
        axis: 'Y1',
        pane: 1,
        visible: true,
      },
      {
        key: 'CAN2.EEC1.EngineSpeed',
        label: 'CAN2 · EngineSpeed',
        unit: 'rpm',
        color: savedColors['CAN2.EEC1.EngineSpeed'] || pickSignalColor(1),
        axis: 'Y2',
        pane: 2,
        visible: true,
      },
    ];
  });

  const plottedSignalKeys = useMemo(
    () => new Set(plottedSignals.map((s) => s.key)),
    [plottedSignals]
  );

  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const handleChangeTraceDisplayMode = useCallback((mode: 'overwrite' | 'scroll') => {
    setTraceDisplayMode(mode);
    try {
      window.localStorage.setItem('macvector.traceDisplayMode', mode);
    } catch {
      // ignore storage errors
    }
  }, []);

  const loadInitialMetadata = useCallback(async () => {
    try {
      const [chRes, hwRes, dbcList] = await Promise.all([
        api.getChannels(),
        api.getHardwareInterfaces(),
        api.listDbcs(),
      ]);
      setChannels(chRes.configs);
      setStatus(chRes.status);
      setInterfaces(hwRes);
      setDbcs(dbcList);

      const detailEntries = await Promise.all(
        dbcList.map(async (d) => [d.dbc_id, await api.getDbcDetail(d.dbc_id)] as const)
      );
      const nextDetails: Record<string, DbcDetail> = {};
      for (const [id, det] of detailEntries) {
        nextDetails[id] = det;
      }
      setDbcDetails(nextDetails);
    } catch {
      // Backend still warming up
    }
  }, []);

  useEffect(() => {
    loadInitialMetadata();
  }, [loadInitialMetadata]);

  // Ingest incoming frame batches into scroll ring buffer, overwrite map, and oscilloscope signal buffers
  const ingestFrames = useCallback(
    (
      incoming: CanFrameRecord[],
      packetType?: string,
      packetStats?: EngineStatusSnapshot
    ) => {
      if (!incoming.length) return;

      setScrollFrames((prev) => {
        const combined = prev.concat(incoming);
        return combined.length > MAX_SCROLL_BUFFER
          ? combined.slice(combined.length - MAX_SCROLL_BUFFER)
          : combined;
      });

      setOverwriteMap((prev) => {
        const next = new Map(prev);
        for (const f of incoming) {
          const groupId = f.j1939 ? `PGN_${f.j1939.pgn}_SA_${f.j1939.sa}` : f.id_hex;
          const key = `${f.channel}:${f.direction}:${groupId}`;
          const existing = next.get(key);

          if (!existing) {
            next.set(key, {
              key,
              frame: f,
              count: 1,
              firstRelTime: f.rel_time,
              lastCycleMs: null,
              avgCycleMs: null,
              minCycleMs: null,
              maxCycleMs: null,
              changedByteMask: [],
            });
            continue;
          }

          const rawDeltaMs = (f.timestamp - existing.frame.timestamp) * 1000;
          const cycleMs =
            rawDeltaMs > 0.05 ? rawDeltaMs : f.dt > 0 ? f.dt * 1000 : null;

          const avgCycleMs =
            cycleMs !== null
              ? existing.avgCycleMs !== null
                ? existing.avgCycleMs * 0.75 + cycleMs * 0.25
                : cycleMs
              : existing.avgCycleMs;
          const minCycleMs =
            cycleMs !== null
              ? existing.minCycleMs !== null
                ? Math.min(existing.minCycleMs, cycleMs)
                : cycleMs
              : existing.minCycleMs;
          const maxCycleMs =
            cycleMs !== null
              ? existing.maxCycleMs !== null
                ? Math.max(existing.maxCycleMs, cycleMs)
                : cycleMs
              : existing.maxCycleMs;

          const prevBytes = existing.frame.data_hex.trim()
            ? existing.frame.data_hex.trim().split(/\s+/)
            : [];
          const currBytes = f.data_hex.trim() ? f.data_hex.trim().split(/\s+/) : [];
          const changedByteMask = currBytes.map((b, idx) => prevBytes[idx] !== b);

          next.set(key, {
            key,
            frame: f,
            count: existing.count + 1,
            firstRelTime: existing.firstRelTime,
            lastCycleMs: cycleMs ?? existing.lastCycleMs,
            avgCycleMs,
            minCycleMs,
            maxCycleMs,
            changedByteMask,
          });
        }
        return next;
      });

      for (const f of incoming) {
        const msgPart = f.message_name || f.id_hex;
        for (const [sigName, sigVal] of Object.entries(f.signals)) {
          if (typeof sigVal.value !== 'number' || !Number.isFinite(sigVal.value)) continue;
          const key = `${f.channel}.${msgPart}.${sigName}`;
          let buf = signalBuffersRef.current.get(key);
          if (!buf) {
            buf = [];
            signalBuffersRef.current.set(key, buf);
          }
          buf.push({ t: f.rel_time, v: sigVal.value });
          if (buf.length > MAX_SIGNAL_SAMPLES) {
            buf.splice(0, buf.length - MAX_SIGNAL_SAMPLES);
          }
        }
      }

      // Track live active signals using local monotonic arrival time (ignoring historical WS snapshots
      // and unconfirmed physical TX-only submissions).
      const arrivalMonoMs = performance.now();
      const effectiveStats = packetStats ?? statusRef.current;
      const changed = ingestActiveSignalsFromBatch(
        activeSignalsTrackerRef.current,
        incoming,
        arrivalMonoMs,
        {
          packetType,
          running: effectiveStats.running,
          replaying: effectiveStats.replaying,
          channels: channelsRef.current,
        }
      );
      const pruned = pruneExpiredActiveSignals(
        activeSignalsTrackerRef.current,
        arrivalMonoMs,
        ACTIVE_SIGNAL_WINDOW_MS
      );
      if (changed || pruned) {
        setActiveCatalogSignals(snapshotActiveCatalogSignals(activeSignalsTrackerRef.current));
      }
    },
    []
  );

  // Periodically expire idle signals from the active catalog even when all bus traffic stops
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (activeSignalsTrackerRef.current.size === 0) return;
      const nowMonoMs = performance.now();
      if (
        pruneExpiredActiveSignals(
          activeSignalsTrackerRef.current,
          nowMonoMs,
          ACTIVE_SIGNAL_WINDOW_MS
        )
      ) {
        setActiveCatalogSignals(snapshotActiveCatalogSignals(activeSignalsTrackerRef.current));
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  // Clear active signal catalog when measurement stops and no offline replay is running
  const prevRunningRef = useRef<boolean>(status.running);
  const prevReplayingRef = useRef<boolean>(status.replaying);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    const wasReplaying = prevReplayingRef.current;
    prevRunningRef.current = status.running;
    prevReplayingRef.current = status.replaying;

    if (wasRunning && !status.running && !status.replaying) {
      clearActiveSignalCatalog();
    } else if (!status.running && wasReplaying && !status.replaying) {
      clearActiveSignalCatalog();
    }
  }, [status.running, status.replaying, clearActiveSignalCatalog]);

  // Real-time WebSocket stream connection
  useEffect(() => {
    let ws: WebSocket | null = null;
    let alive = true;
    let retryTimer = 0;

    const connect = () => {
      if (!alive) return;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        retryTimer = window.setTimeout(connect, 1200);
        return;
      }

      ws.onopen = () => {
        setWsConnected(true);
      };
      ws.onmessage = (evt) => {
        try {
          const payload = JSON.parse(evt.data) as {
            type: string;
            stats?: EngineStatusSnapshot;
            frames?: CanFrameRecord[];
          };
          if (payload.stats) {
            statusRef.current = payload.stats;
            setStatus(payload.stats);
          }
          if (payload.frames && payload.frames.length > 0) {
            ingestFrames(payload.frames, payload.type, payload.stats);
          }
        } catch {
          // ignore malformed packet
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        clearActiveSignalCatalog();
        if (alive) {
          retryTimer = window.setTimeout(connect, 1200);
        }
      };
    };

    connect();
    return () => {
      alive = false;
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [ingestFrames, clearActiveSignalCatalog]);

  const handleClearBuffers = useCallback(() => {
    setScrollFrames([]);
    setOverwriteMap(new Map());
    signalBuffersRef.current.clear();
    clearActiveSignalCatalog();
  }, [clearActiveSignalCatalog]);

  const handleToggleMeasurement = useCallback(async () => {
    if (status.running) {
      const next = await api.stopMeasurement();
      statusRef.current = next;
      setStatus(next);
      if (!next.replaying) {
        clearActiveSignalCatalog();
      }
    } else {
      setScrollFrames([]);
      setOverwriteMap(new Map());
      signalBuffersRef.current.clear();
      if (!status.replaying) {
        clearActiveSignalCatalog();
      }
      const next = await api.startMeasurement();
      statusRef.current = next;
      setStatus(next);
    }
  }, [status.running, status.replaying, clearActiveSignalCatalog]);

  const handleUploadDbc = useCallback(
    async (filename: string, content: string, targetChannel?: string): Promise<string> => {
      const channelIds = Object.keys(channels);
      const fallbackChannel =
        filename.toLowerCase().includes('j1939') && channels['CAN2']
          ? 'CAN2'
          : channels['CAN1']
          ? 'CAN1'
          : channelIds[0] || 'CAN1';
      const bindCh = targetChannel || fallbackChannel;
      const detail = await api.uploadDbcText(filename, content, bindCh);
      setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
      setFocusedDbcId(detail.dbc_id);
      const [list, chRes] = await Promise.all([api.listDbcs(), api.getChannels()]);
      setDbcs(list);
      setChannels(chRes.configs);
      setActiveTab((curr) => (curr === 'bus_config' || curr === 'candb' ? curr : 'candb'));
      return detail.dbc_id;
    },
    [channels]
  );

  const handleDeleteDbc = useCallback(async (dbcId: string) => {
    const res = await api.deleteDbc(dbcId);
    setDbcs((prev) => prev.filter((d) => d.dbc_id !== dbcId));
    setDbcDetails((prev) => {
      const next = { ...prev };
      delete next[dbcId];
      return next;
    });
    setFocusedDbcId((prev) => (prev === dbcId ? null : prev));
    if (res.channels) {
      const nextChannels: Record<string, ChannelConfig> = {};
      for (const ch of res.channels) {
        nextChannels[ch.id] = ch;
      }
      setChannels(nextChannels);
    } else {
      const chRes = await api.getChannels();
      setChannels(chRes.configs);
    }
  }, []);

  const handleInspectDbc = useCallback((dbcId: string) => {
    setFocusedDbcId(dbcId);
    setActiveTab('candb');
  }, []);

  const handleOpenDbcShortcut = useCallback(async () => {
    if (window.macvectorDesktop?.openDbcDialog) {
      const picked = await window.macvectorDesktop.openDbcDialog();
      if (picked) {
        await handleUploadDbc(picked.filename, picked.content);
      }
      return;
    }
    shortcutDbcInputRef.current?.click();
  }, [handleUploadDbc]);

  const handleTogglePlotSignal = useCallback((key: string, unit = '') => {
    setPlottedSignals((prev) => {
      const exists = prev.some((s) => s.key === key);
      if (exists) {
        return prev.filter((s) => s.key !== key);
      }
      const parts = key.split('.');
      const shortLabel = `${parts[0]} · ${parts[parts.length - 1]}`;
      const nextAxis: 'Y1' | 'Y2' = prev.length % 2 === 0 ? 'Y1' : 'Y2';
      const maxPane = prev.reduce((acc, s, i) => Math.max(acc, s.pane ?? i + 1), 0);
      const savedColor = signalColorOverridesRef.current[key];
      return [
        ...prev,
        {
          key,
          label: shortLabel,
          unit,
          color: savedColor || pickSignalColor(prev.length),
          axis: nextAxis,
          pane: maxPane + 1,
          visible: true,
        },
      ];
    });
  }, []);

  const handlePlotFromTrace = useCallback(
    (key: string, unit = '') => {
      setPlottedSignals((prev) => {
        if (prev.some((s) => s.key === key)) {
          return prev.map((s) =>
            s.key === key ? { ...s, visible: true, unit: s.unit || unit } : s
          );
        }
        const parts = key.split('.');
        const maxPane = prev.reduce((acc, s, i) => Math.max(acc, s.pane ?? i + 1), 0);
        const savedColor = signalColorOverridesRef.current[key];
        return [
          ...prev,
          {
            key,
            label: `${parts[0]} · ${parts[parts.length - 1]}`,
            unit,
            color: savedColor || pickSignalColor(prev.length),
            axis: prev.length % 2 === 0 ? 'Y1' : 'Y2',
            pane: maxPane + 1,
            visible: true,
          },
        ];
      });
      if (activeTab === 'trace') {
        setActiveTab('split_trace_graphics');
      }
    },
    [activeTab]
  );

  const handleChangePlotAxis = useCallback((key: string, axis: 'Y1' | 'Y2') => {
    setPlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, axis } : s)));
  }, []);

  const handleChangePlotColor = useCallback((key: string, color: string) => {
    signalColorOverridesRef.current = {
      ...signalColorOverridesRef.current,
      [key]: color,
    };
    saveSignalColorOverrides(signalColorOverridesRef.current);
    setPlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, color } : s)));
  }, []);

  const handleTogglePlotVisible = useCallback((key: string) => {
    setPlottedSignals((prev) =>
      prev.map((s) => (s.key === key ? { ...s, visible: s.visible === false ? true : false } : s))
    );
  }, []);

  const handleChangePlotYBounds = useCallback(
    (key: string, yMin: number | null, yMax: number | null) => {
      setPlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, yMin, yMax } : s)));
    },
    []
  );

  const handleReorderPlotSignal = useCallback((key: string, delta: -1 | 1) => {
    setPlottedSignals((prev) => {
      const idx = prev.findIndex((s) => s.key === key);
      if (idx < 0) return prev;
      const targetIdx = idx + delta;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
  }, []);

  const handleSoloPlotSignal = useCallback((key: string) => {
    setPlottedSignals((prev) => {
      const visibleOnes = prev.filter((s) => s.visible !== false);
      const isAlreadySolo = visibleOnes.length === 1 && visibleOnes[0].key === key;
      if (isAlreadySolo) {
        return prev.map((s) => ({ ...s, visible: true }));
      }
      return prev.map((s) => ({ ...s, visible: s.key === key }));
    });
  }, []);

  const handleChangePlotPane = useCallback((key: string, pane: number) => {
    setPlottedSignals((prev) =>
      prev.map((s, idx) =>
        s.key === key ? { ...s, pane: Math.max(1, Math.round(pane)) } : { ...s, pane: s.pane ?? idx + 1 }
      )
    );
  }, []);

  const handleSeparatePlotSignal = useCallback((key: string, fromOverlay = false) => {
    setPlottedSignals((prev) => {
      if (fromOverlay) {
        return prev.map((s) => ({
          ...s,
          pane: s.key === key ? 2 : 1,
          visible: true,
        }));
      }
      const normalized = prev.map((s, idx) => ({
        ...s,
        pane: s.pane && s.pane >= 1 ? s.pane : idx + 1,
      }));
      const maxPane = normalized.reduce((acc, s) => Math.max(acc, s.pane), 1);
      return normalized.map((s) => (s.key === key ? { ...s, pane: maxPane + 1, visible: true } : s));
    });
  }, []);

  const handleClearPlottedSignals = useCallback(() => {
    setPlottedSignals([]);
  }, []);

  // macOS Keyboard Shortcuts & Electron Native Menu Bar Commands
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if ((meta && e.key.toLowerCase() === 'r') || e.key === 'F9') {
        e.preventDefault();
        handleToggleMeasurement();
      } else if (meta && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        handleClearBuffers();
      } else if (meta && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void handleOpenDbcShortcut();
      } else if (meta && e.key === '1') {
        e.preventDefault();
        setActiveTab('trace');
      } else if (meta && e.key === '2') {
        e.preventDefault();
        setActiveTab('graphics');
      } else if (meta && e.key === '3') {
        e.preventDefault();
        setActiveTab('split_trace_graphics');
      } else if (meta && e.key === '4') {
        e.preventDefault();
        setActiveTab('candb');
      } else if (meta && e.key === '5') {
        e.preventDefault();
        setActiveTab('transmit');
      }
    };
    window.addEventListener('keydown', onKeyDown);

    const unsubscribeMenu = window.macvectorDesktop?.onMenuCommand?.((cmd) => {
      if (cmd === 'toggle-measurement') handleToggleMeasurement();
      else if (cmd === 'clear-trace') handleClearBuffers();
      else if (cmd === 'open-dbc') void handleOpenDbcShortcut();
      else if (cmd.startsWith('tab:')) setActiveTab(cmd.slice(4) as WorkspaceTab);
    });

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unsubscribeMenu?.();
    };
  }, [handleToggleMeasurement, handleClearBuffers, handleOpenDbcShortcut]);

  return (
    <div className="app-shell">
      <input
        ref={shortcutDbcInputRef}
        id="input-shortcut-dbc-file"
        type="file"
        accept=".dbc"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const text = await file.text();
          await handleUploadDbc(file.name, text);
          e.target.value = '';
        }}
      />

      <TopToolbar
        status={status}
        channels={channels}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onToggleMeasurement={handleToggleMeasurement}
        onClearBuffers={handleClearBuffers}
        onUploadDbc={handleUploadDbc}
      />

      <main className="workspace-main">
        {activeTab === 'trace' && (
          <TraceWindow
            scrollFrames={scrollFrames}
            overwriteMap={overwriteMap}
            displayMode={traceDisplayMode}
            onChangeDisplayMode={handleChangeTraceDisplayMode}
            filterText={traceFilterText}
            onChangeFilterText={setTraceFilterText}
            channelFilter={traceChannelFilter}
            onChangeChannelFilter={setTraceChannelFilter}
            onPlotSignal={handlePlotFromTrace}
            plottedSignalKeys={plottedSignalKeys}
          />
        )}

        {activeTab === 'graphics' && (
          <GraphicsWindow
            signalBuffersRef={signalBuffersRef}
            availableSignals={activeCatalogSignals}
            dbcDetails={dbcDetails}
            channels={channels}
            status={status}
            wsConnected={wsConnected}
            selectedSignals={plottedSignals}
            onToggleSignal={handleTogglePlotSignal}
            onChangeAxis={handleChangePlotAxis}
            onChangeColor={handleChangePlotColor}
            onToggleVisible={handleTogglePlotVisible}
            onChangeYBounds={handleChangePlotYBounds}
            onReorderSignal={handleReorderPlotSignal}
            onSoloSignal={handleSoloPlotSignal}
            onChangePane={handleChangePlotPane}
            onSeparateSignal={handleSeparatePlotSignal}
            onClearSignals={handleClearPlottedSignals}
          />
        )}

        {activeTab === 'split_trace_graphics' && (
          <ResizableSplitPane
            left={
              <TraceWindow
                scrollFrames={scrollFrames}
                overwriteMap={overwriteMap}
                displayMode={traceDisplayMode}
                onChangeDisplayMode={handleChangeTraceDisplayMode}
                filterText={traceFilterText}
                onChangeFilterText={setTraceFilterText}
                channelFilter={traceChannelFilter}
                onChangeChannelFilter={setTraceChannelFilter}
                onPlotSignal={handlePlotFromTrace}
                plottedSignalKeys={plottedSignalKeys}
              />
            }
            right={
              <GraphicsWindow
                signalBuffersRef={signalBuffersRef}
                availableSignals={activeCatalogSignals}
                dbcDetails={dbcDetails}
                channels={channels}
                status={status}
                wsConnected={wsConnected}
                selectedSignals={plottedSignals}
                onToggleSignal={handleTogglePlotSignal}
                onChangeAxis={handleChangePlotAxis}
                onChangeColor={handleChangePlotColor}
                onToggleVisible={handleTogglePlotVisible}
                onChangeYBounds={handleChangePlotYBounds}
                onReorderSignal={handleReorderPlotSignal}
                onSoloSignal={handleSoloPlotSignal}
                onChangePane={handleChangePlotPane}
                onSeparateSignal={handleSeparatePlotSignal}
                onClearSignals={handleClearPlottedSignals}
              />
            }
          />
        )}

        {activeTab === 'candb' && (
          <CanDbStudio
            dbcs={dbcs}
            dbcDetails={dbcDetails}
            channels={channels}
            focusedDbcId={focusedDbcId}
            onUploadDbc={handleUploadDbc}
            onDeleteDbc={handleDeleteDbc}
            onDbcUpdated={async (detail) => {
              setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
              setDbcs(await api.listDbcs());
            }}
          />
        )}

        {activeTab === 'transmit' && (
          <TransmitReplay
            channels={channels}
            dbcDetails={dbcDetails}
            status={status}
            onStatusChange={async () => {
              const ch = await api.getChannels();
              setStatus(ch.status);
            }}
            onOpenBusConfig={() => setActiveTab('bus_config')}
          />
        )}

        {activeTab === 'bus_config' && (
          <BusConfigPanel
            channels={channels}
            status={status}
            interfaces={interfaces}
            dbcs={dbcs}
            onSaveChannel={async (cfg) => {
              const wasRunning = statusRef.current.running;
              const res = await api.saveChannel(cfg);
              setChannels((prev) => ({ ...prev, [cfg.id]: res.config }));
              statusRef.current = res.status;
              setStatus(res.status);
              if (wasRunning && !res.status.replaying) {
                clearActiveSignalCatalog();
              }
            }}
            onLoadSampleDbc={async (sample, bindCh) => {
              const detail = await api.loadSampleDbc(sample, bindCh);
              setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
              setFocusedDbcId(detail.dbc_id);
              const [list, chRes] = await Promise.all([api.listDbcs(), api.getChannels()]);
              setDbcs(list);
              setChannels(chRes.configs);
            }}
            onUploadDbc={handleUploadDbc}
            onDeleteDbc={handleDeleteDbc}
            onInspectDbc={handleInspectDbc}
            onRefreshHardware={async () => {
              setInterfaces(await api.getHardwareInterfaces());
            }}
          />
        )}
      </main>

      <footer className="status-footer">
        <div className="mono">
          IPC Stream: {wsConnected ? '● Connected (WS 33Hz Batch)' : '○ Reconnecting...'} · Buffered
          Frames: {scrollFrames.length} · Unique IDs/PGNs: {overwriteMap.size}
        </div>
        <div>
          Shortcuts: <span className="mono">⌘R / F9</span> Start/Stop ·{' '}
          <span className="mono">⌘O</span> Load DBC ·{' '}
          <span className="mono">⌘1..⌘5</span> Views · <span className="mono">⌘K</span> Clear
        </div>
      </footer>
    </div>
  );
};
