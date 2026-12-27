/**
 * What happened: a rule's own measure with its threshold, over the hours round
 * the time it fired; an error's events, and by the deployment they hit; each
 * attempt at a job that ended in the dead-letter queue; which stages have the
 * secret; a stage's checks. Each reads its own data, in room of its own.
 */
import {
  AlertRule,
  DeadLetterItem,
  describeQuery,
  ErrorGroup,
  Issue,
  type IssueDetail,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesQuery,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { firesLabel, WINDOW_RES, windowLabel } from '#domain/alerts';
import { failureOf } from '#domain/errors';
import {
  counted,
  fmtNum,
  listMomentFormat,
  momentFormat,
  plural,
  relTime,
  shortId,
  shortTraceId,
} from '#domain/format';
import { markersOf } from '#domain/markers';
import { rangeShort, type TimeSearch } from '#domain/time';
import { drawnWindow, resolveView } from '#domain/view';
import { ChartFailed, ChartLegend, ChartSkeleton, type LegendItem } from '../../charts/Legend.ts';
import { referenceItems, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { UptimeStrip } from '../../charts/UptimeStrip.ts';
import { deploymentHref, type Here, jobHref, traceHref } from '../../links.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetErrorOccurrences } from '../../queries/errors.ts';
import { GetUptime, GetView } from '../../queries/observe.ts';
import { ListSecrets } from '../../queries/secrets.ts';
import { ListTraces } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, HeldColumns, heldRows } from '../../ui/held.ts';
import { QuietLink, Section, Skeleton, StageName as StageMark, Status } from '../../ui/parts.ts';
import { attemptsArgs, attemptsOf } from '../jobs/attempts.ts';
import { issuePart } from './room.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The chart's height, loaded or not. */
const CHART_PX = 150;

/**
 * The window that shows when it happened: the last 6 hours for what began within them, else the last
 * day, and for what was over before that, the day it ended in (`until` and an hour more).
 */
export const shownWindow = (
  issue: Issue,
  options: { readonly now: number; readonly until: string | undefined; readonly short?: boolean },
): TimeSearch => {
  const { now, until } = options;
  const end = until === undefined ? now : Date.parse(until);
  if (now - end >= DAY - 2 * HOUR) return { from: end + HOUR - DAY, to: end + HOUR };
  const began = issue.firstSeen === undefined ? undefined : Date.parse(issue.firstSeen);
  return options.short === true && began !== undefined && now - began < 5 * HOUR
    ? { range: '6h' }
    : { range: '24h' };
};

/** "6h", or a window that's over by the moment it runs to: "24h to Dec 3, 14:10". */
const windowWords = (time: TimeSearch, when: (at: number) => string) =>
  time.to === undefined ? rangeShort(time.range ?? '24h') : `24h to ${when(time.to)}`;

const stepWords = (stepMs: number) =>
  stepMs < HOUR ? `per ${stepMs / 60_000} min` : stepMs === HOUR ? 'per hour' : `per ${stepMs / HOUR} hours`;

const notes = (...parts: ReadonlyArray<string | undefined>) =>
  parts.filter((part) => part !== undefined).join(' · ');

const place = { app: AppName, stage: StageName, issue: Issue };

// ---------------------------------------------------------------------------
// An alert rule
// ---------------------------------------------------------------------------

/** The measure of a rule in the buckets it's checked over, each past the threshold in red. */
const RuleChart = Html.component({
  name: 'IssueRuleChart',
  props: Schema.Struct({ ...place, rule: AlertRule }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(ruleWindow(props.issue), reads.prefs.refreshMs),
        res: WINDOW_RES[props.rule.condition.minutes],
        queries: [props.rule.query],
      }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { issue, rule } = h.props;
    const { query, condition } = rule;
    const time = ruleWindow(issue);
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const what = issue.noun ?? describeQuery(query);
    const threshold = {
      value: condition.threshold,
      label: firesLabel(condition.op),
    };
    const answer = h.queries.answer;
    const read = AsyncResult.isSuccess(answer) ? answer.value : undefined;
    const view = {
      kind: 'metrics' as const,
      queries: [{ id: 'a', ...query, label: what }],
      chart: query.stat === 'count' ? ('bar' as const) : ('line' as const),
    };
    const drawn = read === undefined ? undefined : resolveView(view, read.responses, read.at);
    const [line] = drawn?.lines ?? [];
    const args: TimeChartArgs | undefined =
      read === undefined || drawn === undefined
        ? undefined
        : {
            timestamps: drawn.timestamps,
            stepMs: drawn.stepMs,
            series:
              line === undefined
                ? []
                : [
                    {
                      key: line.id,
                      label: line.label,
                      color: view.chart === 'bar' ? 'var(--data-strong)' : 'var(--chart-1)',
                      values: line.values,
                      counts: line.additive,
                      ...(line.samples === undefined ? {} : { samples: line.samples }),
                    },
                  ],
            kind: view.chart,
            unit: line?.unit ?? 'count',
            log: false,
            height: CHART_PX,
            threshold,
            breach: condition.op,
            spans: spansOf(issue),
            merge: 'peak',
            ariaLabel: `${what} over time`,
            markers: AsyncResult.isSuccess(h.queries.deployments)
              ? markersOf(h.queries.deployments.value)
              : [],
            utc: h.reads.prefs.utc,
            window: drawnWindow(time, read.at),
            now: read.now,
            zoomable: false,
          };
    const unnamed = args === undefined ? [] : referenceItems(args);
    return Section(h, {
      title: 'What',
      note: notes(what, `per ${windowLabel(condition.minutes)}`, windowWords(time, when)),
      end: unnamed.length === 0 ? [] : [Reference(h, unnamed)],
      children: [
        args === undefined
          ? AsyncResult.isFailure(answer)
            ? ChartFailed(h, {
                height: CHART_PX,
                title: `Couldn’t load the ${what}`,
                failure: failureOf(answer),
              })
            : ChartSkeleton(h, CHART_PX)
          : TimeChart(h, args, { empty: `No ${what} in this window` }),
      ],
    }).style(issuePart(h.props, 'What', awaited(answer)));
  },
});

