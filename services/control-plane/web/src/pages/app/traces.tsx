/**
 * Requests and jobs that started traces: their durations over time and a
 * list, filtered by route, job, outcome, duration, and whether their spans
 * were kept. Failed and slow ones always keep them, so a slow outlier opens
 * into a full waterfall.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  SLOW_TRACE_MS,
  TRACE_SAMPLE_RATE,
  type TraceFilters,
  type TraceSummary,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { X } from 'lucide-react';
import { useDeferredValue, useMemo, useState } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { heldFade } from '../../components/charts/chart-group.tsx';
import { DurationScatter } from '../../components/charts/scatter.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  Loading,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  RouteLabel,
  StatusText,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Label } from '../../components/ui/label.tsx';
import { NumberInput } from '../../components/ui/number-input.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { type PickerOption, ValuePicker } from '../../components/value-picker.tsx';
import { family } from '../../data/atoms.ts';
import { useLiveManifest } from '../../data/hooks.ts';
import { fmtMs, fmtNum, shortId } from '../../format.ts';
import { isStandIn, useAutoRefresh, useHeld, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { apiTime, timeFormat, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { tracesRoute } from '../../router.tsx';

/** Rows the trace list shows at first, and adds each time. */
const PAGE = 50;

const tracesAtom = family(
  (k: { app: string; stage: string; time: TimeSearch; f: TraceFilters; limit: number }) =>
    fresh(
      ApiClient.query('observe', 'traces', {
        params: { app: k.app },
        query: {
          stage: k.stage,
          ...apiTime(k.time),
          ...(Object.keys(k.f).length ? { f: k.f } : {}),
          limit: k.limit,
        },
        timeToLive,
      }),
      { staleTime: '30 seconds' },
    ),
);

const jobsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'jobs', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time) },
      timeToLive,
    }),
  ),
);
const routesAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'routes', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time) },
      timeToLive,
    }),
  ),
);

const KINDS = [
  { value: 'all', label: 'All' },
  { value: 'req', label: 'Requests' },
  { value: 'job', label: 'Jobs' },
] as const;
/** With analytics, a page view starts the trace of the calls its page made while loading. */
const KINDS_WITH_VIEWS = [...KINDS, { value: 'view', label: 'Page views' }] as const;

const OUTCOMES = [
  { value: 'any', label: 'Any outcome' },
  { value: 'error', label: 'Failed' },
  { value: 'ok', label: 'Succeeded' },
] as const;

const col = columns<TraceSummary>();

function traceColumns(app: string, utc: boolean, longest: number) {
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return col.columns([
    col.accessor('ts', {
      header: 'Started',
      cell: ({ getValue }) => (
        <span className="font-mono text-[12px] whitespace-nowrap text-muted-foreground">
          {when(getValue())}
        </span>
      ),
    }),
    col.accessor('name', {
      header: 'Started by',
      // Takes the room the other columns leave, and truncates there rather than widening the table.
      meta: { className: 'w-full max-w-0' },
      cell: ({ row, getValue }) => (
        <Link
          to="/apps/$app/traces/$trace"
          params={{ app, trace: row.original.trace }}
          search={(prev) => ({ ...prev, at: Date.parse(row.original.ts) })}
          onClick={(e) => e.stopPropagation()}
          className="inline-flex max-w-full rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
        >
          <RouteLabel route={getValue()} />
        </Link>
      ),
    }),
    col.accessor((t) => (t.failed ? 1 : 0), {
      id: 'outcome',
      header: 'Outcome',
      // On a phone a failed trace's duration turns red instead.
      meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ row }) => {
        const t = row.original;
        return (
          <StatusText tone={t.failed ? 'bad' : 'ok'} className="tabular">
            {t.status ?? (t.failed ? 'Failed' : 'OK')}
          </StatusText>
        );
      },
    }),
    col.accessor('dur', {
      header: 'Duration',
      meta: { numeric: true },
      cell: ({ row }) => {
        const t = row.original;
        return (
          <span className="inline-flex items-center justify-end gap-2">
            <span
              aria-hidden
              className={cn('h-1.5 rounded-full max-sm:hidden', t.failed ? 'bg-bad-mark' : 'bg-(--chart-1)')}
              style={{ width: `${Math.max(2, (t.dur / longest) * 96)}px` }}
            />
            <span className={cn('w-14 text-right', t.failed && 'max-sm:text-bad')}>{fmtMs(t.dur)}</span>
          </span>
        );
      },
    }),
    col.accessor((t) => (t.recorded ? 1 : 0), {
      id: 'spans',
      header: 'Spans',
      meta: { className: 'max-md:hidden', headerClassName: 'max-md:hidden' },
      cell: ({ row }) => {
        const t = row.original;
        // Plain words in every row: kept, how many calls weren't, or none made.
        if (t.recorded) return 'Kept';
        if (!t.calls) return <span className="text-subtle">None</span>;
        return (
          <span className="whitespace-nowrap text-muted-foreground">
            <span className="tabular">{fmtNum(t.calls)}</span> not kept
          </span>
        );
      },
    }),
    col.accessor((t) => t.rev ?? '', {
      id: 'rev',
      header: 'Deployment',
      meta: { className: 'max-md:hidden', headerClassName: 'max-md:hidden' },
      cell: ({ getValue }) => <Mono className="text-muted-foreground">{shortId(getValue())}</Mono>,
    }),
  ]);
}

