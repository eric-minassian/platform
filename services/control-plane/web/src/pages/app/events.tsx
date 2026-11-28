/**
 * Product events (`track()`): each one's count over time and against the
 * previous period, and one event broken down by a prop; funnels of events and
 * page views, within a session or within a time for a signed-in user, with
 * each step's conversion and median time; and retention of signed-in users,
 * as a cohort triangle.
 */
import { useAtomValue } from '@effect/atom-react';
import type {
  AnalyticsStep,
  EventPropNamesResponse,
  EventPropsResponse,
  EventsResponse,
  EventSummary,
  FunnelResponse,
  FunnelWithin,
  RetentionPeriod,
  RetentionResponse,
} from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { createTooltipController, type TooltipController } from '@ui-sdk/react/tooltip';
import { AsyncResult, Atom } from 'effect/reactivity';
import { ArrowRight, Plus, X } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  EventText,
  type StepOptions,
  StepSelect,
  StepText,
  useStepOptions,
} from '../../components/analytics/step-select.tsx';
import { mergeBuckets } from '../../components/charts/axis.ts';
import { ChartEmpty, ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../components/charts/frame.tsx';
import { SPARKLINE_POINTS, Sparkline, settled } from '../../components/charts/sparkline.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  Loaded,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  ScrollFade,
  StatusPill,
  TableLoading,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { Tip, Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip.tsx';
import {
  eventPropNamesAtom,
  eventPropsAtom,
  eventsAtom,
  funnelAtom,
  retentionAtom,
} from '../../data/analytics.ts';
import { fmtNum, fmtPct } from '../../format.ts';
import {
  bucketWord,
  fmtSpan,
  RETENTION_SPANS,
  resMs,
  sourceNote,
  stepKey,
  stepLabel,
} from '../../lib/analytics.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { CATEGORICAL } from '../../lib/series.ts';
import { DEFAULT_RANGE, rangeMs, timeFormat, type TimeSearch } from '../../lib/time.ts';
import { cn, keyed } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
import { eventsRoute } from '../../router.tsx';

type Tab = 'trends' | 'funnels' | 'retention';

const VIEWS: ReadonlyArray<{ value: Tab; label: string }> = [
  { value: 'trends', label: 'Trends' },
  { value: 'funnels', label: 'Funnels' },
  { value: 'retention', label: 'Retention' },
];

/** The page's URL state (`eventsRoute`'s search). */
interface Search {
  readonly tab?: Tab | undefined;
  readonly event?: string | undefined;
  readonly prop?: string | undefined;
  readonly steps?: readonly AnalyticsStep[] | undefined;
  readonly within?: FunnelWithin | undefined;
  readonly period?: RetentionPeriod | undefined;
  readonly start?: AnalyticsStep | undefined;
  readonly return?: AnalyticsStep | undefined;
}

/** What only one view reads: a switch of views leaves them behind, so a round trip starts each afresh. */
const VIEW_PARAMS = {
  event: undefined,
  prop: undefined,
  steps: undefined,
  within: undefined,
  period: undefined,
  start: undefined,
  return: undefined,
} as const satisfies Record<Exclude<keyof Search, 'tab'>, undefined>;

export function EventsPage() {
  const { app } = eventsRoute.useParams();
  const stage = useStage();
  return <Events app={app} stage={stage} />;
}

function Events({ app, stage }: { app: string; stage: string }) {
  const search: Search = eventsRoute.useSearch();
  const navigate = useNavigate({ from: eventsRoute.fullPath });
  const time = useTime();
  const tab: Tab = search.tab ?? 'trends';
  const set = (patch: Partial<Search> & TimeSearch, replace = true) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace });
  const options = useStepOptions(app, stage, time.search);
  const scope = { app, stage, time: time.search, search, set, options };
  return (
    <>
      <PageHeader
        title="Events"
        description="What people do in the app: the events it tracks, the funnels they make, and who comes back."
        // A page's mode, as Logs' is: one choice of a few is a Segmented everywhere in the console.
        actions={
          <Segmented<Tab>
            label="Events view"
            value={tab}
            onChange={(next) => set({ ...VIEW_PARAMS, tab: next === 'trends' ? undefined : next }, false)}
            options={VIEWS}
          />
        }
      />
      {tab === 'trends' && <Trends {...scope} />}
      {tab === 'funnels' && <Funnels {...scope} />}
      {tab === 'retention' && <Retention {...scope} />}
    </>
  );
}

interface TabProps {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
  readonly search: Search;
  readonly set: (patch: Partial<Search> & TimeSearch, replace?: boolean) => void;
  readonly options: StepOptions;
}

// ---------------------------------------------------------------------------
// Trends
// ---------------------------------------------------------------------------

/** Lines on the trend chart: the busiest events (one per categorical color), the rest stay in the table. */
const CHARTED = CATEGORICAL.length;

/**
 * The charted events' colors: the busiest, each by its name's place among
 * them (the app's own, then the platform's `$` ones), so a color stays with
 * its event while their counts trade places.
 */
