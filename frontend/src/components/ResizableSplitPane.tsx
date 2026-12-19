import React, { useCallback, useEffect, useRef, useState } from 'react';

interface ResizableSplitPaneProps {
  left: React.ReactNode;
  right: React.ReactNode;
  storageKey?: string;
  defaultLeftPercent?: number;
  minLeftPx?: number;
  minRightPx?: number;
  minPercent?: number;
  maxPercent?: number;
  leftAriaLabel?: string;
  rightAriaLabel?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export const ResizableSplitPane: React.FC<ResizableSplitPaneProps> = ({
  left,
  right,
  storageKey = 'macvector.splitTraceGraphicsPct',
  defaultLeftPercent = 54.5,
  minLeftPx = 260,
  minRightPx = 280,
  minPercent = 18,
  maxPercent = 82,
  leftAriaLabel = 'Trace Window',
  rightAriaLabel = 'Graphics Window',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [leftPercent, setLeftPercent] = useState<number>(() => {
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved !== null) {
        const parsed = Number.parseFloat(saved);
        if (Number.isFinite(parsed)) {
          return clamp(parsed, minPercent, maxPercent);
        }
      }
    } catch {
      // Ignore storage access errors
    }
    return defaultLeftPercent;
  });
  const [dragging, setDragging] = useState<boolean>(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, leftPercent.toFixed(2));
    } catch {
      // Ignore storage write errors
    }
  }, [leftPercent, storageKey]);

  const computeClampedPercent = useCallback(
    (clientX: number): number | null => {
      const container = containerRef.current;
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return null;

      const rawPercent = ((clientX - rect.left) / rect.width) * 100;
      const minPctFromPx = (minLeftPx / rect.width) * 100;
      const maxPctFromPx = 100 - (minRightPx / rect.width) * 100;

      const effectiveMin = Math.min(50, Math.max(minPercent, minPctFromPx));
      const effectiveMax = Math.max(50, Math.min(maxPercent, maxPctFromPx));

      return clamp(rawPercent, effectiveMin, effectiveMax);
    },
    [minLeftPx, minRightPx, minPercent, maxPercent]
  );

  useEffect(() => {
    if (!dragging) return;

    const handlePointerMove = (e: PointerEvent) => {
      const next = computeClampedPercent(e.clientX);
      if (next !== null) {
        setLeftPercent(next);
      }
    };

    const handlePointerUp = () => {
      setDragging(false);
    };

    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [dragging, computeClampedPercent]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setDragging(true);
    const next = computeClampedPercent(e.clientX);
    if (next !== null) {
      setLeftPercent(next);
    }
  };

  const handleReset = () => {
    setLeftPercent(defaultLeftPercent);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 5 : 2;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setLeftPercent((prev) => clamp(prev - step, minPercent, maxPercent));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setLeftPercent((prev) => clamp(prev + step, minPercent, maxPercent));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setLeftPercent(minPercent);
    } else if (e.key === 'End') {
      e.preventDefault();
      setLeftPercent(maxPercent);
    } else if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault();
      handleReset();
    }
  };

  return (
    <div
      ref={containerRef}
      className={`split-pane-container ${dragging ? 'is-dragging' : ''}`}
      data-testid="split-trace-graphics-container"
    >
      <div
        className="split-pane-left"
        style={{ flexBasis: `calc(${leftPercent}% - 6px)` }}
        aria-label={leftAriaLabel}
      >
        {left}
      </div>

      <div
        id="split-resizer-bar"
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${leftAriaLabel} and ${rightAriaLabel}`}
        aria-valuemin={Math.round(minPercent)}
        aria-valuemax={Math.round(maxPercent)}
        aria-valuenow={Math.round(leftPercent)}
        tabIndex={0}
        className={`split-resizer ${dragging ? 'active' : ''}`}
        title="Drag left/right to resize panes · Double-click to reset"
        onPointerDown={handlePointerDown}
        onDoubleClick={handleReset}
        onKeyDown={handleKeyDown}
      >
        <div className="split-resizer-rail" />
        <div className="split-resizer-grip" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      </div>

      <div className="split-pane-right" aria-label={rightAriaLabel}>
        {right}
      </div>
    </div>
  );
};
