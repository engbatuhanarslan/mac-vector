import type { CanFrameRecord } from '../types';

export type SignalBreachDirection = 'high' | 'low';

export interface SignalLimitRule {
  key: string;
  enabled: boolean;
  min: number | null;
  max: number | null;
}

export interface SignalLimitState {
  key: string;
  breached: boolean;
  direction: SignalBreachDirection | null;
  value: number | null;
  threshold: number | null;
  breachedSinceMs: number | null;
  transientBreach?: boolean;
  transientDirection?: SignalBreachDirection | null;
  transientPeakValue?: number | null;
  transientThreshold?: number | null;
  transientUntilMs?: number | null;
}

export interface SignalLimitEvaluationInput {
  rules: Readonly<Record<string, SignalLimitRule>>;
  latestValues?: ReadonlyMap<string, number | null>;
  sampleBatches?: ReadonlyMap<string, readonly number[]>;
  prevStates: Readonly<Record<string, SignalLimitState>>;
  nowMs: number;
  muted: boolean;
  lastBeepAtMs: number;
  beepCooldownMs?: number;
  transientHoldMs?: number;
}

export interface SignalLimitEvaluationResult {
  states: Record<string, SignalLimitState>;
  activeBreaches: SignalLimitState[];
  visibleAlerts: SignalLimitState[];
  newlyBreachedKeys: string[];
  recoveredKeys: string[];
  shouldPlaySound: boolean;
  nextLastBeepAtMs: number;
}

export const DEFAULT_ALARM_BEEP_COOLDOWN_MS = 2500;
export const DEFAULT_TRANSIENT_BREACH_HOLD_MS = 4000;

export function validateSignalLimitBounds(
  min: number | null,
  max: number | null
): string | null {
  if (min !== null && !Number.isFinite(min)) return 'Min limit must be a finite number.';
  if (max !== null && !Number.isFinite(max)) return 'Max limit must be a finite number.';
  if (min !== null && max !== null && min >= max) {
    return 'Min limit must be strictly less than Max limit.';
  }
  return null;
}

export function checkSingleSignalLimit(
  rule: SignalLimitRule | undefined,
  value: number | null | undefined
): { breached: boolean; direction: SignalBreachDirection | null; threshold: number | null } {
  if (!rule || !rule.enabled || typeof value !== 'number' || !Number.isFinite(value)) {
    return { breached: false, direction: null, threshold: null };
  }
  // Never fire alarms on invalid min >= max configurations
  if (validateSignalLimitBounds(rule.min, rule.max) !== null) {
    return { breached: false, direction: null, threshold: null };
  }
  if (typeof rule.max === 'number' && Number.isFinite(rule.max) && value > rule.max) {
    return { breached: true, direction: 'high', threshold: rule.max };
  }
  if (typeof rule.min === 'number' && Number.isFinite(rule.min) && value < rule.min) {
    return { breached: true, direction: 'low', threshold: rule.min };
  }
  return { breached: false, direction: null, threshold: null };
}

/**
 * Extracts finite numeric samples per `channel.message.signal` key from an incoming frame batch,
 * ignoring historical WebSocket snapshots (`packetType === 'snapshot'`), error frames, and RTR frames.
 */
export function collectValidAlarmSamplesFromFrames(
  frames: readonly CanFrameRecord[],
  packetType?: string
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (packetType === 'snapshot' || frames.length === 0) return out;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame || frame.is_error || frame.is_remote || !frame.signals) continue;
    const msgPart = frame.message_name || frame.id_hex;
    const prefix = `${frame.channel}.${msgPart}.`;
    for (const sigName in frame.signals) {
      if (!Object.prototype.hasOwnProperty.call(frame.signals, sigName)) continue;
      const sigVal = frame.signals[sigName];
      if (!sigVal || typeof sigVal.value !== 'number' || !Number.isFinite(sigVal.value)) {
        continue;
      }
      const key = prefix + sigName;
      const list = out.get(key);
      if (list) list.push(sigVal.value);
      else out.set(key, [sigVal.value]);
    }
  }
  return out;
}

/**
 * Evaluates configured signal limits against sequential sample batches and/or latest values.
 * - Inspects EVERY valid sample in order so short crossings inside one batch (e.g. 2900 -> 3100 -> 2900)
 *   are detected, trigger audible warning (subject to cooldown & mute), and surface a visible transient alert
 *   that auto-clears after `transientHoldMs` once recovered.
 * - Clears active `breached` state immediately when the signal recovers into range, is disabled, or has invalid min >= max bounds.
 * - Preserves unaffected signal states when evaluating a partial incoming batch.
 */