function chartColors(data: EventsResponse): ReadonlyMap<string, string> {
  const names = byCount(data)
    .slice(0, CHARTED)
    .map((e) => e.name)
    .toSorted((a, b) => Number(a.startsWith('$')) - Number(b.startsWith('$')) || a.localeCompare(b));
  return new Map(names.map((name, i) => [name, CATEGORICAL[i]!]));
}

type Scale = 'log' | 'linear';

const SCALES: ReadonlyArray<{ value: Scale; label: string }> = [
  { value: 'log', label: 'Log' },
  { value: 'linear', label: 'Linear' },
];

const TREND_HEIGHT = 220;

/** A table row's height, loaded or not. */
const EVENT_ROW_PX = 45;

function Trends({ app, stage, time, search, set }: TabProps) {
  const now = useTime().window.to;
  // The page's buckets, as every chart of the range draws them (30 minutes for a day).
  const res = viewResolution(time, now);
  const atom = eventsAtom({ app, stage, time, res });
  useAutoRefresh(atom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;
  const ranked = useMemo(() => (data?.events ?? []).toSorted((a, b) => b.count - a.count), [data]);
  const selected = ranked.find((e) => e.name === search.event);
  const colors = useMemo(() => (data ? chartColors(data) : new Map<string, string>()), [data]);
  // Events' counts run orders of magnitude apart: on a log scale the quiet ones aren't flat lines at 0.
  const [scale, setScale] = useState<Scale>('log');
  return (
    <>
      {/* The buckets of the answer on screen (a held one keeps its own until the new one arrives). */}
      <Panel
        title="Over time"
        description={`The busiest events, per ${bucketWord(data?.res ?? res)}`}
        actions={<Segmented<Scale> label="Scale" value={scale} onChange={setScale} options={SCALES} />}
      >
        <Loaded
          result={result}
          loading={<ChartSkeleton height={TREND_HEIGHT + LEGEND_SLOT_PX} />}
          renderFailure={(error) => (
            <div className="grid place-items-center" style={{ height: TREND_HEIGHT + LEGEND_SLOT_PX }}>
              <LoadError error={error} />
            </div>
          )}
        >
          {(value) => (
            <TrendChart data={value} colors={colors} log={scale === 'log'} highlight={selected?.name} />
          )}
        </Loaded>
      </Panel>
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-4',
          selected && '@min-[56rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]',
        )}
      >
        <Panel flush title="Events" description="Declared in plat.config.ts, and the platform’s own">
          <Loaded result={result} loading={<TableLoading rows={5} rowHeight={EVENT_ROW_PX} />}>
            {(value) => (
              <EventsTable
                data={value}
                colors={colors}
                selected={selected?.name}
                onSelect={(name) => set({ event: name === search.event ? undefined : name, prop: undefined })}
              />
            )}
          </Loaded>
        </Panel>
        {selected && (
          <Props
            key={selected.name}
            app={app}
            stage={stage}
            time={time}
            event={selected}
            prop={search.prop}
            onProp={(prop) => set({ prop })}
            onClose={() => set({ event: undefined, prop: undefined })}
          />
        )}
      </div>
    </>
  );
}

const byCount = (data: EventsResponse) => data.events.toSorted((a, b) => b.count - a.count);

function TrendChart({
  data,
  colors,
  log,
  highlight,
}: {
  data: EventsResponse;
  colors: ReadonlyMap<string, string>;
  log: boolean;
  /** The table's open event, brought forward. */
  highlight: string | undefined;
}) {
  const chart = useMemo(() => {
    const names = byCount(data)
      .slice(0, CHARTED)
      .map((e) => e.name);
    return {
      timestamps: data.series.map((p) => Date.parse(p.t)),
      lines: names.map((name) => ({
        key: name,
        id: name,
        label: name,
        color: colors.get(name)!,
        values: data.series.map((p) => p.counts[name] ?? 0),
        // A count: the bucket still counting is drawn faint (the tooltip says "so far").
        counts: true,
      })),
    };
  }, [data, colors]);
  const forward = highlight && colors.has(highlight) ? highlight : undefined;
  if (chart.lines.length === 0)
    return (
      <ChartEmpty height={TREND_HEIGHT + LEGEND_SLOT_PX}>
        No events in this range. Track them with <Mono>track()</Mono> from{' '}
        <Mono>@ericminassian/platform/client</Mono>.
      </ChartEmpty>
    );
  return (
    <div className="min-w-0">
      <ChartLegend items={chart.lines} line highlight={forward} />
      <TimeChart
        timestamps={chart.timestamps}
        stepMs={resMs(data.res)}
        series={chart.lines}
        kind="line"
        log={log}
        highlight={forward}
        format={fmtNum}
        height={TREND_HEIGHT}
        minTop={4}
        ariaLabel="Events over time"
      />
    </div>
  );
}

/**
 * An event's change from the period before, as a figure: the column's header says against what.
 * One decimal down the whole column, so its figures line up.
 */
