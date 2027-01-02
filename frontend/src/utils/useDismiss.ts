import { useEffect, useRef } from 'react';

/** Calls `onDismiss` on Escape and on a press outside the element, while `active` is true. */
export function useDismiss(
  ref: React.RefObject<HTMLElement | null>,
  active: boolean,
  onDismiss: (byKey: boolean) => void
): void {
  const callbackRef = useRef(onDismiss);
  callbackRef.current = onDismiss;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') callbackRef.current(true);
    };
    const onPress = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) callbackRef.current(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPress);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPress);
    };
  }, [ref, active]);
}