export function evaluateSignalLimits(
  input: SignalLimitEvaluationInput
): SignalLimitEvaluationResult {
  const cooldown = input.beepCooldownMs ?? DEFAULT_ALARM_BEEP_COOLDOWN_MS;
  const holdMs = input.transientHoldMs ?? DEFAULT_TRANSIENT_BREACH_HOLD_MS;
  const states: Record<string, SignalLimitState> = {};
  const activeBreaches: SignalLimitState[] = [];
  const visibleAlerts: SignalLimitState[] = [];
  const newlyBreachedKeys: string[] = [];
  const recoveredKeys: string[] = [];

  for (const [key, rule] of Object.entries(input.rules)) {
    const prev = input.prevStates[key];
    const isRuleValid = rule.enabled && validateSignalLimitBounds(rule.min, rule.max) === null;

    if (!isRuleValid) {
      if (prev?.breached) {
        recoveredKeys.push(key);
      }
      states[key] = {
        key,
        breached: false,
        direction: null,
        value: null,
        threshold: null,
        breachedSinceMs: null,
        transientBreach: false,
        transientDirection: null,
        transientPeakValue: null,
        transientThreshold: null,
        transientUntilMs: null,
      };
      continue;
    }

    const batchSamples = input.sampleBatches?.get(key);
    const hasLatest = input.latestValues?.has(key) ?? false;
    let samplesToEvaluate: number[] = [];

    if (batchSamples && batchSamples.length > 0) {
      samplesToEvaluate = batchSamples.filter((v) => typeof v === 'number' && Number.isFinite(v));
    } else if (hasLatest) {
      const latest = input.latestValues?.get(key);
      if (typeof latest === 'number' && Number.isFinite(latest)) {
        samplesToEvaluate = [latest];
      } else {
        // Explicit null latest value clears active breach
        if (prev?.breached) {
          recoveredKeys.push(key);
        }
        const keepTransient =
          Boolean(prev?.transientBreach) &&
          typeof prev?.transientUntilMs === 'number' &&
          input.nowMs < prev.transientUntilMs;
        const nextState: SignalLimitState = {
          key,
          breached: false,
          direction: null,
          value: null,
          threshold: null,
          breachedSinceMs: null,
          transientBreach: keepTransient,
          transientDirection: keepTransient ? prev?.transientDirection ?? null : null,
          transientPeakValue: keepTransient ? prev?.transientPeakValue ?? null : null,
          transientThreshold: keepTransient ? prev?.transientThreshold ?? null : null,
          transientUntilMs: keepTransient ? prev?.transientUntilMs ?? null : null,
        };
        states[key] = nextState;
        if (keepTransient) visibleAlerts.push(nextState);
        continue;
      }
    } else if (prev) {
      // No new sample in this batch for this key: carry forward existing state and expire elapsed transient notices
      const keepTransient =
        !prev.breached &&
        Boolean(prev.transientBreach) &&
        typeof prev.transientUntilMs === 'number' &&
        input.nowMs < prev.transientUntilMs;
      const carried: SignalLimitState = {
        ...prev,
        transientBreach: keepTransient,
        transientDirection: keepTransient ? prev.transientDirection ?? null : null,
        transientPeakValue: keepTransient ? prev.transientPeakValue ?? null : null,
        transientThreshold: keepTransient ? prev.transientThreshold ?? null : null,
        transientUntilMs: keepTransient ? prev.transientUntilMs ?? null : null,
      };
      states[key] = carried;
      if (carried.breached) {
        activeBreaches.push(carried);
        visibleAlerts.push(carried);
      } else if (carried.transientBreach) {
        visibleAlerts.push(carried);
      }
      continue;
    }

    if (samplesToEvaluate.length === 0) {
      states[key] = {
        key,
        breached: false,
        direction: null,
        value: null,
        threshold: null,
        breachedSinceMs: null,
        transientBreach: false,
        transientDirection: null,
        transientPeakValue: null,
        transientThreshold: null,
        transientUntilMs: null,
      };
      continue;
    }

    // Step through each sample in chronological arrival order to catch transient spikes (e.g. 2900 -> 3100 -> 2900)
    let currBreached = Boolean(prev?.breached);
    let currDir: SignalBreachDirection | null = prev?.breached ? prev.direction : null;
    let currThreshold: number | null = prev?.breached ? prev.threshold : null;
    let currSinceMs: number | null = prev?.breached ? prev.breachedSinceMs : null;
    let currVal: number | null = prev?.value ?? null;

    let enteredBreachInBatch = false;
    let recoveredAfterBreach = false;
    let peakBreachDir: SignalBreachDirection | null = null;
    let peakBreachVal: number | null = null;
    let peakBreachThreshold: number | null = null;

    for (const sample of samplesToEvaluate) {
      currVal = sample;
      const check = checkSingleSignalLimit(rule, sample);
      if (check.breached) {
        const wasSame = currBreached && currDir === check.direction;
        if (!wasSame) {
          enteredBreachInBatch = true;
          currSinceMs = input.nowMs;
        }
        currBreached = true;
        currDir = check.direction;
        currThreshold = check.threshold;
        recoveredAfterBreach = false;

        if (
          peakBreachVal === null ||
          (check.direction === 'high' && sample > peakBreachVal) ||
          (check.direction === 'low' && sample < peakBreachVal) ||
          peakBreachDir !== check.direction
        ) {
          peakBreachDir = check.direction;
          peakBreachVal = sample;
          peakBreachThreshold = check.threshold;
        }
      } else {
        if (currBreached) {
          recoveredAfterBreach = true;
        }
        currBreached = false;
        currDir = null;
        currThreshold = null;
        currSinceMs = null;
      }
    }

    if (enteredBreachInBatch) {
      newlyBreachedKeys.push(key);
    }
    if ((prev?.breached || enteredBreachInBatch) && !currBreached && recoveredAfterBreach) {
      recoveredKeys.push(key);
    }

    if (currBreached) {
      const nextState: SignalLimitState = {
        key,
        breached: true,
        direction: currDir,
        value: currVal,
        threshold: currThreshold,
        breachedSinceMs: currSinceMs ?? input.nowMs,
        transientBreach: false,
        transientDirection: null,
        transientPeakValue: null,
        transientThreshold: null,
        transientUntilMs: null,
      };
      states[key] = nextState;
      activeBreaches.push(nextState);
      visibleAlerts.push(nextState);
    } else {
      // Recovered by end of batch: if a transient spike occurred in this batch, hold a visible transient notice
      const freshTransient = enteredBreachInBatch && peakBreachVal !== null && holdMs > 0;
      const keepPrevTransient =
        !freshTransient &&
        Boolean(prev?.transientBreach) &&
        typeof prev?.transientUntilMs === 'number' &&
        input.nowMs < prev.transientUntilMs;

      const nextState: SignalLimitState = {
        key,
        breached: false,
        direction: null,
        value: currVal,
        threshold: null,
        breachedSinceMs: null,
        transientBreach: freshTransient || keepPrevTransient,
        transientDirection: freshTransient
          ? peakBreachDir
          : keepPrevTransient
          ? prev?.transientDirection ?? null
          : null,
        transientPeakValue: freshTransient
          ? peakBreachVal
          : keepPrevTransient
          ? prev?.transientPeakValue ?? null
          : null,
        transientThreshold: freshTransient
          ? peakBreachThreshold
          : keepPrevTransient
          ? prev?.transientThreshold ?? null
          : null,
        transientUntilMs: freshTransient
          ? input.nowMs + holdMs
          : keepPrevTransient
          ? prev?.transientUntilMs ?? null
          : null,
      };
      states[key] = nextState;
      if (nextState.transientBreach) {
        visibleAlerts.push(nextState);
      }
    }
  }

  const canBeep =
    !input.muted &&
    newlyBreachedKeys.length > 0 &&
    (input.lastBeepAtMs <= 0 || input.nowMs - input.lastBeepAtMs >= cooldown);

  return {
    states,
    activeBreaches,
    visibleAlerts,
    newlyBreachedKeys,
    recoveredKeys,
    shouldPlaySound: canBeep,
    nextLastBeepAtMs: canBeep ? input.nowMs : input.lastBeepAtMs,
  };
}

let sharedAudioCtx: AudioContext | null = null;

export function playWarningTone(): boolean {
  if (typeof window === 'undefined') return false;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return false;
  try {
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume();
    }
    const now = sharedAudioCtx.currentTime;
    const osc = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(660, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.21);
    return true;
  } catch {
    return false;
  }
}