/**
 * One error group, in the split panel under (or beside) the list: triage it
 * (resolve, ignore, reopen), its facts (when it was seen, where, on what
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
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtNum, relTime, shortId } from '#domain/format';
import { markersOf } from '#domain/markers';
import { statusTone } from '#domain/status';
import { timeFormat } from '#domain/time';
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
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Button, KeyValues, StatusChip } from '../../ui/parts.ts';
import { SplitPanel } from '../../ui/SplitPanel.ts';
import { StackTrace } from '../logs/StackTrace.ts';
import { RouteLabel } from '../traces/TraceTable.ts';

/** A page's error (the analytics ingest's), or the server's and workers'. */
export const isBrowser = (g: ErrorGroup): boolean => g.source === 'browser';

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
  resolved: 'Marked resolved',
  ignored: 'Ignored',
};

const ErrorDetailMessage = UiSchema.TaggedEnum({
  ClickedStatus: { status: Schema.Literals(['open', 'resolved', 'ignored']) },
  SucceededSetStatus: { status: Schema.Literals(['open', 'resolved', 'ignored']) },
  FailedSetStatus: { reason: Schema.String },
  RequestedClose: {},
});

export const ErrorDetailEvents = UiSchema.TaggedEnum({ Closed: {} });

export const ErrorDetail = Html.component({
  name: 'ErrorDetail',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema, group: ErrorGroup }),
  model: Schema.Null,
  message: ErrorDetailMessage,
  events: ErrorDetailEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    occurrences: {
      query: GetErrorOccurrences,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        fingerprint: props.group.fingerprint,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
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
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: 'error-status', title: DONE[status], type: 'success' },
      }),
    FailedSetStatus: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'error-status',
          title: "Couldn't change the error's status",
          description: reason,
          type: 'error',
        },
      }),
    RequestedClose: ($) => $.emit(ErrorDetailEvents.Closed()),
  },
  view: (h) => {
    const { app, stage, time, group } = h.props;
    const here: Here = { time, stage };
    const when = timeFormat(h.reads.prefs.utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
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
    return SplitPanel(h, {
      key: 'error',
      props: { title: group.name, label: `Error ${group.name}` },
      onEmit: { RequestedClose: () => ErrorDetailMessage.RequestedClose() },
      slots: {
        actions: null,
        body: h.section
          .class('grid gap-5')
          .attr('aria-label', group.name)
          .children(
            h.div
              .class('grid gap-3')
              .children(
                h.div
                  .class('flex flex-wrap items-center gap-2')
                  .children(
                    StatusChip(h, statusTone(group.status), capitalized(group.status)),
                    isBrowser(group) ? h.span.class('badge').children('Browser') : null,
                  ),
                h.p.class('error-message').children(group.message),
                h.div
                  .class('flex flex-wrap gap-2')
                  .children(
                    triage('resolved', 'status-positive', 'Resolve'),
                    triage('ignored', 'status-stopped', 'Ignore'),
                    triage('open', 'undo', 'Reopen'),
                  ),
              ),
            KeyValues(h, [
              ['Events, all time', h.span.class('tabular').children(fmtNum(group.count))],
              ['First seen', when(group.firstSeen)],
              [
                'Last seen',
                h.span.children(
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
            ]),
            occurrences(h, h.queries.occurrences, {
              app,
              here,
              name: group.name,
              time,
              utc: h.reads.prefs.utc,
              markers: AsyncResult.isSuccess(h.queries.deployments)
                ? markersOf(h.queries.deployments.value)
                : [],
            }),
            h.section
              .class('detail-section')
              .children(
                h.h3.class('t-heading-xs').children('Stack'),
                sample.stack === undefined
                  ? h.p.class('t-secondary').children('This error came without a stack trace.')
                  : StackTrace(h, sample.stack),
              ),
            h.div.class('flex flex-wrap gap-2').children(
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
                : linkButton(h, traceHref(app, here, sample.trace, seen), 'waterfall', 'A trace that hit it'),
              sample.sid === undefined
                ? null
                : linkButton(h, sessionHref(app, here, sample.sid, sessionAt), 'history', 'View session'),
              // Known once the session is read; last in the row, so it moves nothing when it comes.
              sample.sid === undefined || session?.replay !== true
                ? null
                : linkButton(
                    h,
                    `${sessionHref(app, here, sample.sid, sessionAt)}#replay`,
                    'play',
                    'Watch replay',
                  ),
            ),
          ),
      },
    });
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
    h.h3.class('t-heading-xs').children('Occurrences'),
    h.p
      .class('t-small t-secondary')
      .children(
        `${total === undefined ? 'Events' : `${fmtNum(total)} ${total === 1 ? 'event' : 'events'}`} in this range, with deployments marked`,
      ),
    read === undefined
      ? AsyncResult.isFailure(result)
        ? h.p
            .class('t-secondary')
            .attr('role', 'alert')
            .children(
              failureOf(result) === undefined
                ? "The occurrences couldn't be read."
                : failureMessage(failureOf(result)!),
            )
        : ChartSkeleton(h, OCCURRENCES_HEIGHT)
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
          read.value.revs.length === 0
            ? null
            : h.div.class('grid gap-1').children(
                h.h4.class('t-small font-medium').children('By deployment'),
                h.ul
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