const ruleWindow = (issue: Issue): TimeSearch =>
  shownWindow(issue, { now: Date.now(), until: issue.resolved?.at, short: true });

/** The time it was firing for, washed in red. */
const spansOf = (issue: Issue): NonNullable<TimeChartArgs['spans']> =>
  issue.firstSeen === undefined
    ? []
    : [
        {
          from: Date.parse(issue.firstSeen),
          to: issue.resolved === undefined ? null : Date.parse(issue.resolved.at),
        },
      ];

/**
 * The threshold's dashes and its value at the end of the section's head, where its line has no room for them.
 */
const Reference = <M>(h: Html.H<M>, items: ReadonlyArray<LegendItem>) =>
  h.div.class('issue-reference').children(ChartLegend(h, { items, line: true }));

// ---------------------------------------------------------------------------
// An error
// ---------------------------------------------------------------------------

/** A day's events in half hours. */
const EVENTS_RES: QueryResolution = '30m';

/** An error about time taken: how long its route took says as much as when it was thrown. */
const slow = (group: ErrorGroup) =>
  group.source === 'http' &&
  /time ?out|timed out|took longer|deadline/i.test(`${group.name} ${group.message}`);

const latencyOf = (where: string): SeriesQuery => ({
  metric: 'latency',
  stat: 'p95',
  filter: { routes: [where.slice('route:'.length)] },
});

