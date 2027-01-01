import { describeLogAnalysisError, type LogAnalysisErrorInfo } from './logAnalysisError';

/** What one analysis reads: a recording, and one of its channels or all of them. */
export interface AnalysisScope {
  filename: string;
  channel: string | null;
}

export interface LogAnalysisState<R> {
  /** Current selection. '' means nothing is selected; for the channel it means all channels. */
  file: string;
  channel: string;
  /** What is being read now. The selection may have changed since the start. */
  running: AnalysisScope | null;
  /** What `result` or `error` belongs to. */
  analyzed: AnalysisScope | null;
  result: R | null;
  error: LogAnalysisErrorInfo | null;
}

/**
 * Selection and result of one analysis view. Its owner keeps it while the view is unmounted, so an
 * analysis that ends after the user left the tab still arrives, together with its file and channel.
 * `V` holds further view settings that must live as long as the result.
 */
export interface LogAnalysisSession<R, V extends object> {
  get: () => LogAnalysisState<R> & V;
  subscribe: (listener: () => void) => () => void;
  update: (patch: Partial<LogAnalysisState<R> & V>) => void;
  /** Keeps the selected file if it still exists, and selects the first one otherwise. */
  syncFiles: (filenames: readonly string[]) => void;
  /** Analyzes the current selection. `onSettled` is applied together with the result or error. */
  run: (analyze: (scope: AnalysisScope) => Promise<R>, onSettled?: Partial<V>) => Promise<void>;
}

export function createLogAnalysisSession<R, V extends object>(
  initial: Partial<LogAnalysisState<R>> & V
): LogAnalysisSession<R, V> {
  type State = LogAnalysisState<R> & V;
  let state: State = {
    file: '',
    channel: '',
    running: null,
    analyzed: null,
    result: null,
    error: null,
    ...initial,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update,
    syncFiles: (filenames) => {
      if (!filenames.includes(state.file)) update({ file: filenames[0] ?? '' } as Partial<State>);
    },
    run: async (analyze, onSettled) => {
      if (state.running || !state.file) return;
      const scope: AnalysisScope = { filename: state.file, channel: state.channel || null };
      update({ running: scope, error: null } as Partial<State>);
      let outcome: Pick<LogAnalysisState<R>, 'result' | 'error'>;
      try {
        outcome = { result: await analyze(scope), error: null };
      } catch (err) {
        // Results of another file must not stay on screen below this error.
        outcome = { result: null, error: describeLogAnalysisError(err, scope.filename) };
      }
      update({ ...onSettled, ...outcome, analyzed: scope, running: null } as Partial<State>);
    },
  };
}

export function formatAnalysisScope(scope: AnalysisScope): string {
  return `“${scope.filename}” · ${scope.channel ?? 'all channels'}`;
}

const sameScope = (a: AnalysisScope, b: AnalysisScope) =>
  a.filename === b.filename && a.channel === b.channel;

export interface AnalysisScopeNotice {
  id: 'analyzing' | 'not-analyzed';
  title: string;
  detail: string;
}

/** Says when the selection, the running analysis and the shown result are not the same thing. */
export function describeAnalysisScope(
  state: Omit<LogAnalysisState<unknown>, 'result'> & { result: unknown }
): AnalysisScopeNotice | null {
  const { file, channel, running, error } = state;
  const shown = state.result || error ? state.analyzed : null;
  const selected = file ? { filename: file, channel: channel || null } : null;
  const shownText = shown
    ? `The ${error ? 'error' : 'result'} below is for ${formatAnalysisScope(shown)}.`
    : '';
  const pendingText = selected
    ? `${formatAnalysisScope(selected)} is not analyzed yet.`
    : 'No recording is selected.';

  if (running) {
    const parts = [
      selected && sameScope(selected, running) ? '' : pendingText,
      shown && !sameScope(shown, running) ? shownText : '',
    ];
    return {
      id: 'analyzing',
      title: `Analyzing ${formatAnalysisScope(running)}…`,
      detail: parts.filter(Boolean).join(' '),
    };
  }
  if (!shown || (selected && sameScope(selected, shown))) return null;
  return { id: 'not-analyzed', title: pendingText, detail: shownText };
}
