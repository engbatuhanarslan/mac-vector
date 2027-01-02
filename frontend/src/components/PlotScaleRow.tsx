import React from 'react';
import type { YRange, YScaleMode } from '../utils/plotScale';
import { YRangeEditor } from './YRangeEditor';

interface PlotScaleRowProps {
  mode: YScaleMode;
  range: YRange | null;
  /** Labels of the signals with their own Y range. */
  exceptions: string[];
  onApplyToAll: (range: YRange) => void;
  onUseDataRange: () => void;
  onClearExceptions: () => void;
}

/** Row below the toolbar. It is only there while a set range or an exception needs attention. */
export const PlotScaleRow: React.FC<PlotScaleRowProps> = ({
  mode,
  range,
  exceptions,
  onApplyToAll,
  onUseDataRange,
  onClearExceptions,
}) => {
  if (mode !== 'range' && exceptions.length === 0) return null;
  return (
    <div className="plot-scale-row" role="group" aria-label="Y range">
      {mode === 'range' && (
        <>
          <strong>Y range for all plots</strong>
          <YRangeEditor
            idPrefix="inp-common-y"
            subject="all plots"
            min={range?.min ?? null}
            max={range?.max ?? null}
            applyLabel="Apply to all plots"
            onApply={onApplyToAll}
          >
            <button
              id="btn-graphics-range-from-data"
              type="button"
              className="btn btn-xs"
              onClick={onUseDataRange}
            >
              Fit to data
            </button>
          </YRangeEditor>
        </>
      )}
      {exceptions.length > 0 && (
        <span className="plot-scale-exceptions">
          <span>
            {exceptions.length === 1
              ? `${exceptions[0]} uses its own Y range.`
              : `${exceptions.length} signals use their own Y range.`}
          </span>
          <button
            id="btn-graphics-clear-own-ranges"
            type="button"
            className="btn btn-xs"
            onClick={onClearExceptions}
          >
            {mode === 'auto' ? 'Return to auto' : 'Return to the common range'}
          </button>
        </span>
      )}
    </div>
  );
};
