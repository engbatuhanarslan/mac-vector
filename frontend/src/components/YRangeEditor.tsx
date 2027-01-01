import React, { useEffect, useState } from 'react';
import { checkRangeInput, type YRange } from '../utils/plotScale';

interface YRangeEditorProps {
  idPrefix: string;
  /** Names the plots that the range belongs to, for screen readers. */
  subject: string;
  min: number | null;
  max: number | null;
  applyLabel: string;
  onApply: (range: YRange) => void;
  children?: React.ReactNode;
}

const toText = (v: number | null) => (v === null ? '' : String(v));

/** Min and max fields with one Apply button. It always says why a range is not in use yet. */
export const YRangeEditor: React.FC<YRangeEditorProps> = ({
  idPrefix,
  subject,
  min,
  max,
  applyLabel,
  onApply,
  children,
}) => {
  const [minText, setMinText] = useState(toText(min));
  const [maxText, setMaxText] = useState(toText(max));
  useEffect(() => {
    setMinText(toText(min));
    setMaxText(toText(max));
  }, [min, max]);

  const check = checkRangeInput(minText, maxText);
  const applied = check.ok && check.range.min === min && check.range.max === max;
  const untouched = min === null && max === null && !minText && !maxText;

  return (
    <form
      className="y-range-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (check.ok) onApply(check.range);
      }}
    >
      <label className="y-range-field">
        Min
        <input
          id={`${idPrefix}-min`}
          aria-label={`Y minimum for ${subject}`}
          aria-invalid={!check.ok && !untouched}
          type="text"
          inputMode="decimal"
          className="input input-xs mono"
          value={minText}
          onChange={(e) => setMinText(e.target.value)}
        />
      </label>
      <label className="y-range-field">
        Max
        <input
          id={`${idPrefix}-max`}
          aria-label={`Y maximum for ${subject}`}
          aria-invalid={!check.ok && !untouched}
          type="text"
          inputMode="decimal"
          className="input input-xs mono"
          value={maxText}
          onChange={(e) => setMaxText(e.target.value)}
        />
      </label>
      <button
        id={`${idPrefix}-apply`}
        type="submit"
        className={`btn btn-xs ${check.ok && !applied ? 'btn-primary' : ''}`}
        disabled={!check.ok || applied}
      >
        {applyLabel}
      </button>
      {children}
      <span
        id={`${idPrefix}-message`}
        role="status"
        className={`y-range-message ${check.ok || untouched ? '' : 'is-error'}`}
      >
        {!check.ok
          ? `${check.message}${untouched ? '' : ' This range is not used.'}`
          : applied
          ? ''
          : 'Not applied yet.'}
      </span>
    </form>
  );
};
