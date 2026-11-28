/**
 * An app stage's background work: runs per queue, event subscription, cron
 * and invoke over the page's window, runs and failures over time, jobs
 * waiting to retry, crons to run by hand, and the dead letters (jobs that
 * failed every attempt) to run again or discard.
 */
import { useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react';
import {
  type DeadLetterItem,
  type DeadLettersResponse,
  type JobStats,
  type JobsResponse,
  type MetricsView,
  QUERY_RESOLUTION_MS,
  type QueueStats,
  type SeriesQuery,
} from '@ericminassian/platform-core';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { LoaderCircle, Play, RotateCcw, Trash2 } from 'lucide-react';
import { type MouseEvent, type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { ConfirmAction } from '../../components/actions/confirm-action.tsx';
import { report } from '../../components/actions/report.ts';
import { SPARKLINE_POINTS, Sparkline, settled } from '../../components/charts/sparkline.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import { ChartPanel } from '../../components/metrics/chart-panel.tsx';
import {
  EmptyState,
  Fact,
  Facts,
  Loaded,
  Mono,
  PageHeader,
  Flagged,
  Loading,
  Panel,
  Stat,
  PendingFigure,
  Stats,
  StatsError,
  StatsLoading,
} from '../../components/page.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { Button } from '../../components/ui/button.tsx';
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '../../components/ui/drawer.tsx';
import { confirm } from '../../components/ui/overlays.tsx';
import { family, seriesAtom } from '../../data/atoms.ts';
import { fmtDateTime, fmtMs, fmtNum, fmtPct, relTime } from '../../format.ts';
import { isStandIn, useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { apiTime, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
import { appRoute } from '../../router.tsx';

/** Reactivity key of an app's scheduled jobs and dead letters. */
const queuesChanged = (app: string) => [`queues:${app}`];

const jobsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'jobs', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time) },
      timeToLive,
    }),
  ),
);
const queuesAtom = family((k: { app: string; stage: string }) =>
  fresh(
    ApiClient.query('observe', 'queues', {
      params: { app: k.app },
      query: { stage: k.stage },
      reactivityKeys: queuesChanged(k.app),
      timeToLive,
    }),
    { every: '15 seconds' },
  ),
);
const deadLettersAtom = family((k: { app: string; stage: string }) =>
  fresh(
    ApiClient.query('observe', 'deadLetters', {
      params: { app: k.app },
      query: { stage: k.stage },
      reactivityKeys: queuesChanged(k.app),
      timeToLive,
    }),
    { every: '15 seconds' },
  ),
);
const runCronAtom = ApiClient.mutation('manage', 'runCron');
const redriveAtom = ApiClient.mutation('manage', 'redrive');
const discardAtom = ApiClient.mutation('manage', 'discard');

const RUNS: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', groupBy: 'outcome' }],
  chart: 'bar',
};
const FAILURES: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', filter: { outcome: 'error' }, groupBy: 'job' }],
  chart: 'bar',
};
const DURATION: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'job_duration', stat: 'p95', groupBy: 'job' }],
  chart: 'line',
  scale: 'log',
};
const RUNS_BY_JOB: SeriesQuery = { metric: 'jobs', stat: 'count', groupBy: 'job' };

