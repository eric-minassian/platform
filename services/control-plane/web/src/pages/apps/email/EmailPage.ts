/**
 * An app stage's transactional email: its sender, whether SES lets it send
 * (and resuming it after a pause by the reputation policy or by hand), how
 * much of today's recipient limit is used, sends, deliveries, bounces and
 * complaints over the page's window against the rates SES acts on, and the
 * stage's suppression list.
 */
import {
  type EmailPoint,
  type EmailSending,
  QUERY_RESOLUTION_MS,
  type SuppressedAddress,
} from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, fmtPct, relTime, type Tone } from '#domain/format';
import { drawnWindow } from '#domain/view';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../../charts/Legend.ts';
import { PointsChart, type PointSeries } from '../../../charts/PointsChart.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetEmail, ListSuppressed, ResumeEmail, Unsuppress } from '../../../queries/email.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyState,
  Flash,
  PageHeader,
  Panel,
  Skeleton,
  Stat,
  StatusChip,
} from '../../../ui/parts.ts';

const EmailRoute = AppRoute.subset(['Email']);

const PAUSED_BY: Record<NonNullable<EmailSending['pausedBy']>, string> = {
  policy: 'by the reputation policy',
  manual: 'by hand',
  aws: 'by AWS',
};

const count = (n: number, one: string, many: string) => `${fmtNum(n)} ${n === 1 ? one : many}`;

/** SES reviews an account above the lower rate and may pause it above the higher one. */
const rateTone = (rate: number | null, review: number, pause: number): 'bad' | 'warn' | undefined =>
  rate === null ? undefined : rate >= pause ? 'bad' : rate >= review ? 'warn' : undefined;

type Outcome = 'delivered' | 'bounced' | 'complained' | 'pending';

/** What became of the mail, bottom of a bar first; together the parts are what was sent. */
const OUTCOMES: ReadonlyArray<PointSeries<Outcome>> = [
  { key: 'delivered', label: 'Delivered', color: 'var(--chart-1)' },
  { key: 'bounced', label: 'Bounced', color: 'var(--s4xx)' },
  { key: 'complained', label: 'Complained', color: 'var(--s5xx)' },
  { key: 'pending', label: 'No outcome yet', color: 'var(--chart-neutral)' },
];

/**
 * Each bucket's mail by what became of it, in parts that add up to what was sent: delivered,
 * bounced, delivered and then reported as spam (SES counts a complaint against mail it delivered,
 * so complaints come out of deliveries), and neither delivered nor bounced yet.
 */
const outcomes = (points: ReadonlyArray<EmailPoint>) =>
  points.map((p) => {
    const complained = Math.min(p.complaints, p.deliveries);
    return {
      ts: p.ts,
      delivered: p.deliveries - complained,
      bounced: p.bounces,
      complained,
      pending: Math.max(0, p.sends - p.deliveries - p.bounces),
    };
  });

/** The chart's height; the loading page keeps its frame at this size. */
const DELIVERY_HEIGHT = 200;
const DELIVERY_TITLE = 'Delivery';
const DELIVERY_DESCRIPTION = 'Mail sent, by what SES did with it';

const EmailMessage = UiSchema.TaggedEnum({
  ClickedResume: {},
  ClickedRemove: { address: Schema.String },
  ClickedConfirmRemove: {},
  ClosedRemove: {},
  ClickedMore: {},
  Done: { toast: Schema.String },
  Failed: { reason: Schema.String, where: Schema.Literals(['toast', 'remove']) },
});
type Msg = typeof EmailMessage.Type;

