import { useEffect, useState } from 'react';

/**
 * True once `active` has been true for `delay` ms: skeletons appear after 150 ms and never flicker for a fast answer
 * (ui-spec §4.12). Turns false at once when `active` does.
 */
export function useDelayedFlag(active: boolean, delay = 150): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setElapsed(true), delay);
    return () => {
      window.clearTimeout(timer);
      setElapsed(false);
    };
  }, [active, delay]);
  return active && elapsed;
}
