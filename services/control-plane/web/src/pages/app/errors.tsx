/**
 * Errors grouped by fingerprint, from the server and workers and, with
 * analytics, from the app's pages: triage them (resolve, ignore, reopen) and
 * see one group's occurrences over time, the deployments they happened on,
 * its stack with the app's frames first, and a trace that hit it; a page's
 * error also its page, browser, and the session (and replay) it happened in.
 */
import { useAtomSet, useAtomValue } from '@effect/atom-react';
import type { ErrorGroup, ErrorStatus, QueryResolution } from '@ericminassian/platform-core';
import { autoQueryResolution, QUERY_RESOLUTION_MS, SESSION_MAX_MS } from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import {
  Bug,
  ChartGantt,
  CircleCheck,
  EyeOff,
  History,
  MonitorPlay,
  MousePointerClick,
  RotateCcw,
  ScrollText,
} from 'lucide-react';
import { type ReactNode, useMemo, useRef } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { report } from '../../components/actions/report.ts';
import { barBudget } from '../../components/charts/axis.ts';
import { ChartSkeleton } from '../../components/charts/frame.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { useElementWidth } from '../../components/charts/use-width.ts';
import { columns, DataTable } from '../../components/data-table.tsx';
import { StackTrace } from '../../components/logs/stack.tsx';
import {
  EmptyState,
  Fact,
  Facts,
  Loaded,
  Mono,
  PageHeader,
  Panel,
  RouteLabel,
  Loading,
  StatusPill,
  StatusText,
  statusTone,
} from '../../components/page.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { sessionAtom } from '../../data/analytics.ts';
import { family } from '../../data/atoms.ts';
import { useLiveManifest } from '../../data/hooks.ts';
import { fmtNum, relTime, shortId } from '../../format.ts';
import { useAutoRefresh, useStage, useTime } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { apiTime, timeFormat, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { errorsRoute } from '../../router.tsx';

type StatusFilter = ErrorStatus | 'all';
type SourceFilter = 'all' | 'server' | 'browser';

/** A page's error (the analytics ingest's), or the server's and workers'. */
const isBrowser = (g: ErrorGroup) => g.source === 'browser';

/** How far either side of a browser error's last sighting its session is looked for. */
const AROUND = SESSION_MAX_MS + 3_600_000;

/** Reactivity key of an app's error groups, on every stage and status. */
const errorsChanged = (app: string) => [`errors:${app}`];

const errorsAtom = family((k: { app: string; stage: string; status: StatusFilter }) =>
  fresh(
    ApiClient.query('observe', 'errors', {
      params: { app: k.app },
      query: { stage: k.stage, ...(k.status !== 'all' ? { status: k.status } : {}) },
      reactivityKeys: errorsChanged(k.app),
      timeToLive,
    }),
    { every: '30 seconds' },
  ),
);

const occurrencesAtom = family(
  (k: {
    app: string;
    stage: string;
    fingerprint: string;
    time: TimeSearch;
    res: QueryResolution | undefined;
  }) =>
    fresh(
      ApiClient.query('observe', 'errorOccurrences', {
        params: { app: k.app, fingerprint: k.fingerprint },
        query: { stage: k.stage, ...apiTime(k.time), ...(k.res ? { res: k.res } : {}) },
        timeToLive,
      }),
      { staleTime: '1 minute' },
    ),
);

const updateError = ApiClient.mutation('observe', 'updateError');

const col = columns<ErrorGroup>();
const errorColumn = col.accessor('name', {
  header: 'Error',
  // Takes the room the other columns leave, and truncates there rather than widening the table.
  meta: { className: 'w-full max-w-0' },
  cell: ({ row }) => (
    <div className="max-w-[40rem] min-w-0">
      {/* The row opens the error on a click; the link is its way in from the keyboard. */}
      <Link
        from={errorsRoute.fullPath}
        to="."
        search={(prev) => ({ ...prev, fp: row.original.fingerprint })}
        replace
        className="block truncate rounded-sm font-medium outline-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
      >
        {row.original.name}
      </Link>
      <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
        {isBrowser(row.original) && (
          <Badge variant="outline" className="h-[18px] shrink-0 px-1.5 text-[11px]">
            Browser
          </Badge>
        )}
        <span className="truncate">{row.original.message}</span>
      </div>
    </div>
  ),
});
const countColumns = [
  // The list isn't read for the page's window: its counts are every event since the group was first seen.
  col.accessor('count', {
    header: 'Events, all time',
    meta: { numeric: true },
    cell: ({ getValue }) => fmtNum(getValue()),
  }),
  col.accessor('lastSeen', {
    header: 'Last seen',
    cell: ({ getValue }) => (
      <span className="whitespace-nowrap text-muted-foreground">{relTime(getValue())}</span>
    ),
  }),
];
const statusColumn = col.accessor('status', {
  header: 'Status',
  cell: ({ getValue }) => <StatusText tone={statusTone(getValue())}>{getValue()}</StatusText>,
});
/** One status shown, every row has it: the column only says something with all of them. */
const COLUMNS = {
  one: col.columns([errorColumn, ...countColumns]),
  all: col.columns([errorColumn, statusColumn, ...countColumns]),
};

const EMPTY: Record<StatusFilter, { icon: ReactNode; title: string; body?: string }> = {
  open: { icon: <CircleCheck />, title: 'No open errors', body: 'New ones appear here and send an alert.' },
  resolved: { icon: <CircleCheck />, title: 'No resolved errors' },
  ignored: { icon: <EyeOff />, title: 'No ignored errors' },
  all: { icon: <Bug />, title: 'No errors' },
};

export function ErrorsPage() {
  const { app } = errorsRoute.useParams();
  const search = errorsRoute.useSearch();
  const navigate = useNavigate({ from: errorsRoute.fullPath });
  const stage = useStage();
  const status: StatusFilter = search.status ?? 'open';
  const source: SourceFilter = search.source ?? 'all';
  const atom = errorsAtom({ app, stage, status });
  useAutoRefresh(atom, true);
  const result = useAtomValue(atom);
  const all = Option.getOrElse(AsyncResult.value(result), (): readonly ErrorGroup[] => []);
  const bySource = (list: readonly ErrorGroup[]) =>
    source === 'all' ? list : list.filter((g) => isBrowser(g) === (source === 'browser'));
  const groups = bySource(all);
  // Pages report errors only with analytics; a stage without it has one source.
  const sources =
    useLiveManifest(app, stage)?.analytics !== undefined || all.some(isBrowser) || source !== 'all';
  const selected = groups.find((g) => g.fingerprint === search.fp) ?? (search.fp ? undefined : groups[0]);
  const empty = EMPTY[status];

  return (
    <>
      <PageHeader
        title="Errors"
        description="Grouped by name, message and the first frame of the app's own code."
      />
      {/* A row of their own, which wraps on a phone: side by side, the two don't fit in a header. */}
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<StatusFilter>
          label="Status"
          value={status}
          onChange={(next) =>
            void navigate({
              search: (prev) => ({ ...prev, status: next === 'open' ? undefined : next, fp: undefined }),
            })
          }
          options={[
            { value: 'open', label: 'Open' },
            { value: 'resolved', label: 'Resolved' },
            { value: 'ignored', label: 'Ignored' },
            { value: 'all', label: 'All' },
          ]}
        />
        {/* Last in the row: known once the stage's manifest is, it moves nothing when it comes. */}
        {sources && (
          <Segmented<SourceFilter>
            label="Source"
            value={source}
            onChange={(next) =>
              void navigate({
                search: (prev) => ({ ...prev, source: next === 'all' ? undefined : next, fp: undefined }),
              })
            }
            options={[
              { value: 'all', label: 'All sources' },
              { value: 'server', label: 'Server' },
              { value: 'browser', label: 'Browser' },
            ]}
            className="animate-fade-in"
          />
        )}
      </div>
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-5',
          groups.length > 0 && '@min-[56rem]:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]',
        )}
      >
        <Panel flush>
          <Loaded result={result} loading={<Loading rows={5} />}>
            {(list) => (
              <DataTable
                columns={status === 'all' ? COLUMNS.all : COLUMNS.one}
                data={bySource(list)}
                getRowId={(g) => g.fingerprint}
                initialSorting={[{ id: 'lastSeen', desc: true }]}
                onRowClick={(g) =>
                  void navigate({ search: (prev) => ({ ...prev, fp: g.fingerprint }), replace: true })
                }
                isSelected={(g) => g.fingerprint === selected?.fingerprint}
                empty={
                  <EmptyState icon={empty.icon} title={empty.title} className="py-16">
                    {empty.body}
                  </EmptyState>
                }
              />
            )}
          </Loaded>
        </Panel>
        {selected ? (
          <Detail app={app} stage={stage} group={selected} />
        ) : (
          groups.length > 0 && (
            <Panel>
              <EmptyState icon={<MousePointerClick />} title="Pick an error to see it" />
            </Panel>
          )
        )}
      </div>
    </>
  );
}

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

