import { useEffect, useState } from 'react';

/**
 * Charts draw a frame after their page. A route change renders a page's
 * header, figures and every chart's frame in one go; its plots (scales,
 * marks, an SVG each) are most of that work, and drawing them all before the
 * first paint held the old page on screen for a few hundred milliseconds and
 * ate the new one's fade. So a chart mounting holds its place, empty and its
 * size, and the plots are let in one a frame, in the order they mounted (top
 * first), each just after a frame is painted.
 */
const waiting: Array<() => void> = [];
let pumping = false;

function pump(): void {
  // Just after the next paint: a frame, then the task after it.
  requestAnimationFrame(() =>
    setTimeout(() => {
      waiting.shift()?.();
      if (waiting.length) pump();
      else pumping = false;
    }, 0),
  );
}

/**
 * Whether a chart that just mounted may draw yet. `skip` draws at once:
 * where there's no layout to wait for (jsdom).
 */
export function useDrawn(skip: boolean): boolean {
  const [drawn, setDrawn] = useState(false);
  const now = skip || typeof requestAnimationFrame !== 'function';
  useEffect(() => {
    if (drawn || now) return undefined;
    const release = () => setDrawn(true);
    waiting.push(release);
    if (!pumping) {
      pumping = true;
      pump();
    }
    return () => {
      // A chart gone before its turn gives the frame to the next.
      const at = waiting.indexOf(release);
      if (at !== -1) waiting.splice(at, 1);
    };
  }, [drawn, now]);
  return drawn || now;
}
