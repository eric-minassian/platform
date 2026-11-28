/**
 * Whether the console's frame is mid-animation (the sidebar folding or
 * unfolding), when every part of the page changes width on every frame. Parts
 * that redo work on resize (a chart's buckets, a legend's fit) wait until the
 * frame settles and measure once, so the fold stays smooth on chart pages.
 */
let moving = false;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
const settled = new Set<() => void>();
const starts = new Set<() => void>();

/**
 * The shell calls this as the sidebar starts to move, before the first frame
 * is painted (so sizes read now are the old ones); `ms` is how long it runs.
 */
export function frameMoves(ms: number): void {
  if (!moving) for (const listener of starts) listener();
  moving = true;
  clearTimeout(settleTimer);
  // A timer, not `transitionend`: under reduced motion there's no transition to end.
  settleTimer = setTimeout(() => {
    moving = false;
    // One part refits per frame, in the order they mounted (the page's, top first): every chart
    // redrawing at once is one long task, a hitch just as the fold comes to rest.
    const queue = [...settled];
    const next = () => {
      // Moving again: the rest refit when it next settles.
      if (moving) return;
      const listener = queue.shift();
      // A part that unmounted while it waited has nothing to refit.
      if (listener && settled.has(listener)) listener();
      if (queue.length > 0) requestAnimationFrame(next);
    };
    next();
  }, ms);
}

export const frameMoving = (): boolean => moving;

/** Runs `listener` each time the frame starts to move; returns the unsubscribe. */
export function onFrameMoves(listener: () => void): () => void {
  starts.add(listener);
  return () => {
    starts.delete(listener);
  };
}

/** Runs `listener` each time the frame comes to rest; returns the unsubscribe. */
export function onFrameSettled(listener: () => void): () => void {
  settled.add(listener);
  return () => {
    settled.delete(listener);
  };
}