export const EmailPage = Html.component({
  name: 'EmailPage',
  props: Schema.Struct({ route: EmailRoute }),
  model: Schema.Struct({ removing: Schema.NullOr(Schema.String), removeError: Schema.NullOr(Schema.String) }),
  message: EmailMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    stats: {
      query: GetEmail,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    // Without a tenant there's no list to read yet.
    suppressed: {
      query: ListSuppressed,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.stats) && queries.stats.value.sending !== undefined
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
  },
  restore: () => ({ removing: null, removeError: null }),
}).make({
  init: () => ({ removing: null, removeError: null }),
  update: ($, message) => {
    const app = $.props.route.params.app;
    const stage = stageOf($.props.route);
    switch (message._tag) {
      case 'ClickedResume':
        return $.run(
          ResumeEmail.make({ app, stage }).pipe(
            Command.match({
              onSuccess: () => EmailMessage.Done({ toast: `Sending resumed on ${stage}` }),
              onFailure: (failure) =>
                EmailMessage.Failed({ reason: failureMessage(failure), where: 'toast' }),
            }),
          ),
        );
      case 'ClickedRemove':
        return $.evolve({ removing: message.address, removeError: null });
      case 'ClosedRemove':
        return $.evolve({ removing: null, removeError: null });
      case 'ClickedConfirmRemove': {
        const address = $.model.removing;
        if (address === null) return $.model;
        return $.evolve({ removeError: null }).run(
          Unsuppress.make({ app, stage, address }).pipe(
            Command.match({
              onSuccess: () =>
                EmailMessage.Done({ toast: `${address} can receive mail from ${stage} again` }),
              onFailure: (failure) =>
                EmailMessage.Failed({ reason: failureMessage(failure), where: 'remove' }),
            }),
          ),
        );
      }
      case 'ClickedMore':
        return $.loadMore('suppressed');
      case 'Done':
        return $.evolve({ removing: null }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `email:${message.toast}`, title: message.toast, type: 'success' },
        });
      case 'Failed':
        return message.where === 'remove'
          ? $.evolve({ removeError: message.reason })
          : $.send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: { id: `email-failed:${message.reason}`, title: message.reason, type: 'error' },
            });
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Email', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const stage = stageOf(route);
    const time = timeOf(route);
    const result = h.queries.stats;
    if (AsyncResult.isInitial(result)) {
      // The loaded page's shape: the sender line, the figures, the chart's frame and the list.
      return Page(h, {
        children: [
          h.header
            .class('grid gap-1')
            .children(h.h1.class('t-heading-xl').children('Email'), Skeleton(h, 'h-4 w-72 max-w-full')),
          h.div
            .class('stats')
            .attr('aria-busy', 'true')
            .children(
              Array.from({ length: 5 }, (_, i) =>
                h.div
                  .key(String(i))
                  .class('panel stat')
                  .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-24')),
              ),
            ),
          Panel(h, {
            title: DELIVERY_TITLE,
            description: DELIVERY_DESCRIPTION,
            children: [ChartSkeleton(h, DELIVERY_HEIGHT + LEGEND_SLOT_PX)],
          }),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      // The page keeps its header; the failure is a framed card where the figures would be.
      const failure = failureOf(result);
      return Page(h, {
        children: [
          PageHeader(h, { title: 'Email' }),
          Panel(h, {
            label: 'Email',
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "Email couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    const s = result.value;
    if (!s.enabled) {
      return Page(h, {
        children: [
          PageHeader(h, { title: 'Email' }),
          Panel(h, {
            label: 'Email',
            children: [
              EmptyState(h, {
                title: `No email on ${stage}`,
                children: [
                  'Set ',
                  h.code.class('mono').children('email'),
                  ' in ',
                  h.code.class('mono').children('plat.config.ts'),
                  ' and deploy.',
                ],
              }),
            ],
          }),
        ],
      });
    }
    const { sends, deliveries, bounces, complaints } = s.totals;
    const bounceRate = sends > 0 ? bounces / sends : null;
    const complaintRate = sends > 0 ? complaints / sends : null;
    const today = s.today;
    const paused = s.sending?.status === 'paused';
    const delivery = outcomes(s.points);
    // "No outcome yet" only when some mail has none: otherwise every bar is settled.
    const series = OUTCOMES.filter((o) => o.key !== 'pending' || delivery.some((p) => p.pending > 0));
    const step = QUERY_RESOLUTION_MS[s.res];
    const now = (s.points.length === 0 ? 0 : Date.parse(s.points.at(-1)!.ts)) + step;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Email',
          about:
            s.from === undefined
              ? undefined
              : ['Sends from ', h.span.class('text-[var(--heading)]').children(s.from)],
        }),
        s.sending !== undefined && paused ? pausedNotice(h, s.sending, h.isRunning(ResumeEmail)) : null,
        h.div.class('stats').children(
          h.div.class('panel stat').children(
            h.div.class('stat-label').children('Sending'),
            h.div
              .class('stat-value flex items-center gap-2.5')
              .attr('data-tone', paused ? 'bad' : undefined)
              .children(
                s.sending === undefined
                  ? '—'
                  : [
                      h.span.class('status-dot').attr('data-tone', paused ? 'bad' : 'ok'),
                      paused ? 'Paused' : 'Enabled',
                    ],
              ),
            h.div
              .class('stat-note')
              .children(
                s.sending === undefined
                  ? 'not deployed yet'
                  : paused && s.sending.since !== undefined
                    ? `since ${relTime(s.sending.since)}`
                    : 'SES accepts its mail',
              ),
          ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Today',
              value: today === undefined ? '—' : `${fmtNum(today.sent)} of ${fmtNum(today.limit)}`,
              tone:
                today === undefined
                  ? undefined
                  : today.sent >= today.limit
                    ? 'bad'
                    : today.sent >= today.limit * 0.8
                      ? 'warn'
                      : undefined,
              note: 'recipients this UTC day',
            }),
          ),
          // Messages, not recipients: "Today" counts recipients, as the daily limit does.
          h.div.class('panel').children(
            Stat(h, {
              label: 'Messages sent',
              value: fmtNum(sends),
              note: `${fmtNum(deliveries)} delivered`,
            }),
          ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Bounce rate',
              value: fmtPct(bounceRate),
              tone: rateTone(bounceRate, 0.05, 0.1),
              note: `${count(bounces, 'bounce', 'bounces')}, review at 5%`,
            }),
          ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Complaint rate',
              value: fmtPct(complaintRate),
              tone: rateTone(complaintRate, 0.001, 0.005),
              note: `${count(complaints, 'complaint', 'complaints')}, review at 0.1%`,
            }),
          ),
        ),
        Panel(h, {
          title: DELIVERY_TITLE,
          description: DELIVERY_DESCRIPTION,
          children: [
            // One bar per bucket, as tall as what was sent, stacked by outcome.
            PointsChart(h, {
              points: delivery,
              res: s.res,
              series,
              kind: 'bar',
              unit: 'count',
              height: DELIVERY_HEIGHT,
              totalLabel: 'Sent',
              empty: 'No mail sent in this range',
              ariaLabel: 'Emails sent, by whether they were delivered, bounced or reported as spam',
              time,
              window: drawnWindow(time, now),
              now,
              utc: h.reads.prefs.utc,
            }),
          ],
        }),
        s.sending === undefined ? null : suppressionList(h, h.queries.suppressed),
        model.removing === null
          ? null
          : ConfirmDialog(h, {
              key: `remove:${model.removing}`,
              open: true,
              title: `Remove ${model.removing}?`,
              description: `SES sends mail from ${stage} to this address again.`,
              confirmLabel: 'Remove address',
              danger: true,
              running: h.isRunning(Unsuppress),
              error: model.removeError,
              onConfirm: EmailMessage.ClickedConfirmRemove(),
              onClose: EmailMessage.ClosedRemove(),
            }),
      ],
    });
  },
});

