import React from 'react';
import type {
  ChannelConfig,
  DbcSignalDiscoveryResponse,
  DbcSignalSchema,
  DiscoveredSignalCandidate,
} from '../types';

export function pickDefaultDiscoveryChannel(
  channels: ChannelConfig[],
  boundChannels: string[]
): string {
  for (const boundId of boundChannels) {
    if (channels.some((ch) => ch.id === boundId)) {
      return boundId;
    }
  }
  const firstEnabled = channels.find((ch) => ch.enabled);
  if (firstEnabled) return firstEnabled.id;
  return channels[0]?.id ?? '';
}

export function buildDiscoveryContextKey(
  dbcId: string,
  frameId: number | null,
  channel: string,
  signals: DbcSignalSchema[]
): string {
  const sigSummary = signals
    .map((s) => `${s.name}:${s.start_bit}:${s.length}:${s.byte_order}:${s.is_multiplexer ? 'M' : (s.multiplexer_ids || []).join(',')}`)
    .join('|');
  return `${dbcId}::${frameId ?? 'none'}::${channel}::${sigSummary}`;
}

export function isDiscoveryResultStale(
  result: DbcSignalDiscoveryResponse | null,
  expected: { dbcId: string; frameId: number | null; channel: string }
): boolean {
  if (!result) return false;
  return (
    result.dbc_id !== expected.dbcId ||
    result.frame_id !== expected.frameId ||
    result.channel !== expected.channel
  );
}

export function buildCandidateDraft(candidate: DiscoveredSignalCandidate): DbcSignalSchema {
  const d = candidate.default_draft;
  return {
    name: d.name || candidate.suggested_name,
    start_bit: d.start_bit,
    length: d.length,
    byte_order: d.byte_order || 'little_endian',
    value_type: d.value_type || 'unsigned',
    scale: d.scale ?? 1,
    offset: d.offset ?? 0,
    minimum: d.minimum ?? null,
    maximum: d.maximum ?? null,
    unit: d.unit ?? '',
    receivers: [...(d.receivers || [])],
    is_multiplexer: false,
    multiplexer_ids: null,
    multiplexer_signal: null,
    spn: null,
    choices: null,
    comment: d.comment ?? '',
  };
}

export interface SignalDiscoveryPanelProps {
  channels: ChannelConfig[];
  selectedChannel: string;
  onSelectChannel: (channel: string) => void;
  messageName: string;
  idHex: string;
  loading: boolean;
  error: string | null;
  result: DbcSignalDiscoveryResponse | null;
  activeCandidateId: string | null;
  onScan: () => void;
  onClear: () => void;
  onReviewCandidate: (candidate: DiscoveredSignalCandidate) => void;
}

export const SignalDiscoveryPanel: React.FC<SignalDiscoveryPanelProps> = ({
  channels,
  selectedChannel,
  onSelectChannel,
  messageName,
  idHex,
  loading,
  error,
  result,
  activeCandidateId,
  onScan,
  onClear,
  onReviewCandidate,
}) => {
  const totalExcluded = result
    ? result.excluded_counts.tx +
      result.excluded_counts.wrong_format +
      result.excluded_counts.synthetic_or_invalid +
      result.excluded_counts.mismatched_length
    : 0;

  return (
    <section
      className="candb-discovery-card"
      aria-label="Observed RX Signal Discovery"
    >
      <div className="candb-discovery-header">
        <div>
          <div className="text-xs candb-discovery-title">
            Observed RX Signal Discovery — {messageName}{' '}
            <span className="mono">({idHex})</span>
          </div>
          <div className="text-xs candb-discovery-subtitle">
            Read-only scan of recent matching RX frames for changing unassigned bit ranges.
          </div>
        </div>

        <div className="candb-discovery-controls">
          <select
            id="sel-discovery-channel"
            name="discovery_channel"
            aria-label="Discovery Channel"
            className="select"
            value={selectedChannel}
            disabled={channels.length === 0 || loading}
            onChange={(e) => onSelectChannel(e.target.value)}
          >
            {channels.length === 0 ? (
              <option value="">No channel</option>
            ) : (
              channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.id} ({ch.interface})
                </option>
              ))
            )}
          </select>

          <button
            id="btn-candb-discover"
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!selectedChannel || loading}
            onClick={onScan}
          >
            {loading ? 'Scanning...' : 'Scan RX Frames'}
          </button>

          {(result || error) && (
            <button
              id="btn-candb-discover-clear"
              type="button"
              className="btn btn-xs"
              onClick={onClear}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="text-xs candb-discovery-error">
          {error}
        </div>
      )}

      {!result && !error && !loading && (
        <div className="text-xs candb-discovery-hint">
          Select a channel and click <strong>Scan RX Frames</strong> to inspect bounded recent RX
          frames for unassigned changing bits. Existing signals are preserved and nothing is saved
          until you apply changes in the Signal Editor.
        </div>
      )}

      {result && (
        <div className="candb-discovery-body">
          <div className="candb-discovery-meta">
            <span className="badge mono">
              Samples: {result.sample_count} / {result.max_samples}
            </span>
            <span className="badge mono">
              Covered: {result.covered_bit_count} / {result.total_bits} bits
            </span>
            <span className="badge mono">
              Unassigned: {result.unassigned_bit_count} bits
            </span>
            {result.is_multiplexed && (
              <span className="badge badge-amber mono">Multiplexed</span>
            )}
            {totalExcluded > 0 && (
              <span
                className="badge mono"
                title={`Excluded on ${result.channel}: ${result.excluded_counts.tx} Tx, ${result.excluded_counts.wrong_format} format mismatch, ${result.excluded_counts.synthetic_or_invalid} synthetic/invalid, ${result.excluded_counts.mismatched_length} length mismatch`}
              >
                Excluded: {totalExcluded}
              </span>
            )}
          </div>

          <div className="text-xs candb-discovery-status">{result.message}</div>

          {result.warnings.length > 0 && (
            <div className="text-xs candb-discovery-warnings">
              {result.warnings.map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          )}

          {result.candidates.length > 0 && (
            <div className="candb-discovery-list">
              {result.candidates.map((cand) => {
                const isActive = activeCandidateId === cand.id;
                const bitRange =
                  cand.length === 1
                    ? `Bit ${cand.start_bit}`
                    : `Bits ${cand.start_bit}..${cand.end_bit}`;
                const byteRange =
                  cand.byte_span.length === 1
                    ? `Byte ${cand.byte_span[0]}`
                    : `Bytes ${cand.byte_span[0]}..${cand.byte_span[cand.byte_span.length - 1]}`;
                return (
                  <div
                    key={cand.id}
                    className={`candb-discovery-item ${isActive ? 'is-active' : ''}`}
                  >
                    <div className="candb-discovery-item-main">
                      <div className="candb-discovery-item-head">
                        <strong className="mono">{cand.suggested_name}</strong>
                        <span className="badge mono">{bitRange}</span>
                        <span className="badge mono">
                          {byteRange} · {cand.length}b
                        </span>
                        <span className="badge mono">
                          {cand.transition_count} changes · {cand.unique_value_count} vals
                        </span>
                      </div>
                      <div className="text-xs candb-discovery-evidence">
                        {cand.evidence_summary}
                      </div>
                    </div>

                    <button
                      id={`btn-review-candidate-${cand.id}`}
                      type="button"
                      className={`btn btn-xs ${isActive ? 'btn-primary' : ''}`}
                      onClick={() => onReviewCandidate(cand)}
                    >
                      {isActive ? 'In Editor' : 'Review in Editor'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
