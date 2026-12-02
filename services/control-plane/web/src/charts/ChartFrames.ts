/**
 * When charts draw. A route change renders a page's header, figures and every
 * chart's frame in one go; the plots (scales, marks, an SVG each) are most of
 * that work, and drawing them all before the first paint held the old page on
 * screen and ate the new one's fade. So a chart mounting holds its place,
 * empty and its size, and the plots are let in one a frame, in the order they
 * mounted (top first), each just after a frame is painted.
 *
 * While the navigation folds, every part of the page changes width on every
 * frame: charts keep their drawing until the frame comes to rest, then refit
 * one a frame.
 */
import { Context, Effect, Layer } from 'effect';

export interface ChartFramesService {
  /** Waits for this chart's frame to draw; at once where there are no frames (tests). */
  readonly turn: Effect.Effect<void>;
  /** The frame starts to move for `ms` (the navigation folding). */
  readonly moves: (ms: number) => Effect.Effect<void>;
  readonly moving: () => boolean;
  /** Runs `f` as the frame starts to move; returns the unsubscribe. */
  readonly onMoves: (f: () => void) => () => void;
  /** Runs `f` once the frame comes to rest, one listener a frame; returns the unsubscribe. */
  readonly onSettled: (f: () => void) => () => void;
}

export class ChartFrames extends Context.Service<ChartFrames, ChartFramesService>()(
  'console/charts/ChartFrames',
) {
  static readonly layer = Layer.sync(ChartFrames, () => {
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : undefined;
    const waiting: Array<() => void> = [];
    let pumping = false;
    const pump = (frame: typeof requestAnimationFrame) =>
      frame(() =>
        setTimeout(() => {
          waiting.shift()?.();
          if (waiting.length > 0) pump(frame);
          else pumping = false;
        }, 0),
      );
    let moving = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const starts = new Set<() => void>();
    const settled = new Set<() => void>();
    return ChartFrames.of({
      turn:
        raf === undefined
          ? Effect.void
          : Effect.callback<void>((resume) => {
              const release = () => resume(Effect.void);
              waiting.push(release);
              if (!pumping) {
                pumping = true;
                pump(raf);
              }
              // A chart gone before its turn gives the frame to the next.
              return Effect.sync(() => {
                const at = waiting.indexOf(release);
                if (at !== -1) waiting.splice(at, 1);
              });
            }),
      moves: (ms) =>
        Effect.sync(() => {
          if (!moving) for (const f of starts) f();
          moving = true;
          clearTimeout(timer);
          // A timer, not `transitionend`: under reduced motion there's no transition to end.
          timer = setTimeout(() => {
            moving = false;
            const queue = [...settled];
            const next = () => {
              // Moving again: the rest refit when it next settles.
              if (moving) return;
              const f = queue.shift();
              if (f !== undefined && settled.has(f)) f();
              if (queue.length > 0) (raf ?? ((g: () => void) => setTimeout(g, 0)))(next);
            };
            next();
          }, ms);
        }),
      moving: () => moving,
      onMoves: (f) => {
        starts.add(f);
        return () => starts.delete(f);
      },
      onSettled: (f) => {
        settled.add(f);
        return () => settled.delete(f);
      },
    });
  });
}
