/**
 * Browser analytics of a stage with `analytics` in `plat.config.ts`: page
 * views and visitors, Core Web Vitals, product events, funnels, retention,
 * and sessions with their timelines.
 */
import {
  AnalyticsDimension,
  type AnalyticsFilter,
  AnalyticsResponse,
  type AnalyticsStep,
  type AnalyticsTotals,
  BreakdownResponse,
  EventPropsResponse,
  EventsResponse,
  FunnelResponse,
  FunnelWithin,
  ReplayResponse,
  RetentionPeriod,
  RetentionResponse,
  type SessionFilters,
  SessionResponse,
  SessionsResponse,
  type SessionSummary,
  type TelemetryEvent,
  type Vital,
  VitalElementsResponse,
  VITAL_SPECS,
  VITALS,
  VitalsResponse,
  vitalRating,
} from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import type { Command } from 'commander';
import { Effect, Schema } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { formatDuration } from '../dev/pretty.ts';
import { targetApp, targetStage } from '../runtime/project.ts';
import { type CliError, Output, sparkline, table } from '../util/output.ts';
import { shortTime, sinceRange } from '../util/time.ts';
import { action, collect, type CommonOpts, oneOf, usage, wholeNumber, withTarget } from './common.ts';

// ---------------------------------------------------------------- parsing

/** `page:/route` or `event:name`: a funnel step, a retention event or an experiment's goal. */
export function parseStep(value: string, flag = 'a step'): Effect.Effect<AnalyticsStep, CliError> {
  const at = value.indexOf(':');
  const kind = value.slice(0, Math.max(at, 0));
  const rest = value.slice(at + 1).trim();
  if (kind === 'page' && rest.startsWith('/')) return Effect.succeed({ kind: 'page', route: rest });
  if (kind === 'event' && rest) return Effect.succeed({ kind: 'event', name: rest });
  return Effect.fail(usage(`${flag} is page:/route or event:name, not "${value}"`));
}

export const formatStep = (s: AnalyticsStep): string =>
  s.kind === 'page' ? `page:${s.route}` : `event:${s.name}`;

/** `--filter dim=value`: a dimension of `AnalyticsDimension` and one of its values. */
export function parseAnalyticsFilter(pair: string): Effect.Effect<AnalyticsFilter, CliError> {
  const at = pair.indexOf('=');
  const value = pair.slice(at + 1).trim();
  if (at <= 0 || !value) return Effect.fail(usage(`--filter expects dimension=value, got "${pair}"`));
  return Effect.map(
    oneOf(AnalyticsDimension.literals, pair.slice(0, at).trim(), '--filter dimension'),
    (dim) => ({
      dim,
      value,
    }),
  );
}

/** A row count option within 1..max. */
const count = (value: string, option: string, max: number) => wholeNumber(value, option, { min: 1, max });

/** `plat analytics --json`: the totals and the breakdown, each as the API answered it. */
const AnalyticsDocument = Schema.Struct({ summary: AnalyticsResponse, breakdown: BreakdownResponse });

// ---------------------------------------------------------------- formatting

const int = (n: number): string => String(Math.round(n));
const pct = (share: number | null | undefined, digits = 1): string =>
  share === null || share === undefined || !Number.isFinite(share)
    ? '-'
    : `${(share * 100).toFixed(digits)}%`;

/** `+12.5%` from `before` to `now`; `-` without an earlier value. */
export function change(now: number | null, before: number | null): string {
  if (now === null || before === null || before === 0) return '-';
  const c = (now - before) / before;
  if (Math.abs(c) < 0.0005) return '0%';
  return `${c > 0 ? '+' : '-'}${(Math.abs(c) * 100).toFixed(1)}%`;
}