function Change({ now, before }: { now: number; before: number }) {
  if (!before) return <span className="text-subtle">{now ? 'new' : '—'}</span>;
  const change = (now - before) / before;
  if (Math.abs(change) < 0.0005) return <span>0.0%</span>;
  return (
    <span>
      {change > 0 ? '+' : '−'}
      {fmtPct(Math.abs(change), 1)}
    </span>
  );
}

type EventRow = EventSummary & {
  readonly trend: ReadonlyArray<number | null>;
  /** Its line's color on the chart; none when it isn't charted. */
  readonly color: string | undefined;
};

const eventCol = columns<EventRow>();

/** The events table's columns: each event, its count, its change and its trend. */
const eventColumns = eventCol.columns([
  eventCol.accessor('name', {
    header: 'Event',
    meta: { className: 'w-full max-w-0' },
    cell: ({ row }) => (
      <span className="flex min-w-0 items-center gap-2">
        {/* Its line's key; an event off the chart keeps the room, so the names line up. */}
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-[2px]"
          style={{ background: row.original.color ?? 'transparent' }}
        />
        <EventText name={row.original.name} />
        {!row.original.declared && <StatusPill tone="muted">Not declared</StatusPill>}
      </span>
    ),
  }),
  eventCol.accessor('count', {
    header: 'Count',
    meta: { numeric: true },
    cell: ({ getValue }) => fmtNum(getValue()),
  }),
  eventCol.accessor((e) => (e.previous ? (e.count - e.previous) / e.previous : Number.POSITIVE_INFINITY), {
    id: 'change',
    header: 'vs previous',
    // It ends the row on a phone, where the trend is hidden: the table's right gutter is its.
    meta: { numeric: true, className: 'text-muted-foreground max-sm:pr-5', headerClassName: 'max-sm:pr-5' },
    cell: ({ row }) => <Change now={row.original.count} before={row.original.previous} />,
  }),
  // A phone keeps the event and its figures.
  eventCol.display({
    id: 'trend',
    header: 'Trend',
    meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ row }) => (
      <Sparkline
        values={row.original.trend}
        width={96}
        height={20}
        color={row.original.color ?? 'var(--chart-neutral)'}
      />
    ),
  }),
]);

function EventsTable({
  data,
  colors,
  selected,
  onSelect,
}: {
  data: EventsResponse;
  colors: ReadonlyMap<string, string>;
  selected: string | undefined;
  onSelect: (name: string) => void;
}) {
  const now = useTime().window.to;
  const rows = useMemo(() => {
    const ranked = byCount(data);
    // A trend, not every bucket: merged to about a sparkline's points, and only the buckets that are over.
    const merged = mergeBuckets(
      {
        timestamps: data.series.map((p) => Date.parse(p.t)),
        stepMs: resMs(data.res),
        values: ranked.map((e) => data.series.map((p) => p.counts[e.name] ?? 0)),
      },
      SPARKLINE_POINTS,
    );
    return ranked.map((e, i) => ({
      ...e,
      trend: settled(merged.values[i] ?? [], merged.timestamps, merged.stepMs, now),
      color: colors.get(e.name),
    }));
  }, [data, colors, now]);
  return (
    <DataTable
      columns={eventColumns}
      data={rows}
      getRowId={(e) => e.name}
      initialSorting={[{ id: 'count', desc: true }]}
      onRowClick={(e) => onSelect(e.name)}
      isSelected={(e) => e.name === selected}
      empty={<EmptyState title="No events in this range" />}
    />
  );
}

/** Stands in for the values' read while no prop is known yet. */
const noValues = Atom.make(AsyncResult.initial());

/** What the values' list asks for beside the table (five rows): it scrolls past that, so the table sets the row's height. */
const VALUES_FLOOR = 5 * 32;

function Props({
  app,
  stage,
  time,
  event,
  prop,
  onProp,
  onClose,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  event: EventSummary;
  /** The prop in the URL; without one, the one the most lines carry. */
  prop: string | undefined;
  onProp: (prop: string | undefined) => void;
  onClose: () => void;
}) {
  const result = useSticky(useAtomValue(eventPropNamesAtom({ app, stage, time, name: event.name })));
  const names = AsyncResult.isSuccess(result) ? result.value : undefined;
  const shown = prop ?? names?.props[0]?.prop;
  const values = useSticky(
    useAtomValue(
      shown === undefined ? noValues : eventPropsAtom({ app, stage, time, name: event.name, prop: shown }),
    ),
  );
  // How the values were read, pinned to the panel's foot; not under a failure or the "no props" state.
  const note =
    result._tag === 'Failure' || values._tag === 'Failure' || (names && shown === undefined)
      ? undefined
      : sourceNote('insights', AsyncResult.isSuccess(values) ? values.value.sampled : undefined);
  return (
    <Panel
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0">By prop ·</span>
          <EventText name={event.name} className="text-[13px]" />
        </span>
      }
      description="How often each value of one of its props came"
      actions={
        <Tip label="Close">
          <Button variant="ghost" size="icon-sm" aria-label="Close the props" onClick={onClose}>
            <X />
          </Button>
        </Tip>
      }
      // Beside the table it ends with it: the values scroll in the room the table leaves them.
      className="animate-fade-in @min-[56rem]:self-stretch"
      // A column down to the footer, through `Loaded`'s own wrapper, so the values' list can take what's left.
      bodyClassName="flex flex-col *:flex *:min-h-0 *:flex-1 *:flex-col"
      footer={note}
    >
      <Loaded
        result={result}
        loading={
          <div aria-busy className="flex flex-1 flex-col gap-4">
            <Skeleton className="h-7 w-full shrink-0 rounded-md" />
            <PropValuesLoading />
          </div>
        }
      >
        {(value) =>
          shown === undefined ? (
            <EmptyState title={`No props on ${event.name} in this range`} className="py-6">
              The app passes them to <Mono>track()</Mono> after the event’s name.
            </EmptyState>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-4">
              <PropSelect names={value} value={shown} onChange={onProp} />
              <PropValues result={values} name={event.name} prop={shown} />
            </div>
          )
        }
      </Loaded>
    </Panel>
  );
}

