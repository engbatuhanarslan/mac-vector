import type { Suggestion } from '../components/VssSuggestions';
import { formatLogUploadHttpError } from '../utils/logImport';
import type {
  AutomationScriptDetail,
  AutomationScriptListResponse,
  VssCatalogSnapshot,
  ChannelConfig,
  DbcDetail,
  DbcSignalDiscoveryResponse,
  DbcSignalSchema,
  DbcSummary,
  EngineStatusSnapshot,
  Ets2TelemetryStatus,
  HardwareInterfaceInfo,
  J1939DiagnosticsRequest,
  J1939DiagnosticsResponse,
  LogCompareResponse,
  LogFileMetadata,
  PdfReportRequest,
  RecordingReviewFramesResponse,
  RecordingReviewSignalsResponse,
  RecordingReviewSummary,
  RecordingTriggerConfig,
  RecordingTriggerState,
  TrafficAnalysisRequest,
  TrafficAnalysisResponse,
  ScriptRunResponse,
  ScriptValidateResponse,
  TransmitConfirmation,
  TransmitJobInfo,
  TransmitMessageDefinition,
  TransmitMessagePayload,
  UdsLogInspectRequest,
  UdsLogInspectResponse,
} from '../types';

declare global {
  interface Window {
    macvectorDesktop?: {
      apiBaseUrl?: string;
      openDbcDialog?: () => Promise<{ filename: string; content: string } | null>;
      saveDbcDialog?: (filename: string, content: string) => Promise<boolean>;
      saveSignalExport?: (defaultFilename: string, bytes: Uint8Array) => Promise<boolean>;
      onMenuCommand?: (cb: (command: string) => void) => () => void;
    };
  }
}

export function getApiBase(): string {
  if (window.macvectorDesktop?.apiBaseUrl) {
    return window.macvectorDesktop.apiBaseUrl;
  }
  const envUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (envUrl) return envUrl;
  return '';
}

