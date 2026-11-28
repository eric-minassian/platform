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
  EventsResponse,
  EventSummary,
  FunnelResponse,
  FunnelWithin,
  RetentionPeriod,
  RetentionResponse,
} from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { AsyncResult } from 'effect/reactivity';
import { ArrowRight, Plus, X } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import {
  eventLabel,
  type StepOptions,
  StepSelect,
  useStepOptions,
} from '../../components/analytics/step-select.tsx';
import { Sparkline } from '../../components/charts/sparkline.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import { Delta } from '../../components/delta.tsx';
import { Legend } from '../../components/metrics/metric-view.tsx';
import {
  EmptyState,
  ErrorNotice,
  Loaded,
  Loading,
  Mono,
  PageHeader,
  Panel,
  StatusPill,
  TableLoading,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../components/ui/input.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { Tabs, TabsList, TabsPanel, TabsTab } from '../../components/ui/tabs.tsx';
import { Tip } from '../../components/ui/tooltip.tsx';
import { eventPropsAtom, eventsAtom, funnelAtom, retentionAtom } from '../../data/analytics.ts';
import { fmtNum, fmtPct } from '../../format.ts';
import { bucketWord, fmtSpan, resMs, sourceNote, stepKey, stepLabel } from '../../lib/analytics.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { CATEGORICAL } from '../../lib/series.ts';
import { timeFormat, type TimeSearch } from '../../lib/time.ts';
import { cn, keyed } from '../../lib/utils.ts';
import { eventsRoute } from '../../router.tsx';

type Tab = 'trends' | 'funnels' | 'retention';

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

export function EventsPage() {
  const { app } = eventsRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title="Events">
      <Events app={app} stage={stage} />
    </RequiresAnalytics>
  );
}

function Events({ app, stage }: { app: string; stage: string }) {
  const search: Search = eventsRoute.useSearch();
  const navigate = useNavigate({ from: eventsRoute.fullPath });
  const time = useTime();
  const tab: Tab = search.tab ?? 'trends';
  const set = (patch: Partial<Search>, replace = true) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace });
  const options = useStepOptions(app, stage, time.search);
  const scope = { app, stage, time: time.search, search, set, options };
  return (
    <>
      <PageHeader
        title="Events"
        description="What people do in the app: the events it tracks, the funnels they make, and who comes back."
      />
      <Tabs
        value={tab}
        onValueChange={(next) => set({ tab: next === 'trends' ? undefined : (next as Tab) }, false)}
      >
        <TabsList aria-label="Events view">
          <TabsTab value="trends">Trends</TabsTab>
          <TabsTab value="funnels">Funnels</TabsTab>
          <TabsTab value="retention">Retention</TabsTab>
        </TabsList>
        <TabsPanel value="trends" className="flex flex-col gap-5 pt-5">
          {tab === 'trends' && <Trends {...scope} />}
        </TabsPanel>
        <TabsPanel value="funnels" className="flex flex-col gap-5 pt-5">
          {tab === 'funnels' && <Funnels {...scope} />}
        </TabsPanel>
        <TabsPanel value="retention" className="flex flex-col gap-5 pt-5">
          {tab === 'retention' && <Retention {...scope} />}
        </TabsPanel>
      </Tabs>
    </>
  );
}

interface TabProps {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
  readonly search: Search;
  readonly set: (patch: Partial<Search>, replace?: boolean) => void;
  readonly options: StepOptions;
}

// ---------------------------------------------------------------------------
// Trends
// ---------------------------------------------------------------------------

/** A declared event's name as code; the platform's own (`$rage_click`) in words. */
function EventName({ name }: { name: string }) {
  return name.startsWith('$') ? (
    <span className="truncate">{eventLabel(name)}</span>
  ) : (
    <Mono className="truncate">{name}</Mono>
  );
}

/** Lines on the trend chart: the busiest events, the rest stay in the table. */
const CHARTED = 6;

