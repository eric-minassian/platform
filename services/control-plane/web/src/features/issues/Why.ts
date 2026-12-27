/**
 * What is known of why: the changes made shortly before it began, the calls
 * that fail there, what the failed runs carried, and the stack. Facts only,
 * each a link to where it's from; the platform has no source to show, and says
 * nothing it can't point at.
 */
import {
  type DeadLetterItem,
  type Issue,
  IssueDetail,
  type IssueSuspect,
  parseNodeId,
  type TraceSummary,
  type Use,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, relTime, shortId, shortTraceId } from '#domain/format';
import { spanWords } from '#domain/issues';
import { GAVE_UP } from '#domain/jobs';
import { drawnWindow } from '#domain/view';
import {
  activityHref,
  deploymentHref,
  type Here,
  issueHref,
  logsHref,
  sessionHref,
  traceHref,
} from '../../links.ts';
import { GetIssue, ListIssues } from '../../queries/changes.ts';
import { ListSecrets } from '../../queries/secrets.ts';
import { GetSession, sessionAround } from '../../queries/sessions.ts';
import { GetTrace } from '../../queries/trace.ts';
import { ListTraces } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { KeyValues, QuietLink, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { ActivityLine } from '../activity/ActivityLine.ts';
import { openingOf } from './fixes.ts';
import { issuePart } from './room.ts';
import { StackBox } from './stack.ts';
import { shownWindow } from './What.ts';

/** Failed runs read to say what they have in common. */
const RUNS_READ = 100;

/** The job it happens in, when it's about its failed runs: a rule or an error, not a letter given up on. */
const failingJob = ({ issue, rule }: IssueDetail): string | undefined => {
  const kind = parseNodeId(issue.where ?? '')?.kind;
  const job = kind === 'queue' || kind === 'cron' || kind === 'event' || kind === 'invoke';
  return job && (issue.kind === 'error' || (issue.kind === 'alert' && rule?.query.metric === 'jobs'))
    ? issue.where
    : undefined;
};

/** An error's whole line, as a run or a dead letter that failed with it says it. */
const thrownBy = (error: { readonly name: string; readonly message: string }) =>
  `${error.name}: ${error.message}`;

/**
 * The error behind an alert or a dead letter, from the app's issues: what a letter failed with, or
 * the one seen most in the place the alert is about.
 */
const relatedTo = ({ issue, deadLetters }: IssueDetail, issues: ReadonlyArray<Issue>): Issue | undefined => {
  const errors = issues.filter((each) => each.kind === 'error' && each.stage === issue.stage);
  if (issue.kind === 'dead') {
    const thrown = new Set((deadLetters ?? []).map((letter) => thrownBy(letter.error)));
    return errors.find((each) => thrown.has(each.title));
  }
  if (issue.kind !== 'alert' || issue.where === undefined) return undefined;
  const { firstSeen = '' } = issue;
  return errors
    .filter((each) => each.where === issue.where && (each.lastSeen ?? '') >= firstSeen)
    .toSorted((a, b) => (b.count ?? 0) - (a.count ?? 0))[0];
};

const lists = (issue: Issue) => issue.kind === 'alert' || issue.kind === 'dead';

const issuesIn = (
  ...results: ReadonlyArray<AsyncResult.AsyncResult<{ readonly issues: ReadonlyArray<Issue> }, unknown>>
) => results.flatMap((result) => (AsyncResult.isSuccess(result) ? result.value.issues : []));

export const Why = Html.component({
  name: 'IssueWhy',
  props: Schema.Struct({ app: AppName, stage: StageName, detail: IssueDetail }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    runs: {
      query: ListTraces,
      args: ({ props: { app, stage, detail } }) => {
        const job = failingJob(detail);
        if (job === undefined) return undefined;
        const { issue } = detail;
        const until = issue.kind === 'error' ? issue.lastSeen : issue.resolved?.at;
        return {
          app,
          stage,
          window: windowArgs(shownWindow(issue, { now: Date.now(), until, short: true }), 0),
          f: { jobs: [job], outcome: 'error' as const },
          limit: RUNS_READ,
        };
      },
    },
    trace: {
      query: GetTrace,
      args: ({ props, queries }) => {
        const latest = AsyncResult.isSuccess(queries.runs)
          ? runsOf(props.detail, queries.runs.value.value.traces).find((run) => run.recorded)
          : undefined;
        return latest === undefined
          ? undefined
          : { app: props.app, stage: props.stage, trace: latest.trace, at: Date.parse(latest.ts) };
      },
    },
    open: {
      query: ListIssues,
      args: ({ props }) =>
        lists(props.detail.issue) ? { app: props.app, status: 'open' as const } : undefined,
    },
    // A dead letter can outlive the error it failed with: resolved since, it still has the stack.
    closed: {
      query: ListIssues,
      args: ({ props }) =>
        props.detail.issue.kind === 'dead' ? { app: props.app, status: 'closed' as const } : undefined,
    },
    related: {
      query: GetIssue,
      args: ({ props, queries }) => {
        const found = relatedTo(props.detail, issuesIn(queries.open, queries.closed));
        return found === undefined ? undefined : { app: props.app, stage: props.stage, id: found.id };
      },
    },
    session: {
      query: GetSession,
      args: ({ props }) => {
        const { error } = props.detail;
        if (error?.sample.sid === undefined) return undefined;
        return {
          app: props.app,
          stage: props.stage,
          sid: error.sample.sid,
          ...sessionAround(Date.parse(error.lastSeen)),
        };
      },
    },
    secrets: {
      query: ListSecrets,
      args: ({ props }) =>
        props.detail.issue.kind === 'secret' ? { app: props.app, stage: props.stage } : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, detail } = h.props;
    const { issue, error, deadLetters = [], suspects } = detail;
    const here: Here = { time: {}, stage };
    const { runs, trace, open, closed, related, session, secrets } = h.queries;

    const reading = awaited(runs, trace, open, closed, related, session, secrets);
    // Each part is drawn once what's over it is known, so nothing drawn is pushed down.
    const factsRead = !awaited(runs, trace, secrets);
    const stackRead = factsRead && (error !== undefined || !awaited(open, closed, related));
    const unread = AsyncResult.isFailure(runs) ? runs : AsyncResult.isFailure(open) ? open : undefined;
    const relatedDetail = AsyncResult.isSuccess(related) ? related.value : undefined;
    const facts: Array<readonly [string, View.Input<never>]> = [
      ...failingCalls(h, issue, detail.uses),
      ...(AsyncResult.isSuccess(runs) && factsRead
        ? runFacts(h, runsOf(detail, runs.value.value.traces))
        : []),
      ...(AsyncResult.isSuccess(runs) && factsRead
        ? latestRun(
            h,
            app,
            here,
            runsOf(detail, runs.value.value.traces).find((run) => run.recorded),
            AsyncResult.isSuccess(trace) ? trace.value.events : [],
          )
        : []),
      ...(factsRead ? letterFacts(h, deadLetters) : []),
    ];
    const about = AsyncResult.isSuccess(secrets) ? secrets.value.descriptions?.[issue.title] : undefined;
    if (about !== undefined) facts.push(['What it’s for', about]);
    const stack =
      error?.sample.stack !== undefined
        ? StackBox(h, { stack: error.sample.stack, thrown: thrownBy(error) }).key('stack')
        : relatedDetail?.error?.sample.stack !== undefined
          ? StackBox(h, {
              stack: relatedDetail.error.sample.stack,
              thrown: thrownBy(relatedDetail.error),
            }).key('stack')
          : null;
    const ways = [
      ...waysOf(app, here, detail, AsyncResult.isSuccess(session) ? session.value.session : undefined),
      ...(relatedDetail?.error === undefined
        ? []
        : [{ text: `Open ${relatedDetail.error.name}`, href: issueHref(app, here, relatedDetail.issue.id) }]),
    ];
    const nothing =
      suspects.length === 0 && facts.length === 0 && stack === null && !reading && unread === undefined;
    return Section(h, {
      title: 'Why',
      children: [
        h.div
          .class('issue-why')
          .attr('aria-busy', reading ? 'true' : undefined)
          .children(
            suspects.length === 0
              ? null
              : h.ul
                  .class('issue-suspects')
                  .attr('aria-label', 'Changes shortly before it began')
                  .children(
                    suspects.map((suspect, i) =>
                      suspectOf(h, app, here, issue, suspect).key(
                        suspect.kind === 'deploy' ? suspect.deployment.id : `${suspect.event.id}:${i}`,
                      ),
                    ),
                  ),
            facts.length === 0 ? null : KeyValues(h, facts).class('issue-facts-inline'),
            stackRead ? stack : null,
            stackRead
              ? null
              : issue.kind === 'secret'
                ? KeyValues(h, [
                    ['What it’s for', SkeletonText(h, 'What the app does with it, in a few words')],
                  ]).class('issue-facts-inline')
                : h.div
                    .key('reading')
                    .class('grid gap-3')
                    .children(Skeleton(h, 'h-3 w-3/5'), Skeleton(h, 'h-3 w-2/5')),
            unread === undefined
              ? null
              : ErrorState(h, {
                  key: 'unread',
                  props: {
                    title:
                      runs === unread ? 'Couldn’t load the failed runs' : 'Couldn’t load the errors there',
                    inline: true,
                    flush: true,
                    ...(failureOf(unread) === undefined ? {} : { failure: failureOf(unread)! }),
                  },
                }),
            stackRead && error !== undefined && error.sample.stack === undefined
              ? h.p.class('t-secondary').children('This error came without a stack trace.')
              : null,
            nothing && error === undefined
              ? h.p
                  .class('t-secondary')
                  .children(
                    issue.firstSeen === undefined
                      ? 'When it began isn’t known, so neither is what changed before it.'
                      : 'Nothing was deployed in the 6 hours before it began, or changed in the hour before.',
                  )
              : null,
            ways.length === 0 || !stackRead
              ? null
              : h.div
                  .class('issue-ways')
                  .children(ways.map((way) => QuietLink(h, way.href, way.text).key(way.text))),
          ),
      ],
    }).style(issuePart({ app, stage, issue }, 'Why', reading));
  },
});

const BEGAN: Readonly<Record<Issue['kind'], string>> = {
  error: 'First seen',
  alert: 'Fired',
  dead: 'Failed',
  secret: 'Unset',
  down: 'Went down',
};

/**
 * One change before it began: "First seen **23 minutes after** tasgq7dp “Rank exact title matches first”".
 */
const suspectOf = <M>(h: Html.H<M>, app: AppName, here: Here, issue: Issue, suspect: IssueSuspect) => {
  const after = suspect.minutes < 1 ? 'as soon as' : `${spanWords(suspect.minutes * 60_000)} after`;
  const deploy = suspect.kind === 'deploy';
  const href = deploy
    ? deploymentHref(app, here, suspect.deployment.id)
    : activityHref(app, here, { item: suspect.event.id });
  const message = deploy ? suspect.deployment.message?.split('\n')[0] : undefined;
  return h.li
    .class('issue-suspect')
    .children(
      Icon(h, deploy ? 'rocket' : 'pencil', 's'),
      h.span.children(
        `${BEGAN[issue.kind]} `,
        h.b.children(after),
        ' ',
        ...(deploy
          ? [
              h.a.class('link mono').attr('href', href).children(shortId(suspect.deployment.id)),
              message === undefined ? '' : ` “${message}”`,
              ' went live',
            ]
          : [ActivityLine(h, suspect.event)]),
      ),
      QuietLink(h, href, deploy ? 'View the diff' : 'View the change'),
    );
};

type Fact = readonly [string, View.Input<never>];

/** The calls out of the place that fail: what answers, how often, how long it takes. */
const failingCalls = (h: Html.H<never>, issue: Issue, uses: ReadonlyArray<Use>): ReadonlyArray<Fact> => {
  if (issue.kind !== 'alert' && issue.kind !== 'error') return [];
  const failing = uses
    .filter((use) => use.from === issue.where && use.errors > 0)
    .filter((use) => issue.kind === 'alert' || issue.title.includes(parseNodeId(use.to)?.name ?? '\0'))
    .toSorted((a, b) => b.errors - a.errors)
    .slice(0, 3);
  if (failing.length === 0) return [];
  return [
    [
      failing.length === 1 ? 'Failing call' : 'Failing calls',
      failing.map((use) => {
        const answers = Object.entries(use.status ?? {})
          .toSorted(([, a], [, b]) => b - a)
          .map(([status, n]) => `${fmtNum(n)} answered ${status}`);
        return h.span
          .key(use.to)
          .class('issue-call')
          .children(
            h.span.class('mono').children(parseNodeId(use.to)?.name ?? use.to),
            ` failed ${fmtNum(use.errors)} of ${fmtNum(use.calls)} calls in the last 24 hours`,
            answers.length === 0 ? '' : ` (${answers.join(', ')})`,
            use.calls === 0 ? '' : `, ${fmtMs(use.ms / use.calls)} on average`,
          );
      }),
    ],
  ];
};

/** The failed runs it's about: a rule's every one, an error's those that threw it. */
const runsOf = ({ error }: IssueDetail, runs: ReadonlyArray<TraceSummary>) => {
  const thrown = error === undefined ? undefined : thrownBy(error);
  return thrown === undefined
    ? runs
    : runs.filter(
        (run) => run.said !== undefined && (thrown.startsWith(run.said) || run.said.startsWith(thrown)),
      );
};

const mostCommon = (values: ReadonlyArray<string | undefined>) => {
  const counts = new Map<string, number>();
  for (const value of values) if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].toSorted(([, a], [, b]) => b - a)[0];
};

