import type {
  ChannelConfig,
  EngineStatusSnapshot,
  TransmitConfirmation,
  TransmitJobInfo,
  TransmitMessageDefinition,
  TransmitMessagePayload,
} from '../types';
import { isPhysicalHardwareInterface, summarizeChannelConnection } from './hardwareDiagnostics';
import { buildRowPhysicalConfirmToken, findConflictingActiveJob } from './txMessageList';

/** What the screen knows when the user starts messages. */
export interface TxSnapshot {
  definitions: TransmitMessageDefinition[];
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  jobs: TransmitJobInfo[];
}

export interface TxPlanItem {
  def: TransmitMessageDefinition;
  channel: ChannelConfig;
  physical: boolean;
  /** Everything the user sees and confirms: the message, its schedule and the connection. */
  signature: string;
}

export interface TxProblem {
  id: string;
  name: string;
  reason: string;
}

export interface TxStartPlan {
  items: TxPlanItem[];
  skipped: TxProblem[];
}

export interface TxStartResult {
  started: number;
  sentOnce: number;
  failed: TxProblem[];
  skipped: TxProblem[];
}

export interface TxStopResult {
  stopped: number;
  failed: TxProblem[];
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function signatureOf(
  def: TransmitMessageDefinition | undefined,
  channels: Record<string, ChannelConfig>,
  status: EngineStatusSnapshot
): string | null {
  if (!def) return null;
  const connection = buildRowPhysicalConfirmToken(
    def,
    channels[def.channel],
    status,
    status.channels[def.channel]
  );
  return connection && JSON.stringify([def.name, connection]);
}

/** Why a saved message cannot start now, or null when it can. */
export function startBlocker(
  def: TransmitMessageDefinition,
  { channels, status, jobs }: Omit<TxSnapshot, 'definitions'>
): string | null {
  if (jobs.some((job) => job.active && job.job_id === def.id)) return 'already running';
  const connection = summarizeChannelConnection(
    channels[def.channel],
    status,
    status.channels[def.channel]
  );
  if (!connection.canTransmit) {
    return connection.reasonIfBlocked || `${def.channel} is not ready`;
  }
  const conflict = def.periodic
    ? findConflictingActiveJob({ ...def, excludeJobId: def.id }, jobs)
    : null;
  return conflict
    ? `${conflict.id_hex} is already sent every ${conflict.period_ms} ms on ${def.channel}`
    : null;
}

/** Split the chosen messages into those that can start and those that cannot, in list order. */
export function planStart(ids: Iterable<string>, snapshot: TxSnapshot): TxStartPlan {
  const chosen = new Set(ids);
  const plan: TxStartPlan = { items: [], skipped: [] };
  const jobs = [...snapshot.jobs];
  for (const def of snapshot.definitions) {
    if (!chosen.has(def.id)) continue;
    const reason = startBlocker(def, { ...snapshot, jobs });
    const signature = signatureOf(def, snapshot.channels, snapshot.status);
    if (reason || !signature) {
      plan.skipped.push({ id: def.id, name: def.name, reason: reason ?? 'not ready' });
      continue;
    }
    const channel = snapshot.channels[def.channel];
    plan.items.push({ def, channel, physical: isPhysicalHardwareInterface(channel.interface), signature });
    if (def.periodic) {
      // Two chosen messages with the same ID must not both start.
      jobs.push({
        job_id: def.id,
        channel: def.channel,
        arbitration_id: def.arbitration_id,
        id_hex: def.id_hex || `0x${def.arbitration_id.toString(16).toUpperCase()}`,
        is_extended: Boolean(def.is_extended),
        is_fd: Boolean(def.is_fd),
        periodic: true,
        period_ms: def.period_ms,
        data_hex: def.data_hex ?? '',
        active: true,
        sent_count: 0,
      });
    }
  }
  return plan;
}

export const needsConfirmation = (plan: TxStartPlan) => plan.items.some((item) => item.physical);

/** Changes when anything in an open confirmation dialog is no longer what the user is reading. */
export const planSignature = (plan: TxStartPlan) =>
  JSON.stringify([plan.items.map((item) => item.signature), plan.skipped.map((item) => item.id)]);

export interface TxStartCalls {
  /** Messages and connections as the backend has them now. */
  readCurrent: () => Promise<Pick<TxSnapshot, 'definitions' | 'channels' | 'status'>>;
  confirm: (id: string) => Promise<TransmitConfirmation>;
  start: (id: string, token?: string) => Promise<TransmitJobInfo>;
  isCancelled: () => boolean;
  onStarted?: (def: TransmitMessageDefinition, job: TransmitJobInfo) => void;
  onFailed?: (def: TransmitMessageDefinition, reason: string) => void;
}

/**
 * Start the planned messages one after the other and keep going after a failure.
 * Call it only from the user's own click. For physical channels that click is the confirmation of
 * the listed messages, and each message gets its own single-use token just before its start.
 */
export async function runStart(plan: TxStartPlan, calls: TxStartCalls): Promise<TxStartResult> {
  const result: TxStartResult = { started: 0, sentOnce: 0, failed: [], skipped: [...plan.skipped] };
  for (const { def, physical, signature } of plan.items) {
    const cancelled = () => {
      if (!calls.isCancelled()) return false;
      result.skipped.push({ id: def.id, name: def.name, reason: 'you stopped before it started' });
      return true;
    };
    if (cancelled()) continue;
    try {
      let token: string | undefined;
      if (physical) {
        // The backend confirms whatever is saved now, so check that it is still what the user read.
        const current = await calls.readCurrent();
        const now = current.definitions.find((item) => item.id === def.id);
        if (signatureOf(now, current.channels, current.status) !== signature) {
          throw new Error('the message or its connection changed after you confirmed it, so it was not sent');
        }
        if (cancelled()) continue;
        token = (await calls.confirm(def.id)).confirmation_token;
        if (cancelled()) continue;
      }
      const job = await calls.start(def.id, token);
      calls.onStarted?.(def, job);
      const wrote = !job.last_error && !job.failed_count;
      if (def.periodic ? job.active : wrote) {
        if (def.periodic) result.started += 1;
        else result.sentOnce += 1;
      } else {
        result.failed.push({ id: def.id, name: def.name, reason: job.last_error || 'the driver did not accept it' });
      }
    } catch (error) {
      const reason = errorText(error);
      result.failed.push({ id: def.id, name: def.name, reason });
      calls.onFailed?.(def, reason);
    }
  }
  return result;
}

/** Stop every given job. One failure does not hide or prevent the others. */
export async function runStop(
  jobs: { id: string; name: string }[],
  stop: (id: string) => Promise<unknown>
): Promise<TxStopResult> {
  const settled = await Promise.allSettled(jobs.map(async (job) => stop(job.id)));
  const result: TxStopResult = { stopped: 0, failed: [] };
  settled.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') result.stopped += 1;
    else result.failed.push({ ...jobs[index], reason: errorText(outcome.reason) });
  });
  return result;
}

