/**
 * What a stage's server costs a month in each compute mode, for a day of
 * traffic you set, priced by core's `simulateWebCompute` (cost-model.ts), and
 * which mode the daily chooser would run a prod stage in.
 */
import {
  CollapsiblePanel,
  Collapsible,
  CollapsibleTrigger,
} from '@ericminassian/platform-control-plane/ui/collapsible.tsx';
import { Segmented } from '@ericminassian/platform-control-plane/ui/segmented.tsx';
import { COMPUTE_SWITCH_RULE, INSTANCE_DEFAULT_MEMORY_MB } from '@ericminassian/platform-core';
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from '@ui-sdk/react/slider';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { type PointerEvent, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  chooserFrom,
  crossing,
  curve,
  estimate,
  type Point,
  switchPoint,
  webDefaults,
} from './cost-model.ts';
import { Control, Controls, Figure } from './readout.tsx';

const DEFAULT_MEMORY = webDefaults().memoryMb;
const MEMORY_OPTIONS = [512, DEFAULT_MEMORY, 2048]
  .toSorted((a, b) => a - b)
  .map((mb) => ({ value: String(mb), label: `${mb.toLocaleString('en-US')} MB` }));

/** Slider positions (0–1000) on a log scale. */
const logScale = (min: number, max: number) => ({
  toValue: (pos: number) => 10 ** (Math.log10(min) + (pos / 1000) * (Math.log10(max) - Math.log10(min))),
  toPos: (value: number) =>
    (1000 * (Math.log10(value) - Math.log10(min))) / (Math.log10(max) - Math.log10(min)),
});
const PER_DAY = logScale(100, 10_000_000);
const HANDLING = logScale(5, 2_000);

/** Two significant figures: a slider isn't more precise than that. */
const round2 = (v: number) => {
  const p = 10 ** Math.max(0, Math.floor(Math.log10(v)) - 1);
  return Math.round(v / p) * p;
};
const count = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 0 });
const compact = (v: number) =>
  v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: v >= 1e6 ? 1 : 0 });
const usd = (v: number) =>
  v < 0.01
    ? 'under $0.01'
    : `$${v.toLocaleString('en-US', { minimumFractionDigits: v < 10 ? 2 : 0, maximumFractionDigits: v < 10 ? 2 : 0 })}`;

const REQUEST = 'var(--chart-1)';
const INSTANCE = 'var(--chart-2)';

function LogSlider({
  label,
  value,
  onChange,
  scale,
  describe,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  scale: ReturnType<typeof logScale>;
  describe: (v: number) => string;
}) {
  return (
    <Slider
      value={scale.toPos(value)}
      min={0}
      max={1000}
      step={1}
      largeStep={125}
      format={(pos: number) => describe(round2(scale.toValue(pos)))}
      onValueChange={(pos) => onChange(round2(scale.toValue(pos)))}
    >
      <SliderControl className="relative flex h-5 w-full touch-none items-center select-none">
        <SliderTrack className="relative h-1 w-full rounded-full bg-active">
          <SliderIndicator className="rounded-full bg-foreground" />
          <SliderThumb
            aria-label={label}
            className="size-4 rounded-full border border-border-strong bg-background shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[:focus-visible]:outline-solid"
          />
        </SliderTrack>
      </SliderControl>
    </Slider>
  );
}

