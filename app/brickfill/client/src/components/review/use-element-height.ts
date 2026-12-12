import { useEffect, useState } from 'react';

/** The height of an element, kept up to date (a ref callback and the height): the sticky decision bar grows with its blockers. */
export function useElementHeight<T extends HTMLElement>() {
  const [node, setNode] = useState<T | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!node) return;
    // the observer reports the first size as soon as it starts, so nothing is set here
    const observer = new ResizeObserver(() => setHeight(Math.ceil(node.getBoundingClientRect().height)));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, height] as const;
}
