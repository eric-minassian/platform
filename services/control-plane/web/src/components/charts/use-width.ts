import { type RefObject, useLayoutEffect, useState } from 'react';
import { frameMoving, onFrameMoves, onFrameSettled } from '../../lib/frame-motion.ts';

/**
 * An element's width in CSS px, kept current as it resizes: undefined until
 * it is laid out, 0 where layout isn't measured (jsdom). Charts read it
 * before asking for data, so a bar chart asks for buckets it has room for.
 */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number | undefined {
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    // Whole pixels: a subpixel wobble while a sibling animates shouldn't ask for new data.
    const measure = () => setWidth(Math.round(el.getBoundingClientRect().width));
    measure();
    // While the sidebar folds the width changes on every frame, and a chart redrawing to fit each
    // one makes the fold stutter. The drawing (the element's first child) keeps its width,
    // clipped, until the frame settles; then it fits once.
    const observer = new ResizeObserver(() => {
      if (!frameMoving()) measure();
    });
    observer.observe(el);
    const drawing = () => (el.firstElementChild instanceof HTMLElement ? el.firstElementChild : undefined);
    const offMoves = onFrameMoves(() => {
      const inner = drawing();
      if (!inner) return;
      inner.style.width = `${inner.offsetWidth}px`;
      el.style.overflow = 'hidden';
    });
    const offSettled = onFrameSettled(() => {
      const inner = drawing();
      if (inner) inner.style.width = '';
      el.style.overflow = '';
      measure();
    });
    return () => {
      observer.disconnect();
      offMoves();
      offSettled();
    };
  }, [ref]);
  return width;
}