/** Values averaged into at most `width` cells, so a week of hours fits a terminal. */
export function compact(values: ReadonlyArray<number | null>, width = 48): Array<number | null> {
  if (values.length <= width) return [...values];
  const per = values.length / width;
  return Array.from({ length: width }, (_, i) => {
    const cell = values
      .slice(Math.floor(i * per), Math.floor((i + 1) * per))
      .filter((v): v is number => v !== null);
    return cell.length ? cell.reduce((a, b) => a + b, 0) / cell.length : null;
  });
}

const trend = (values: ReadonlyArray<number | null>) => sparkline(compact(values));

/** How a result was read: Logs Insights rather than rollups, and the share of sessions sampled. */
function provenance(r: { source?: 'rollups' | 'insights'; sampled?: number | undefined }): string[] {
  return [
    ...(r.source === 'insights' ? ['from Logs Insights'] : []),
    ...(r.sampled !== undefined && r.sampled < 1 ? [`sampled: ${pct(r.sampled, 0)} of sessions`] : []),
  ];
}

const heading = (app: string, stage: string, since: string | undefined, ...more: string[]) =>
  `${pc.bold(app)} ${pc.dim([stage, ...(since ? [`last ${since}`] : []), ...more].join(' · '))}`;

const bounceRate = (t: Pick<AnalyticsTotals, 'bounces' | 'sessions'>) =>
  t.sessions ? t.bounces / t.sessions : null;
const sessionMs = (t: Pick<AnalyticsTotals, 'visMs' | 'sessions'>) =>
  t.sessions ? t.visMs / t.sessions : null;

/** `plat analytics`' totals against the previous period, each count with its trend. */
export function formatAnalytics(r: AnalyticsResponse): string {
  const { totals: now, previous: before } = r;
  const series = (key: 'visitors' | 'views' | 'sessions') => trend(r.series.map((p) => p[key]));
  const time = (ms: number | null) => (ms === null ? '-' : formatDuration(ms));
  const rows = [
    {
      metric: 'visitors',
      now: int(now.visitors),
      before: int(before.visitors),
      change: change(now.visitors, before.visitors),
      'over time': series('visitors'),
    },
    {
      metric: 'page views',
      now: int(now.views),
      before: int(before.views),
      change: change(now.views, before.views),
      'over time': series('views'),
    },
    {
      metric: 'sessions',
      now: int(now.sessions),
      before: int(before.sessions),
      change: change(now.sessions, before.sessions),
      'over time': series('sessions'),
    },
    {
      metric: 'bounce rate',
      now: pct(bounceRate(now)),
      before: pct(bounceRate(before)),
      change: change(bounceRate(now), bounceRate(before)),
      'over time': '',
    },
    {
      metric: 'time per session',
      now: time(sessionMs(now)),
      before: time(sessionMs(before)),
      change: change(sessionMs(now), sessionMs(before)),
      'over time': '',
    },
    {
      metric: 'errors',
      now: int(now.errors),
      before: int(before.errors),
      change: change(now.errors, before.errors),
      'over time': '',
    },
  ];
  return [
    table(rows),
    '',
    `${pc.green('●')} ${int(r.live)} ${r.live === 1 ? 'visitor' : 'visitors'} in the last 5 minutes`,
  ].join('\n');
}

const DIMENSION_LABEL: Record<AnalyticsDimension, string> = {
  page: 'page',
  entry: 'entry page',
  channel: 'channel',
  referrer: 'referrer',
  utm_source: 'utm source',
  utm_medium: 'utm medium',
  utm_campaign: 'utm campaign',
  country: 'country',
  device: 'device',
  browser: 'browser',
  os: 'os',
};