export function getWsUrl(): string {
  const base = getApiBase();
  if (base.startsWith('http://') || base.startsWith('https://')) {
    return base.replace(/^http/, 'ws') + '/ws/stream';
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/stream`;
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ detail: res.statusText }));
    throw Object.assign(new Error(errBody.detail || `HTTP ${res.status}`), { status: res.status });
  }
  return res.json() as Promise<T>;
}

export const api = {
  loadSampleVss: () => apiJson<VssCatalogSnapshot>('/api/vss/load-sample', { method: 'POST' }),
  getVssSuggestions: () => apiJson<{ suggestions: Suggestion[] }>('/api/vss/suggestions'),
  getVssModel: () => apiJson<VssCatalogSnapshot>('/api/vss/model'),
  getHealth: () => apiJson<EngineStatusSnapshot & { status: string; uptime_s: number }>('/api/health'),
  getHardwareInterfaces: () => apiJson<HardwareInterfaceInfo[]>('/api/hardware/interfaces'),
  getChannels: () =>
    apiJson<{ configs: Record<string, ChannelConfig>; status: EngineStatusSnapshot }>('/api/channels'),
  saveChannel: (cfg: ChannelConfig) =>
    apiJson<{ config: ChannelConfig; status: EngineStatusSnapshot }>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(cfg),
    }),
  startMeasurement: () => apiJson<EngineStatusSnapshot>('/api/measurement/start', { method: 'POST' }),
  stopMeasurement: () => apiJson<EngineStatusSnapshot>('/api/measurement/stop', { method: 'POST' }),

  listDbcs: () => apiJson<DbcSummary[]>('/api/dbc'),
  getDbcDetail: (dbcId: string) => apiJson<DbcDetail>(`/api/dbc/${dbcId}`),
  loadSampleDbc: (sampleName: 'powertrain_ev' | 'j1939_heavy_duty', bindChannel?: string) =>
    apiJson<DbcDetail>('/api/dbc/load-sample', {
      method: 'POST',
      body: JSON.stringify({ sample_name: sampleName, bind_channel: bindChannel || null }),
    }),
  uploadDbcText: (filename: string, content: string, bindChannel?: string) =>
    apiJson<DbcDetail>('/api/dbc/upload-text', {
      method: 'POST',
      body: JSON.stringify({ filename, content, bind_channel: bindChannel || null }),
    }),
  deleteDbc: (dbcId: string) =>
    apiJson<{ status: string; dbc_id: string; channels: ChannelConfig[] }>(
      `/api/dbc/${encodeURIComponent(dbcId)}`,
      { method: 'DELETE' }
    ),
  updateSignal: (dbcId: string, frameId: number, existingName: string, payload: DbcSignalSchema) =>
    apiJson<DbcDetail>(
      `/api/dbc/${dbcId}/messages/${frameId}/signals/${encodeURIComponent(existingName)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),
  createSignal: (dbcId: string, frameId: number, payload: DbcSignalSchema) =>
    apiJson<DbcDetail>(`/api/dbc/${dbcId}/messages/${frameId}/signals`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  discoverSignals: (dbcId: string, frameId: number, channel: string, maxSamples = 256) =>
    apiJson<DbcSignalDiscoveryResponse>(
      `/api/dbc/${encodeURIComponent(dbcId)}/messages/${frameId}/discover?channel=${encodeURIComponent(channel)}&max_samples=${encodeURIComponent(String(maxSamples))}`
    ),
  exportDbcText: async (dbcId: string): Promise<string> => {
    const res = await fetch(`${getApiBase()}/api/dbc/${dbcId}/export`);
    if (!res.ok) throw new Error('Failed to export DBC');
    return res.text();
  },

  listTxJobs: () => apiJson<TransmitJobInfo[]>('/api/transmit/jobs'),
  listTxMessages: () => apiJson<TransmitMessageDefinition[]>('/api/transmit/messages'),
  createTxMessage: (payload: TransmitMessagePayload) =>
    apiJson<TransmitMessageDefinition>('/api/transmit/messages', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateTxMessage: (id: string, payload: TransmitMessagePayload) =>
    apiJson<TransmitMessageDefinition>(`/api/transmit/messages/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteTxMessage: (id: string) =>
    apiJson<{ removed: boolean }>(`/api/transmit/messages/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  /** Records the user's confirmation of one physical send. Sends nothing. */
  confirmTxMessage: (id: string) =>
    apiJson<TransmitConfirmation>(`/api/transmit/messages/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
    }),
  startTxMessage: (id: string, confirmationToken?: string) =>
    apiJson<TransmitJobInfo>(`/api/transmit/messages/${encodeURIComponent(id)}/start`, {
      method: 'POST',
      body: JSON.stringify({ confirmation_token: confirmationToken ?? null }),
    }),
  confirmTransmit: (payload: TransmitMessagePayload) =>
    apiJson<TransmitConfirmation>('/api/transmit/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  sendTransmit: (
    payload: TransmitMessagePayload & { job_id?: string; confirmation_token?: string }
  ) =>
    apiJson<TransmitJobInfo>('/api/transmit/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  stopTxJob: (jobId: string) =>
    apiJson<{ stopped: boolean; job_id: string }>(`/api/transmit/jobs/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    }),

  startLogging: (format: 'asc' | 'blf' | 'csv', filename?: string) =>
    apiJson<{ active: boolean; filename: string; format: string }>('/api/logging/start', {
      method: 'POST',
      body: JSON.stringify({ format, filename: filename || null }),
    }),
  stopLogging: () =>
    apiJson<{ active: boolean; filename: string; frame_count: number }>('/api/logging/stop', {
      method: 'POST',
    }),
  listLogFiles: () => apiJson<LogFileMetadata[]>('/api/logging/files'),
  uploadLogFile: async (file: File): Promise<{ filename: string; size_bytes: number }> => {
    const formData = new FormData();
    formData.append('file', file, file.name);
    const res = await fetch(`${getApiBase()}/api/logging/upload`, {
      method: 'POST',
      body: formData,
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ detail: res.statusText }));
      throw formatLogUploadHttpError(
        res.status,
        typeof errBody.detail === 'string' ? errBody.detail : undefined,
        file.name
      );
    }
    return res.json() as Promise<{ filename: string; size_bytes: number }>;
  },
  getLoggingTrigger: () => apiJson<RecordingTriggerState>('/api/logging/trigger'),
  saveLoggingTrigger: (payload: RecordingTriggerConfig) =>
    apiJson<RecordingTriggerState>('/api/logging/trigger', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  compareLogs: (files: [string, string]) =>
    apiJson<LogCompareResponse>('/api/logging/compare', {
      method: 'POST',
      body: JSON.stringify({ files }),
    }),
  analyzeTrafficLog: (payload: TrafficAnalysisRequest) =>
    apiJson<TrafficAnalysisResponse>('/api/logging/traffic/analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  analyzeJ1939Log: (payload: J1939DiagnosticsRequest) =>
    apiJson<J1939DiagnosticsResponse>('/api/logging/j1939/analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  inspectUdsLog: (payload: UdsLogInspectRequest) =>
    apiJson<UdsLogInspectResponse>('/api/logging/uds/inspect', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  openRecordingReview: (filename: string) =>
    apiJson<RecordingReviewSummary>('/api/logging/review/open', {
      method: 'POST',
      body: JSON.stringify({ filename }),
    }),
  getRecordingReviewFrames: (payload: {
    filename: string;
    time_s: number;
    limit?: number;
    before?: number;
    signal_keys?: string[];
    client_id?: string;
  }) =>
    apiJson<RecordingReviewFramesResponse>('/api/logging/review/frames', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getRecordingReviewSignals: (payload: {
    filename: string;
    signal_keys: string[];
    start_s?: number;
    end_s?: number;
    buckets?: number;
    client_id?: string;
  }) =>
    apiJson<RecordingReviewSignalsResponse>('/api/logging/review/signals', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  generatePdfReport: async (payload: PdfReportRequest): Promise<Uint8Array> => {
    const res = await fetch(`${getApiBase()}/api/logging/report/pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ detail: res.statusText }));
      throw new Error(
        typeof errBody.detail === 'string' && errBody.detail
          ? errBody.detail
          : `HTTP ${res.status}`
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  },
  startReplay: (filename: string, speed = 1.0, channelOverride?: string) =>
    apiJson<{ active: boolean; filename: string; total_frames: number }>('/api/replay/start', {
      method: 'POST',
      body: JSON.stringify({
        filename,
        speed,
        channel_override: channelOverride || null,
      }),
    }),
  stopReplay: () =>
    apiJson<{ active: boolean }>('/api/replay/stop', {
      method: 'POST',
    }),

  listScripts: () => apiJson<AutomationScriptListResponse>('/api/scripts'),
  getScript: (name: string) =>
    apiJson<AutomationScriptDetail>(`/api/scripts/${encodeURIComponent(name)}`),
  saveScript: (name: string, code: string) =>
    apiJson<AutomationScriptDetail>(`/api/scripts/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ code }),
    }),
  deleteScript: (name: string) =>
    apiJson<{ deleted: boolean; name: string }>(`/api/scripts/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  validateScript: (code: string) =>
    apiJson<ScriptValidateResponse>('/api/scripts/validate', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  runScript: (code: string, timeoutS = 5.0, logFilename?: string | null) =>
    apiJson<ScriptRunResponse>('/api/scripts/run', {
      method: 'POST',
      body: JSON.stringify({
        code,
        timeout_s: timeoutS,
        log_filename: logFilename || null,
      }),
    }),

  getEts2Status: (signal?: AbortSignal) =>
    apiJson<Ets2TelemetryStatus>('/api/ets2/status', signal ? { signal } : undefined),
  startEts2Receiver: (staleTimeoutS?: number) =>
    apiJson<Ets2TelemetryStatus>('/api/ets2/start', {
      method: 'POST',
      body: JSON.stringify(
        staleTimeoutS !== undefined ? { stale_timeout_s: staleTimeoutS } : {}
      ),
    }),
  stopEts2Receiver: () =>
    apiJson<Ets2TelemetryStatus>('/api/ets2/stop', {
      method: 'POST',
    }),
  resetEts2Receiver: () =>
    apiJson<Ets2TelemetryStatus>('/api/ets2/reset', {
      method: 'POST',
    }),
};