/** What the failed runs have in common: the message they carried. */
const runFacts = (h: Html.H<never>, runs: ReadonlyArray<TraceSummary>): ReadonlyArray<Fact> => {
  const [payload, n] = mostCommon(runs.map((run) => run.payload)) ?? [];
  if (payload === undefined || n === undefined || runs.length < 2 || n < 2) return [];
  const all = runs.length === RUNS_READ ? `the last ${RUNS_READ}` : fmtNum(runs.length);
  return [
    [
      'Payload',
      [
        h.span.class('mono').children(payload),
        h.span
          .class('t-secondary')
          .children(
            n === runs.length ? ` in all ${all} failed runs` : ` in ${fmtNum(n)} of ${all} failed runs`,
          ),
      ],
    ],
  ];
};

type TraceEvents = ReadonlyArray<{ readonly t: string }>;

/** The latest failed run with its spans kept, and the call that failed in it. */
const latestRun = (
  h: Html.H<never>,
  app: AppName,
  here: Here,
  run: TraceSummary | undefined,
  events: TraceEvents,
): ReadonlyArray<Fact> => {
  if (run === undefined) return [];
  const failed = events.find(
    (event): event is SpanEvent => event.t === 'span' && (event as SpanEvent).status === 'error',
  );
  return [
    [
      'Latest failed run',
      [
        h.a
          .class('link mono')
          .attr('href', traceHref(app, here, run.trace, Date.parse(run.ts), true))
          .children(shortTraceId(run.trace)),
        ` ${relTime(run.ts)}, ${fmtMs(run.dur)}`,
        failed === undefined
          ? ''
          : [
              '; ',
              h.span
                .key('call')
                .class('mono')
                .children(failed.op === 'fetch' ? (failed.name ?? '') : `${failed.op} ${failed.name ?? ''}`),
              ` failed after ${fmtMs(failed.dur)}`,
            ],
      ].flat(),
    ],
  ];
};
interface SpanEvent {
  readonly t: 'span';
  readonly op: string;
  readonly name?: string;
  readonly dur: number;
  readonly status: string;
}