const Occurrences = Html.component({
  name: 'IssueOccurrences',
  props: Schema.Struct({ ...place, group: ErrorGroup }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    occurrences: {
      query: GetErrorOccurrences,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        fingerprint: props.group.fingerprint,
        window: windowArgs(errorWindow(props.issue), reads.prefs.refreshMs),
        res: EVENTS_RES,
      }),
    },
    latency: {
      query: GetView,
      args: ({ props, reads }) =>
        slow(props.group) && props.issue.where?.startsWith('route:') === true
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(errorWindow(props.issue), reads.prefs.refreshMs),
              res: EVENTS_RES,
              queries: [latencyOf(props.issue.where)],
            }
          : undefined,
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, issue, group } = h.props;
    const { utc } = h.reads.prefs;
    const time = errorWindow(issue);
    const when = momentFormat(utc, 'minute');
    const here: Here = { time: {}, stage };
    const result = h.queries.occurrences;
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const markers = AsyncResult.isSuccess(h.queries.deployments)
      ? markersOf(h.queries.deployments.value)
      : [];
    const shared = { log: false, height: CHART_PX, markers, utc, zoomable: false } as const;
    const events =
      read === undefined
        ? AsyncResult.isFailure(result)
          ? ChartFailed(h, {
              height: CHART_PX,
              title: 'Couldn’t load the events',
              failure: failureOf(result),
            })
          : ChartSkeleton(h, CHART_PX)
        : TimeChart(
            h,
            {
              ...shared,
              timestamps: read.value.timestamps.map((t) => Date.parse(t)),
              stepMs: QUERY_RESOLUTION_MS[read.value.res],
              series: [
                {
                  key: 'events',
                  label: 'Events',
                  color: 'var(--data-strong)',
                  values: read.value.counts,
                  counts: true,
                },
              ],
              kind: 'bar',
              unit: 'count',
              merge: 'sum',
              ariaLabel: `${group.name} events over time`,
              window: drawnWindow(time, read.at),
              now: read.at,
            },
            { empty: time.to === undefined ? 'None in the last 24 hours' : 'None in this window' },
          );
    const paired = slow(group) && issue.where?.startsWith('route:') === true ? issue.where : undefined;
    const revs = read?.value.revs ?? [];
    return Section(h, {
      title: 'What',
      note: notes(
        paired === undefined ? 'events' : undefined,
        stepWords(QUERY_RESOLUTION_MS[read?.value.res ?? EVENTS_RES]),
        windowWords(time, when),
      ),
      children: [
        paired === undefined
          ? events
          : h.div
              .class('issue-pair')
              .children(
                h.div.children(h.p.class('issue-chart-title').children('Events'), events),
                h.div.children(
                  h.p
                    .class('issue-chart-title')
                    .children('p95 of ', h.span.class('mono').children(paired.slice('route:'.length))),
                  latencyChart(h, h.queries.latency, shared, time),
                ),
              ),
        // The same events by the deployment they hit: which build has it.
        read === undefined
          ? AsyncResult.isFailure(result)
            ? null
            : h.div.class('issue-revs').attr('aria-hidden', 'true').children(Skeleton(h, 'h-2.5 w-56'))
          : h.p.class('issue-revs').children(
              revs.length === 0
                ? '\u200b'
                : [
                    'On ',
                    ...revs.map((rev, i) =>
                      h.span.key(rev.value).children(
                        i === 0 ? '' : ', ',
                        h.a
                          .class('link mono')
                          .attr('href', deploymentHref(app, here, rev.value))
                          .children(shortId(rev.value)),
                        h.span.class('tabular').children(` × ${fmtNum(rev.count)}`),
                      ),
                    ),
                  ],
            ),
      ],
    }).style(issuePart(h.props, 'What', awaited(result, h.queries.latency)));
  },
});

const latencyChart = <M>(
  h: Html.H<M>,
  result: GetViewResult,
  shared: Pick<TimeChartArgs, 'log' | 'height' | 'markers' | 'utc' | 'zoomable'>,
  time: TimeSearch,
) => {
  if (!AsyncResult.isSuccess(result))
    return AsyncResult.isFailure(result)
      ? ChartFailed(h, {
          height: CHART_PX,
          title: 'Couldn’t load the latency',
          failure: failureOf(result),
        })
      : ChartSkeleton(h, CHART_PX);
  const { at, now, responses } = result.value;
  const drawn = resolveView(
    { kind: 'metrics', queries: [{ id: 'a', metric: 'latency', stat: 'p95', label: 'p95' }], chart: 'line' },
    responses,
    at,
  );
  return TimeChart(
    h,
    {
      ...shared,
      timestamps: drawn.timestamps,
      stepMs: drawn.stepMs,
      series: drawn.lines.map((line) => ({
        key: line.id,
        label: line.label,
        color: 'var(--chart-1)',
        values: line.values,
        ...(line.samples === undefined ? {} : { samples: line.samples }),
      })),
      kind: 'line',
      unit: 'ms',
      ariaLabel: 'p95 latency over time',
      window: drawnWindow(time, at),
      now,
    },
    { empty: 'No requests in this window' },
  );
};
type GetViewResult = AsyncResult.AsyncResult<
  { readonly at: number; readonly now: number; readonly responses: Parameters<typeof resolveView>[1] },
  Parameters<typeof ChartFailed>[1]['failure'] & {}
