/**
 * One error group, the body of the Errors page's split panel: triage it
 * (resolve, ignore, reopen; a resolve or an ignore can be undone from its
 * toast, which the page hears), its facts (when it was seen, where, on what
 * deployment; a page's error its page and browser), its occurrences over the
 * page's window and by deployment, its stack with the app's frames first, and
 * the ways out: its log lines, a trace that hit it, and for a page's error the
 * session (and replay) it happened in.
 */
import {
  ErrorGroup,
  type ErrorStatus,
  QUERY_RESOLUTION_MS,
  SESSION_MAX_MS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtNum, momentFormat, relTime, shortId } from '#domain/format';
import { markersOf } from '#domain/markers';
import { statusTone } from '#domain/status';
import type { TimeSearch } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { deploymentHref, type Here, logsHref, sessionHref, traceHref } from '../../links.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import {
  GetErrorOccurrences,
  GetErrorSession,
  type OccurrencesRead,
  SetErrorStatus,
} from '../../queries/errors.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { undoToast } from '../../shell/Toasts.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Badge, Button, HeldRoom, KeyValues, Skeleton, StatusChip } from '../../ui/parts.ts';
import { StackTrace } from '../logs/StackTrace.ts';
import { RouteLabel } from '../traces/TraceTable.ts';

/**
 * Opens a group at its top: the panel it's drawn in stays as one group replaces another, and
 * would otherwise keep the last one's scroll.
 */
const FromTop = Mount.make('FromTop', { args: {} }, (section: HTMLElement) =>
  Effect.gen(function* () {
    section.parentElement?.scrollTo({ top: 0 });
    return yield* Effect.never;
  }),
);

/** A page's error (the analytics ingest's), or the server's and workers'. */
export const isBrowser = (g: ErrorGroup): boolean => g.source === 'browser';

/**
 * The read of a group's events over the page's window, and the deployments they hit: its own
 * panel's. The list and the idle panel count every group's in one read (`errorsOccurrencesArgs`),
 * of the same events in the same buckets, so they agree with it.
 */
export const occurrencesArgs = (o: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly time: TimeSearch;
  readonly refreshMs: number;
  readonly fingerprint: string;
}) => ({
  app: o.app,
  stage: o.stage,
  fingerprint: o.fingerprint,
  window: windowArgs(o.time, o.refreshMs),
  res: resolutionOf(o.time),
});

/** How far either side of a browser error's last sighting its session is looked for. */
const AROUND = SESSION_MAX_MS + 3_600_000;

const OCCURRENCES_HEIGHT = 150;

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const DONE: Record<ErrorStatus, string> = {
  open: 'Reopened',
  resolved: 'Resolved',
  ignored: 'Ignored',
};

/**
 * The id of a group's triage toast, which the page's `onUndo('error-status:', …)` hears:
 * the fingerprint (hex, so no colon) and then the name, which the reopened toast repeats.
 */
export const triageToastId = (fingerprint: string, name: string) => `error-status:${fingerprint}:${name}`;

/** A triage toast's fingerprint and name, from its id less `error-status:`. */
export const triagedOf = (id: string): { readonly fingerprint: string; readonly name: string } => {
  const at = id.indexOf(':');
  return { fingerprint: id.slice(0, at), name: id.slice(at + 1) };
};

/**
 * Says a group's status changed: with Undo when it left the open list, plainly when it came back
 * (the toast renderer gives Undo to any toast with an undo id, so a reopen's id is the plain one).
 */
export const triagedToast = (fingerprint: string, name: string, status: ErrorStatus) => {
  const id = triageToastId(fingerprint, name);
  const title = `${DONE[status]} ${name}`;
  return status === 'open'
    ? { _tag: 'RequestedAdd' as const, toast: { id, title, type: 'success' } }
    : undoToast(id, title);
};

const ErrorDetailMessage = UiSchema.TaggedEnum({
  ClickedStatus: { status: Schema.Literals(['open', 'resolved', 'ignored']) },
  SucceededSetStatus: { status: Schema.Literals(['open', 'resolved', 'ignored']) },
  FailedSetStatus: { reason: Schema.String },
});