const pausedNotice = (h: Html.H<Msg>, sending: EmailSending, running: boolean) => {
  const byAws = sending.pausedBy === 'aws';
  return Flash(h, {
    tone: 'bad',
    alert: true,
    title: `Sending paused ${PAUSED_BY[sending.pausedBy ?? 'policy']}${sending.since === undefined ? '' : ` · ${relTime(sending.since)}`}`,
    children: [
      sending.cause === undefined ? null : h.p.children(sending.cause),
      byAws
        ? h.p
            .class('t-secondary')
            .children(
              'Only AWS Support can lift this pause, through the case AWS opened in the Support Center.',
            )
        : null,
    ],
    actions: byAws
      ? []
      : [
          Button(h, { size: 's', disabled: running })
            .on('click', EmailMessage.ClickedResume())
            .children(running ? 'Resuming…' : 'Resume sending'),
        ],
  });
};

const suppressionList = (
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<
    { readonly items: ReadonlyArray<SuppressedAddress>; readonly more: { readonly _tag: string } },
    unknown
  >,
) => {
  const rows = AsyncResult.isSuccess(result) ? result.value.items : [];
  const more = AsyncResult.isSuccess(result) ? result.value.more : undefined;
  const hasMore = more !== undefined && more._tag !== 'End';
  const tone = (reason: SuppressedAddress['reason']): Tone => (reason === 'complaint' ? 'bad' : 'warn');
  return Panel(h, {
    title: 'Suppression list',
    description: 'Addresses SES no longer sends to from this stage, after a bounce or a complaint',
    flush: true,
    children: [
      AsyncResult.isFailure(result) && rows.length === 0
        ? h.p.class('t-secondary px-4 pb-4').attr('role', 'alert').children("The list couldn't be read.")
        : null,
      AsyncResult.isInitial(result)
        ? h.div
            .class('grid gap-3 p-4')
            .attr('aria-busy', 'true')
            .children(Array.from({ length: 3 }, (_, i) => Skeleton(h, 'h-5 w-full').key(String(i))))
        : rows.length === 0
          ? EmptyState(h, { title: 'No suppressed addresses' })
          : h.table
              .class('tbl')
              .attr('aria-label', 'Suppressed addresses')
              .children(
                h.thead.children(
                  h.tr.children(
                    h.th.attr('scope', 'col').children('Address'),
                    h.th.attr('scope', 'col').children('Reason'),
                    h.th.class('max-sm:hidden').attr('scope', 'col').children('Since'),
                    h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Actions')),
                  ),
                ),
                h.tbody.children(
                  rows.map((r) =>
                    h.tr.key(r.address).children(
                      // Takes the room the other columns leave, and truncates there rather than widening the table.
                      h.td
                        .class('w-full max-w-0')
                        .children(h.span.class('mono block truncate').children(r.address)),
                      h.td.children(
                        StatusChip(h, tone(r.reason), r.reason === 'complaint' ? 'Complaint' : 'Bounce'),
                      ),
                      h.td
                        .class('t-secondary whitespace-nowrap max-sm:hidden')
                        .attr('title', fmtDateTime(r.since))
                        .children(relTime(r.since)),
                      h.td.class('w-0 py-0 text-right').children(
                        Button(h, { size: 's' })
                          .attr('aria-label', `Remove ${r.address}`)
                          .on('click', EmailMessage.ClickedRemove({ address: r.address }))
                          .children('Remove'),
                      ),
                    ),
                  ),
                ),
              ),
      hasMore
        ? h.div.class('border-t border-[var(--divider-2)] px-4 py-2.5').children(
            Button(h, { size: 's', disabled: more?._tag === 'Loading' })
              .on('click', EmailMessage.ClickedMore())
              .children(more?._tag === 'Loading' ? 'Loading…' : 'Load more'),
          )
        : null,
    ],
  });
};