function Trends({ app, stage, time, search, set }: TabProps) {
  const atom = eventsAtom({ app, stage, time });
  useAutoRefresh(atom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;
  const ranked = useMemo(() => (data?.events ?? []).toSorted((a, b) => b.count - a.count), [data]);
  const selected = ranked.find((e) => e.name === search.event);
  return (
    <>
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} />}
      <Panel title="Over time" description={data ? `Events per ${bucketWord(data.res)}` : undefined}>
        <TrendChart data={data} ranked={ranked} waiting={result.waiting} />
      </Panel>
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-4',
          selected && 'xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]',
        )}
      >
        <Panel flush title="Events" description="Declared in plat.config.ts, and the platform’s own">
          {data ? (
            <EventsTable
              data={data}
              ranked={ranked}
              selected={selected?.name}
              onSelect={(name) => set({ event: name === search.event ? undefined : name, prop: undefined })}
              waiting={result.waiting}
            />
          ) : (
            <TableLoading rows={5} rowHeight={47} />
          )}
        </Panel>
        {selected && (
          <Props
            app={app}
            stage={stage}
            time={time}
            event={selected}
            prop={search.prop ?? (selected.name.startsWith('$') ? 'el' : undefined)}
            onProp={(prop) => set({ prop })}
            onClose={() => set({ event: undefined, prop: undefined })}
          />
        )}
      </div>
    </>
  );
}

const TREND_HEIGHT = 220;

function TrendChart({
  data,
  ranked,
  waiting,
}: {
  data: EventsResponse | undefined;
  ranked: readonly EventSummary[];
  waiting: boolean;
}) {
  const chart = useMemo(() => {
    if (!data) return undefined;
    const names = ranked.slice(0, CHARTED).map((e) => e.name);
    return {
      timestamps: data.series.map((p) => Date.parse(p.t)),
      lines: names.map((name, i) => ({
        key: name,
        id: name,
        label: eventLabel(name),
        unit: 'count',
        color: CATEGORICAL[i % CATEGORICAL.length]!,
        values: data.series.map((p) => p.counts[name] ?? 0),
      })),
    };
  }, [data, ranked]);
  if (!data || !chart) return <Skeleton aria-busy style={{ height: TREND_HEIGHT + 28 }} />;
  if (chart.lines.length === 0)
    return (
      <div style={{ height: TREND_HEIGHT + 28 }} className="grid place-items-center">
        <EmptyState title="No events in this range">
          Track them with <Mono>track()</Mono> from <Mono>@ericminassian/platform/client</Mono>.
        </EmptyState>
      </div>
    );
  return (
    <div className={cn('flex flex-col gap-3 transition-opacity', waiting && 'opacity-70')}>
      <div className="h-4">
        <Legend lines={chart.lines} kind="line" />
      </div>
      <TimeChart
        timestamps={chart.timestamps}
        stepMs={resMs(data.res)}
        series={chart.lines}
        kind="line"
        format={fmtNum}
        height={TREND_HEIGHT}
        minTop={4}
        ariaLabel="Events over time"
      />
    </div>
  );
}

const eventCol = columns<EventSummary & { readonly trend: readonly number[] }>();

