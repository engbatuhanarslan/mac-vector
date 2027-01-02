import React, { useRef, useState } from 'react';
import { useDismiss } from '../utils/useDismiss';

interface MenuButtonProps {
  id: string;
  label: string;
  children: React.ReactNode;
}

/** Labelled button with a pop-up list. Closes on an outside press, on Escape and after a choice. */
export const MenuButton: React.FC<MenuButtonProps> = ({ id, label, children }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  useDismiss(rootRef, open, (byKey) => {
    setOpen(false);
    if (byKey) buttonRef.current?.focus();
  });

  return (
    <div ref={rootRef} className="menu-button">
      <button
        ref={buttonRef}
        id={id}
        type="button"
        className={`btn btn-xs ${open ? 'btn-primary' : ''}`}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        onClick={() => setOpen((o) => !o)}
      >
        {label} ▾
      </button>
      <div
        id={`${id}-list`}
        className="menu-button-list"
        hidden={!open}
        onClick={() => setOpen(false)}
      >
        {children}
      </div>
    </div>
  );
};
