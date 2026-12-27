/**
 * The demo's job runs one by one: what each was given, which attempt it was and what it said, from
 * `data.ts`'s runs, and the runs started by hand (a message sent, a cron run, a redrive), kept in
 * the demo's tables. The Jobs page's list, a run's trace and its log lines all read these.
 */
import {
  JOB_PAYLOAD_PREVIEW_CHARS,
  type TelemetryEvent,
  type TraceFilters,
  type TraceSummary,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import {
  type DemoApp,
  findApp,
  INCIDENT,
  inIncident,
  jobFailures,
  type JobRun,
  jobRunsAt,
  noise,
  revAt,
} from './data.ts';
import { SOURCES } from './documents.ts';
import type { Window } from './observe.ts';

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

type DemoJob = DemoApp['jobs'][number];

/**
 * A run someone started from the console, kept in memory (`runsByHandKey`, sk `<finish>#<trace>`):
 * it lands in the job rollups once it has finished, a few seconds after it was started, as a
 * worker's run would. A reset forgets them.
 */
export const RunByHand = Schema.Struct({
  kind: Schema.Literals(['queue', 'event', 'cron', 'invoke']),
  name: Schema.String,
  /** When it finishes. */
  at: Schema.Finite,
  dur: Schema.Finite,
  trace: Schema.String,
  /** What it was given, as JSON. */
  payload: Schema.optional(Schema.String),
});
export type RunByHand = typeof RunByHand.Type;
export const runsByHandKey = (app: string, stage: string): string => `run#${app}#${stage}`;

/** A run as its job line says it. */
export interface RunDetail {
  readonly kind: RunByHand['kind'];
  readonly name: string;
  readonly at: number;
  readonly dur: number;
  readonly failed: boolean;
  readonly trace: string;
  readonly attempt?: number;
  readonly next?: 'retry' | 'dead';
  readonly said?: string;
  readonly payload?: string;
}

/** Jobs' part of a trace id, where a request's has its route: `f0` and which of the app's jobs. */
const FIRST_JOB = 0xf0;

/** A run's trace id: its minute, its job and which of the minute's runs it is (`decodeTrace`). */
const traceOf = (minute: number, jobIndex: number, run: number) =>
  `${Math.floor(minute / MIN)
    .toString(16)
    .padStart(
      10,
      '0',
    )}${(FIRST_JOB + jobIndex).toString(16)}${run.toString(16).padStart(4, '0')}${'0'.repeat(16)}`;

/** The source a refresh fetches: the failing ones when it fails. */
function sourceOf(run: JobRun): (typeof SOURCES)[number] {
  const find = (id: string) => SOURCES.find((s) => s.id === id)!;
  if (run.failed) return find(inIncident(run.at) ? 'src_19' : 'src_27');
  const healthy = SOURCES.filter((s) => s.status === 'ok');
  return healthy[Math.floor(noise(run.at, 501) * healthy.length)]!;
}

/** When atlas's dead letter was tried, and tried again: two failed refreshes some way into the incident. */
export const [FIRST_TRY = INCIDENT.from, LAST_TRY = INCIDENT.to] = jobFailures(
  findApp('atlas')!.jobs.find((j) => j.name === 'refresh')!,
  INCIDENT.from + 20 * MIN,
  INCIDENT.to,
  'prod',
);

function refreshDetail(run: JobRun): Omit<RunDetail, 'kind' | 'name' | 'at' | 'dur' | 'failed' | 'trace'> {
  const source = sourceOf(run);
  const gaveUp = run.at === LAST_TRY;
  const reason = !gaveUp && run.at !== FIRST_TRY && noise(run.at, 502) < 0.04 ? 'manual' : 'scheduled';
  const payload = JSON.stringify({ source: source.id, reason });
  if (!run.failed) {
    const items = Math.floor(noise(run.at, 503) * 28);
    return {
      payload,
      ...(noise(run.at, 504) < 0.05 ? { attempt: 2 } : {}),
      said: items ? `indexed ${newItems(items)} from ${source.title}` : `${source.title} hasn't changed`,
    };
  }
  return {
    payload,
    // Only the one that gave up is a last try: any other's next one worked.
    ...(gaveUp ? { attempt: 2 } : {}),
    next: gaveUp ? 'dead' : 'retry',
    said: inIncident(run.at)
      ? "TypeError: Cannot read properties of undefined (reading 'feedUrl')"
      : 'FetchError: news.example.org answered 429 Too Many Requests',
  };
}

/** What each of the demo's other jobs is given and says, by name. */
const OTHERS: Readonly<Record<string, (run: JobRun) => Pick<RunDetail, 'payload' | 'said'>>> = {
  'source.updated': (run) => {
    const source = sourceOf(run);
    return {
      payload: JSON.stringify({ id: source.id, status: source.status }),
      said: `counted ${source.itemCount} items of ${source.title}`,
    };
  },
  digest: () => ({ said: 'digest: 2 of 3 readers want one today' }),
  compact: (run) => ({ said: `compacted ${3 + Math.floor(noise(run.at, 505) * 40)} notes` }),
  send: (run) => ({
    payload: JSON.stringify(
      confirmsAt(run.at)
        ? { template: 'confirm-email' }
        : { template: 'reply-received', thread: threadOf(run.at) },
    ),
  }),
  'weekly-digest': () => ({ said: 'sent the digest' }),
};

/** Whether the message sent at `at` asks a new subscriber to confirm, rather than telling of a reply. */
export const confirmsAt = (at: number): boolean => noise(at, 721) < 0.3;

/** The inbox thread a message sent at `at` is about. */
export const threadOf = (at: number): string => `thr_${(Math.floor(noise(at, 506) * 24) + 1).toString()}`;

/** The runs of an app's jobs on a stage in the minute at `minute`, each with what its line says. */
export function runsAt(app: DemoApp, stage: string, minute: number): RunDetail[] {
  return app.jobs.flatMap((job, i) =>
    jobRunsAt(job, minute, stage).map((run) => detailOf(job, i, minute, run)),
  );
}

const detailOf = (job: DemoJob, index: number, minute: number, run: JobRun): RunDetail => ({
  kind: job.kind,
  name: job.name,
  at: run.at,
  dur: run.dur,
  failed: run.failed,
  trace: traceOf(minute, index, run.index),
  ...(job.name === 'refresh' ? refreshDetail(run) : OTHERS[job.name]?.(run)),
});

export const byHandDetail = (run: RunByHand): RunDetail => ({
  ...run,
  failed: false,
  said: saidByHand(run),
});

const newItems = (n: number) => `${n} new ${n === 1 ? 'item' : 'items'}`;

/** What a run started from the console says it did, about what it was given. */
function saidByHand(run: RunByHand): string | undefined {
  if (run.name !== 'refresh') return OTHERS[run.name]?.({ ...run, failed: false, index: 0 }).said;
  const given = SOURCES.find((source) => run.payload?.includes(`"${source.id}"`));
  return given === undefined
    ? 'no such source, nothing to fetch'
    : `indexed ${newItems(Math.floor(noise(run.at, 503) * 28) + 1)} from ${given.title}`;
}

const summaryOf = (app: DemoApp, stage: string, run: RunDetail): TraceSummary => ({
  trace: run.trace,
  ts: iso(run.at - run.dur),
  kind: 'job',
  name: `${run.kind} ${run.name}`,
  failed: run.failed,
  dur: run.dur,
  recorded: run.failed || run.dur >= 1000,
  rev: revAt(app.record.name, stage, run.at),
  ...(run.attempt ? { attempt: run.attempt } : {}),
  ...(run.next ? { next: run.next } : {}),
  ...(run.said ? { said: run.said } : {}),
  ...(run.payload ? { payload: run.payload.slice(0, JOB_PAYLOAD_PREVIEW_CHARS) } : {}),
});

/** What a trace list's rows are picked by beside their kind: its filters, and text to find in them. */
export interface TracePicks {
  readonly f: TraceFilters | undefined;
  readonly terms: ReadonlyArray<string>;
}

/** Whether a row passes the filters every kind of row has, and has the text searched for. */
export const passesTrace = (t: TraceSummary, { f, terms }: TracePicks): boolean =>
  (!f?.revs?.length || (t.rev !== undefined && f.revs.includes(t.rev))) &&
  (f?.trace === undefined || t.trace === f.trace) &&
  terms.every((term) => [t.trace, t.name, t.said, t.payload].some((text) => text?.includes(term)));

/** Job runs that started traces in `w`, newest first, as the trace list shows them. */
export function jobTraceSummaries(
  app: DemoApp,
  stage: string,
  w: Window,
  picks: TracePicks,
  limit: number,
  byHand: ReadonlyArray<RunByHand>,
): TraceSummary[] {
  if (app.jobs.length === 0 && byHand.length === 0) return [];
  const end = Math.min(w.to, Date.now());
  const { f } = picks;
  const wanted = (run: RunDetail) =>
    run.at < end &&
    run.at - run.dur >= w.from &&
    (!f?.jobs?.length || f.jobs.includes(`${run.kind}:${run.name}`)) &&
    (f?.outcome === undefined || (f.outcome === 'error') === run.failed) &&
    (f?.next === undefined || run.next === f.next) &&
    (f?.minMs === undefined || run.dur >= f.minMs) &&
    (!f?.recorded || run.failed || run.dur >= 1000) &&
    passesTrace(summaryOf(app, stage, run), picks);
  const runs = byHand.map(byHandDetail).filter(wanted);
  // A rare job's runs are far apart: every minute is read, up to two weeks of them.
  const oldest = Math.max(w.from, end - 14 * 24 * 60 * MIN);
  for (let m = Math.floor(end / MIN) * MIN; m >= oldest && runs.length <= limit; m -= MIN)
    runs.push(...runsAt(app, stage, m).filter(wanted));
  return runs
    .toSorted((a, b) => b.at - b.dur - (a.at - a.dur))
    .slice(0, limit)
    .map((run) => summaryOf(app, stage, run));
}

const base = (app: DemoApp, stage: string, ts: number, run: RunDetail) => ({
  _p: 1 as const,
  ts,
  app: app.record.name,
  stage,
  rev: revAt(app.record.name, stage, run.at),
  trace: run.trace,
});

/** A run's own line, as its trace and its log line carry it. */
export const jobEvent = (app: DemoApp, stage: string, run: RunDetail): TelemetryEvent => ({
  ...base(app, stage, run.at, run),
  t: 'job',
  kind: run.kind,
  name: run.name,
  status: run.failed ? 'error' : 'ok',
  dur: run.dur,
  span: `${run.trace.slice(0, 15)}0`,
  ...(run.attempt ? { attempt: run.attempt } : {}),
  ...(run.next ? { next: run.next } : {}),
  ...(run.said ? { said: run.said } : {}),
  ...(run.payload ? { payload: run.payload } : {}),
});

/** What a run did, by name: each call's op, its target, and where in the run it was (shares). */
const CALLS: Readonly<Record<string, ReadonlyArray<readonly [string, string, number, number]>>> = {
  refresh: [
    ['db.get', 'sources', 0.01, 0.02],
    ['fetch', 'GET news.example.org', 0.04, 0.6],
    ['storage.put', 'feeds', 0.66, 0.08],
    ['db.write', 'items', 0.75, 0.18],
    ['events.publish', 'source.updated', 0.94, 0.03],
  ],
  'source.updated': [['db.update', 'sources', 0.1, 0.8]],
  digest: [['db.query', 'users', 0.1, 0.4]],
  compact: [['db.query', 'notes', 0.05, 0.6]],
  send: [
    ['db.get', 'threads', 0.05, 0.1],
    ['email.send', '', 0.2, 0.7],
  ],
  'weekly-digest': [
    ['db.query', 'subscribers', 0.02, 0.1],
    ['email.send', '', 0.15, 0.8],
  ],
};

/** Where a failed refresh's error came from, by the error's name: its frames, as its trace has them. */
const FRAMES: Readonly<Record<string, string>> = {
  TypeError: `
    at refreshSource (src/sources/refresh.ts:42:31)
    at handler (src/jobs/refresh.ts:12:9)
    at processTicksAndRejections (node:internal/process/task_queues:95:5)`,
  FetchError: `
    at fetchFeed (src/sources/fetch.ts:19:11)
    at refreshSource (src/sources/refresh.ts:30:22)`,
};

/** A failed run's error, from what it said: its name, its message and its stack. */
export function errorOf(said: string) {
  const colon = said.indexOf(':');
  const name = said.slice(0, colon);
  const frames = FRAMES[name];
  return { name, message: said.slice(colon + 2), ...(frames ? { stack: `${said}${frames}` } : {}) };
}

/** The error line a failed run wrote: its error group's, where the run says one. */
export const runError = (app: DemoApp, stage: string, run: RunDetail): TelemetryEvent | undefined =>
  run.failed && run.said
    ? {
        ...base(app, stage, run.at - 2, run),
        t: 'err',
        source: 'job',
        ...errorOf(run.said),
        job: `${run.kind}:${run.name}`,
        fingerprint: inIncident(run.at) ? 'fp_feedurl' : 'fp_fetch429',
      }
    : undefined;

/** A run's trace: its line, its calls and what it logged; none for a trace that isn't a job's. */
export function jobTraceEvents(
  app: DemoApp,
  stage: string,
  trace: string,
  byHand: ReadonlyArray<RunByHand>,
): TelemetryEvent[] | undefined {
  const minute = Number.parseInt(trace.slice(0, 10), 16) * MIN;
  const started = byHand.find((r) => r.trace === trace && r.at <= Date.now());
  const run = started
    ? byHandDetail(started)
    : trace.slice(10, 11) === 'f' && Number.isFinite(minute)
      ? runsAt(app, stage, minute).find((r) => r.trace === trace)
      : undefined;
  if (!run) return undefined;
  const start = run.at - run.dur;
  const parent = `${run.trace.slice(0, 15)}0`;
  const calls = CALLS[run.name] ?? [];
  // A failed refresh stops at the call that failed it.
  const made = run.failed ? calls.slice(0, inIncident(run.at) ? 1 : 2) : calls;
  const spans = made.map(([op, name, from, share], i): TelemetryEvent => {
    const failed = run.failed && i === made.length - 1 && op === 'fetch';
    return {
      ...base(app, stage, Math.round(start + (from + share) * run.dur), run),
      t: 'span',
      op,
      ...(name ? { name } : {}),
      dur: Math.round(share * run.dur),
      status: failed ? 'error' : 'ok',
      start: Math.round(from * run.dur),
      span: `${run.trace.slice(0, 15)}${i + 1}`,
      parent,
    };
  });
  const error = runError(app, stage, run);
  const logged: TelemetryEvent[] =
    error !== undefined
      ? [error]
      : run.said
        ? [{ ...base(app, stage, run.at - 2, run), t: 'log', level: 'info', msg: run.said, parent }]
        : [];
  return [jobEvent(app, stage, run), ...spans, ...logged].toSorted((a, b) => a.ts - b.ts);
}
