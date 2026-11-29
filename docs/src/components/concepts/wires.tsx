/**
 * Lines between the parts of a figure laid out with CSS: each part is an
 * element with `data-node="<id>"` inside `root`, and a wire is drawn as a
 * straight arrow from one part's border to the other's, measured after layout
 * and again whenever the figure resizes. So one figure can be a grid on a
 * wide screen and a column on a phone without a second set of coordinates.
 */
import { cn } from 'cn';
import { useLayoutEffect, useRef, useState } from 'react';
import { usePrefersReducedMotion } from '../use-reduced-motion.ts';
import './motion.css';

export type WireState = 'idle' | 'dim' | 'lit' | 'active';

export interface WireSpec {
  readonly from: string;
  readonly to: string;
  readonly label?: string | undefined;
  readonly state?: WireState;
  /** Sends a dot along it once (not with reduced motion). Change the key to send another. */
  readonly pulse?: string | undefined;
  /** Seconds before the dot sets off, to follow one on the wire before. */
  readonly delay?: number;
  /**
   * `straight` (the default): border to border. `rail`: side to side when the
   * target is wholly to the right, else out of the source's left side, down a
   * rail beside the parts and into the target's left side, so a line never
   * runs through a part stacked in between.
   */
  readonly route?: 'straight' | 'rail';
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
interface Point {
  readonly x: number;
  readonly y: number;
}

/** Where the ray from `b`'s center toward `p` leaves `b`. */
function exit(b: Box, p: Point): Point {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const dx = p.x - cx;
  const dy = p.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const s = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
  return { x: cx + dx * s, y: cy + dy * s };
}

const center = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/**
 * From `a` to `b`: straight down (or across) when their spans overlap enough,
 * so stacked parts get a vertical line rather than a slant; else center to
 * center, clipped at both borders.
 */
function segment(a: Box, b: Box): [Point, Point] {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.w, b.x + b.w);
  if (right - left > 24 && (b.y >= a.y + a.h || a.y >= b.y + b.h)) {
    const x = (left + right) / 2;
    const down = b.y > a.y;
    return [
      { x, y: down ? a.y + a.h : a.y },
      { x, y: down ? b.y : b.y + b.h },
    ];
  }
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  if (bottom - top > 16 && (b.x >= a.x + a.w || a.x >= b.x + b.w)) {
    const y = (top + bottom) / 2;
    const rightward = b.x > a.x;
    return [
      { x: rightward ? a.x + a.w : a.x, y },
      { x: rightward ? b.x : b.x + b.w, y },
    ];
  }
  return [exit(a, center(b)), exit(b, center(a))];
}

interface Drawn {
  readonly key: string;
  readonly spec: WireSpec;
  readonly shaft: string;
  readonly head: string;
  readonly path: string;
  readonly mid: Point;
  readonly length: number;
}

const GAP = 5;

function draw(root: HTMLElement, wires: readonly WireSpec[]): Drawn[] {
  const origin = root.getBoundingClientRect();
  // Measured on screen but drawn inside `root`: undo any scale an ancestor is animating through.
  const scale = root.offsetWidth ? origin.width / root.offsetWidth : 1;
  const boxOf = (id: string): Box | undefined => {
    const el = root.querySelector<HTMLElement>(`[data-node="${id}"]`);
    if (!el || el.offsetParent === null) return undefined;
    const r = el.getBoundingClientRect();
    return {
      x: (r.left - origin.left) / scale,
      y: (r.top - origin.top) / scale,
      w: r.width / scale,
      h: r.height / scale,
    };
  };
  return wires.flatMap((spec) => {
    const a = boxOf(spec.from);
    const b = boxOf(spec.to);
    if (!a || !b) return [];
    const points = spec.route === 'rail' ? rail(a, b) : segment(a, b);
    return [polyline(`${spec.from}>${spec.to}`, spec, points)];
  });
}

const RAIL_OFFSET = 8;

function rail(a: Box, b: Box): Point[] {
  const midA = a.y + a.h / 2;
  const midB = b.y + b.h / 2;
  if (b.x >= a.x + a.w + 16)
    return [
      { x: a.x + a.w, y: midA },
      { x: b.x, y: midB },
    ];
  const x = Math.min(a.x, b.x) - RAIL_OFFSET;
  return [
    { x: a.x, y: midA },
    { x, y: midA },
    { x, y: midB },
    { x: b.x, y: midB },
  ];
}