const plural = (n: number, one: string, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;

export function JobsPage(): ReactElement {
  const { app } = appRoute.useParams();
  const stage = useStage();
  const time = useTime();
  const atom = jobsAtom({ app, stage, time: time.search });
  useAutoRefresh(atom, time.search.from === undefined);
  const refreshJobs = useAtomRefresh(atom);
  const jobs = useSticky(useAtomValue(atom));
  const queues = useAtomValue(queuesAtom({ app, stage }));
  const letters = useAtomValue(deadLettersAtom({ app, stage }));
  return (
    <>
      <PageHeader title="Jobs" description={`Queue, event, cron and invoke runs on ${stage}.`} />
      <div className={cn('transition-opacity duration-200', isStandIn(jobs) && 'opacity-60')}>
        <Figures
          jobs={jobs}
          queues={Option.getOrUndefined(AsyncResult.value(queues))}
          letters={Option.getOrUndefined(AsyncResult.value(letters))}
        />
      </div>
      <div className="grid grid-cols-1 gap-4 @min-[54rem]:grid-cols-3">
        <ChartPanel
          title="Runs"
          description="By outcome"
          app={app}
          stage={stage}
          time={time.search}
          view={RUNS}
          height={180}
          empty="No runs in this range"
        />
        <ChartPanel
          title="Failed runs"
          description="By job"
          app={app}
          stage={stage}
          time={time.search}
          view={FAILURES}
          height={180}
          empty="No failed runs in this range"
        />
        <ChartPanel
          title="Duration"
          description="p95 by job, on a log scale"
          app={app}
          stage={stage}
          time={time.search}
          view={DURATION}
          height={180}
          empty="No runs in this range"
        />
      </div>
      <Panel flush title="Jobs" description="Runs in this range">
        <Loaded result={jobs} loading={<Loading rows={4} />}>
          {(d) => <JobsTable app={app} stage={stage} time={time.search} jobs={d.jobs} />}
        </Loaded>
      </Panel>
      <div className="grid grid-cols-1 items-start gap-4 @min-[52rem]:grid-cols-2">
        <Queues queues={queues} />
        <Crons key={`${app}/${stage}`} app={app} stage={stage} jobs={jobs} refresh={refreshJobs} />
      </div>
      <DeadLetters app={app} stage={stage} />
    </>
  );
}

function Figures({
  jobs: result,
  queues,
  letters,
}: {
  jobs: AsyncResult.AsyncResult<JobsResponse, unknown>;
  queues: readonly QueueStats[] | undefined;
  letters: DeadLettersResponse | undefined;
}) {
  const jobs = Option.getOrUndefined(AsyncResult.value(result));
  const ok = jobs?.jobs.reduce((n, j) => n + j.ok, 0);
  const failed = jobs?.jobs.reduce((n, j) => n + j.error, 0);
  const runs = ok === undefined || failed === undefined ? undefined : ok + failed;
  const scheduled = queues?.reduce((n, q) => n + q.scheduled, 0);
  // Until the runs arrive there's no telling a quiet range from a loading one.
  if (!jobs)
    return result._tag === 'Failure' ? <StatsError error={result.cause} /> : <StatsLoading count={4} />;
  return (
    <Stats>
      <Stat label="Runs" value={fmtNum(runs)} note={plural(jobs.jobs.length, 'job')} />
      <Stat
        label="Failed"
        value={fmtNum(failed)}
        tone={failed ? 'bad' : undefined}
        note={runs ? `${fmtPct((failed ?? 0) / runs)} of runs` : 'no runs in this range'}
      />
      <Stat
        label="Waiting to retry"
        value={scheduled === undefined ? <PendingFigure /> : fmtNum(scheduled)}
        note="retries and delayed sends"
      />
      <Stat
        label="Dead letters"
        value={letters ? fmtNum(letters.total) : <PendingFigure />}
        tone={letters?.total ? 'bad' : undefined}
        note="jobs that failed every attempt"
      />
    </Stats>
  );
}

function KindBadge({ kind }: { kind: string }) {
  return (
    <Badge variant="secondary" className="font-normal text-muted-foreground">
      {kind}
    </Badge>
  );
}

const job = columns<JobStats & { readonly trend: ReadonlyArray<number | null> }>();
const jobColumns = job.columns([
  job.accessor((j) => `${j.kind}:${j.name}`, {
    id: 'job',
    header: 'Job',
    cell: ({ row }) => (
      <div className="flex items-center gap-2">
        <KindBadge kind={row.original.kind} />
        <Mono>{row.original.name}</Mono>
      </div>
    ),
  }),
  // On a phone the table keeps what a job is and how often it ran and failed.
  job.display({
    id: 'trend',
    header: 'Runs over time',
    meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ row }) => <Sparkline values={row.original.trend} width={96} />,
  }),
  job.accessor((j) => j.ok + j.error, {
    id: 'runs',
    header: 'Runs',
    meta: { numeric: true },
    cell: ({ getValue }) => fmtNum(getValue()),
  }),
  job.accessor('error', {
    header: 'Failed',
    meta: { numeric: true },
    cell: ({ getValue }) => <Flagged tone={getValue() ? 'bad' : undefined}>{fmtNum(getValue())}</Flagged>,
  }),
  job.accessor((j) => (j.ok + j.error ? j.error / (j.ok + j.error) : -1), {
    id: 'rate',
    header: 'Failure rate',
    meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ getValue }) => {
      const rate = getValue();
      if (rate < 0) return '—';
      return <Flagged tone={rate > 0.01 ? 'bad' : undefined}>{rate ? fmtPct(rate) : '0%'}</Flagged>;
    },
  }),
  job.accessor((j) => j.p95 ?? -1, {
    id: 'p95',
    header: 'p95',
    meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ row }) => fmtMs(row.original.p95),
  }),
  job.accessor((j) => j.lastRun ?? '', {
    id: 'lastRun',
    header: 'Last run',
    meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    cell: ({ row }) => (
      <span title={row.original.lastRun ? fmtDateTime(row.original.lastRun) : undefined}>
        {row.original.lastRun ? relTime(row.original.lastRun) : 'never'}
      </span>
    ),
  }),
]);

