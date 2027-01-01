import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  TransmitJobInfo,
  TransmitMessageDefinition,
} from '../types';
import {
  describeBusWarningOrTxError,
  formatJobDiagReason,
  getJobTxCounters,
  summarizeChannelConnection,
} from '../utils/hardwareDiagnostics';
import { startBlocker } from '../utils/txBatch';
import {
  formatCanFrameFormatBadge,
  formatCanIdHex,
  normalizeDisplayDataHex,
  resolveDefinitionDbcMessage,
} from '../utils/txMessageList';
import './TxMessages.css';

export interface RowRunOutcome {
  sentCount: number;
  attemptCount: number;
  failedCount: number;
  lastError: string | null;
  dataHex?: string;
}

export interface TxNotice {
  text: string;
  kind: 'info' | 'ok' | 'warn' | 'error';
}

interface TxMessageListProps {
  definitions: TransmitMessageDefinition[];
  /** Cyclic jobs started from the editor without saving them as a message. */
  unsavedJobs: TransmitJobInfo[];
  jobs: TransmitJobInfo[];
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  dbcDetails: Record<string, DbcDetail>;
  outcomes: Record<string, RowRunOutcome>;
  notice: TxNotice | null;
  selected: ReadonlySet<string>;
  onSelect: (ids: Set<string>) => void;
  editingId: string | null;
  starting: boolean;
  stopping: boolean;
  busyId: string | null;
  onNew: () => void;
  onStart: (ids: string[]) => void;
  onStop: (id: string, name: string) => void;
  onStopAll: () => void;
  onClearStopped: () => void;
  onEdit: (def: TransmitMessageDefinition) => void;
  onDuplicate: (def: TransmitMessageDefinition) => void;
  onRemove: (def: TransmitMessageDefinition) => void;
  onRename: (def: TransmitMessageDefinition, name: string) => Promise<void>;
  onChangePeriod: (def: TransmitMessageDefinition, period: string) => Promise<void>;
  onOpenBusConfig?: () => void;
}

export const NOT_PROOF_OF_RECEPTION =
  'Accepted by the driver is not proof that another device received it.';

/** Dim a button and say why, but keep it in the tab order so the reason can be read. */
const off = (reason: string | null | false) =>
  reason ? { 'aria-disabled': true, title: reason } : {};

interface InlineFieldProps {
  id: string;
  label: string;
  value: string;
  className?: string;
  numeric?: boolean;
  onSave: (value: string) => Promise<void>;
}

/** Text that can be edited in place. Enter or leaving the field saves, Escape restores. */
function InlineField({ id, label, value, className = '', numeric, onSave }: InlineFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const saving = useRef(false);

  const save = () => {
    if (saving.current || draft === null) return;
    if (draft.trim() === value) {
      setDraft(null);
      return;
    }
    saving.current = true;
    void onSave(draft.trim()).finally(() => {
      saving.current = false;
      setDraft(null);
    });
  };

  return (
    <input
      id={id}
      className={`tx-inline ${className}`}
      aria-label={label}
      title={`${draft ?? value}. Click to change.`}
      inputMode={numeric ? 'numeric' : undefined}
      maxLength={numeric ? 5 : 128}
      value={draft ?? value}
      onChange={(event) => {
        if (!saving.current) setDraft(event.target.value);
      }}
      onBlur={save}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') save();
        else if (event.key === 'Escape' && draft !== null) {
          event.stopPropagation();
          setDraft(null);
        }
      }}
    />
  );
}

function Counts({ outcome }: { outcome: RowRunOutcome | null }) {
  const show = (value?: number) => value ?? '—';
  return (
    <span title={NOT_PROOF_OF_RECEPTION}>
      {show(outcome?.attemptCount)} tried, {show(outcome?.sentCount)} accepted by the driver,{' '}
      {show(outcome?.failedCount)} failed
    </span>
  );
}

const outcomeOf = (job: TransmitJobInfo): RowRunOutcome => {
  const counts = getJobTxCounters(job);
  return {
    sentCount: counts.accepted,
    attemptCount: counts.attempts,
    failedCount: counts.failed,
    lastError: job.last_error ?? null,
    dataHex: job.data_hex,
  };
};