/** A breakdown's rows, with only the columns its rows carry. */
export function formatBreakdown(r: BreakdownResponse): string {
  if (r.rows.length === 0) return pc.dim('(no rows in this range)');
  const has = (k: 'visitors' | 'views' | 'sessions' | 'bounces' | 'visMs') =>
    r.rows.some((row) => row[k] !== undefined);
  return table(
    r.rows.map((row) => {
      // A page's time counts per view; a dimension's per session.
      const per = r.by === 'page' ? row.views : row.sessions;
      return {
        [DIMENSION_LABEL[r.by]]: row.value || pc.dim('(none)'),
        ...(has('visitors') ? { visitors: row.visitors === undefined ? '-' : int(row.visitors) } : {}),
        ...(has('views') ? { views: row.views === undefined ? '-' : int(row.views) } : {}),
        ...(has('sessions') ? { sessions: row.sessions === undefined ? '-' : int(row.sessions) } : {}),
        ...(has('bounces')
          ? { bounce: row.bounces !== undefined && row.sessions ? pct(row.bounces / row.sessions) : '-' }
          : {}),
        ...(has('visMs')
          ? {
              [r.by === 'page' ? 'time per view' : 'time per session']:
                row.visMs !== undefined && per ? formatDuration(row.visMs / per) : '-',
            }
          : {}),
      };
    }),
  );
}

const VITAL_LABEL: Record<Vital, string> = { lcp: 'LCP', inp: 'INP', cls: 'CLS', fcp: 'FCP', ttfb: 'TTFB' };
const RATING_COLOR = { good: pc.green, 'needs-improvement': pc.yellow, poor: pc.red } as const;

/** A vital's value in its unit (`2.4s`, `180ms`, `0.08`), colored by its rating. */
export function formatVital(vital: Vital, value: number | null | undefined, color = true): string {
  if (value === null || value === undefined) return '-';
  const shown = VITAL_SPECS[vital].unit === 'score' ? value.toFixed(2) : formatDuration(value);
  return color ? RATING_COLOR[vitalRating(vital, value)](shown) : shown;
}

/** `plat vitals`: p75 of each vital with its rating and shares, over time, by page and by device. */
export function formatVitals(r: VitalsResponse): string {
  const lines = [
    table(
      r.vitals.map((v) => ({
        vital: VITAL_LABEL[v.vital],
        p75: formatVital(v.vital, v.p75),
        rating: v.p75 === null ? '-' : vitalRating(v.vital, v.p75).replace('-', ' '),
        good: pct(v.good, 0),
        'needs improvement': pct(v.needsImprovement, 0),
        poor: pct(v.poor, 0),
        'page loads': int(v.count),
        'p75 over time': trend(r.series.map((p) => p[v.vital])),
      })),
    ),
  ];
  const byVital = (row: Readonly<Record<Vital, number | null>>) =>
    Object.fromEntries(VITALS.map((v) => [VITAL_LABEL[v], formatVital(v, row[v])]));
  if (r.pages.length)
    lines.push(
      '',
      pc.bold('pages'),
      table(r.pages.map((p) => ({ page: p.route, views: int(p.views), ...byVital(p) }))),
    );
  if (r.devices.length)
    lines.push(
      '',
      pc.bold('devices'),
      table(r.devices.map((d) => ({ device: d.device, views: int(d.views), ...byVital(d) }))),
    );
  lines.push('', pc.dim(thresholds()));
  return lines.join('\n');
}

/** The good and poor thresholds of every vital, the way Google states them. */
function thresholds(): string {
  return `good / poor: ${VITALS.map((v) => {
    const s = VITAL_SPECS[v];
    const f = (n: number) => (s.unit === 'score' ? String(n) : formatDuration(n));
    return `${VITAL_LABEL[v]} ≤ ${f(s.good)} / > ${f(s.poor)}`;
  }).join(', ')}`;
}

export function formatVitalElements(r: VitalElementsResponse): string {
  if (r.rows.length === 0) return pc.dim(`(no poor ${VITAL_LABEL[r.vital]} values in this range)`);
  return table(
    r.rows.map((row) => ({
      element: row.element,
      page: row.route,
      'poor loads': int(row.count),
      p75: formatVital(r.vital, row.p75),
    })),
  );
}