>;

const errorWindow = (issue: Issue): TimeSearch =>
  shownWindow(issue, { now: Date.now(), until: issue.lastSeen });

// ---------------------------------------------------------------------------
// Dead letters
// ---------------------------------------------------------------------------

/** One dead letter: each attempt at it, by its run, and the moment it was given up on. */
const Attempts = Html.component({
  name: 'IssueAttempts',
  props: Schema.Struct({ ...place, letter: DeadLetterItem }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    runs: {
      query: ListTraces,
      args: ({ props }) => attemptsArgs(props),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, letter } = h.props;
    const { utc } = h.reads.prefs;
    const here: Here = { time: {}, stage };
    const when = listMomentFormat(utc);
    const result = h.queries.runs;
    const runs = AsyncResult.isSuccess(result) ? attemptsOf(letter, result.value.value.traces) : undefined;
    const of = letter.attempts ?? runs?.length;
    const rows = runs === undefined ? (letter.attempts ?? 1) : runs.length;
    const attempt = (n: number) => `Attempt ${n}${of === undefined ? '' : ` of ${of}`}`;
    const failed = letter.failedAt === null ? undefined : when(letter.failedAt);
    return Section(h, {
      title: 'What',
      note: notes(letter.attempts === null ? undefined : counted(letter.attempts, 'attempt'), failed?.day),
      children: [
        AsyncResult.isFailure(result) && runs === undefined
          ? ErrorState(h, {
              key: 'failed',
              props: {
                title: 'Couldn’t load the attempts',
                inline: true,
                flush: true,
                ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
              },
            })
          : null,
        h.ol.class('issue-attempts').children(
          runs === undefined
            ? AsyncResult.isFailure(result)
              ? []
              : Array.from({ length: Math.min(rows, 10) }, (_, i) =>
                  h.li
                    .key(`reading:${i}`)
                    .attr('aria-busy', 'true')
                    .children(
                      h.span.class('issue-attempt-dot'),
                      Skeleton(h, 'h-3 w-14'),
                      h.span.children(attempt(i + 1)),
                      Skeleton(h, 'h-3 w-16'),
                      Skeleton(h, 'h-3 w-14'),
                    ),
                )
            : runs.map((run, i) => {
                const n = run.attempt ?? (of ?? runs.length) - runs.length + i + 1;
                const said = run.said?.split(':')[0] ?? letter.error.name;
                return h.li.key(run.trace).children(
                  h.span.class('issue-attempt-dot'),
                  h.time
                    .class('tabular')
                    .attrs({ datetime: run.ts, title: when(run.ts).full })
                    .children(when(run.ts).time),
                  h.span.children(attempt(n)),
                  Status(h, 'bad', said),
                  h.a
                    .class('link mono')
                    .attr('href', traceHref(app, here, run.trace, Date.parse(run.ts), run.recorded))
                    .children(shortTraceId(run.trace)),
                );
              }),
          h.li
            .key('dead')
            .attr('data-end', '')
            .children(
              h.span.class('issue-attempt-dot'),
              failed === undefined
                ? h.span.class('t-secondary').children('—')
                : h.time
                    .class('tabular')
                    .attrs({ datetime: letter.failedAt!, title: failed.full })
                    .children(failed.time),
              h.span.children('Moved to the dead-letter queue'),
              h.span.class('mono t-secondary').children(letter.id),
            ),
        ),
      ],
    }).style(issuePart(h.props, 'What', awaited(result)));
  },
});