export function TxMessageList(props: TxMessageListProps) {
  const {
    definitions, unsavedJobs, jobs, channels, status, dbcDetails, outcomes, notice, selected, onSelect,
    editingId, starting, stopping, busyId,
  } = props;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const selectAll = useRef<HTMLInputElement>(null);

  const chosen = definitions.filter((def) => selected.has(def.id));
  const cyclic = chosen.filter((def) => def.periodic).length;
  const single = chosen.length - cyclic;
  const running = jobs.filter((job) => job.active).length;
  const partly = chosen.length > 0 && chosen.length < definitions.length;
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = partly;
  }, [partly]);

  // One line for the whole list instead of the same reason in every row.
  const connectionProblems = [
    ...new Set(
      definitions.map((def) =>
        summarizeChannelConnection(channels[def.channel], status, status.channels[def.channel]).reasonIfBlocked
      )
    ),
  ].filter(Boolean);

  const toggle = (set: ReadonlySet<string>, id: string) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };

  const selectionText = [
    cyclic > 0 && `starts ${cyclic} cyclic`,
    single > 0 && `sends ${single} once`,
  ].filter(Boolean).join(', ');

  return (
    <section className="panel tx-list" aria-labelledby="tx-message-list-heading">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title" id="tx-message-list-heading">
            Messages to send
          </h2>
          <span className="tx-help" id="tx-selection-summary">
            {selectionText || (definitions.length > 0 ? 'Select messages to start them together.' : '')}
          </span>
        </div>
        <div className="panel-toolbar">
          <button id="btn-tx-new-message" type="button" className="btn" onClick={props.onNew}>
            New message
          </button>
          <button
            id="btn-tx-start-selected"
            type="button"
            className="btn btn-start"
            aria-describedby="tx-selection-summary"
            title="Starts cyclic messages and sends the others once"
            {...off(!chosen.length ? 'Select at least one message first' : starting && 'Starting')}
            onClick={(event) => {
              // A double click must not send the single messages twice.
              if (chosen.length && !starting && event.detail < 2) props.onStart(chosen.map((def) => def.id));
            }}
          >
            {starting ? 'Starting…' : `Start selected (${chosen.length})`}
          </button>
          <button
            id="btn-tx-stop-all"
            type="button"
            className="btn btn-stop"
            title="Stop every cyclic message"
            {...off(stopping ? 'Stopping' : !running && !starting && 'No cyclic message is running')}
            onClick={() => {
              if (!stopping && (running || starting)) props.onStopAll();
            }}
          >
            {stopping ? 'Stopping…' : `Stop all (${running})`}
          </button>
        </div>
      </div>

      <div role="status" aria-live="polite" className={`tx-notice ${notice ? `tx-notice-${notice.kind}` : ''}`}>
        {notice?.text}
      </div>
      {connectionProblems.length > 0 && (
        <div className="tx-notice tx-notice-warn">
          <span>{connectionProblems.join(' ')}</span>
          {props.onOpenBusConfig && (
            <button type="button" className="btn btn-xs" onClick={props.onOpenBusConfig}>
              Bus settings
            </button>
          )}
        </div>
      )}

      <div className="tx-list-scroll">
        {definitions.length === 0 ? (
          <div className="tx-empty">
            <ol>
              <li>
                <strong>Add a message.</strong> Choose its channel, ID and data.
              </li>
              <li>
                <strong>Choose a cycle.</strong> Repeat it every few milliseconds, or send it once.
              </li>
              <li>
                <strong>Start.</strong> Start one message, or select several and start them together.
              </li>
            </ol>
            <button id="btn-tx-add-first" type="button" className="btn btn-primary" onClick={props.onNew}>
              Add a message
            </button>
            <p className="tx-help">Nothing is sent until you press Start or Send.</p>
          </div>
        ) : (
          <table className="data-table tx-table" aria-labelledby="tx-message-list-heading">
            <thead>
              <tr>
                <th scope="col" className="tx-col-check">
                  <input
                    ref={selectAll}
                    id="chk-tx-select-all"
                    type="checkbox"
                    aria-label="Select all messages"
                    checked={chosen.length === definitions.length}
                    onChange={(event) =>
                      onSelect(new Set(event.target.checked ? definitions.map((def) => def.id) : []))
                    }
                  />
                </th>
                <th scope="col">Name</th>
                <th scope="col" className="tx-col-id">ID</th>
                <th scope="col" className="tx-col-channel">Channel</th>
                <th scope="col" className="tx-col-cycle">Cycle</th>
                <th scope="col" className="tx-col-data">Data</th>
                <th scope="col" className="tx-col-state">State</th>
                <th scope="col" className="tx-col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {definitions.map((def) => {
                const channel = channels[def.channel];
                const job = jobs.find((item) => item.job_id === def.id) ?? null;
                const active = Boolean(job?.active);
                const outcome = job ? outcomeOf(job) : outcomes[def.id] ?? null;
                const blocker = active ? null : startBlocker(def, { channels, status, jobs });
                const stats = status.channels[def.channel];
                const warning = active
                  ? describeBusWarningOrTxError(stats?.bus_warning, stats?.last_tx_error)
                  : null;
                // Without a job the start itself failed, so "Stopped" would be wrong.
                const error =
                  (job ? formatJobDiagReason(outcome?.lastError, active) : outcome?.lastError) || warning?.headline || null;
                const busy = busyId === def.id;
                const open = expanded.has(def.id);
                const locked = active ? 'Stop this message first' : busy && 'Please wait';
                const idHex = def.id_hex || formatCanIdHex(def.arbitration_id, Boolean(def.is_extended));
                const data = normalizeDisplayDataHex(job?.data_hex || def.data_hex);
                const { dbc, message } = resolveDefinitionDbcMessage(def, dbcDetails);
                const [state, stateClass] = active
                  ? ['Running', 'running']
                  : outcome?.lastError
                    ? ['Failed', 'failed']
                    : blocker
                      ? ['Not ready', 'blocked']
                      : outcome?.sentCount && !def.periodic
                        ? ['Sent', 'ready']
                        : ['Ready', 'ready'];

                return (
                  <Fragment key={def.id}>
                    <tr id={`tx-msg-row-${def.id}`} className={editingId === def.id ? 'row-selected' : undefined}>
                      <td>
                        <input
                          id={`chk-tx-row-${def.id}`}
                          type="checkbox"
                          aria-label={`Select ${def.name}`}
                          checked={selected.has(def.id)}
                          onChange={() => onSelect(toggle(selected, def.id))}
                        />
                      </td>
                      <td>
                        {active || busy ? (
                          <span className="tx-fixed" title={def.name}>{def.name}</span>
                        ) : (
                          <InlineField
                            id={`inp-tx-row-name-${def.id}`}
                            label={`Name of ${def.name}`}
                            value={def.name}
                            onSave={(name) => props.onRename(def, name)}
                          />
                        )}
                      </td>
                      <td className="mono">{idHex}</td>
                      <td className="mono">{def.channel}</td>
                      <td>
                        {!def.periodic ? (
                          <span className="tx-fixed">Once</span>
                        ) : active || busy ? (
                          <span className="tx-fixed mono">{def.period_ms} ms</span>
                        ) : (
                          <span className="tx-cycle">
                            <InlineField
                              id={`inp-tx-row-period-${def.id}`}
                              label={`Cycle time of ${def.name} in milliseconds`}
                              className="mono"
                              numeric
                              value={String(def.period_ms)}
                              onSave={(period) => props.onChangePeriod(def, period)}
                            />
                            ms
                          </span>
                        )}
                      </td>
                      <td className="mono tx-col-data" title={data}>{data || 'no data'}</td>
                      <td>
                        <span className={`tx-state tx-state-${stateClass}`} title={blocker ?? error ?? undefined}>
                          {state}
                        </span>
                      </td>
                      <td>
                        <div className="tx-actions">
                          {active ? (
                            <button
                              id={`btn-tx-row-stop-${def.id}`}
                              type="button"
                              className="btn btn-stop btn-xs tx-run"
                              aria-label={`Stop ${def.name}`}
                              {...off(busy && 'Stopping')}
                              onClick={() => {
                                if (!busy) props.onStop(def.id, def.name);
                              }}
                            >
                              Stop
                            </button>
                          ) : (
                            <button
                              id={`btn-tx-row-${def.periodic ? 'start' : 'send'}-${def.id}`}
                              type="button"
                              className="btn btn-start btn-xs tx-run"
                              aria-label={`${def.periodic ? 'Start' : 'Send'} ${def.name}${def.periodic ? '' : ' once'}`}
                              {...off(blocker ?? ((busy || starting) && 'Please wait'))}
                              onClick={(event) => {
                                // The second click of a double click on Stop must not start it again.
                                if (!busy && !starting && event.detail < 2) props.onStart([def.id]);
                              }}
                            >
                              {def.periodic ? 'Start' : 'Send once'}
                            </button>
                          )}
                          <button
                            id={`btn-tx-row-edit-${def.id}`}
                            type="button"
                            className="btn btn-xs"
                            aria-label={`Edit ${def.name}`}
                            {...off(locked)}
                            onClick={() => {
                              if (!locked) props.onEdit(def);
                            }}
                          >
                            Edit
                          </button>
                          <button
                            id={`btn-tx-row-more-${def.id}`}
                            type="button"
                            className="btn btn-xs"
                            aria-expanded={open}
                            aria-controls={`tx-detail-${def.id}`}
                            aria-label={`More about ${def.name}`}
                            onClick={() => setExpanded(toggle(expanded, def.id))}
                          >
                            {open ? 'Less' : 'More'}
                          </button>
                        </div>
                      </td>
                    </tr>
                    {error && (
                      <tr className="tx-error-row">
                        <td colSpan={8} title={error}>{error}</td>
                      </tr>
                    )}
                    {open && (
                      <tr id={`tx-detail-${def.id}`} className="tx-detail-row">
                        <td colSpan={8}>
                          <dl>
                            <dt>Data</dt>
                            <dd className="mono">{data || 'no data'}</dd>
                            <dt>Format</dt>
                            <dd>{formatCanFrameFormatBadge(Boolean(def.is_extended), Boolean(def.is_fd))}</dd>
                            <dt>Source</dt>
                            <dd>
                              {def.mode === 'signals'
                                ? `${dbc?.filename ?? `${def.dbc_id} (not loaded)`}${message ? `, ${message.name}` : ''}`
                                : 'Raw data'}
                            </dd>
                            <dt>Connection</dt>
                            <dd className="mono">
                              {channel
                                ? `${channel.interface}:${channel.hardware_channel || '—'}, ${Math.round(channel.bitrate / 1000)} kbit/s`
                                : '—'}
                            </dd>
                            <dt>Counts</dt>
                            <dd><Counts outcome={outcome} /></dd>
                            {def.mode === 'signals' && (
                              <>
                                <dt>Signals</dt>
                                <dd className="mono">
                                  {Object.entries(def.signal_values ?? {}).map(([name, value]) => `${name}=${value}`).join(', ') || '—'}
                                </dd>
                              </>
                            )}
                            {(blocker || warning) && (
                              <>
                                <dt>{blocker ? 'Not ready' : 'Bus'}</dt>
                                <dd>{blocker ?? warning?.guidance}</dd>
                              </>
                            )}
                            {error && (
                              <>
                                <dt>Problem</dt>
                                <dd>{error}</dd>
                              </>
                            )}
                          </dl>
                          <p className="tx-help">{NOT_PROOF_OF_RECEPTION}</p>
                          <div className="tx-actions">
                            <button
                              id={`btn-tx-row-duplicate-${def.id}`}
                              type="button"
                              className="btn btn-xs"
                              onClick={() => props.onDuplicate(def)}
                            >
                              Duplicate
                            </button>
                            <button
                              id={`btn-tx-row-delete-${def.id}`}
                              type="button"
                              className="btn btn-xs btn-danger-ghost"
                              {...off(locked)}
                              onClick={() => {
                                if (!locked) props.onRemove(def);
                              }}
                            >
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}

        {unsavedJobs.length > 0 && (
          <div className="tx-unsaved">
            <div className="tx-unsaved-head">
              <h3 className="section-heading">Started without saving ({unsavedJobs.length})</h3>
              {unsavedJobs.some((job) => !job.active) && (
                <button id="btn-tx-clear-stopped" type="button" className="btn btn-xs" onClick={props.onClearStopped}>
                  Clear stopped
                </button>
              )}
            </div>
            <ul>
              {unsavedJobs.map((job) => {
                const error = formatJobDiagReason(job.last_error, job.active);
                const name = job.message_name || job.id_hex;
                return (
                  <li key={job.job_id}>
                    <span className="mono">
                      {job.channel} {job.id_hex} every {job.period_ms} ms
                    </span>
                    <span className="mono tx-unsaved-data" title={job.data_hex}>{job.data_hex || 'no data'}</span>
                    <span className={`tx-state tx-state-${job.active ? 'running' : 'failed'}`}>
                      {job.active ? 'Running' : 'Stopped'}
                    </span>
                    <button
                      id={`btn-stop-tx-${job.job_id}`}
                      type="button"
                      className={`btn btn-xs ${job.active ? 'btn-stop' : ''}`}
                      aria-label={`${job.active ? 'Stop' : 'Dismiss'} ${name}`}
                      onClick={() => props.onStop(job.job_id, name)}
                    >
                      {job.active ? 'Stop' : 'Dismiss'}
                    </button>
                    <span className="tx-help"><Counts outcome={outcomeOf(job)} /></span>
                    {error && <span className="tx-unsaved-error">{error}</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