export const ErrorDetail = Html.component({
  name: 'ErrorDetail',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema, group: ErrorGroup }),
  model: Schema.Null,
  message: ErrorDetailMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    occurrences: {
      query: GetErrorOccurrences,
      args: ({ props, reads }) =>
        occurrencesArgs({
          app: props.app,
          stage: props.stage,
          time: props.time,
          refreshMs: reads.prefs.refreshMs,
          fingerprint: props.group.fingerprint,
        }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    session: {
      query: GetErrorSession,
      args: ({ props }) => {
        const sid = props.group.sample.sid;
        if (sid === undefined) return undefined;
        const seen = Date.parse(props.group.lastSeen);
        return { app: props.app, stage: props.stage, sid, from: seen - AROUND, to: seen + AROUND };
      },
    },
  },
}).make({
  init: () => null,
  update: {
    ClickedStatus: ($, { status }) =>
      $.run(
        SetErrorStatus.make({
          app: $.props.app,
          stage: $.props.stage,
          fingerprint: $.props.group.fingerprint,
          status,
        }).pipe(
          Command.match({
            onSuccess: () => ErrorDetailMessage.SucceededSetStatus({ status }),
            onFailure: (failure) => ErrorDetailMessage.FailedSetStatus({ reason: failureMessage(failure) }),
          }),
        ),
      ),
    SucceededSetStatus: ($, { status }) =>
      $.send(ToastProvider, triagedToast($.props.group.fingerprint, $.props.group.name, status)),
    FailedSetStatus: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: triageToastId($.props.group.fingerprint, $.props.group.name),
          title: `Couldn't change the status of ${$.props.group.name}`,
          description: reason,
          type: 'error',
        },
      }),
  },
  view: (h) => {
    const { app, stage, time, group } = h.props;
    const here: Here = { time, stage };
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const busy = h.isRunning(SetErrorStatus);
    const triage = (status: ErrorStatus, icon: IconName, label: string) =>
      group.status === status
        ? null
        : Button(h, { size: 's', icon, disabled: busy })
            .on('click', () => (busy ? undefined : ErrorDetailMessage.ClickedStatus({ status })))
            .children(label);
    const sample = group.sample;
    const seen = Date.parse(group.lastSeen);
    const session = AsyncResult.isSuccess(h.queries.session) ? h.queries.session.value.session : undefined;
    const sessionAt = session === undefined ? seen : Date.parse(session.start);
    return h.section
      .class('detail')
      .attr('aria-label', group.name)
      .onMount(FromTop({}))
      .children(
        h.div.class('detail-meta').children(
          StatusChip(h, statusTone(group.status), capitalized(group.status)),
          // A category, not an action: neutral, as every source badge is.
          isBrowser(group) ? Badge(h, 'Browser') : null,
        ),
        h.p.class('detail-message').attr('data-tone', 'bad').children(group.message),
        h.div
          .class('detail-actions')
          .children(
            triage('resolved', 'status-positive', 'Resolve'),
            triage('ignored', 'status-stopped', 'Ignore'),
            triage('open', 'undo', 'Reopen'),
          ),
        KeyValues(h, [
          ['Events, all time', h.span.class('tabular').children(fmtNum(group.count))],
          ['First seen', h.span.class('tabular').children(when(group.firstSeen))],
          [
            'Last seen',
            h.span
              .class('tabular')
              .children(
                when(group.lastSeen),
                h.span.class('t-secondary').children(` · ${relTime(group.lastSeen)}`),
              ),
          ],
          ['Source', capitalized(group.source)],
          ['Page', sample.path === undefined ? null : h.span.class('mono').children(sample.path)],
          [
            'Route',
            sample.path !== undefined || sample.route === undefined ? null : RouteLabel(h, sample.route),
          ],
          [
            'Browser',
            sample.br === undefined && sample.os === undefined
              ? null
              : [sample.br, sample.os, sample.dev && capitalized(sample.dev)].filter(Boolean).join(' · '),
          ],
          ['Job', sample.job === undefined ? null : h.span.class('mono').children(sample.job)],
          [
            'Deployment',
            sample.rev === undefined
              ? null
              : h.a
                  .class('link mono')
                  .attr('href', deploymentHref(app, here, sample.rev))
                  .children(shortId(sample.rev)),
          ],
        ]).class('detail-facts'),
        occurrences(h, h.queries.occurrences, {
          app,
          here,
          name: group.name,
          time,
          utc: h.reads.prefs.utc,
          markers: AsyncResult.isSuccess(h.queries.deployments) ? markersOf(h.queries.deployments.value) : [],
        }),
        h.section
          .class('detail-section')
          .children(
            h.h3.class('detail-title').children('Stack'),
            sample.stack === undefined
              ? h.p.class('t-secondary').children('This error came without a stack trace.')
              : StackTrace(h, sample.stack),
          ),
        h.div.class('detail-actions mt-0').children(
          linkButton(
            h,
            logsHref(app, here, {
              q: group.name,
              f: { levels: ['error'], ...(isBrowser(group) ? { streams: ['browser'] } : {}) },
            }),
            'script',
            'View logs',
          ),
          // The sample is the group's latest occurrence.
          sample.trace === undefined
            ? null
            : // An error keeps the spans of the request or job it was thrown in.
              linkButton(
                h,
                traceHref(app, here, sample.trace, seen, true),
                'waterfall',
                'A trace that hit it',
              ),
          sample.sid === undefined
            ? null
            : linkButton(
                h,
                sessionHref(app, here, sample.sid, sessionAt, session?.replay),
                'history',
                'View session',
              ),
          // Known once the session is read; last in the row, so it moves nothing when it comes.
          sample.sid === undefined || session?.replay !== true
            ? null
            : linkButton(
                h,
                `${sessionHref(app, here, sample.sid, sessionAt, true)}#replay`,
                'play',
                'Watch replay',
              ),
        ),
      );
  },
});