export function TracesPage() {
  const { app } = tracesRoute.useParams();
  const search = tracesRoute.useSearch();
  const navigate = useNavigate({ from: tracesRoute.fullPath });
  const stage = useStage();
  const time = useTime();
  const f = search.f ?? {};
  const setFilters = (next: TraceFilters) => {
    const clean = Object.fromEntries(
      Object.entries(next).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)),
    ) as TraceFilters;
    void navigate({ search: (prev) => ({ ...prev, f: Object.keys(clean).length ? clean : undefined }) });
  };
  // The trace's moment narrows the read of its lines to the half hour around it.
  const openTrace = (trace: string, at: number) =>
    void navigate({
      to: '/apps/$app/traces/$trace',
      params: { app, trace },
      search: (prev) => ({ ...prev, at }),
    });
  // Each part reads its own answers, so one arriving redraws that part, not the page.
  return (
    <>
      <PageHeader
        title="Traces"
        description={`Spans are kept for failed requests and jobs, for those taking ${SLOW_TRACE_MS / 1000}s or longer, and for 1 in ${Math.round(1 / TRACE_SAMPLE_RATE)} traces.`}
      />
      <TraceFilterBar app={app} stage={stage} time={time.search} f={f} onChange={setFilters} />
      <Durations app={app} stage={stage} f={f} onOpen={openTrace} />
      <TraceList app={app} stage={stage} f={f} onOpen={openTrace} />
    </>
  );
}

function TraceFilterBar({
  app,
  stage,
  time,
  f,
  onChange: setFilters,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  f: TraceFilters;
  onChange: (f: TraceFilters) => void;
}) {
  const [minDraft, setMinDraft] = useState<number | null>(f.minMs ?? null);
  const views = useLiveManifest(app, stage)?.analytics !== undefined || f.kind === 'view';
  // Page views alone: the filters on what calls did (route, job, outcome, duration, spans) match none of them.
  const viewsOnly = f.kind === 'view';
  const routeOptions: PickerOption[] = Option.getOrElse(
    AsyncResult.value(useAtomValue(routesAtom({ app, stage, time }))),
    () => [],
  )
    .toSorted((a, b) => b.req - a.req)
    .map((r) => ({ value: `${r.method} ${r.route}`, hint: fmtNum(r.req) }));
  const jobOptions: PickerOption[] =
    Option.getOrUndefined(AsyncResult.value(useAtomValue(jobsAtom({ app, stage, time }))))?.jobs.map((j) => ({
      value: `${j.kind}:${j.name}`,
      hint: fmtNum(j.ok + j.error),
    })) ?? [];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Segmented
        label="Kind"
        value={f.kind ?? 'all'}
        onChange={(k) => {
          if (k === 'view') setMinDraft(null);
          setFilters(k === 'view' ? { kind: 'view' } : { ...f, kind: k === 'all' ? undefined : k });
        }}
        options={views ? KINDS_WITH_VIEWS : KINDS}
      />
      {f.kind !== 'job' && !viewsOnly && (
        <ValuePicker
          label="All routes"
          name="Routes"
          options={routeOptions}
          selected={f.routes ?? []}
          onChange={(routes) => setFilters({ ...f, routes })}
          allowCustom
        />
      )}
      {f.kind !== 'req' && f.kind !== 'view' && jobOptions.length > 0 && (
        <ValuePicker
          label="All jobs"
          name="Jobs"
          options={jobOptions}
          selected={f.jobs ?? []}
          onChange={(jobs) => setFilters({ ...f, jobs })}
          allowCustom
        />
      )}
      {!viewsOnly && (
        <>
          <Segmented
            label="Outcome"
            value={f.outcome ?? 'any'}
            onChange={(o) => setFilters({ ...f, outcome: o === 'any' ? undefined : o })}
            options={OUTCOMES}
          />
          <div className="flex items-center gap-2">
            <Label htmlFor="traces-min" className="font-normal text-muted-foreground">
              At least
            </Label>
            <NumberInput
              id="traces-min"
              className="h-7 w-32"
              placeholder="0ms"
              min={0}
              step={50}
              largeStep={500}
              format={{ style: 'unit', unit: 'millisecond', unitDisplay: 'narrow' }}
              value={minDraft}
              onValueChange={setMinDraft}
              onValueCommit={(ms) => setFilters({ ...f, minMs: ms !== null && ms > 0 ? ms : undefined })}
            />
          </div>
          <div className="flex items-center gap-2 pl-1">
            <Switch
              id="traces-recorded"
              size="sm"
              checked={f.recorded ?? false}
              onCheckedChange={(on) => setFilters({ ...f, recorded: on || undefined })}
            />
            <Label htmlFor="traces-recorded" className="font-normal">
              Only with spans
            </Label>
          </div>
        </>
      )}
      {Object.keys(f).length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setMinDraft(null);
            setFilters({});
          }}
        >
          <X />
          Clear filters
        </Button>
      )}
    </div>
  );
}

