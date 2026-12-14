import { useLayoutEffect, useRef } from 'react';

/**
 * A dialog that a shortcut or a state flag opens (no DialogTrigger) loses Radix's "give focus back to the trigger", so
 * Escape would drop focus on the page body (WCAG 2.4.3). This remembers what had focus at the moment the dialog opened,
 * before Radix moves focus inside (a layout effect runs ahead of Radix's passive one), and returns it on close.
 * Pass the result to `DialogContent onCloseAutoFocus`. `skip()` leaves the default for a close that navigates away.
 */
export function useReturnFocus(open: boolean, skip: () => boolean = () => false) {
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
  return (event: Event) => {
    const target = opener.current;
    opener.current = null;
    if (skip() || !target || target === document.body || !target.isConnected) return;
    event.preventDefault();
    target.focus();
  };
}