/** The events table's columns: each event, its count, its change and its trend. */
function eventColumns() {
  return eventCol.columns([
    eventCol.accessor('name', {
      header: 'Event',
      cell: ({ row }) => (
        <span className="flex min-w-0 items-center gap-2">
          <EventName name={row.original.name} />
          {!row.original.declared && <StatusPill tone="muted">Not declared</StatusPill>}
        </span>
      ),
    }),
    eventCol.accessor('count', {
      header: 'Count',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    eventCol.accessor((e) => (e.previous ? (e.count - e.previous) / e.previous : 0), {
      id: 'change',
      header: 'Change',
      meta: { className: 'text-[13px] text-muted-foreground whitespace-nowrap' },
      cell: ({ row }) => <Delta now={row.original.count} before={row.original.previous} better="none" />,
    }),
    eventCol.display({
      id: 'trend',
      header: () => <span className="sr-only">Trend</span>,
      meta: { className: 'w-0' },
      cell: ({ row }) => <Sparkline values={row.original.trend} width={96} height={22} />,
    }),
  ]);
}

function EventsTable({
  data,
  ranked,
  selected,
  onSelect,
  waiting,
}: {
  data: EventsResponse;
  ranked: readonly EventSummary[];
  selected: string | undefined;
  onSelect: (name: string) => void;
  waiting: boolean;
}) {
  const rows = useMemo(
    () => ranked.map((e) => ({ ...e, trend: data.series.map((p) => p.counts[e.name] ?? 0) })),
    [ranked, data],
  );
  const tableColumns = useMemo(() => eventColumns(), []);
  return (
    <div className={cn('transition-opacity', waiting && 'opacity-70')}>
      <DataTable
        columns={tableColumns}
        data={rows}
        getRowId={(e) => e.name}
        onRowClick={(e) => onSelect(e.name)}
        isSelected={(e) => e.name === selected}
        empty={<EmptyState title="No events in this range" />}
      />
    </div>
  );
}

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
  prop: string | undefined;
  onProp: (prop: string | undefined) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(prop ?? '');
  const commit = () => onProp(draft.trim() || undefined);
  return (
    <Panel
      title={
        <>
          By prop · <EventName name={event.name} />
        </>
      }
      description="How often each value of one of its props came"
      actions={
        <Tip label="Close">
          <Button variant="ghost" size="icon-sm" aria-label="Close the props" onClick={onClose}>
            <X />
          </Button>
        </Tip>
      }
      className="xl:sticky xl:top-4"
    >
      <form
        className="mb-4"
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
      >
        <InputGroup size="sm">
          <InputGroupAddon>Prop</InputGroupAddon>
          <InputGroupInput
            aria-label="Prop"
            value={draft}
            onValueChange={setDraft}
            onBlur={commit}
            placeholder="e.g. size"
            className="font-mono text-[12.5px]"
          />
        </InputGroup>
      </form>
      {prop ? (
        <PropValues app={app} stage={stage} time={time} name={event.name} prop={prop} />
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Name a prop the app passes to <Mono>track()</Mono> with this event.
        </p>
      )}
    </Panel>
  );
}

function PropValues({
  app,
  stage,
  time,
  name,
  prop,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  name: string;
  prop: string;
}) {
  const result = useSticky(useAtomValue(eventPropsAtom({ app, stage, time, name, prop })));
  return AsyncResult.match(result, {
    onInitial: () => <Loading rows={4} className="p-0" />,
    onFailure: ({ cause }) => <ErrorNotice error={cause} />,
    onSuccess: ({ value, waiting }) => {
      const max = Math.max(1, ...value.rows.map((r) => r.count));
      const note = sourceNote('insights', value.sampled);
      return value.rows.length === 0 ? (
        <EmptyState title={`No ${prop} on ${eventLabel(name)} in this range`} className="py-6" />
      ) : (
        <div className={cn('flex flex-col gap-2 transition-opacity', waiting && 'opacity-70')}>
          <ul aria-label={`${eventLabel(name)} by ${prop}`} className="flex flex-col">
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
                <Mono className="relative truncate">{r.value || '(empty)'}</Mono>
                <span className="relative text-right tabular">{fmtNum(r.count)}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{note}</p>
        </div>
      );
    },
  });
}

// ---------------------------------------------------------------------------
// Funnels
// ---------------------------------------------------------------------------

const WITHIN: ReadonlyArray<{ value: FunnelWithin; label: string }> = [
  { value: 'session', label: 'Session' },
  { value: '1h', label: '1 hour' },
  { value: '1d', label: '1 day' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
];

const MAX_STEPS = 8;

/** A first funnel to look at: the busiest page, then the first declared event. */
function defaultSteps(options: StepOptions): AnalyticsStep[] {
  const page = options.pages[0];
  const event = options.events.find((e) => !e.startsWith('$'));
  return [
    ...(page ? [{ kind: 'page' as const, route: page }] : []),
    ...(event ? [{ kind: 'event' as const, name: event }] : []),
  ];
}

/** A step not in the funnel yet, for "Add step". */
function nextStep(steps: readonly AnalyticsStep[], options: StepOptions): AnalyticsStep | undefined {
  const used = new Set(steps.map(stepKey));
  const candidates: AnalyticsStep[] = [
    ...options.events.filter((e) => !e.startsWith('$')).map((name) => ({ kind: 'event' as const, name })),
    ...options.pages.map((route) => ({ kind: 'page' as const, route })),
  ];
  return candidates.find((c) => !used.has(stepKey(c)));
}

function Funnels({ app, stage, time, search, set, options }: TabProps) {
  const steps = search.steps ?? defaultSteps(options);
  const within: FunnelWithin = search.within ?? 'session';
  const setSteps = (next: readonly AnalyticsStep[]) => set({ steps: [...next] });
  const ready = steps.length >= 2;
  const add = nextStep(steps, options);
  return (
    <>
      <section aria-label="Funnel steps" className="rounded-xl border bg-card">
        <ol className="flex flex-wrap items-center gap-2 px-4 py-3">
          {keyed(steps, stepKey).map(({ key, item: step }, i) => (
            <li key={key} className="flex items-center gap-2">
              {i > 0 && <ArrowRight aria-hidden className="size-3.5 text-subtle" />}
              <span className="flex items-center gap-1 rounded-lg border bg-muted py-0.5 pr-0.5 pl-2">
                <span className="text-xs font-medium text-muted-foreground tabular">{i + 1}</span>
                <StepSelect
                  label={`Step ${i + 1}`}
                  value={step}
                  options={options}
                  onChange={(next) => next && setSteps(steps.map((s, j) => (j === i ? next : s)))}
                  className="min-w-36 border-0 bg-transparent shadow-none"
                />
                <Tip label="Remove step">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove step ${i + 1}`}
                    onClick={() => setSteps(steps.filter((_, j) => j !== i))}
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
              disabled={steps.length >= MAX_STEPS || !add}
              onClick={() => add && setSteps([...steps, add])}
            >
              <Plus />
              Step
            </Button>
          </li>
        </ol>
        <div className="flex flex-wrap items-center gap-3 rounded-b-xl border-t bg-muted px-4 py-2.5 text-[13px] text-muted-foreground">
          <span>In order, within</span>
          <Segmented
            label="Within"
            value={within}
            onChange={(w) => set({ within: w === 'session' ? undefined : w })}
            options={WITHIN}
          />
          <span>
            {within === 'session' ? 'one session, by anyone' : 'of the first step, by one signed-in user'}
          </span>
        </div>
      </section>
      {ready ? (
        <FunnelResult app={app} stage={stage} time={time} steps={steps} within={within} />
      ) : (
        <Panel>
          <EmptyState title="Pick at least two steps">
            A funnel follows people through events and page views, in order.
          </EmptyState>
        </Panel>
      )}
    </>
  );
}

const FUNNEL_HEIGHT = 224;

function FunnelResult({
  app,
  stage,
  time,
  steps,
  within,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  steps: readonly AnalyticsStep[];
  within: FunnelWithin;
}) {
  const atom = funnelAtom({ app, stage, time, steps, within });
  const result = useSticky(useAtomValue(atom));
  const value = AsyncResult.isSuccess(result) ? result.value : undefined;
  const unit = value?.unit === 'user' ? 'signed-in users' : 'sessions';
  return (
    <Panel
      title="Conversion"
      description={
        value
          ? `Of ${unit} that did the first step${value.sampled ? `, ${sourceNote(undefined, value.sampled)}` : ''}`
          : undefined
      }
    >
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} className="mb-3" />}
      {value ? (
        <FunnelBars funnel={value} waiting={result.waiting} />
      ) : (
        <div
          aria-busy
          className="grid gap-3"
          style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
        >
          {keyed(steps, stepKey).map(({ key }, i) => (
            <Skeleton key={key} style={{ height: FUNNEL_HEIGHT + 56, opacity: 1 - i * 0.12 }} />
          ))}
        </div>
      )}
    </Panel>
  );
}

function FunnelBars({ funnel, waiting }: { funnel: FunnelResponse; waiting: boolean }) {
  const first = funnel.steps[0]?.count ?? 0;
  if (first === 0)
    return (
      <div style={{ height: FUNNEL_HEIGHT + 56 }} className="grid place-items-center">
        <EmptyState title="Nobody did the first step in this range" />
      </div>
    );
  return (
    <ol
      aria-label="Funnel"
      className={cn('grid gap-3 transition-opacity', waiting && 'opacity-70')}
      style={{ gridTemplateColumns: `repeat(${funnel.steps.length}, minmax(0, 1fr))` }}
    >
      {keyed(funnel.steps, (s) => stepKey(s.step)).map(({ key, item: s }, i) => {
        const before = funnel.steps[i - 1];
        const dropped = before ? before.count - s.count : 0;
        return (
          <li key={key} className="flex min-w-0 flex-col gap-2">
            <div className="flex min-w-0 items-baseline gap-1.5 text-[13px]">
              <span className="text-xs text-muted-foreground tabular">{i + 1}</span>
              <span className="truncate font-medium" title={stepLabel(s.step)}>
                {s.step.kind === 'event' ? <EventName name={s.step.name} /> : stepLabel(s.step)}
              </span>
            </div>
            <div
              className="relative overflow-hidden rounded-md bg-accent"
              style={{ height: FUNNEL_HEIGHT }}
              title={`${fmtNum(s.count)} of ${fmtNum(first)}`}
            >
              <div
                className="absolute inset-x-0 bottom-0 rounded-md bg-(--chart-1) transition-[height] duration-300 motion-reduce:transition-none"
                style={{ height: `${Math.max(0.5, s.conversion * 100)}%` }}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-lg font-semibold tracking-tight tabular">
                {fmtPct(s.conversion, s.conversion < 0.1 ? 1 : 0)}
              </span>
              <span className="text-xs text-muted-foreground tabular">{fmtNum(s.count)}</span>
              {before && (
                <span className="text-xs text-muted-foreground tabular">
                  {dropped > 0 ? `${fmtNum(dropped)} dropped` : 'none dropped'}
                  {s.medianMs !== null && ` · median ${fmtSpan(s.medianMs)}`}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

const PERIODS: ReadonlyArray<{ value: RetentionPeriod; label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

/** The least a retention view reads: eight weeks, or fourteen days (the API's own defaults). */
const RETENTION_SPAN: Record<
  RetentionPeriod,
  { readonly range: string; readonly ms: number; readonly words: string }
> = {
  week: { range: '56d', ms: 56 * 86_400_000, words: 'the last 8 weeks' },
  day: { range: '14d', ms: 14 * 86_400_000, words: 'the last 14 days' },
};

function Retention({ app, stage, time: pageTime, search, set, options }: TabProps) {
  const period: RetentionPeriod = search.period ?? 'week';
  const shown = useTime().window;
  // A day's window holds one weekly cohort: a short window reads the API's default span instead.
  const span = RETENTION_SPAN[period];
  const own = shown.to - shown.from < span.ms;
  const time = own ? { range: span.range } : pageTime;
  const atom = retentionAtom({ app, stage, time, period, start: search.start, return: search.return });
  const result = useSticky(useAtomValue(atom));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
        <Segmented
          label="Period"
          value={period}
          onChange={(p) => set({ period: p === 'week' ? undefined : p })}
          options={PERIODS}
        />
        <span className="ml-2">Cohorts by</span>
        <StepSelect
          label="Cohort step"
          value={search.start}
          options={options}
          onChange={(start) => set({ start })}
          anyLabel="Any page view"
          className="min-w-40"
        />
        <span>returning to</span>
        <StepSelect
          label="Return step"
          value={search.return}
          options={options}
          onChange={(ret) => set({ return: ret })}
          anyLabel="Any page view"
          className="min-w-40"
        />
      </div>
      <Panel
        flush
        title="Retention"
        description={`Signed-in users by when they first did it, and the share that came back each ${period} after, over ${own ? span.words : 'the page’s window'}`}
      >
        <Loaded result={result} loading={<Loading rows={8} />}>
          {(value) => <Cohorts retention={value} />}
        </Loaded>
      </Panel>
    </>
  );
}

function Cohorts({ retention }: { retention: RetentionResponse }) {
  // Cohorts are UTC days and weeks, so their dates read in UTC.
  const day = timeFormat(true, { month: 'short', day: 'numeric' });
  const width = Math.max(1, ...retention.cohorts.map((c) => c.returned.length));
  const noun = retention.period === 'week' ? 'Week' : 'Day';
  const periods = Array.from({ length: width }, (_, i) => `${noun} ${i}`);
  if (retention.cohorts.length === 0)
    return (
      <EmptyState title="No signed-in users in this range">
        Retention follows users across sessions, so it counts those signed in with the platform’s login.
      </EmptyState>
    );
  return (
    <div className="overflow-x-auto pb-2">
      <table className="border-separate border-spacing-0.5 px-4 text-[13px]">
        <thead>
          <tr className="text-xs text-muted-foreground">
            <th scope="col" className="h-8 w-24 px-2 text-left font-medium">
              Cohort
            </th>
            <th scope="col" className="px-2 text-right font-medium">
              Users
            </th>
            {periods.map((period) => (
              <th
                key={period}
                scope="col"
                className="w-16 min-w-16 px-1 text-center font-medium whitespace-nowrap"
              >
                {period}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {retention.cohorts.map((c) => (
            <tr key={c.start}>
              <th scope="row" className="h-9 px-2 text-left font-normal whitespace-nowrap">
                {day(c.start)}
              </th>
              <td className="px-2 text-right tabular">{fmtNum(c.size)}</td>
              {periods.map((period, i) => (
                <RetentionCell key={period} returned={c.returned[i]} size={c.size} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {retention.sampled !== undefined && (
        <p className="px-5 pt-2 text-xs text-muted-foreground">{sourceNote(undefined, retention.sampled)}</p>
      )}
    </div>
  );
}

function RetentionCell({ returned, size }: { returned: number | undefined; size: number }): ReactNode {
  if (returned === undefined) return <td aria-hidden />;
  const share = size ? returned / size : 0;
  return (
    <td
      title={`${fmtNum(returned)} of ${fmtNum(size)}`}
      className={cn(
        'h-9 rounded-[4px] px-1 text-center tabular',
        share >= 0.55 ? 'text-white' : share === 0 ? 'text-subtle' : 'text-foreground',
      )}
      style={{
        background: `color-mix(in oklab, var(--chart-1) ${Math.round(6 + share * 88)}%, transparent)`,
      }}
    >
      {fmtPct(share, 0)}
    </td>
  );
}