/** The session a page's error happened in, and its replay when it was recorded. */
function ErrorSession({ app, stage, sid, seen }: { app: string; stage: string; sid: string; seen: number }) {
  const result = useAtomValue(sessionAtom({ app, stage, sid, from: seen - AROUND, to: seen + AROUND }));
  const session = Option.getOrUndefined(AsyncResult.value(result))?.session;
  const at = session ? Date.parse(session.start) : seen;
  const link = (hash?: string) => (
    <Link
      to="/apps/$app/sessions/$sid"
      params={{ app, sid }}
      search={(prev) => ({ ...prev, at })}
      state={(prev) => ({ ...prev, replay: session?.replay })}
      {...(hash ? { hash } : {})}
    />
  );
  return (
    <>
      <Button variant="outline" size="sm" render={link()}>
        <History />
        View session
      </Button>
      {/* Known once the session is read; last in the row, so it moves nothing when it comes. */}
      {session?.replay && (
        <Button variant="outline" size="sm" className="animate-fade-in" render={link('replay')}>
          <MonitorPlay />
          Watch replay
        </Button>
      )}
    </>
  );
}

function Detail({ app, stage, group }: { app: string; stage: string; group: ErrorGroup }) {
  const { utc } = usePrefs();
  const setStatus = useAtomSet(updateError, { mode: 'promiseExit' });
  const when = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const triage = (next: ErrorStatus) =>
    void report(
      setStatus({
        params: { app, fingerprint: group.fingerprint },
        query: { stage },
        payload: { status: next },
        reactivityKeys: errorsChanged(app),
      }),
      next === 'open' ? 'Reopened' : next === 'resolved' ? 'Marked resolved' : 'Ignored',
    );
  return (
    <section aria-label={group.name} className="flex min-w-0 flex-col rounded-xl border bg-card">
      <header className="px-5 pt-4 pb-4">
        <div className="flex items-start gap-3">
          <h2 className="min-w-0 flex-1 text-base font-semibold tracking-tight break-words">{group.name}</h2>
          <StatusPill tone={statusTone(group.status)} className="mt-0.5">
            {group.status}
          </StatusPill>
        </div>
        <p className="mt-1 text-sm break-words text-muted-foreground">{group.message}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          {group.status !== 'resolved' && (
            <Button variant="outline" size="sm" onClick={() => triage('resolved')}>
              <CircleCheck />
              Resolve
            </Button>
          )}
          {group.status !== 'ignored' && (
            <Button variant="outline" size="sm" onClick={() => triage('ignored')}>
              <EyeOff />
              Ignore
            </Button>
          )}
          {group.status !== 'open' && (
            <Button variant="outline" size="sm" onClick={() => triage('open')}>
              <RotateCcw />
              Reopen
            </Button>
          )}
        </div>
      </header>
      <div className="border-t px-5 py-4">
        <Facts>
          <Fact label="Events, all time">
            <span className="tabular">{fmtNum(group.count)}</span>
          </Fact>
          <Fact label="First seen">{when(group.firstSeen)}</Fact>
          <Fact label="Last seen">
            {when(group.lastSeen)} <span className="text-muted-foreground">· {relTime(group.lastSeen)}</span>
          </Fact>
          <Fact label="Source">{group.source}</Fact>
          {group.sample.path ? (
            <Fact label="Page">
              <Mono>{group.sample.path}</Mono>
            </Fact>
          ) : (
            group.sample.route && (
              <Fact label="Route">
                <RouteLabel route={group.sample.route} />
              </Fact>
            )
          )}
          {(group.sample.br || group.sample.os) && (
            <Fact label="Browser">
              {[group.sample.br, group.sample.os, group.sample.dev && capitalized(group.sample.dev)]
                .filter(Boolean)
                .join(' · ')}
            </Fact>
          )}
          {group.sample.job && (
            <Fact label="Job">
              <Mono>{group.sample.job}</Mono>
            </Fact>
          )}
          {group.sample.rev && (
            <Fact label="Deployment">
              <Link
                to="/apps/$app/deployments/$deployment"
                params={{ app, deployment: group.sample.rev }}
                className="rounded-sm font-mono text-[13px] outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
              >
                {shortId(group.sample.rev)}
              </Link>
            </Fact>
          )}
        </Facts>
      </div>
      <Occurrences app={app} stage={stage} fingerprint={group.fingerprint} name={group.name} />
      <div className="border-t px-5 py-4">
        <h3 className="mb-3 text-sm font-semibold">Stack</h3>
        {group.sample.stack ? (
          <StackTrace stack={group.sample.stack} />
        ) : (
          <p className="text-[13px] text-muted-foreground">This error came without a stack trace.</p>
        )}
      </div>
      <footer className="flex flex-wrap gap-2 rounded-b-xl border-t bg-muted px-5 py-3">
        <Button
          variant="outline"
          size="sm"
          render={
            <Link
              to="/apps/$app/logs"
              params={{ app }}
              search={(prev) => ({
                ...prev,
                q: group.name,
                f: { levels: ['error'], ...(isBrowser(group) ? { streams: ['browser'] } : {}) },
              })}
            />
          }
        >
          <ScrollText />
          View logs
        </Button>
        {group.sample.trace && (
          <Button
            variant="outline"
            size="sm"
            render={
              // The sample is the group's latest occurrence.
              <Link
                to="/apps/$app/traces/$trace"
                params={{ app, trace: group.sample.trace }}
                search={(prev) => ({ ...prev, at: Date.parse(group.lastSeen) })}
              />
            }
          >
            <ChartGantt />
            A trace that hit it
          </Button>
        )}
        {group.sample.sid && (
          <ErrorSession app={app} stage={stage} sid={group.sample.sid} seen={Date.parse(group.lastSeen)} />
        )}
      </footer>
    </section>
  );
}