function JobsTable({
  app,
  stage,
  time,
  jobs,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  jobs: readonly JobStats[];
}) {
  const now = useTime().window.to;
  const trend = Option.getOrUndefined(
    AsyncResult.value(
      useAtomValue(
        seriesAtom({
          app,
          stage,
          time,
          res: viewResolution(time, now, SPARKLINE_POINTS),
          query: RUNS_BY_JOB,
        }),
      ),
    ),
  );
  const starts = trend?.timestamps.map((t) => Date.parse(t)) ?? [];
  const rows = jobs.map((j) => ({
    ...j,
    trend: settled(
      trend?.series.find((s) => s.key === `${j.kind}:${j.name}`)?.values ?? [],
      starts,
      trend ? QUERY_RESOLUTION_MS[trend.res] : 0,
      now,
    ),
  }));
  return (
    <DataTable
      columns={jobColumns}
      data={rows}
      getRowId={(j) => `${j.kind}:${j.name}`}
      initialSorting={[{ id: 'runs', desc: true }]}
      empty={
        <EmptyState title="No queues, event subscriptions or crons">
          Declare them in <Mono>plat.config.ts</Mono>.
        </EmptyState>
      }
    />
  );
}

const queue = columns<QueueStats>();
const queueColumns = queue.columns([
  queue.accessor('name', { header: 'Queue', cell: ({ getValue }) => <Mono>{getValue()}</Mono> }),
  queue.accessor('scheduled', {
    header: 'Waiting to retry',
    meta: { numeric: true },
    cell: ({ getValue }) => (
      <span title="Retries and delayed sends waiting for their time">{fmtNum(getValue())}</span>
    ),
  }),
  queue.accessor('deadLetter', {
    header: 'Dead letters',
    meta: { numeric: true },
    cell: ({ getValue }) => <Flagged tone={getValue() ? 'bad' : undefined}>{fmtNum(getValue())}</Flagged>,
  }),
]);

function Queues({ queues }: { queues: AsyncResult.AsyncResult<readonly QueueStats[], unknown> }) {
  return (
    <Panel flush title="Queues">
      <Loaded result={queues} loading={<Loading rows={2} />}>
        {(qs) => (
          <DataTable
            columns={queueColumns}
            data={qs}
            getRowId={(q) => q.name}
            empty={<EmptyState title="No queues on this stage" />}
          />
        )}
      </Loaded>
    </Panel>
  );
}