/** One letter's payload and who gave up on it; several have a table of their own. */
const letterFacts = (h: Html.H<never>, letters: ReadonlyArray<DeadLetterItem>): ReadonlyArray<Fact> => {
  const [letter, ...more] = letters;
  if (letter === undefined || more.length > 0) return [];
  return [
    ...(letter.preview === ''
      ? []
      : [['Payload', h.span.class('mono').children(letter.preview)] satisfies Fact]),
    ['Given up by', GAVE_UP[letter.source]],
  ];
};

/** The page's window, or the day up to an error's last event when that's before it. */
const whenSeen = (here: Here, seen: number): Here =>
  drawnWindow(here.time, Date.now()).from <= seen
    ? here
    : { ...here, time: { from: seen - 86_400_000, to: seen + 60_000 } };

/**
 * The pages that have the rest of it: its log lines, the trace and the session it was last seen in, the
 * failed runs.
 */
const waysOf = (
  app: AppName,
  here: Here,
  detail: IssueDetail,
  session: { readonly start: string; readonly replay?: boolean | undefined } | undefined,
): ReadonlyArray<{ readonly href: string; readonly text: string }> => {
  const { error } = detail;
  if (error !== undefined) {
    const { sample } = error;
    const seen = Date.parse(error.lastSeen);
    const at = session === undefined ? seen : Date.parse(session.start);
    return [
      {
        href: logsHref(app, whenSeen(here, seen), { view: 'lines', f: { error: error.fingerprint } }),
        text: 'Log lines',
      },
      // An error keeps the spans of the request or job it was thrown in.
      ...(sample.trace === undefined
        ? []
        : [{ href: traceHref(app, here, sample.trace, seen, true), text: 'Latest trace' }]),
      ...(sample.sid === undefined
        ? []
        : [{ href: sessionHref(app, here, sample.sid, at, session?.replay), text: 'Session' }]),
      // Known once the session is read; last, so it moves nothing when it comes.
      ...(sample.sid === undefined || session?.replay !== true
        ? []
        : [{ href: `${sessionHref(app, here, sample.sid, at, true)}#replay`, text: 'Replay' }]),
    ];
  }
  const opening = detail.rule === undefined ? undefined : openingOf(app, here, detail);
  return opening === undefined ? [] : [opening];
};