/** The container's width, for the chart's geometry. */
function useWidth(initial: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const HEIGHT = 230;
const M = { top: 14, right: 14, bottom: 26, left: 52 };

function Chart({ points, at, cross }: { points: readonly Point[]; at: number; cross: number | undefined }) {
  const [ref, width] = useWidth(640);
  const [hover, setHover] = useState<number | undefined>();
  const values = points.flatMap((p) => [p.request, p.instance]).filter((v) => v > 0);
  const y0 = Math.floor(Math.log10(Math.max(Math.min(...values), 0.001)));
  const y1 = Math.ceil(Math.log10(Math.max(...values)));
  const x0 = Math.log10(points[0]!.perDay);
  const x1 = Math.log10(points.at(-1)!.perDay);
  const w = width - M.left - M.right;
  const h = HEIGHT - M.top - M.bottom;
  const x = (perDay: number) => M.left + ((Math.log10(perDay) - x0) / (x1 - x0)) * w;
  const y = (v: number) => M.top + h - ((Math.log10(Math.max(v, 10 ** y0)) - y0) / (y1 - y0)) * h;
  const path = (key: 'request' | 'instance') =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.perDay).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  /** The mode's cost at any requests a day, between samples. */
  const valueAt = (perDay: number, key: 'request' | 'instance') => {
    const i = Math.max(
      1,
      points.findIndex((p) => p.perDay >= perDay),
    );
    const a = points[i - 1]!;
    const b = points[i] ?? a;
    if (a === b) return a[key];
    const t = (Math.log10(perDay) - Math.log10(a.perDay)) / (Math.log10(b.perDay) - Math.log10(a.perDay));
    return 10 ** (Math.log10(a[key]) + t * (Math.log10(b[key]) - Math.log10(a[key])));
  };
  const xTicks = Array.from({ length: Math.round(x1 - x0) + 1 }, (_, i) => 10 ** (x0 + i));
  const yTicks = Array.from({ length: y1 - y0 + 1 }, (_, i) => 10 ** (y0 + i));
  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = Math.min(Math.max((e.clientX - box.left) / box.width, 0), 1);
    setHover(10 ** (x0 + t * (x1 - x0)));
  };
  const shown = hover ?? at;

  return (
    <div ref={ref} className="relative">
      {/* Drawn at the measured width; before that, scaled from the first guess rather than overflowing. */}
      <svg
        viewBox={`0 0 ${width} ${HEIGHT}`}
        width="100%"
        role="img"
        aria-label="Monthly cost of each mode against requests a day, both on log scales"
        className="block overflow-visible text-[11px] tabular"
      >
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={M.left} x2={M.left + w} y1={y(v)} y2={y(v)} stroke="var(--chart-grid)" />
            <text x={M.left - 8} y={y(v)} dy="0.32em" textAnchor="end" fill="var(--muted-foreground)">
              {v < 1 ? `$${v}` : `$${compact(v)}`}
            </text>
          </g>
        ))}
        {xTicks.map((v) => (
          <text key={v} x={x(v)} y={HEIGHT - 6} textAnchor="middle" fill="var(--muted-foreground)">
            {compact(v)}
          </text>
        ))}
        <line x1={M.left} x2={M.left + w} y1={M.top + h} y2={M.top + h} stroke="var(--chart-axis)" />
        <path d={path('request')} fill="none" stroke={REQUEST} strokeWidth={2} strokeLinejoin="round" />
        <path d={path('instance')} fill="none" stroke={INSTANCE} strokeWidth={2} strokeLinejoin="round" />
        {cross !== undefined && (
          <circle
            cx={x(cross)}
            cy={y(valueAt(cross, 'request'))}
            r={5}
            fill="var(--background)"
            stroke="var(--foreground)"
            strokeWidth={1.5}
          />
        )}
        <line
          x1={x(shown)}
          x2={x(shown)}
          y1={M.top}
          y2={M.top + h}
          stroke="var(--border-strong)"
          strokeDasharray={hover === undefined ? '3 3' : undefined}
        />
        {(['request', 'instance'] as const).map((key) => (
          <circle
            key={key}
            cx={x(shown)}
            cy={y(valueAt(shown, key))}
            r={4}
            fill={key === 'request' ? REQUEST : INSTANCE}
            stroke="var(--background)"
            strokeWidth={2}
          />
        ))}
        {/* Named where the lines start: there instance mode's floor keeps them decades apart. */}
        <text x={x(points[1]!.perDay)} y={y(points[1]!.instance) - 8} fill="var(--foreground)">
          Instance mode
        </text>
        <text
          x={x(points[1]!.perDay)}
          y={y(points[1]!.request) + (y(points[1]!.request) - y(points[1]!.instance) < 22 ? 15 : -8)}
          fill="var(--foreground)"
        >
          Request mode
        </text>
        <rect
          x={M.left}
          y={M.top}
          width={w}
          height={h}
          fill="transparent"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(undefined)}
        />
      </svg>
      {hover !== undefined && (
        <div
          className="pointer-events-none absolute top-2 z-10 rounded-lg border border-border-strong bg-popover px-2.5 py-1.5 text-xs shadow-popover tabular"
          style={x(hover) > width / 2 ? { right: width - x(hover) + 10 } : { left: x(hover) + 10 }}
        >
          <p className="font-medium">{count(round2(hover))} requests a day</p>
          {(['request', 'instance'] as const).map((key) => (
            <p key={key} className="mt-0.5 flex items-center gap-1.5 text-muted-foreground">
              <span
                aria-hidden
                className="h-0.5 w-3 rounded-full"
                style={{ background: key === 'request' ? REQUEST : INSTANCE }}
              />
              {key === 'request' ? 'Request' : 'Instance'} mode
              <span className="ml-auto pl-3 text-foreground">{usd(valueAt(hover, key))}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function Estimate({
  mode,
  monthly,
  detail,
  cheaper,
}: {
  mode: string;
  monthly: number;
  detail: string;
  cheaper: boolean;
}) {
  return (
    <div className="min-w-0 rounded-lg border px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span
          aria-hidden
          className="h-0.5 w-3 rounded-full"
          style={{ background: mode === 'Request mode' ? REQUEST : INSTANCE }}
        />
        {mode}
        {cheaper && (
          <span className="ml-auto rounded-full bg-accent px-1.5 text-[11px] font-medium text-foreground">
            Cheaper
          </span>
        )}
      </p>
      <p className="mt-1 text-lg font-semibold tracking-tight tabular">
        {usd(monthly)} <span className="text-[13px] font-normal text-muted-foreground">a month</span>
      </p>
      <p className="text-xs text-muted-foreground tabular">{detail}</p>
    </div>
  );
}

export default function CostModel() {
  const id = useId();
  const [perDay, setPerDay] = useState(50_000);
  const [handlingMs, setHandlingMs] = useState(50);
  const [memoryMb, setMemoryMb] = useState(DEFAULT_MEMORY);
  const e = useMemo(() => estimate({ perDay, handlingMs, memoryMb }), [perDay, handlingMs, memoryMb]);
  // The curve prices 41 days of traffic; it may trail a dragged slider by a frame or two.
  const curveInputs = useDeferredValue(`${handlingMs}:${memoryMb}`);
  const { points, cross, switchAt } = useMemo(() => {
    const [ms, mb] = curveInputs.split(':').map(Number) as [number, number];
    const pts = curve(ms, mb);
    return { points: pts, cross: crossing(pts), switchAt: switchPoint(ms, mb) };
  }, [curveInputs]);
  const fromRequest = chooserFrom('request', e);
  const fromInstance = chooserFrom('instance', e);
  const pct = `${COMPUTE_SWITCH_RULE.cheaperBy * 100}%`;
  const days = COMPUTE_SWITCH_RULE.days;

  return (
    <Figure label="Monthly cost of a stage's server in each compute mode">
      <Controls className="grid grid-cols-1 items-start gap-x-6 sm:grid-cols-2">
        <Control
          label={
            <>
              Requests a day: <span className="text-foreground tabular">{count(perDay)}</span>
            </>
          }
          labelId={`${id}-req`}
        >
          <LogSlider
            label="Requests a day"
            value={perDay}
            onChange={setPerDay}
            scale={PER_DAY}
            describe={(v) => `${count(v)} requests a day`}
          />
        </Control>
        <Control
          label={
            <>
              Handling time per request:{' '}
              <span className="text-foreground tabular">{count(handlingMs)} ms</span>
            </>
          }
        >
          <LogSlider
            label="Handling time per request"
            value={handlingMs}
            onChange={setHandlingMs}
            scale={HANDLING}
            describe={(v) => `${count(v)} milliseconds`}
          />
        </Control>
        <Control label="Request-mode memory (web.memoryMb)" className="sm:col-span-2">
          <Segmented
            label="Request-mode memory"
            value={String(memoryMb)}
            onChange={(v) => setMemoryMb(Number(v))}
            options={MEMORY_OPTIONS}
            className="w-fit"
          />
        </Control>
      </Controls>

      <div className="grid gap-3 p-4" aria-live="polite">
        <div className="grid gap-2 sm:grid-cols-2">
          <Estimate
            mode="Request mode"
            monthly={e.request.monthlyUsd}
            cheaper={e.request.monthlyUsd < e.instance.monthlyUsd}
            detail={`${count(e.request.coldStartsPerMonth)} cold starts a month`}
          />
          <Estimate
            mode="Instance mode"
            monthly={e.instance.monthlyUsd}
            cheaper={e.instance.monthlyUsd < e.request.monthlyUsd}
            detail={`${count(e.instance.environmentHoursPerMonth)} environment hours a month`}
          />
        </div>
        <p className="text-[13px] text-muted-foreground">
          <span className="font-medium text-foreground">
            The chooser runs a prod stage in{' '}
            {fromRequest === 'instance'
              ? 'instance mode'
              : fromInstance === 'request'
                ? 'request mode'
                : 'either mode'}
          </span>
          {fromRequest === 'instance'
            ? `: instance mode costs at least ${pct} less, so a stage moves to it after ${days} days.`
            : fromInstance === 'request'
              ? `: request mode costs at least ${pct} less, so a stage in instance mode moves back after ${days} days.`
              : `: neither costs ${pct} less, so a stage keeps the mode it has (a new one starts in request mode).`}
        </p>
      </div>

      <div className="border-t px-4 pt-3 pb-2">
        <ul className="flex flex-wrap gap-x-4 text-xs text-muted-foreground" aria-hidden>
          <li className="flex items-center gap-1.5">
            <span className="h-0.5 w-3 rounded-full" style={{ background: REQUEST }} /> Request mode
          </li>
          <li className="flex items-center gap-1.5">
            <span className="h-0.5 w-3 rounded-full" style={{ background: INSTANCE }} /> Instance mode
          </li>
          <li>Cost a month by requests a day, on log scales</li>
        </ul>
        <Chart points={points} at={perDay} cross={cross} />
        <p className="mt-1 text-[13px] text-muted-foreground">
          {cross === undefined
            ? `At ${count(handlingMs)} ms a request the two don't cross below ${compact(points.at(-1)!.perDay)} requests a day.`
            : `They cross near ${count(round2(cross))} requests a day${
                switchAt === undefined
                  ? '.'
                  : `; the chooser moves a stage to instance mode from about ${count(round2(switchAt))}, once it costs ${pct} less.`
              }`}
        </p>
        <Collapsible>
          <CollapsibleTrigger className="group mt-2 mb-1 inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground outline-hidden hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <ChevronRight
              aria-hidden
              className="size-3.5 transition-transform group-data-open:rotate-90 motion-reduce:transition-none"
            />
            As a table
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <table className="mt-1 mb-2 w-full text-left text-xs tabular">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="py-1 font-medium">Requests a day</th>
                  <th className="py-1 text-right font-medium">Request mode</th>
                  <th className="py-1 text-right font-medium">Instance mode</th>
                </tr>
              </thead>
              <tbody>
                {points
                  .filter((_, i) => i % 8 === 0)
                  .map((p) => (
                    <tr key={p.perDay} className="border-t">
                      <td className="py-1">{count(p.perDay)}</td>
                      <td className={cn('py-1 text-right', p.request <= p.instance && 'font-medium')}>
                        {usd(p.request)}
                      </td>
                      <td className={cn('py-1 text-right', p.instance < p.request && 'font-medium')}>
                        {usd(p.instance)}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </CollapsiblePanel>
        </Collapsible>
      </div>
      <figcaption className="border-t px-4 py-3 text-xs text-pretty text-muted-foreground">
        A day of minute traffic, busiest mid-afternoon, arriving at random within each minute, priced as a
        month by the chooser's own simulation. Instance mode bills the {INSTANCE_DEFAULT_MEMORY_MB} MB an
        environment was measured to use. Neither figure takes off the free tier, which the account's workers
        share.
      </figcaption>
    </Figure>
  );
}