type CronRow = JobsResponse['crons'][number] & {
  readonly lastRun: string | undefined;
  /** Started from this page, and no read has shown the run yet. */
  readonly running: boolean;
};

/** A run started here: the last run the read showed when it started, and when that was. */
type Started = { readonly before: string | undefined; readonly at: number };

/** How often the runs are read again while a run started here hasn't shown up, and for how long at most. */
const STARTED_POLL_MS = 5_000;
const STARTED_WAIT_MS = 2 * 60_000;

/**
 * The crons with their last run. One started here shows as running until a
 * read has a later run than the one it had then: the server's clock, not
 * this browser's, says when that was.
 */
function cronRows(d: JobsResponse, started: ReadonlyMap<string, Started>): CronRow[] {
  return d.crons.map((c) => {
    const lastRun = d.jobs.find((j) => j.kind === 'cron' && j.name === c.name)?.lastRun;
    const s = started.get(c.name);
    return { ...c, lastRun, running: s !== undefined && lastRun === s.before };
  });
}

const cron = columns<CronRow>();

function cronColumns(onRun: (row: CronRow) => void, busy: boolean) {
  return cron.columns([
    cron.accessor('name', { header: 'Cron', cell: ({ getValue }) => <Mono>{getValue()}</Mono> }),
    cron.accessor('schedule', {
      header: 'Schedule, UTC',
      cell: ({ getValue }) => <Mono className="whitespace-nowrap text-muted-foreground">{getValue()}</Mono>,
    }),
    cron.accessor((c) => c.lastRun ?? '', {
      id: 'lastRun',
      header: 'Last run',
      meta: { numeric: true },
      cell: ({ row }) =>
        row.original.running ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
            <LoaderCircle aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
            Running…
          </span>
        ) : (
          <span
            className="whitespace-nowrap"
            title={row.original.lastRun ? fmtDateTime(row.original.lastRun) : undefined}
          >
            {row.original.lastRun ? relTime(row.original.lastRun) : 'never'}
          </span>
        ),
    }),
    cron.display({
      id: 'actions',
      header: () => <span className="sr-only">Actions</span>,
      meta: { className: 'w-0 whitespace-nowrap text-right' },
      cell: ({ row }) => (
        // Only the icon on a phone, where the words would push the table past its card.
        <Button
          variant="outline"
          size="xs"
          className="max-sm:size-6 max-sm:px-0"
          aria-label={`Run ${row.original.name} now`}
          disabled={busy || row.original.running}
          onClick={() => onRun(row.original)}
        >
          <Play />
          <span className="max-sm:sr-only">Run now</span>
        </Button>
      ),
    }),
  ]);
}

function Crons({
  app,
  stage,
  jobs,
  refresh,
}: {
  app: string;
  stage: string;
  jobs: AsyncResult.AsyncResult<JobsResponse, unknown>;
  /** Reads the runs again. */
  refresh: () => void;
}) {
  const [run, runCron] = useAtom(runCronAtom, { mode: 'promiseExit' });
  const [started, setStarted] = useState<ReadonlyMap<string, Started>>(() => new Map());
  const forget = useCallback(
    (name: string, at: number) =>
      setStarted((m) => {
        if (m.get(name)?.at !== at) return m;
        const next = new Map(m);
        next.delete(name);
        return next;
      }),
    [],
  );
  const onRun = useCallback(
    (c: CronRow) => {
      const at = Date.now();
      setStarted((m) => new Map(m).set(c.name, { before: c.lastRun, at }));
      void report(
        runCron({ params: { app, name: c.name }, query: { stage } }),
        `Started ${c.name} on ${stage}`,
      ).then((ok) => (ok ? refresh() : forget(c.name, at)));
    },
    [app, stage, runCron, refresh, forget],
  );
  const data = Option.getOrUndefined(AsyncResult.value(jobs));
  const waiting = data !== undefined && cronRows(data, started).some((c) => c.running);
  useEffect(() => {
    if (!waiting) return undefined;
    const id = setInterval(refresh, STARTED_POLL_MS);
    return () => clearInterval(id);
  }, [waiting, refresh]);
  // A run's telemetry can lag, or never come (it failed to start): each start stops showing after a while.
  useEffect(() => {
    const timers = [...started].map(([name, s]) =>
      setTimeout(() => forget(name, s.at), Math.max(0, s.at + STARTED_WAIT_MS - Date.now())),
    );
    return () => timers.forEach(clearTimeout);
  }, [started, forget]);
  const tableColumns = useMemo(() => cronColumns(onRun, run.waiting), [onRun, run.waiting]);
  return (
    <Panel flush title="Crons">
      <Loaded result={jobs} loading={<Loading rows={2} />}>
        {(d) => (
          <DataTable
            columns={tableColumns}
            data={cronRows(d, started)}
            getRowId={(c) => c.name}
            empty={<EmptyState title="No crons on this stage" />}
          />
        )}
      </Loaded>
    </Panel>
  );
}

