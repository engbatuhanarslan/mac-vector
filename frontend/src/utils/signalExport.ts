import type { SignalSamplePoint } from '../types';

export interface ExportableSignalMeta {
  key: string;
  label?: string;
  unit: string;
}

export interface SaveSignalExportResult {
  saved: boolean;
  cancelled: boolean;
  method: 'desktop' | 'browser';
}

export function splitSignalKeyIdentity(key: string): {
  channel: string;
  message: string;
  signal: string;
} {
  if (key.startsWith('MATH.')) {
    const rest = key.slice(5);
    return {
      channel: 'MATH',
      message: 'Derived',
      signal: rest || key,
    };
  }
  const parts = key.split('.');
  if (parts.length >= 3) {
    return {
      channel: parts[0],
      message: parts.slice(1, -1).join('.'),
      signal: parts[parts.length - 1],
    };
  }
  if (parts.length === 2) {
    return {
      channel: parts[0],
      message: '',
      signal: parts[1],
    };
  }
  return {
    channel: '',
    message: '',
    signal: key,
  };
}

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Formats plotted signal time-series samples as CSV with explicit relative time and full signal identity.
 */
export function buildPlottedSignalsCsv(
  signals: readonly ExportableSignalMeta[],
  buffers: ReadonlyMap<string, readonly SignalSamplePoint[]>,
  options: {
    tMin?: number | null;
    tMax?: number | null;
  } = {}
): string {
  const header = [
    'rel_time_s',
    'signal_key',
    'channel',
    'message',
    'signal',
    'value',
    'unit',
  ].join(',');

  const rows: { t: number; line: string }[] = [];
  const hasMin = typeof options.tMin === 'number' && Number.isFinite(options.tMin);
  const hasMax = typeof options.tMax === 'number' && Number.isFinite(options.tMax);

  for (const sig of signals) {
    const pts = buffers.get(sig.key) ?? [];
    const id = splitSignalKeyIdentity(sig.key);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!Number.isFinite(p.t) || !Number.isFinite(p.v)) continue;
      if (hasMin && p.t < (options.tMin as number)) continue;
      if (hasMax && p.t > (options.tMax as number)) continue;
      const line = [
        p.t.toFixed(6),
        escapeCsvCell(sig.key),
        escapeCsvCell(id.channel),
        escapeCsvCell(id.message),
        escapeCsvCell(id.signal),
        String(p.v),
        escapeCsvCell(sig.unit || ''),
      ].join(',');
      rows.push({ t: p.t, line });
    }
  }

  rows.sort((a, b) => a.t - b.t);
  return [header, ...rows.map((r) => r.line)].join('\n');
}

export function encodeUtf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) {
    throw new Error('Invalid PNG data URL.');
  }
  const base64 = dataUrl.slice(commaIdx + 1);
  if (typeof atob === 'function') {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const buf = (globalThis as unknown as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (buf) {
    return new Uint8Array(buf.from(base64, 'base64'));
  }
  throw new Error('Base64 decoder unavailable in this environment.');
}

export async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (blob) {
      const ab = await blob.arrayBuffer();
      return new Uint8Array(ab);
    }
  }
  return dataUrlToBytes(canvas.toDataURL('image/png'));
}

export interface SaveSignalExportEnv {
  desktopSave?: ((defaultFilename: string, bytes: Uint8Array) => Promise<boolean>) | undefined;
  browserTriggerDownload?: (defaultFilename: string, bytes: Uint8Array, mimeType: string) => void;
}

export function triggerBrowserByteDownload(
  defaultFilename: string,
  bytes: Uint8Array,
  mimeType: string
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('Browser download is unavailable outside a DOM environment.');
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultFilename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Saves exported signal bytes via `window.macvectorDesktop.saveSignalExport` when available,
 * respecting user cancel (`false`) and surfacing errors, or falls back to browser download when absent.
 */
export async function saveExportBytes(
  defaultFilename: string,
  bytes: Uint8Array,
  mimeType: string,
  env?: SaveSignalExportEnv
): Promise<SaveSignalExportResult> {
  const desktopFn =
    env && 'desktopSave' in env
      ? env.desktopSave
      : typeof window !== 'undefined'
      ? window.macvectorDesktop?.saveSignalExport
      : undefined;

  if (typeof desktopFn === 'function') {
    const ok = await desktopFn(defaultFilename, bytes);
    return {
      saved: Boolean(ok),
      cancelled: !ok,
      method: 'desktop',
    };
  }

  const fallback = env?.browserTriggerDownload ?? triggerBrowserByteDownload;
  fallback(defaultFilename, bytes, mimeType);
  return {
    saved: true,
    cancelled: false,
    method: 'browser',
  };
}