/** A line through `points`, pulled back from the parts at both ends, with an arrowhead on the last leg. */
function polyline(key: string, spec: WireSpec, points: readonly Point[]): Drawn {
  const pts = points.map((p) => ({ ...p }));
  const unit = (p: Point, q: Point) => {
    const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    return { x: (q.x - p.x) / len, y: (q.y - p.y) / len };
  };
  const first = unit(pts[0]!, pts[1]!);
  pts[0] = { x: pts[0]!.x + first.x * GAP, y: pts[0]!.y + first.y * GAP };
  const n = pts.length - 1;
  const last = unit(pts[n - 1]!, pts[n]!);
  const tip = { x: pts[n]!.x - last.x * GAP, y: pts[n]!.y - last.y * GAP };
  pts[n] = tip;
  const L = 7;
  const W = 3.5;
  const base = { x: tip.x - last.x * L, y: tip.y - last.y * L };
  const d = (list: readonly Point[]) => list.map((p, i) => `${i ? 'L' : 'M'}${p.x},${p.y}`).join(' ');
  let length = 0;
  for (let i = 1; i < pts.length; i++)
    length += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  // The label sits on the longest leg.
  let mid = { x: 0, y: 0 };
  let longest = -1;
  for (let i = 1; i < pts.length; i++) {
    const leg = Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
    if (leg > longest) {
      longest = leg;
      mid = { x: (pts[i]!.x + pts[i - 1]!.x) / 2, y: (pts[i]!.y + pts[i - 1]!.y) / 2 };
    }
  }
  return {
    key,
    spec,
    path: d(pts),
    shaft: d([...pts.slice(0, n), base]),
    head: `M${tip.x},${tip.y} L${base.x - last.y * W},${base.y + last.x * W} L${base.x + last.y * W},${base.y - last.x * W} Z`,
    mid,
    length: longest,
  };
}

const STROKE: Record<WireState, string> = {
  idle: 'stroke-border-strong',
  dim: 'stroke-border',
  lit: 'stroke-muted-foreground',
  active: 'stroke-info',
};
const FILL: Record<WireState, string> = {
  idle: 'fill-border-strong',
  dim: 'fill-border',
  lit: 'fill-muted-foreground',
  active: 'fill-info',
};

/**
 * The wires of the figure they're rendered in: their parent element, which
 * must be `position: relative`. `layout` is anything that moves its parts
 * without resizing it: a level, a step, a breakpoint.
 */
export function Wires({ wires, layout }: { wires: readonly WireSpec[]; layout?: unknown }) {
  const [drawn, setDrawn] = useState<Drawn[]>([]);
  const svg = useRef<SVGSVGElement>(null);
  const reduced = usePrefersReducedMotion();

  useLayoutEffect(() => {
    // The parent, not a ref passed down: a parent's ref isn't attached yet when a child's layout effect runs.
    const el = svg.current?.parentElement;
    if (!el) return undefined;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setDrawn(draw(el, wires)));
    };
    setDrawn(draw(el, wires));
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const node of el.querySelectorAll('[data-node]')) observer.observe(node);
    void document.fonts?.ready.then(measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [wires, layout]);

  return (
    <>
      <svg ref={svg} aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
        {drawn.map(({ key, spec, shaft, head, path }) => {
          const state = spec.state ?? 'idle';
          return (
            <g key={key}>
              <path
                d={shaft}
                strokeLinejoin="round"
                className={cn('fill-none transition-[stroke] duration-200', STROKE[state])}
                strokeWidth={state === 'active' ? 1.75 : 1.25}
              />
              {state === 'active' && !reduced && (
                <path d={shaft} className="wire-march fill-none stroke-background" strokeWidth={2.25} />
              )}
              <path d={head} className={cn('transition-[fill] duration-200', FILL[state])} />
              {spec.pulse && !reduced && (
                <circle key={spec.pulse} r={3.5} className="fill-info" opacity={0}>
                  <set attributeName="opacity" to="1" begin={`${spec.delay ?? 0}s`} />
                  <animateMotion
                    dur="0.6s"
                    begin={`${spec.delay ?? 0}s`}
                    path={path}
                    fill="freeze"
                    calcMode="spline"
                    keyTimes="0;1"
                    keySplines="0.4 0 0.2 1"
                  />
                  <animate
                    attributeName="opacity"
                    to="0"
                    begin={`${(spec.delay ?? 0) + 0.6}s`}
                    dur="0.25s"
                    fill="freeze"
                  />
                </circle>
              )}
            </g>
          );
        })}
      </svg>
      {drawn.map(({ key, spec, mid, length }) =>
        // A label goes on a wire with room for it beside the parts it joins.
        spec.label && length > spec.label.length * 6.5 + 20 ? (
          <span
            key={`${key}:label`}
            aria-hidden
            className={cn(
              'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-sm bg-background px-1 font-mono text-[10.5px] leading-4 whitespace-nowrap transition-colors',
              spec.state === 'dim' ? 'text-subtle/50' : 'text-subtle',
            )}
            style={{ left: mid.x, top: mid.y }}
          >
            {spec.label}
          </span>
        ) : null,
      )}
    </>
  );
}