/**
 * Jobs that failed every attempt, from the stage's dead-letter queue. Redrive
 * runs them again from their first attempt, on the function their handler
 * runs in now; a message the platform didn't write (`unknown`) can only be
 * discarded. Redriving or discarding all of them, or discarding one, asks first.
 */
function DeadLetters({ app, stage }: { app: string; stage: string }) {
  const letters = useAtomValue(deadLettersAtom({ app, stage }));
  const [redrive, runRedrive] = useAtom(redriveAtom, { mode: 'promiseExit' });
  const [discard, runDiscard] = useAtom(discardAtom, { mode: 'promiseExit' });
  const [open, setOpen] = useState<string>();
  const busy = redrive.waiting || discard.waiting;
  const data = Option.getOrUndefined(AsyncResult.value(letters));
  const total = data?.total ?? 0;
  const act = useCallback(
    (which: 'redrive' | 'discard', ids?: readonly string[]) =>
      report(
        (which === 'redrive' ? runRedrive : runDiscard)({
          params: { app },
          query: { stage },
          payload: ids ? { ids } : {},
          reactivityKeys: queuesChanged(app),
        }),
        ({ count }) =>
          which === 'redrive'
            ? `Running ${plural(count, 'job')} again`
            : `Discarded ${plural(count, 'dead letter')}`,
      ),
    [app, stage, runRedrive, runDiscard],
  );
  const selected = data?.items.find((l) => l.id === open);
  const columnsOf = useMemo(() => letterColumns(busy, act), [busy, act]);

  return (
    <Panel
      flush
      title="Dead letters"
      description={total > 0 ? `${fmtNum(total)} in the stage's dead-letter queue` : undefined}
      actions={
        total > 0 && (
          <>
            {/* Icons alone on a phone, so the title keeps the room beside them. */}
            <ConfirmAction
              trigger={
                <Button
                  variant="outline"
                  size="sm"
                  className="max-sm:w-7 max-sm:px-0"
                  aria-label="Redrive all"
                />
              }
              destructive={false}
              disabled={busy}
              title={`Redrive ${plural(total, 'dead letter')}?`}
              description="Each runs again from its first attempt, on the function its handler runs in now. Messages the platform didn't write stay in the queue."
              confirmLabel={`Redrive ${fmtNum(total)}`}
              onConfirm={() => act('redrive')}
            >
              <RotateCcw />
              <span className="max-sm:hidden">Redrive all</span>
            </ConfirmAction>
            <ConfirmAction
              trigger={
                <Button
                  variant="outline"
                  size="sm"
                  className="max-sm:w-7 max-sm:px-0"
                  aria-label="Discard all"
                />
              }
              disabled={busy}
              title={`Discard ${plural(total, 'dead letter')}?`}
              description="They're deleted from the dead-letter queue and won't run again."
              confirmLabel={`Discard ${fmtNum(total)}`}
              onConfirm={() => act('discard')}
            >
              <Trash2 />
              <span className="max-sm:hidden">Discard all</span>
            </ConfirmAction>
          </>
        )
      }
      footer={
        data && data.total > data.items.length
          ? `${fmtNum(data.items.length)} of about ${fmtNum(data.total)} shown.`
          : undefined
      }
    >
      <Loaded result={letters} loading={<Loading rows={2} />}>
        {(d) => (
          <DataTable
            columns={columnsOf}
            data={d.items}
            getRowId={(l) => l.id}
            onRowClick={(l) => setOpen(l.id)}
            isSelected={(l) => l.id === open}
            empty={
              <EmptyState title="No dead letters">
                Every job that ran either succeeded or will retry.
              </EmptyState>
            }
          />
        )}
      </Loaded>
      <DeadLetterDrawer
        letter={selected}
        busy={busy}
        onOpenChange={(o) => !o && setOpen(undefined)}
        onAct={async (which, id) => {
          const done = await act(which, [id]);
          if (done) setOpen(undefined);
          return done;
        }}
      />
    </Panel>
  );
}