/** `plat events`: each event's count against the previous period and over time. */
export function formatEvents(r: EventsResponse, only?: string): string {
  const events = only ? r.events.filter((e) => e.name === only) : r.events;
  if (events.length === 0)
    return pc.dim(only ? `(no ${only} events in this range)` : '(no events in this range)');
  return table(
    events.map((e) => ({
      event: e.name,
      count: int(e.count),
      before: int(e.previous),
      change: change(e.count, e.previous),
      declared: e.declared ? 'yes' : pc.yellow('no'),
      'over time': trend(r.series.map((p) => p.counts[e.name] ?? 0)),
    })),
  );
}

export function formatEventProps(r: EventPropsResponse): string {
  if (r.rows.length === 0) return pc.dim(`(no ${r.name} events with ${r.prop} in this range)`);
  const total = r.rows.reduce((a, row) => a + row.count, 0);
  return table(
    r.rows.map((row) => ({ [r.prop]: row.value, count: int(row.count), share: pct(row.count / total) })),
  );
}

/** A funnel: each step's units, its share of the first step's and of the step before, and the median time. */
export function formatFunnel(r: FunnelResponse): string {
  return table(
    r.steps.map((s, i) => {
      const prev = r.steps[i - 1];
      return {
        step: formatStep(s.step),
        [r.unit === 'user' ? 'users' : 'sessions']: int(s.count),
        conversion: pct(s.conversion),
        'from previous': prev ? (prev.count ? pct(s.count / prev.count) : '-') : '',
        'median time': s.medianMs === null ? '' : formatDuration(s.medianMs),
      };
    }),
  );
}

/** Cohorts as rows: each period's returning share of the cohort. */
export function formatRetention(r: RetentionResponse): string {
  if (r.cohorts.length === 0) return pc.dim('(no signed-in users in this range)');
  const periods = Math.max(...r.cohorts.map((c) => c.returned.length));
  const unit = r.period === 'week' ? 'week' : 'day';
  const cols = Array.from({ length: periods }, (_, i) => `${unit} ${i}`);
  return table(
    r.cohorts.map((c) => ({
      cohort: c.start.slice(0, 10),
      users: int(c.size),
      ...Object.fromEntries(
        cols.map((col, i) => [
          col,
          c.returned[i] === undefined ? '' : pct(c.size ? c.returned[i] / c.size : null, 0),
        ]),
      ),
    })),
    ['cohort', 'users', ...cols],
  );
}

const device = (s: Pick<SessionSummary, 'dev' | 'br' | 'os'>) =>
  [s.dev, s.br, s.os].filter(Boolean).join(' · ');

export function formatSessions(r: SessionsResponse): string {
  if (r.sessions.length === 0) return pc.dim('(no sessions in this range)');
  return table(
    r.sessions.map((s) => ({
      started: shortTime(s.start),
      session: s.sid,
      entry: s.entry,
      pages: int(s.pages),
      took: formatDuration(s.durationMs),
      country: s.country ?? '',
      device: device(s),
      user: s.user ?? '',
      errors: s.errors ? pc.red(int(s.errors)) : '0',
      events: int(s.events),
      replay: s.replay ? 'yes' : '',
    })),
  );
}

const STREAM_LABEL: Record<string, string> = { browser: 'browser', web: 'web    ', worker: 'worker ' };

