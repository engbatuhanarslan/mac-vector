import React from 'react';
import {
  describeAnalysisScope,
  formatAnalysisScope,
  type LogAnalysisState,
} from '../utils/logAnalysisSession';

/** Names the recording and channel of the shown result, and says when the selection is another one. */
export const AnalysisScopeInfo: React.FC<{ idPrefix: string; state: LogAnalysisState<unknown> }> = ({
  idPrefix,
  state,
}) => {
  const notice = describeAnalysisScope(state);
  return (
    <>
      <div role="status" className="analysis-scope-status">
        {notice && (
          <div
            id={`${idPrefix}-${notice.id}`}
            className={`notice-banner text-xs ${notice.id === 'not-analyzed' ? 'notice-banner-warn' : ''}`}
          >
            <strong>{notice.title}</strong> {notice.detail}
          </div>
        )}
      </div>
      {state.result !== null && state.analyzed && (
        <p id={`${idPrefix}-result-scope`} className="analysis-result-scope">
          Result for <strong>{formatAnalysisScope(state.analyzed)}</strong>
        </p>
      )}
    </>
  );
};