const discardOne = (l: DeadLetterItem) =>
  confirm({
    title: l.kind === 'unknown' ? 'Discard this message?' : `Discard this ${l.name} dead letter?`,
    description: "It's deleted from the dead-letter queue and won't run again.",
    confirmLabel: 'Discard',
    destructive: true,
  });

const letterColumn = columns<DeadLetterItem>();
function letterColumns(
  busy: boolean,
  act: (which: 'redrive' | 'discard', ids: readonly string[]) => Promise<boolean>,
) {
  return letterColumn.columns([
    letterColumn.accessor((l) => `${l.kind}:${l.name}`, {
      id: 'job',
      header: 'Job',
      cell: ({ row }) => (
        <div className="flex items-center gap-2 whitespace-nowrap">
          <KindBadge kind={row.original.kind} />
          {row.original.kind !== 'unknown' && <Mono>{row.original.name}</Mono>}
        </div>
      ),
    }),
    letterColumn.accessor((l) => l.error.name, {
      id: 'error',
      header: 'Error',
      // Takes the room the other columns leave, and truncates there rather than widening the table.
      meta: { className: 'w-full max-w-0' },
      cell: ({ row }) => {
        const l = row.original;
        return (
          <div className="min-w-0">
            <div className="truncate" title={l.error.message}>
              <span className="text-bad">{l.error.name}</span> {l.error.message}
            </div>
            {l.preview && <Mono className="block truncate text-xs text-muted-foreground">{l.preview}</Mono>}
          </div>
        );
      },
    }),
    letterColumn.accessor((l) => l.attempts ?? -1, {
      id: 'attempts',
      header: 'Attempts',
      meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ row }) => row.original.attempts ?? '—',
    }),
    letterColumn.accessor((l) => l.failedAt ?? '', {
      id: 'failedAt',
      header: 'Failed',
      meta: { numeric: true },
      cell: ({ row }) => (
        <span
          className="whitespace-nowrap"
          title={row.original.failedAt ? fmtDateTime(row.original.failedAt) : undefined}
        >
          {row.original.failedAt ? relTime(row.original.failedAt) : '—'}
        </span>
      ),
    }),
    letterColumn.display({
      id: 'actions',
      header: () => <span className="sr-only">Actions</span>,
      // On a phone a row opens the letter, whose panel has the same two actions.
      meta: { className: 'w-0 whitespace-nowrap text-right max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ row }) => {
        const l = row.original;
        const label = l.kind === 'unknown' ? 'message' : l.name;
        // A row click opens the letter; its buttons act on it instead. Discard asks
        // in the shared dialog, outside the row, so its clicks never reach the row.
        const onRedrive = (e: MouseEvent) => {
          e.stopPropagation();
          void act('redrive', [l.id]);
        };
        const onDiscard = (e: MouseEvent) => {
          e.stopPropagation();
          void discardOne(l).then((yes) => (yes ? act('discard', [l.id]) : false));
        };
        return (
          <div className="flex justify-end gap-1">
            {l.kind !== 'unknown' && (
              <Button
                variant="outline"
                size="xs"
                aria-label={`Redrive ${label}`}
                disabled={busy}
                onClick={onRedrive}
              >
                Redrive
              </Button>
            )}
            <Button
              variant="outline"
              size="xs"
              aria-label={`Discard ${label}`}
              disabled={busy}
              onClick={onDiscard}
            >
              Discard
            </Button>
          </div>
        );
      },
    }),
  ]);
}