/** Traces with spans over the window, by duration: the newest few hundred would cover only minutes. */
function Durations({
  app,
  stage,
  f,
  onOpen,
}: {
  app: string;
  stage: string;
  f: TraceFilters;
  onOpen: (trace: string, at: number) => void;
}) {
  const time = useTime();
  const atom = tracesAtom({ app, stage, time: time.search, f: { ...f, recorded: true }, limit: 1000 });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const spread = Option.getOrUndefined(AsyncResult.value(result));
  const stale = isStandIn(result);
  // Held durations are plotted against the window they were read for.
  const held = useHeld(time.window, stale);
  const points = useMemo(
    () =>
      (spread?.traces ?? []).map((t) => ({
        id: t.trace,
        at: new Date(t.ts),
        ms: Math.max(t.dur, 1),
        failed: t.failed,
        label: t.name,
      })),
    [spread],
  );
  return (
    <Panel
      title="Duration"
      description={
        f.kind === 'view'
          ? 'Page views by time to first paint. Click one to open it, drag to zoom.'
          : 'Traces with spans: failed, slow and sampled. Click one to open it, drag to zoom.'
      }
      actions={
        spread && (
          <span className={cn('text-xs text-muted-foreground tabular', stale && 'opacity-60')}>
            {fmtNum(points.length)}
            {spread.truncated ? '+' : ''} traces · {fmtNum(points.filter((p) => p.failed).length)} failed
          </span>
        )
      }
    >
      {spread === undefined && result._tag === 'Failure' ? (
        <LoadError error={result.cause} className="min-h-50 justify-center py-0" />
      ) : (
        <div aria-busy={stale || undefined} className={heldFade(stale)}>
          <DurationScatter
            points={points}
            from={held.from}
            to={held.to}
            onOpen={onOpen}
            loading={spread === undefined}
            ariaLabel="Trace durations over time"
          />
        </div>
      )}
    </Panel>
  );
}

const NO_TRACES: readonly TraceSummary[] = [];

function TraceList({
  app,
  stage,
  f,
  onOpen,
}: {
  app: string;
  stage: string;
  f: TraceFilters;
  onOpen: (trace: string, at: number) => void;
}) {
  const time = useTime();
  const { utc } = usePrefs();
  const atom = tracesAtom({ app, stage, time: time.search, f, limit: 300 });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const value = Option.getOrUndefined(AsyncResult.value(result));
  // The last filters' traces stand in, dimmed, until the new filters' arrive.
  const stale = isStandIn(result);
  // Hundreds of rows at once make a page miles long: they're shown a page at a time.
  const [shown, setShown] = useState(PAGE);
  const traces = value?.traces ?? NO_TRACES;
  const page = useMemo(() => traces.slice(0, shown), [traces, shown]);
  // The rows draw in the background, a few at a time between frames, so the page's first paint
  // (and the chart's) doesn't wait on a long table.
  const rows = useDeferredValue(page, NO_TRACES);
  const drawing = rows !== page;
  // Old rows stay dimmed until the new ones are drawn, not only until they've arrived.
  const dim = stale || (drawing && rows.length > 0);
  const longest = Math.max(1, ...traces.map((t) => t.dur));
  const tableColumns = useMemo(() => traceColumns(app, utc, longest), [app, utc, longest]);
  return (
    <Panel
      flush
      title="Newest first"
      description={
        value?.truncated
          ? `The newest ${fmtNum(traces.length)} that match; narrow the range or filters for the rest.`
          : undefined
      }
      footer={
        traces.length > shown ? (
          <>
            <span className="tabular">
              {fmtNum(shown)} of {fmtNum(traces.length)}
            </span>
            <Button variant="outline" size="xs" className="ml-auto" onClick={() => setShown((n) => n + PAGE)}>
              Show {fmtNum(Math.min(PAGE, traces.length - shown))} more
            </Button>
          </>
        ) : undefined
      }
    >
      <div
        aria-busy={dim || undefined}
        className={cn('transition-opacity duration-200', dim && 'opacity-60')}
      >
        <DataTable
          columns={tableColumns}
          data={rows}
          getRowId={(t) => t.trace}
          onRowClick={(t) => onOpen(t.trace, Date.parse(t.ts))}
          dense
          empty={
            result._tag === 'Failure' ? (
              <LoadError error={result.cause} />
            ) : AsyncResult.isInitial(result) || drawing ? (
              <Loading rows={8} />
            ) : (
              <EmptyState title="No traces match">
                Widen the time range or loosen the filters. Requests older than the stage's log retention are
                gone.
              </EmptyState>
            )
          }
        />
      </div>
    </Panel>
  );
}