/** A link styled as a button, its icon first. */
const linkButton = <M>(h: Html.H<M>, href: string, icon: IconName, label: string) =>
  h.a
    .class('btn')
    .attrs({ href, 'data-size': 's' })
    .children(h.span.class('inline-flex').children(Icon(h, icon)), label);

/**
 * The group's events over the page's window, in bars, and the same events by the deployment they
 * hit. Both count the window only, so they add up to each other, not to the group's total.
 */
const occurrences = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<OccurrencesRead, ApiFailure>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly name: string;
    readonly time: {
      readonly range?: string | undefined;
      readonly from?: number | undefined;
      readonly to?: number | undefined;
    };
    readonly utc: boolean;
    readonly markers: ReturnType<typeof markersOf>;
  },
) => {
  const read = AsyncResult.isSuccess(result) ? result.value : undefined;
  const total = read?.value.counts.reduce((n, c) => n + c, 0);
  return h.section.class('detail-section').children(
    h.h3
      .class('detail-title')
      .children(
        'Occurrences',
        h.span
          .class('detail-title-end')
          .children(
            `${total === undefined ? '' : `${fmtNum(total)} ${total === 1 ? 'event' : 'events'} `}in this range`,
          ),
      ),
    read === undefined
      ? AsyncResult.isFailure(result)
        ? // In the room the chart and the deployments took while they were read, so the stack under
          // them stays where it was.
          HeldRoom(
            h,
            [occurrencesLoading(h)],
            [
              ErrorState(h, {
                key: 'error:result',
                props: {
                  title: "Couldn't load the occurrences",
                  inline: true,
                  ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                },
              }),
            ],
          )
        : occurrencesLoading(h)
      : h.div.class('grid gap-4', AsyncResult.isSuccess(result) && result.waiting && 'opacity-60').children(
          TimeChart(
            h,
            {
              timestamps: read.value.timestamps.map((t) => Date.parse(t)),
              stepMs: QUERY_RESOLUTION_MS[read.value.res],
              series: [
                {
                  key: 'events',
                  label: 'Events',
                  color: 'var(--s5xx)',
                  values: read.value.counts,
                  counts: true,
                },
              ],
              kind: 'bar',
              unit: 'count',
              log: false,
              height: OCCURRENCES_HEIGHT,
              merge: 'sum',
              ariaLabel: `${options.name} events over time`,
              markers: options.markers,
              utc: options.utc,
              window: drawnWindow(options.time, read.at),
              now: read.at,
              zoomable: false,
            },
            { empty: 'No events in this range' },
          ),
          h.div.class('detail-section').children(
            h.h4.class('detail-title').children('By deployment'),
            read.value.revs.length === 0
              ? h.p.class('t-secondary text-[13px] leading-[34px]').children('None in this range')
              : h.ul
                  .class('error-revs')
                  .attr('aria-label', 'Events by deployment')
                  .children(
                    read.value.revs.map((r) =>
                      h.li.key(r.value).children(
                        h.a
                          .class('link mono')
                          .attr('href', deploymentHref(options.app, options.here, r.value))
                          .children(shortId(r.value)),
                        h.span
                          .class('t-secondary tabular')
                          .children(`${fmtNum(r.count)} ${r.count === 1 ? 'event' : 'events'}`),
                      ),
                    ),
                  ),
          ),
        ),
  );
};

/** The chart and a deployment or two, in their places, so nothing below moves when they come. */
const occurrencesLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('grid gap-4')
    .attr('aria-busy', 'true')
    .children(
      ChartSkeleton(h, OCCURRENCES_HEIGHT),
      h.div.class('detail-section').children(
        h.h4.class('detail-title').children('By deployment'),
        h.ul
          .class('error-revs')
          .attr('aria-hidden', 'true')
          .children(
            ['w-16', 'w-20'].map((w) =>
              h.li.key(w).children(Skeleton(h, `h-3 ${w}`), Skeleton(h, 'h-3 w-14')),
            ),
          ),
      ),
    );