const SOURCE: Record<DeadLetterItem['source'], string> = {
  sdk: 'the SDK, after its last retry',
  lambda: 'Lambda, after its last retry',
  scheduler: 'EventBridge Scheduler',
  eventbridge: 'EventBridge',
  unknown: 'unknown',
};

function DeadLetterDrawer({
  letter,
  busy,
  onOpenChange,
  onAct,
}: {
  letter: DeadLetterItem | undefined;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onAct: (which: 'redrive' | 'discard', id: string) => Promise<boolean>;
}) {
  // The letter stays on screen while the drawer slides out.
  const [kept, setKept] = useState(letter);
  if (letter && letter !== kept) setKept(letter);
  const l = letter ?? kept;
  return (
    <Drawer open={letter !== undefined} onOpenChange={onOpenChange}>
      {/* Focus lands on what's read, not on Discard, so Enter can't throw a letter away. */}
      <DrawerContent width="36rem" initialFocus="content">
        {l && (
          <>
            <DrawerHeader>
              <DrawerTitle>
                <KindBadge kind={l.kind} />
                {l.kind === 'unknown' ? 'Unknown message' : <Mono className="text-base">{l.name}</Mono>}
              </DrawerTitle>
              <DrawerDescription>
                Failed{' '}
                {l.failedAt ? `${relTime(l.failedAt)}, ${fmtDateTime(l.failedAt)}` : 'at an unknown time'}
              </DrawerDescription>
            </DrawerHeader>
            <DrawerBody className="flex flex-col gap-5">
              <div className="rounded-lg border border-bad-mark/30 bg-bad-mark/8 px-3.5 py-2.5">
                <div className="font-medium text-bad">{l.error.name}</div>
                <div className="mt-0.5 break-words whitespace-pre-wrap">{l.error.message}</div>
              </div>
              <Facts>
                <Fact label="Attempts">
                  <span className="tabular">{l.attempts ?? 'unknown'}</span>
                </Fact>
                <Fact label="Given up by">{SOURCE[l.source]}</Fact>
                <Fact label="Message">
                  <Mono className="break-all">{l.id}</Mono>
                </Fact>
              </Facts>
              <section>
                <h3 className="mb-2 text-[13px] font-medium text-muted-foreground">
                  Payload, cut to a few hundred characters
                </h3>
                <pre className="overflow-x-auto rounded-lg bg-muted p-3.5 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">
                  {prettyJson(l.preview) || '—'}
                </pre>
              </section>
            </DrawerBody>
            <DrawerFooter>
              <ConfirmAction
                trigger={<Button variant="ghost" />}
                disabled={busy}
                title={l.kind === 'unknown' ? 'Discard this message?' : `Discard this ${l.name} dead letter?`}
                description="It's deleted from the dead-letter queue and won't run again."
                confirmLabel="Discard"
                onConfirm={() => onAct('discard', l.id)}
              >
                Discard
              </ConfirmAction>
              {l.kind !== 'unknown' && (
                <Button disabled={busy} onClick={() => void onAct('redrive', l.id)}>
                  <RotateCcw />
                  Redrive
                </Button>
              )}
            </DrawerFooter>
          </>
        )}
      </DrawerContent>
    </Drawer>
  );
}

/** The payload indented when it's complete JSON; a cut preview stays as it came. */
function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