/** Several dead letters on one job: a row each. */
const Letters = <M>(
  h: Html.H<M>,
  app: AppName,
  here: Here,
  issue: Issue,
  letters: ReadonlyArray<DeadLetterItem>,
) => {
  const total = issue.count ?? letters.length;
  const [first] = letters;
  return Section(h, {
    title: 'What',
    note: plural(total, 'dead letter'),
    end:
      first === undefined || first.kind === 'unknown'
        ? []
        : [QuietLink(h, jobHref(app, here, first.kind, first.name, { tab: 'dead' }), 'All of them')],
    children: [
      h.div.class('table-frame').children(
        h.table
          .class('tbl')
          .attr('aria-label', 'Dead letters')
          .children(
            h.thead.children(
              h.tr.children(
                h.th.attr('scope', 'col').children('Payload'),
                h.th.attr('scope', 'col').children('Error'),
                h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Attempts'),
                h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Given up'),
              ),
            ),
            h.tbody.children(
              letters.map((letter) =>
                h.tr.key(letter.id).children(
                  h.td.attr('data-truncate', '').children(
                    h.span
                      .class('mono')
                      .attr('title', letter.preview)
                      .children(letter.preview || '—'),
                  ),
                  h.td
                    .attr('data-truncate', '')
                    .children(
                      h.span
                        .attr('title', letter.error.message)
                        .children(`${letter.error.name}: ${letter.error.message}`),
                    ),
                  h.td
                    .attr('data-numeric', '')
                    .children(letter.attempts === null ? '—' : fmtNum(letter.attempts)),
                  h.td
                    .attr('data-numeric', '')
                    .children(letter.failedAt === null ? '—' : relTime(letter.failedAt)),
                ),
              ),
            ),
          ),
      ),
    ],
  });
};

// ---------------------------------------------------------------------------
// An unset secret
// ---------------------------------------------------------------------------

const PROD = 'prod' as StageName;

/** What the deployment declares, by stage: which have a value, since when and by whom. */
const SecretStages = Html.component({
  name: 'IssueSecretStages',
  props: Schema.Struct(place),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    here: { query: ListSecrets, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    prod: {
      query: ListSecrets,
      args: ({ props }) => (props.stage === PROD ? undefined : { app: props.app, stage: PROD }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { stage, issue } = h.props;
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const read = {
      here: AsyncResult.isSuccess(h.queries.here) ? h.queries.here.value : undefined,
      prod: AsyncResult.isSuccess(h.queries.prod) ? h.queries.prod.value : undefined,
    };
    const stages = [
      ...(stage === PROD ? [] : [{ name: PROD as string, read: read.prod, result: h.queries.prod }]),
      { name: stage as string, read: read.here, result: h.queries.here },
    ];
    const failure = failureOf(h.queries.here);
    const names =
      read.here === undefined ? undefined : [...new Set([...read.here.declared, ...read.here.missing])];
    // One stage's values land before the other's.
    const reading = awaited(h.queries.here, h.queries.prod);
    const held = `issue-secrets:${h.props.app}/${stage}`;
    const rooms = reading ? heldRows(held, 0) : [];
    const cell = (secrets: (typeof stages)[number], name: string) => {
      if (secrets.read === undefined)
        return AsyncResult.isFailure(secrets.result)
          ? h.span.class('t-secondary').attr('title', `Couldn’t load ${secrets.name}’s secrets`).children('—')
          : Skeleton(h, 'h-3 w-28');
      // A stage's own value stands in for a shared one with the same name.
      const set =
        secrets.read.secrets.find((s) => s.name === name && s.scope === 'stage') ??
        secrets.read.secrets.find((s) => s.name === name);
      if (set === undefined) return Status(h, 'warn', 'Missing');
      return [
        Status(h, 'ok', 'Set'),
        h.span
          .class('t-secondary')
          .children(
            ` ${[
              ...(set.scope === 'shared' ? ['shared'] : []),
              ...(set.updatedAt === undefined ? [] : [when(set.updatedAt)]),
            ].join(' · ')}${set.updatedBy === undefined ? '' : ` by ${set.updatedBy}`}`,
          ),
      ];
    };
    return Section(h, {
      title: 'What',
      note:
        names === undefined
          ? 'declared secrets'
          : `${names.length} declared ${names.length === 1 ? 'secret' : 'secrets'} · ${counted(stages.length, 'stage')}`,
      children: [
        names === undefined
          ? failure === undefined
            ? h.div
                .class('table-frame grid content-center gap-3 px-3')
                .attr('aria-busy', 'true')
                .style({ minHeight: '106px' })
                .children(Skeleton(h, 'h-3 w-3/5'), Skeleton(h, 'h-3 w-2/5'))
            : ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t load the secrets', inline: true, failure },
              })
          : h.div.class('table-frame').children(
              h.table
                .class('tbl issue-secrets')
                .attr('aria-label', 'Declared secrets by stage')
                .children(
                  HeldColumns(h, { key: held, reading }),
                  h.thead.children(
                    h.tr.children(
                      h.th.attr('scope', 'col').children('Secret'),
                      stages.map(({ name }) =>
                        h.th.key(name).attr('scope', 'col').children(StageMark(h, name)),
                      ),
                    ),
                  ),
                  h.tbody.children(
                    names.map((name, i) =>
                      h.tr
                        .key(name)
                        .style(rooms[i] ?? {})
                        .attr('data-current', name === issue.title ? '' : undefined)
                        .children(
                          h.th.attr('scope', 'row').children(h.span.class('mono').children(name)),
                          stages.map((each) =>
                            h.td.key(each.name).attr('data-stage', each.name).children(cell(each, name)),
                          ),
                        ),
                    ),
                  ),
                ),
            ),
      ],
    }).style(issuePart(h.props, 'What', reading));
  },
});

