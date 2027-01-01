import React from 'react';
import type { LogAnalysisErrorInfo } from '../utils/logAnalysisError';

export const LogAnalysisErrorBanner: React.FC<{ id: string; error: LogAnalysisErrorInfo }> = ({
  id,
  error,
}) => (
  <div id={id} role="alert" className="notice-banner notice-banner-error text-xs">
    <strong>{error.title}</strong>
    {error.hint && <> {error.hint}</>}
    {error.detail && <div className="log-analysis-error-detail mono">Details: {error.detail}</div>}
  </div>
);