/** The props the event's latest lines carry, each with how many of them did. */
function PropSelect({
  names,
  value,
  onChange,
}: {
  names: EventPropNamesResponse;
  value: string;
  onChange: (prop: string) => void;
}) {
  // A prop from the URL that the latest lines don't carry stays pickable.
  const props = names.props.some((p) => p.prop === value)
    ? names.props
    : [{ prop: value, count: 0 }, ...names.props];
  return (
    <Select
      items={props.map((p) => ({ value: p.prop, label: p.prop }))}
      value={value}
      onValueChange={(next) => next !== null && onChange(next)}
    >
      <SelectTrigger size="sm" aria-label="Prop" className="w-full">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-muted-foreground">Prop</span>
          <SelectValue className="font-mono text-[12.5px]" />
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectGroupLabel>On its latest {fmtNum(names.seen)}</SelectGroupLabel>
          {props.map((p) => (
            <SelectItem key={p.prop} value={p.prop} label={p.prop}>
              <span className="truncate font-mono text-[12.5px]">{p.prop}</span>
              <span className="ml-auto pl-4 text-xs text-muted-foreground tabular">{fmtNum(p.count)}</span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** The values' rows while they load, at their height. */
function PropValuesLoading() {
  return (
    <div aria-busy className="flex flex-col">
      {[90, 64, 42, 28].map((w) => (
        <div key={w} className="flex h-8 items-center">
          <Skeleton className="h-6" style={{ width: `${w}%` }} />
        </div>
      ))}
    </div>
  );
}

function PropValues({
  result,
  name,
  prop,
}: {
  result: AsyncResult.AsyncResult<EventPropsResponse, unknown>;
  name: string;
  prop: string;
}) {
  return (
    <ScrollFade floor={VALUES_FLOOR} className="min-h-0 flex-1 @min-[56rem]:contain-size">
      <Loaded result={result} loading={<PropValuesLoading />}>
        {(value) => {
          const max = Math.max(1, ...value.rows.map((r) => r.count));
          if (value.rows.length === 0)
            return <EmptyState title={`No ${prop} on ${name} in this range`} className="py-6" />;
          return (
            <ul aria-label={`${name} by ${prop}`} className="flex flex-col">
              {value.rows.map((r) => (
                <li
                  key={r.value}
                  className="relative grid h-8 grid-cols-[minmax(0,1fr)_4rem] items-center gap-3 px-2 text-[13px]"
                >
                  <span
                    aria-hidden
                    className="absolute inset-y-1 left-0 rounded-[5px] bg-info-mark/10"
                    style={{ width: `${Math.max(1.5, (r.count / max) * 100)}%` }}
                  />
                  <Mono className="relative truncate" title={r.value || undefined}>
                    {r.value || <span className="font-sans text-muted-foreground">(empty)</span>}
                  </Mono>
                  <span className="relative text-right tabular">{fmtNum(r.count)}</span>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
    </ScrollFade>
  );
}

// ---------------------------------------------------------------------------
// Funnels
// ---------------------------------------------------------------------------

const WITHIN: ReadonlyArray<{ value: FunnelWithin; label: string }> = [
  { value: 'session', label: 'One session' },
  { value: '1h', label: '1 hour' },
  { value: '1d', label: '1 day' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
];

const MAX_STEPS = 8;

/** A step not in the funnel yet, for "Add step". */
function nextStep(steps: readonly AnalyticsStep[], options: StepOptions): AnalyticsStep | undefined {
  const used = new Set(steps.map(stepKey));
  const candidates: AnalyticsStep[] = [
    ...options.events.filter((e) => !e.startsWith('$')).map((name) => ({ kind: 'event' as const, name })),
    ...options.pages.map((route) => ({ kind: 'page' as const, route })),
  ];
  return candidates.find((c) => !used.has(stepKey(c)));
}

/** Two steps' places, while the stage's first funnel is read. */
const PENDING_STEPS: readonly AnalyticsStep[] = [
  { kind: 'page', route: '/' },
  { kind: 'event', name: 'pending' },
];

/** Stands in for the funnel's read while there are too few steps to ask about. */
const noFunnel = Atom.make(AsyncResult.initial());

function Funnels({ app, stage, time, search, set, options }: TabProps) {
  const within: FunnelWithin = search.within ?? 'session';
  // Without steps in the URL, the API makes the stage's first funnel and names its steps in the
  // answer: the read starts at once, not after the stage's events and pages are listed.
  const asked = search.steps;
  const readable = asked === undefined || asked.length >= 2;
  const result = useSticky(
    useAtomValue(readable ? funnelAtom({ app, stage, time, steps: asked, within }) : noFunnel),
  );
  const answered = AsyncResult.isSuccess(result) ? result.value : undefined;
  const steps = asked ?? answered?.steps.map((s) => s.step);
  // The first funnel's steps hold their places until the answer names them; a failure names none.
  const pending = steps === undefined && result._tag !== 'Failure';
  const shown = steps ?? [];
  const setSteps = (next: readonly AnalyticsStep[]) => set({ steps: [...next] });
  const add = nextStep(shown, options);
  return (
    <>
      <section aria-label="Funnel steps" className="rounded-xl border bg-card">
        <ol className="flex flex-wrap items-center gap-2 px-4 py-3">
          {pending &&
            PENDING_STEPS.map((step, i) => (
              <li key={stepKey(step)} aria-busy className="flex items-center gap-2">
                {i > 0 && <ArrowRight aria-hidden className="size-3.5 shrink-0 text-subtle" />}
                <Skeleton className="h-[34px] w-48 rounded-lg" />
              </li>
            ))}
          {keyed(shown, stepKey).map(({ key, item: step }, i) => (
            <li key={key} className="flex min-w-0 items-center gap-2">
              {i > 0 && <ArrowRight aria-hidden className="size-3.5 shrink-0 text-subtle" />}
              <span className="flex min-w-0 items-center gap-1 rounded-lg border bg-muted py-0.5 pr-0.5 pl-2">
                <span className="text-xs font-medium text-muted-foreground tabular">{i + 1}</span>
                <StepSelect
                  label={`Step ${i + 1}`}
                  value={step}
                  options={options}
                  onChange={(next) => next && setSteps(shown.map((s, j) => (j === i ? next : s)))}
                  className="max-w-64 min-w-36 border-0 bg-transparent shadow-none"
                />
                <Tip label="Remove step">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove step ${i + 1}`}
                    onClick={() => setSteps(shown.filter((_, j) => j !== i))}
                  >
                    <X />
                  </Button>
                </Tip>
              </span>
            </li>
          ))}
          <li>
            <Button
              variant="outline"
              size="sm"
              disabled={pending || shown.length >= MAX_STEPS || !add}
              onClick={() => add && setSteps([...shown, add])}
            >
              <Plus />
              Step
            </Button>
          </li>
        </ol>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-b-xl border-t bg-muted px-4 py-2.5 text-[13px] text-muted-foreground">
          <span>In order, within</span>
          <Segmented
            label="Within"
            value={within}
            onChange={(w) => set({ within: w === 'session' ? undefined : w })}
            options={WITHIN}
          />
          {/* Who it follows: a session needs no sign-in; a span of time follows one signed-in user. A
              phrase of its own, at the bar's end, so it wraps whole (a phone) and the choice before it
              doesn't move when it changes. */}
          <span className="sm:ml-auto">
            {within === 'session' ? 'Sessions, signed in or not' : 'Signed-in users, from their first step'}
          </span>
        </div>
      </section>
      {readable && (answered === undefined || answered.steps.length >= 2) ? (
        <Panel
          title="Conversion"
          description={conversionNote(within)}
          footer={
            answered?.sampled !== undefined && answered.sampled < 1
              ? sourceNote(undefined, answered.sampled)
              : undefined
          }
        >
          <Loaded
            result={result}
            loading={<FunnelLoading steps={steps ?? PENDING_STEPS} />}
            renderFailure={(error) => <LoadError error={error} />}
          >
            {(funnel) => <FunnelSteps funnel={funnel} />}
          </Loaded>
        </Panel>
      ) : (
        // Too few steps: taken off by hand, or none to start from (the stage declares no events).
        <Panel>
          <EmptyState title="Pick at least two steps">
            A funnel follows people through events and page views, in order.
          </EmptyState>
        </Panel>
      )}
    </>
  );
}

/** What the shares are of: known from the choice, not the answer, so the header doesn't change when it arrives. */
const conversionNote = (within: FunnelWithin) =>
  `Of ${within === 'session' ? 'sessions' : 'signed-in users'} that did the first step, the share that went on to each`;

/**
 * A step's three lines: what it is with its share and count, its bar, and
 * (after the first) how many dropped before it and how long the rest took.
 */
const STEP = 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-3 py-3 first:pt-0 last:pb-0';

function FunnelSteps({ funnel }: { funnel: FunnelResponse }) {
  const first = funnel.steps[0]?.count ?? 0;
  if (first === 0) return <EmptyState title="Nobody did the first step in this range" className="py-10" />;
  return (
    <ol aria-label="Funnel" className="flex flex-col divide-y">
      {keyed(funnel.steps, (s) => stepKey(s.step)).map(({ key, item: s }, i) => {
        const before = funnel.steps[i - 1];
        const dropped = before ? before.count - s.count : 0;
        return (
          <li key={key} className={STEP}>
            <span className="text-xs text-muted-foreground tabular">{i + 1}</span>
            <span className="flex h-5 min-w-0 items-center text-sm font-medium" title={stepLabel(s.step)}>
              <StepText step={s.step} />
            </span>
            <span className="flex h-5 items-baseline gap-2 text-right whitespace-nowrap tabular">
              <span className="text-[13px] text-muted-foreground">{fmtNum(s.count)}</span>
              <span className="w-12 text-sm font-semibold">{fmtPct(s.conversion)}</span>
            </span>
            <div
              className="relative col-span-2 col-start-2 mt-2 h-6 overflow-hidden rounded-md bg-accent"
              title={`${fmtNum(s.count)} of ${fmtNum(first)}`}
            >
              <div
                className="absolute inset-y-0 left-0 rounded-md bg-(--chart-1) transition-[width] duration-300 motion-reduce:transition-none"
                style={{ width: `${Math.max(0.5, s.conversion * 100)}%` }}
              />
            </div>
            <span className="col-span-2 col-start-2 mt-1.5 flex h-4 items-center text-xs text-muted-foreground tabular">
              {before
                ? `${dropped > 0 ? `${fmtNum(dropped)} dropped` : 'None dropped'}${s.medianMs !== null ? ` · median ${fmtSpan(s.medianMs)} from step ${i}` : ''}`
                : `${fmtNum(first)} ${funnel.unit === 'user' ? 'signed-in users' : 'sessions'} started here`}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** The steps while they're counted: each in its lines, its bar a bar. */
function FunnelLoading({ steps }: { steps: readonly AnalyticsStep[] }) {
  return (
    <div aria-busy className="flex flex-col divide-y">
      {keyed(steps, stepKey).map(({ key }, i) => (
        <div key={key} className={STEP}>
          <span className="text-xs text-muted-foreground tabular">{i + 1}</span>
          <span className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-40" />
          </span>
          <span className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-20" />
          </span>
          <Skeleton className="col-span-2 col-start-2 mt-2 h-6 rounded-md" />
          <span className="col-span-2 col-start-2 mt-1.5 flex h-4 items-center">
            <Skeleton className="h-2.5 w-36" />
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

const PERIODS: ReadonlyArray<{ value: RetentionPeriod; label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

const PERIOD_MS: Record<RetentionPeriod, number> = { week: 7 * 86_400_000, day: 86_400_000 };

const leastMs = (period: RetentionPeriod): number => rangeMs(RETENTION_SPANS[period].range) ?? 0;

/**
 * The range a change of period leaves the page on: a relative one the time
 * picker doesn't offer the new period, and at least its least span, becomes
 * the nearest it does. Twelve weeks read by day would otherwise be 84 cohorts
 * with nothing checked. A shorter one stays: the view reads its least span,
 * shown as picked.
 */
function rangeFor(period: RetentionPeriod, time: TimeSearch): string | undefined {
  if (time.from !== undefined) return undefined;
  const range = time.range ?? DEFAULT_RANGE;
  const { presets } = RETENTION_SPANS[period];
  const ms = rangeMs(range);
  if (presets.includes(range) || ms === undefined || ms < leastMs(period)) return undefined;
  return presets.toSorted((a, b) => Math.abs((rangeMs(a) ?? 0) - ms) - Math.abs((rangeMs(b) ?? 0) - ms))[0];
}

function Retention({ app, stage, time: pageTime, search, set, options }: TabProps) {
  const period: RetentionPeriod = search.period ?? 'week';
  const shown = useTime().window;
  // A day's window holds one weekly cohort: a short window reads the least span instead.
  const least = leastMs(period);
  const own = shown.to - shown.from < least;
  const time = own ? { range: RETENTION_SPANS[period].range } : pageTime;
  const atom = retentionAtom({ app, stage, time, period, start: search.start, return: search.return });
  const result = useSticky(useAtomValue(atom));
  // About how many cohorts the span holds, for the table's place while it's read.
  const cohorts = Math.ceil((own ? least : shown.to - shown.from) / PERIOD_MS[period]) + 1;
  // The last switch that moved the range: switching straight back puts the range it had back
  // (12 weeks → by day, 30 days → by week, 12 weeks again), unless it was changed since.
  const snapped = useRef<{ readonly from: string; readonly to: string } | undefined>(undefined);
  const changePeriod = (next: RetentionPeriod) => {
    const back = snapped.current && snapped.current.to === pageTime.range ? snapped.current.from : undefined;
    const range = back ?? rangeFor(next, pageTime);
    snapped.current =
      range === undefined || back !== undefined
        ? undefined
        : { from: pageTime.range ?? DEFAULT_RANGE, to: range };
    set({
      period: next === 'week' ? undefined : next,
      ...(range === undefined ? {} : { range, from: undefined, to: undefined }),
    });
  };
  return (
    <Panel
      flush
      title="Retention"
      description={`Share of signed-in users who came back, by the ${period} they started`}
    >
      {/* The same bar as a funnel's "within": what the triangle is of, above it. On a phone, a form's
          two columns, so the selects line up under each other whatever their words' widths. */}
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 border-y bg-muted px-5 py-2.5 text-[13px] text-muted-foreground sm:flex sm:flex-wrap">
        <span className="col-span-2">
          <Segmented<RetentionPeriod>
            label="Period"
            value={period}
            onChange={changePeriod}
            options={PERIODS}
          />
        </span>
        {/* Each phrase keeps its words with its select, so a narrow row wraps between them. */}
        <span className="contents sm:ml-2 sm:flex sm:items-center sm:gap-2">
          Cohorts by
          <StepSelect
            label="Cohort step"
            value={search.start}
            options={options}
            onChange={(start) => set({ start })}
            anyLabel="Any page view"
            className="min-w-40 max-sm:w-full"
          />
        </span>
        <span className="contents sm:flex sm:items-center sm:gap-2">
          returning to
          <StepSelect
            label="Return step"
            value={search.return}
            options={options}
            onChange={(ret) => set({ return: ret })}
            anyLabel="Any page view"
            className="min-w-40 max-sm:w-full"
          />
        </span>
      </div>
      <Loaded
        result={result}
        loading={<CohortsLoading rows={Math.min(cohorts, 16)} columns={Math.min(cohorts, 16)} />}
      >
        {(value) => <Cohorts retention={value} />}
      </Loaded>
    </Panel>
  );
}

/** A cohort row's height, loaded or not. */
const COHORT_ROW = 'h-9';

/** The cohort and its size stay put while the periods scroll under them (on a phone). */
const COHORT_CELL = 'sticky left-0 z-10 w-20 min-w-20 bg-card px-2 whitespace-nowrap';
const USERS_CELL = 'sticky left-[82px] z-10 w-16 min-w-16 bg-card px-2';

function Cohorts({ retention }: { retention: RetentionResponse }) {
  // One tooltip for every cell, so moving along a row reads as one that follows the pointer.
  const [tip] = useState(() => createTooltipController<string>());
  // The cell under the pointer: its cohort and its period's header are brought up with it.
  const [at, setAt] = useState<{ readonly row: number; readonly col: number } | undefined>();
  // Cohorts are UTC days and weeks, so their dates read in UTC.
  const day = timeFormat(true, { month: 'short', day: 'numeric' });
  const width = Math.max(1, ...retention.cohorts.map((c) => c.returned.length));
  const noun = retention.period === 'week' ? 'Week' : 'Day';
  const periods = Array.from({ length: width }, (_, i) => `${noun} ${i}`);
  // The ramp runs to the largest share after the first period: that one is the whole cohort, always
  // 100%, so it takes a neutral cell rather than the ramp's top, which would crowd the rest at its foot.
  const top =
    Math.max(
      0,
      ...retention.cohorts.flatMap((c) => (c.size ? c.returned.slice(1).map((r) => r / c.size) : [])),
    ) || 1;
  // What a cell's tooltip says: `Oct 12 cohort · week 2 · 714 of 1,664 users`.
  const tipOf = (row: number, col: number): string | undefined => {
    const c = retention.cohorts[row];
    const returned = c?.returned[col];
    if (!c || returned === undefined) return undefined;
    return `${day(c.start)} cohort · ${periods[col]!.toLowerCase()} · ${usersText(returned, c.size, col === 0)}`;
  };
  if (retention.cohorts.length === 0)
    return (
      <EmptyState title="No signed-in users in this range">
        Retention follows users across sessions, so it counts those signed in with the platform’s login.
      </EmptyState>
    );
  return (
    <div className="flex flex-col gap-2 px-4 pt-2 pb-3">
      {/* Wide enough for its columns, it fills the card; narrower, it scrolls inside it under the cohorts. */}
      <SideScroll>
        <table
          className="w-full border-separate border-spacing-0.5 text-[13px]"
          onPointerLeave={() => setAt(undefined)}
        >
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th scope="col" className={cn(COHORT_CELL, 'h-8 text-left font-medium')}>
                Cohort
              </th>
              <th scope="col" className={cn(USERS_CELL, 'text-right font-medium')}>
                Users
              </th>
              {periods.map((p, i) => (
                <th
                  key={p}
                  scope="col"
                  className={cn(
                    'min-w-14 px-1 text-center font-medium whitespace-nowrap transition-colors duration-100',
                    at?.col === i && 'text-foreground',
                  )}
                >
                  {p}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {retention.cohorts.map((c, row) => (
              <tr key={c.start}>
                <th
                  scope="row"
                  className={cn(
                    COHORT_ROW,
                    COHORT_CELL,
                    'text-left',
                    at?.row === row ? 'font-medium' : 'font-normal',
                  )}
                >
                  {day(c.start)}
                </th>
                <td className={cn(USERS_CELL, 'text-right tabular')}>{fmtNum(c.size)}</td>
                {periods.map((p, i) => (
                  <RetentionCell
                    key={p}
                    returned={c.returned[i]}
                    size={c.size}
                    first={i === 0}
                    top={top}
                    tip={tip}
                    payload={tipOf(row, i)}
                    onEnter={() => setAt({ row, col: i })}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </SideScroll>
      <Tooltip controller={tip} delay={150}>
        {/* Named as it reads, so it describes the cell it's open on; before any, by what it holds. */}
        <TooltipContent aria-label={(at && tipOf(at.row, at.col)) ?? 'Cohort counts'}>
          {(state) => (typeof state.payload === 'string' ? state.payload : null)}
        </TooltipContent>
      </Tooltip>
      {retention.sampled !== undefined && retention.sampled < 1 && (
        <p className="px-1 text-xs text-muted-foreground">{sourceNote(undefined, retention.sampled)}</p>
      )}
    </div>
  );
}

/** Scrolls sideways, its right edge fading while more is off to the right (a phone's later periods). */
function SideScroll({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const check = () => setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    check();
    el.addEventListener('scroll', check, { passive: true });
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(check);
    resized?.observe(el);
    return () => {
      el.removeEventListener('scroll', check);
      resized?.disconnect();
    };
  }, []);
  return (
    <div
      ref={ref}
      className={cn(
        'overflow-x-auto',
        more && 'mask-[linear-gradient(to_right,#000_calc(100%-3rem),transparent)]',
      )}
    >
      {children}
    </div>
  );
}

/** The triangle while it's read: its header and rows at their heights. */
function CohortsLoading({ rows, columns: count }: { rows: number; columns: number }) {
  return (
    <div aria-busy className="flex flex-col gap-0.5 px-4 pt-2.5 pb-3.5">
      <div className="flex h-8 items-center gap-0.5">
        <Skeleton className="h-3 w-20" />
      </div>
      {Array.from({ length: rows }, (_row, r) => (
        <div key={r} className={cn(COHORT_ROW, 'flex items-center gap-0.5')}>
          <Skeleton className="mr-2 h-3.5 w-12" />
          <Skeleton className="mr-2 h-3.5 w-10" />
          {Array.from({ length: Math.max(1, count - r) }, (_cell, c) => (
            <Skeleton
              key={c}
              className="h-full flex-1 rounded-[4px]"
              style={{ opacity: 1 - c * (0.7 / count) }}
            />
          ))}
          {Array.from({ length: Math.min(count, r) }, (_gap, c) => (
            <span key={`empty-${c}`} className="flex-1" />
          ))}
        </div>
      ))}
    </div>
  );
}

const exact = new Intl.NumberFormat();

/** The users behind a share, counted exactly (a share's whole point is its parts): the cohort's own period is all of it. */
const usersText = (returned: number, size: number, first: boolean) =>
  first ? `${exact.format(size)} users` : `${exact.format(returned)} of ${exact.format(size)} users`;

function RetentionCell({
  returned,
  size,
  first,
  top,
  tip,
  payload,
  onEnter,
}: {
  returned: number | undefined;
  size: number;
  /** The cohort's own period: all of it, neutral. */
  first: boolean;
  /** The share the ramp tops out at. */
  top: number;
  tip: TooltipController<string>;
  payload: string | undefined;
  onEnter: () => void;
}): ReactNode {
  if (returned === undefined) return <td aria-hidden />;
  const share = size ? returned / size : 0;
  const shade = Math.min(1, share / top);
  return (
    <TooltipTrigger
      controller={tip}
      payload={payload}
      render={
        <td
          // The share and the users behind it, read out where the tooltip isn't (a screen reader's table).
          aria-label={`${fmtPct(share)}, ${usersText(returned, size, first)}`}
          onPointerEnter={onEnter}
          className={cn(
            COHORT_ROW,
            'rounded-[4px] px-1 text-center tabular hover:outline-2 hover:-outline-offset-2 hover:outline-foreground hover:outline-solid',
            // The ink with the more contrast on the cell (`--share-*`): dark on light; on dark, black past 72%.
            first
              ? 'text-foreground'
              : share === 0
                ? 'text-subtle'
                : shade >= 0.72
                  ? 'text-foreground dark:text-black'
                  : 'text-foreground dark:text-white',
          )}
          style={{
            background: first
              ? 'var(--muted)'
              : `color-mix(in oklab, var(--share-100) ${Math.round(shade * 100)}%, var(--share-0))`,
          }}
        />
      }
    >
      {fmtPct(share)}
    </TooltipTrigger>
  );
}
