/**
 * A small menu that opens beside a rail button: its bottom-left corner at the
 * button's top-right, kept inside the viewport. It renders into the button's
 * .v2-root so v2 tokens apply, closes on Escape or a press outside, moves focus
 * to its first item on open and back to the button on close. Replaces the MUI
 * Popover the rail menus used.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface Props {
  /** The button the menu opens from; null means closed. */
  anchor: HTMLElement | null;
  onClose: () => void;
  className?: string;
  children: React.ReactNode;
}

const GAP = 8;
const EDGE = 16;

const V2RailMenu: React.FC<Props> = ({ anchor, onClose, className, children }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return undefined;
    const measure = () => {
      const a = anchor.getBoundingClientRect();
      const height = ref.current?.offsetHeight || 0;
      const width = ref.current?.offsetWidth || 0;
      setPlace({
        top: Math.max(EDGE, Math.min(a.top - height, window.innerHeight - height - EDGE)),
        left: Math.max(EDGE, Math.min(a.right + GAP, window.innerWidth - width - EDGE)),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [anchor]);

  useEffect(() => {
    if (!anchor) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    };
    // The opener is excluded so its own click can toggle the menu shut.
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [anchor, onClose]);

  // Focus moves in once the menu is placed: until then it is visibility:hidden,
  // and a browser won't focus inside a hidden element.
  const placed = Boolean(place);
  useEffect(() => {
    if (anchor && placed) ref.current?.querySelector<HTMLElement>('button, a[href]')?.focus();
  }, [anchor, placed]);
  useEffect(() => {
    if (!anchor) return undefined;
    return () => { if (anchor.isConnected) anchor.focus(); };
  }, [anchor]);

  if (!anchor) return null;
  const host = (anchor.closest('.v2-root') as HTMLElement | null) || document.body;
  return createPortal(
    <div
      ref={ref}
      className={`v2-rail-menu${className ? ` ${className}` : ''}`}
      // Hidden until measured, so the first frame doesn't flash at 0,0.
      style={place ? { top: place.top, left: place.left } : { visibility: 'hidden' }}
    >
      {children}
    </div>,
    host,
  );
};

export default V2RailMenu;