/** One line of a session: what the browser saw or did, or a request its calls made. */
export function formatBrowserEvent(e: TelemetryEvent): string | undefined {
  const trace = e.trace ? pc.dim(` trace ${e.trace}`) : '';
  switch (e.t) {
    case 'view': {
      const from = e.ref ? ` from ${e.ref}` : e.us ? ` from utm ${e.us}` : '';
      const timing = [
        e.ttfb !== undefined ? `TTFB ${formatVital('ttfb', e.ttfb)}` : '',
        e.fcp !== undefined ? `FCP ${formatVital('fcp', e.fcp)}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `${pc.cyan('view')} ${e.path}${pc.dim(from)}${timing ? ` ${timing}` : ''}`;
    }
    case 'leave': {
      const vitals = (['lcp', 'inp', 'cls'] as const).flatMap((v) => {
        const value = e[v];
        if (value === undefined) return [];
        const el = e[`${v}El`];
        return [`${VITAL_LABEL[v]} ${formatVital(v, value)}${el ? pc.dim(` (${el})`) : ''}`];
      });
      const clicks = [e.rage ? pc.yellow(`${e.rage} rage`) : '', e.dead ? pc.yellow(`${e.dead} dead`) : '']
        .filter(Boolean)
        .join(', ');
      return [
        `${pc.dim('leave')} ${e.path} ${pc.dim(`${formatDuration(e.ms)} visible${e.scroll !== undefined ? `, scrolled ${Math.round(e.scroll)}%` : ''}`)}`,
        ...vitals,
        ...(clicks ? [`${clicks} clicks`] : []),
      ].join(' ');
    }
    case 'track':
      return `${pc.cyan('event')} ${e.name}${e.props ? pc.dim(` ${JSON.stringify(e.props)}`) : ''}${e.src === 'server' ? pc.dim(' (server)') : ''}`;
    case 'err':
      return `${pc.red('✗')} ${pc.red(`${e.name}: ${e.message}`)}${e.path ? pc.dim(` on ${e.path}`) : e.route ? pc.dim(` at ${e.route}`) : ''}${trace}`;
    case 'call':
      return `${pc.red('✗')} ${pc.bold(e.method)} ${e.route} ${pc.red(e.reason === 'http' ? String(e.status) : e.reason)} ${pc.dim(formatDuration(e.ms))}${trace}`;
    case 'exposure':
      return pc.dim(`flag ${e.flag} = ${e.variant}`);
    case 'replay':
      return pc.dim(`replay chunk ${e.seq}, ${e.bytes} bytes`);
    case 'req': {
      const color = e.status >= 500 ? pc.red : e.status >= 400 ? pc.yellow : pc.green;
      return `${pc.bold(e.method)} ${e.path ?? e.route} ${color(String(e.status))} ${pc.dim(formatDuration(e.dur))}${trace}`;
    }
    // The server's own lines read as they do in `plat logs`.
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'coll':
      return undefined;
    default:
      // A kind from a newer control plane prints as its kind.
      e satisfies never;
      return undefined;
  }
}

/** A session's facts, then its lines in order from its start. */
export function formatSession(r: SessionResponse): string {
  const s = r.session;
  const facts: Array<[string, string | undefined]> = [
    ['started', shortTime(s.start)],
    ['took', formatDuration(s.durationMs)],
    ['pages', `${s.pages}, entered on ${s.entry}`],
    ['channel', s.ch && `${s.ch}${s.ref ? ` (${s.ref})` : ''}`],
    ['country', s.country],
    ['device', device(s)],
    ['user', s.user],
    ['errors', s.errors ? pc.red(int(s.errors)) : '0'],
    ['events', int(s.events)],
    ['replay', s.replay ? 'recorded' : 'no'],
  ];
  const t0 = Date.parse(s.start);
  const timeline = r.items.map((item) => {
    const offset = pc.dim(`+${formatDuration(Math.max(0, Date.parse(item.ts) - t0)).padStart(7)}`);
    return `${offset} ${pc.dim(STREAM_LABEL[item.stream] ?? item.stream)} ${formatBrowserEvent(item.event) ?? item.event.t}`;
  });
  return [
    pc.bold(`session ${s.sid}`),
    ...facts.flatMap(([k, v]) => (v ? [`  ${k.padEnd(9)}${v}`] : [])),
    '',
    ...(timeline.length ? timeline : [pc.dim('(no lines for this session in the range)')]),
  ].join('\n');
}

export function formatReplay(r: ReplayResponse): string {
  if (r.chunks.length === 0) return pc.dim(`(session ${r.sid} has no replay in this range)`);
  return table(r.chunks.map((c) => ({ seq: c.seq, bytes: c.bytes, url: c.url })));
}

// ---------------------------------------------------------------- commands

const DEVICES = ['desktop', 'mobile', 'tablet'] as const;
const ELEMENT_VITALS = ['lcp', 'inp', 'cls'] as const;

/** The epoch-ms window as the API's query takes it. */
const windowQuery = (stage: StageName, w: { from: number; to: number }) => ({
  stage,
  from: String(w.from),
  to: String(w.to),
});

export function registerAnalytics(program: Command): void {
  withTarget(
    program
      .command('analytics')
      .description(
        'visitors, page views, sessions, bounce rate and time per session against the previous period, and a breakdown',
      )
      .option('--since <duration>', 'time range', '7d')
      .option('--by <dimension>', `break down by ${AnalyticsDimension.literals.join(', ')}`, 'page')
      .option(
        '--filter <dimension=value>',
        'only sessions or pages with this value, e.g. country=DE (repeatable)',
        collect,
      )
      .option('--limit <n>', 'breakdown rows (up to 500)', '20'),
  ).action(
    action(
      Effect.fn('analytics')(function* (
        opts: CommonOpts & { since: string; by: string; filter?: string[]; limit: string },
      ) {
        const by = yield* oneOf(AnalyticsDimension.literals, opts.by, '--by');
        const filters = yield* Effect.forEach(opts.filter ?? [], parseAnalyticsFilter);
        const limit = yield* count(opts.limit, '--limit', 500);
        const api = yield* Api;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const q = {
          ...windowQuery(stage, yield* sinceRange(opts.since)),
          f: filters.length ? filters : undefined,
        };
        const [summary, breakdown] = yield* Effect.all(
          [
            api.analytics.summary({ params: { app }, query: q }),
            api.analytics.breakdown({ params: { app }, query: { ...q, by, limit } }),
          ],
          { concurrency: 2 },
        );
        yield* (yield* Output).encoded(AnalyticsDocument, { summary, breakdown }, (v) =>
          [
            heading(app, stage, opts.since, `${v.summary.res} buckets`, ...provenance(v.summary)),
            ...(filters.length
              ? [pc.dim(`filtered: ${filters.map((f) => `${f.dim}=${f.value}`).join(', ')}`)]
              : []),
            '',
            formatAnalytics(v.summary),
            '',
            `${pc.bold(`by ${DIMENSION_LABEL[by]}`)}${provenance(v.breakdown).length ? pc.dim(` · ${provenance(v.breakdown).join(' · ')}`) : ''}`,
            formatBreakdown(v.breakdown),
          ].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('vitals')
      .description(
        'Core Web Vitals at p75 (LCP, INP, CLS, FCP, TTFB) with their ratings, by page and by device',
      )
      .option('--since <duration>', 'time range', '7d')
      .option('--page <route>', 'only this page, e.g. /board/:id')
      .option('--elements <vital>', `the elements behind poor values of ${ELEMENT_VITALS.join(', ')}`)
      .option('--limit <n>', 'rows with --elements (up to 100)', '20'),
  ).action(
    action(
      Effect.fn('vitals')(function* (
        opts: CommonOpts & { since: string; page?: string; elements?: string; limit: string },
      ) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const window = windowQuery(stage, yield* sinceRange(opts.since));
        if (opts.elements !== undefined) {
          const vital = yield* oneOf(ELEMENT_VITALS, opts.elements, '--elements');
          const r = yield* api.analytics.vitalElements({
            params: { app },
            query: { ...window, vital, limit: yield* count(opts.limit, '--limit', 100) },
          });
          // The endpoint ranks every page's elements; --page keeps one page's.
          const shown =
            opts.page === undefined ? r : { ...r, rows: r.rows.filter((row) => row.route === opts.page) };
          return yield* out.encoded(VitalElementsResponse, shown, (v) =>
            [heading(app, stage, opts.since, `poor ${VITAL_LABEL[vital]}`), '', formatVitalElements(v)].join(
              '\n',
            ),
          );
        }
        const filters = opts.page === undefined ? [] : [{ dim: 'page' as const, value: opts.page }];
        const r = yield* api.analytics.vitals({
          params: { app },
          query: { ...window, f: filters.length ? filters : undefined },
        });
        return yield* out.encoded(VitalsResponse, r, (v) =>
          [
            heading(app, stage, opts.since, ...(opts.page ? [opts.page] : []), ...provenance(v)),
            '',
            formatVitals(v),
          ].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('events [name]')
      .description(
        "product events (track()) against the previous period; with a name and --by, that event's counts by a prop",
      )
      .option('--since <duration>', 'time range', '7d')
      .option('--by <prop>', 'count the event by the values of this prop (needs a name)')
      .option('--limit <n>', 'rows with --by (up to 100)', '20'),
  ).action(
    action(
      Effect.fn('events')(function* (
        name: string | undefined,
        opts: CommonOpts & { since: string; by?: string; limit: string },
      ) {
        if (opts.by !== undefined && !name)
          return yield* usage('--by needs an event name: plat events <name> --by <prop>');
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const window = windowQuery(stage, yield* sinceRange(opts.since));
        if (name && opts.by !== undefined) {
          const r = yield* api.analytics.eventProps({
            params: { app, name },
            query: { ...window, prop: opts.by, limit: yield* count(opts.limit, '--limit', 100) },
          });
          return yield* out.encoded(EventPropsResponse, r, (v) =>
            [
              heading(app, stage, opts.since, `${name} by ${opts.by}`, ...provenance(v)),
              '',
              formatEventProps(v),
            ].join('\n'),
          );
        }
        const r = yield* api.analytics.events({ params: { app }, query: window });
        const shown = name ? { ...r, events: r.events.filter((e) => e.name === name) } : r;
        return yield* out.encoded(EventsResponse, shown, (v) =>
          [heading(app, stage, opts.since, `${v.res} buckets`), '', formatEvents(v, name)].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('funnel <steps...>')
      .description(
        'how many sessions or signed-in users went through steps in order: page:/route or event:name (2 to 8)',
      )
      .option('--since <duration>', 'time range', '7d')
      .option(
        '--within <window>',
        `${FunnelWithin.literals.join(', ')}: within one session, or by one signed-in user within that long`,
        'session',
      ),
  ).action(
    action(
      Effect.fn('funnel')(function* (
        stepArgs: string[],
        opts: CommonOpts & { since: string; within: string },
      ) {
        if (stepArgs.length < 2 || stepArgs.length > 8) return yield* usage('a funnel has 2 to 8 steps');
        const steps = yield* Effect.forEach(stepArgs, (s) => parseStep(s));
        const within = yield* oneOf(FunnelWithin.literals, opts.within, '--within');
        const app = yield* targetApp;
        const stage = yield* targetStage;
        // The body's window is strings, as the query parameters are.
        const r = yield* (yield* Api).analytics.funnel({
          params: { app },
          payload: { ...windowQuery(stage, yield* sinceRange(opts.since)), steps, within },
        });
        return yield* (yield* Output).encoded(FunnelResponse, r, (v) =>
          [
            heading(
              app,
              stage,
              opts.since,
              within === 'session' ? 'within a session' : `by signed-in user within ${within}`,
              ...provenance(v),
            ),
            '',
            formatFunnel(v),
          ].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('retention')
      .description(
        'signed-in users by the period they first did --start, and the share that came back to do --return',
      )
      .option('--since <duration>', 'time range (default: 8 weeks, or 14 days by day)')
      .option('--period <period>', 'day or week', 'week')
      .option(
        '--start <step>',
        'what puts a user in a cohort: page:/route or event:name (default: any page view)',
      )
      .option('--return <step>', 'what counts as coming back (default: any page view)'),
  ).action(
    action(
      Effect.fn('retention')(function* (
        opts: CommonOpts & { since?: string; period: string; start?: string; return?: string },
      ) {
        const period = yield* oneOf(RetentionPeriod.literals, opts.period, '--period');
        const start = opts.start === undefined ? undefined : yield* parseStep(opts.start, '--start');
        const back = opts.return === undefined ? undefined : yield* parseStep(opts.return, '--return');
        const app = yield* targetApp;
        const stage = yield* targetStage;
        // Without --since, the API's window (eight periods).
        const window =
          opts.since === undefined ? { stage } : windowQuery(stage, yield* sinceRange(opts.since));
        const r = yield* (yield* Api).analytics.retention({
          params: { app },
          query: { ...window, period, start, return: back },
        });
        yield* (yield* Output).encoded(RetentionResponse, r, (v) =>
          [
            heading(
              app,
              stage,
              opts.since,
              `by ${period}`,
              ...(start ? [`start ${formatStep(start)}`] : []),
              ...(back ? [`return ${formatStep(back)}`] : []),
              ...provenance(v),
            ),
            '',
            formatRetention(v),
          ].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('sessions [sid]')
      .description('recent browser sessions, newest first; with a session id, its timeline')
      .option('--since <duration>', 'how far back (a timeline needs a window that covers the session)', '24h')
      .option('--errors', 'only sessions with a browser error')
      .option('--replay', 'only sessions recorded for replay; with a session id, its replay chunks')
      .option('--user <hash>', 'only this signed-in user (the hash on its lines)')
      .option('--page <route>', 'only sessions that viewed this page')
      .option('--country <code>', 'only sessions from this country, e.g. DE')
      .option('--device <device>', `only ${DEVICES.join(', ')} sessions`)
      .option('--limit <n>', 'max sessions (up to 500)', '50'),
  ).action(
    action(
      Effect.fn('sessions')(function* (
        sid: string | undefined,
        opts: CommonOpts & {
          since: string;
          errors?: boolean;
          replay?: boolean;
          user?: string;
          page?: string;
          country?: string;
          device?: string;
          limit: string;
        },
      ) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const window = windowQuery(stage, yield* sinceRange(opts.since));
        if (sid) {
          if (opts.errors || opts.user || opts.page || opts.country || opts.device)
            return yield* usage('the filters list sessions; a session id shows that one');
          if (opts.replay) {
            const r = yield* api.analytics.replay({ params: { app, sid }, query: window });
            return yield* out.encoded(ReplayResponse, r, formatReplay);
          }
          const r = yield* api.analytics.session({ params: { app, sid }, query: window });
          return yield* out.encoded(SessionResponse, r, formatSession);
        }
        const filters: SessionFilters = {
          ...(opts.errors ? { errors: true } : {}),
          ...(opts.replay ? { replay: true } : {}),
          ...(opts.user ? { user: opts.user } : {}),
          ...(opts.page ? { page: opts.page } : {}),
          ...(opts.country ? { country: opts.country } : {}),
          ...(opts.device ? { device: yield* oneOf(DEVICES, opts.device, '--device') } : {}),
        };
        const r = yield* api.analytics.sessions({
          params: { app },
          query: {
            ...window,
            f: Object.keys(filters).length ? filters : undefined,
            limit: yield* count(opts.limit, '--limit', 500),
          },
        });
        return yield* out.encoded(SessionsResponse, r, (v) => {
          const lines = [heading(app, stage, opts.since, ...provenance(v)), '', formatSessions(v)];
          if (v.sessions.length)
            lines.push(
              '',
              pc.dim(
                `a session's timeline: plat sessions <session>${stage === 'prod' ? '' : ` --stage ${stage}`}`,
              ),
            );
          return lines.join('\n');
        });
      }),
    ),
  );
}
