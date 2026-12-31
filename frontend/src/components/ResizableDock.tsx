import React, { useRef, useState } from 'react';
import {
  clampDockHeight,
  DOCK_MIN_HEIGHT,
  DOCK_RESERVED_HEIGHT,
  loadDockHeight,
  saveDockHeight,
} from '../utils/dockHeight';
import './ResizableDock.css';

interface ResizableDockProps {
  ariaLabel: string;
  storageKey: string;
  /** Height limit used until the user picks a height. */
  defaultMaxHeight: number;
  children: React.ReactNode;
}

/** Bottom panel whose top edge can be dragged. Must be a direct child of a flex column. */
export const ResizableDock: React.FC<ResizableDockProps> = ({
  ariaLabel,
  storageKey,
  defaultMaxHeight,
  children,
}) => {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ startY: number; startHeight: number; height: number | null } | null>(null);
  const [height, setHeight] = useState<number | null>(() => loadDockHeight(storageKey));
  const [dragging, setDragging] = useState<boolean>(false);

  const currentHeight = () => dockRef.current?.offsetHeight ?? defaultMaxHeight;
  const applyHeight = (next: number): number => {
    const clamped = clampDockHeight(next, dockRef.current?.parentElement?.clientHeight ?? 0);
    setHeight(clamped);
    return clamped;
  };
  const reset = () => {
    setHeight(null);
    saveDockHeight(storageKey, null);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startY: e.clientY, startHeight: currentHeight(), height: null };
    setDragging(true);
  };
  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || (drag.height === null && e.clientY === drag.startY)) return;
    drag.height = applyHeight(drag.startHeight + drag.startY - e.clientY);
  };
  const handlePointerEnd = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    // A plain click must not turn the automatic height into a fixed one.
    if (drag.height !== null) saveDockHeight(storageKey, drag.height);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 60 : 20;
    let next: number;
    if (e.key === 'ArrowUp') next = currentHeight() + step;
    else if (e.key === 'ArrowDown') next = currentHeight() - step;
    else if (e.key === 'Home') next = DOCK_MIN_HEIGHT;
    else if (e.key === 'End') next = Infinity;
    else if (e.key === 'Enter') {
      e.preventDefault();
      reset();
      return;
    } else return;
    e.preventDefault();
    saveDockHeight(storageKey, applyHeight(next));
  };

  const available = `max(${DOCK_MIN_HEIGHT}px, calc(100% - ${DOCK_RESERVED_HEIGHT}px))`;
  return (
    <>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={`Resize ${ariaLabel}`}
        aria-valuemin={DOCK_MIN_HEIGHT}
        aria-valuenow={height ?? defaultMaxHeight}
        tabIndex={0}
        className={`dock-resizer ${dragging ? 'active' : ''}`}
        title="Drag up/down to resize · Double-click to reset"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={reset}
        onKeyDown={handleKeyDown}
      >
        <div className="dock-resizer-grip" aria-hidden="true" />
      </div>
      <div
        ref={dockRef}
        role="region"
        aria-label={ariaLabel}
        className="resizable-dock"
        style={
          height === null
            ? { maxHeight: `min(${defaultMaxHeight}px, ${available})` }
            : { height: `${height}px`, maxHeight: available }
        }
      >
        {children}
      </div>
    </>
  );
};