const OCCURRENCES_HEIGHT = 150;

/**
 * An error group's events over the page's window, in bars as wide as the
 * panel has room for, and the same events by the deployment they hit. Both
 * count the window only, so they add up to each other, not to the group's
 * total.
 */
function Occurrences({
  app,
  stage,
  fingerprint,
  name,
}: {
  app: string;
  stage: string;
  fingerprint: string;
  name: string;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const width = useElementWidth(frame);
  return (
    <div className="border-t px-5 py-4">
      <h3 className="text-sm font-semibold">Occurrences</h3>
      <div ref={frame}>
        {/* The width decides the bucket size, so nothing is asked before it's known. */}
        {width === undefined ? (
          <OccurrencesNote total={undefined} chart={<ChartSkeleton height={OCCURRENCES_HEIGHT} />} />
        ) : (
          <OccurrencesBody app={app} stage={stage} fingerprint={fingerprint} name={name} width={width} />
        )}
      </div>
    </div>
  );
}

function OccurrencesNote({ total, chart }: { total: number | undefined; chart: ReactNode }) {
  return (
    <>
      <p className="mt-0.5 text-[13px] text-muted-foreground">
        {total === undefined
          ? 'Events in this range'
          : `${fmtNum(total)} ${total === 1 ? 'event' : 'events'} in this range`}
        , with deployments marked
      </p>
      <div className="mt-3">{chart}</div>
    </>
  );
}

function OccurrencesBody({
  app,
  stage,
  fingerprint,
  name,
  width,
}: {
  app: string;
  stage: string;
  fingerprint: string;
  name: string;
  /** 0 where layout isn't measured: the range's own buckets then. */
  width: number;
}) {
  const time = useTime();
  const { from, to } = time.window;
  const res = width
    ? autoQueryResolution(from, to, to, Number.POSITIVE_INFINITY, barBudget(width))
    : undefined;
  const occurrences = useAtomValue(occurrencesAtom({ app, stage, fingerprint, time: time.search, res }));
  const o = Option.getOrUndefined(AsyncResult.value(occurrences));
  const series = useMemo(
    () =>
      o
        ? {
            timestamps: o.timestamps.map((t) => Date.parse(t)),
            stepMs: QUERY_RESOLUTION_MS[o.res],
            series: [{ key: 'events', label: 'Events', color: 'var(--s5xx)', values: o.counts }],
          }
        : undefined,
    [o],
  );
  return (
    <OccurrencesNote
      total={o?.counts.reduce((n, c) => n + c, 0)}
      chart={
        <Loaded result={occurrences} loading={<ChartSkeleton height={OCCURRENCES_HEIGHT} />}>
          {(answer) =>
            series && (
              <>
                <TimeChart
                  timestamps={series.timestamps}
                  stepMs={series.stepMs}
                  series={series.series}
                  kind="bar"
                  format={fmtNum}
                  height={OCCURRENCES_HEIGHT}
                  empty="No events in this range"
                  ariaLabel={`${name} events over time`}
                />
                {answer.revs.length > 0 && (
                  <div className="mt-4">
                    <h4 className="text-[13px] font-medium">By deployment</h4>
                    <ul aria-label="Events by deployment" className="mt-1 flex flex-col text-[13px]">
                      {answer.revs.map((r) => (
                        <li
                          key={r.value}
                          className="flex h-8 items-center justify-between gap-3 border-t first:border-t-0"
                        >
                          <Link
                            to="/apps/$app/deployments/$deployment"
                            params={{ app, deployment: r.value }}
                            className="rounded-sm font-mono outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
                          >
                            {shortId(r.value)}
                          </Link>
                          <span className="text-muted-foreground tabular">
                            {fmtNum(r.count)} {r.count === 1 ? 'event' : 'events'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )
          }
        </Loaded>
      }
    />
  );
}