/** "Fan, Lamp, already running; Door, CAN2 is disabled": one reason is not repeated for each name. */
function listProblems(problems: TxProblem[]): string {
  const names = new Map<string, string[]>();
  for (const { name, reason } of problems) {
    const text = reason.trim().replace(/\.$/, '');
    names.set(text, [...(names.get(text) ?? []), name]);
  }
  return [...names].map(([reason, group]) => `${group.join(', ')}, ${reason}`).join('; ');
}

export interface TxSummary {
  text: string;
  kind: 'ok' | 'warn' | 'error';
}

function summarize(done: string[], failed: TxProblem[], skipped: TxProblem[], nothing: string): TxSummary {
  const parts = done.length ? [...done] : failed.length || skipped.length ? [nothing] : [];
  if (failed.length) parts.push(`${failed.length} failed: ${listProblems(failed)}`);
  let text = parts.join(', ') || nothing;
  if (skipped.length) text += `. ${skipped.length} skipped: ${listProblems(skipped)}`;
  return {
    text: `${text}.`,
    kind: failed.length ? (done.length ? 'warn' : 'error') : done.length && !skipped.length ? 'ok' : 'warn',
  };
}

export function summarizeStart({ started, sentOnce, failed, skipped }: TxStartResult): TxSummary {
  const done = [];
  if (started) done.push(`${started} started`);
  if (sentOnce) done.push(`${sentOnce} sent once`);
  return summarize(done, failed, skipped, '0 started');
}

export function summarizeStop({ stopped, failed }: TxStopResult): TxSummary {
  return summarize(stopped ? [`${stopped} stopped`] : [], failed, [], '0 stopped');
}

/** The editable part of a saved message, for saving it again with changes. */
export function toDraft(
  def: TransmitMessageDefinition,
  changes: Partial<Pick<TransmitMessagePayload, 'name' | 'period_ms'>> = {}
): TransmitMessagePayload {
  return {
    name: def.name,
    channel: def.channel,
    arbitration_id: def.arbitration_id,
    is_extended: Boolean(def.is_extended),
    is_fd: Boolean(def.is_fd),
    periodic: def.periodic,
    period_ms: def.period_ms,
    mode: def.mode,
    ...(def.mode === 'signals'
      ? { dbc_id: def.dbc_id ?? undefined, signal_values: { ...def.signal_values } }
      : { data_hex: def.data_hex ?? '' }),
    ...changes,
  };
}

const MAX_NAME = 128; // TxMessageDraft in backend/macvector/models.py

export function duplicateDraft(
  def: TransmitMessageDefinition,
  definitions: TransmitMessageDefinition[]
): TransmitMessagePayload {
  const taken = new Set(definitions.map((item) => item.name));
  for (let count = 1; ; count += 1) {
    const suffix = count === 1 ? ' copy' : ` copy ${count}`;
    const name = def.name.slice(0, MAX_NAME - suffix.length) + suffix;
    if (!taken.has(name)) return toDraft(def, { name });
  }
}

export function parsePeriodMs(text: string): number | null {
  const value = Number(text.trim());
  return text.trim() && Number.isInteger(value) && value >= 10 && value <= 60000 ? value : null;
}