// ---------------------------------------------------------------------------
// A stage that's down
// ---------------------------------------------------------------------------

const Checks = Html.component({
  name: 'IssueChecks',
  props: Schema.Struct(place),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    uptime: {
      query: GetUptime,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs({ range: '24h' }, reads.prefs.refreshMs),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const result = h.queries.uptime;
    const points = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failed = points?.filter((p) => !p.ok).length ?? 0;
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const last = points?.findLast((p) => !p.ok);
    return Section(h, {
      title: 'What',
      note: 'checks every 5 minutes · 24h',
      children: [
        points === undefined
          ? AsyncResult.isFailure(result)
            ? ErrorState(h, {
                key: 'failed',
                props: {
                  title: 'Couldn’t load the checks',
                  inline: true,
                  flush: true,
                  ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                },
              })
            : h.div.class('skeleton h-6 w-full').attr('aria-busy', 'true')
          : UptimeStrip(h, points, { when }),
        points === undefined
          ? null
          : h.p
              .class('issue-revs')
              .children(
                points.length === 0
                  ? 'No checks in the last 24 hours'
                  : [
                      `${fmtNum(failed)} of ${fmtNum(points.length)} failed`,
                      last === undefined
                        ? ''
                        : last.source === 'check'
                          ? `. The last one that did, at ${when(last.ts)}, got ${last.status === 0 ? 'no answer in 10 s' : last.status}.`
                          : `. At ${when(last.ts)}, ${fmtNum(last.s5xx)} of ${fmtNum(last.req)} requests answered 5xx.`,
                    ],
              ),
      ],
    }).style(issuePart(h.props, 'What', awaited(result)));
  },
});

// ---------------------------------------------------------------------------

/** The section for what the issue was made from. */
export const What = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly here: Here;
    readonly detail: IssueDetail;
  },
) => {
  const { app, stage, here, detail } = options;
  const { issue, rule, error, deadLetters } = detail;
  const props = { app, stage, issue };
  if (rule !== undefined) return RuleChart(h, { key: 'what', props: { ...props, rule } });
  if (error !== undefined) return Occurrences(h, { key: 'what', props: { ...props, group: error } });
  if (issue.kind === 'secret') return SecretStages(h, { key: 'what', props });
  if (issue.kind === 'down') return Checks(h, { key: 'what', props });
  const [letter, ...more] = deadLetters ?? [];
  if (letter === undefined) return null;
  return more.length > 0
    ? Letters(h, app, here, issue, deadLetters ?? [])
    : Attempts(h, { key: 'what', props: { ...props, letter } });
};
