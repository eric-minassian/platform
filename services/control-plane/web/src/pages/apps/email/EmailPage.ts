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
import { absurd, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, fmtPct, relTime, type Tone } from '#domain/format';
import { drawnWindow } from '#domain/view';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../../charts/Legend.ts';
import { PointsChart, type PointSeries } from '../../../charts/PointsChart.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetEmail, ListSuppressed, ResumeEmail, Unsuppress } from '../../../queries/email.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  Flash,
  Ghost,
  PageHeader,
  Panel,
  SkeletonText,
  Stat,
  StatLoading,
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
/** The figures over the chart, in order. */
const FIGURES = ['Sending', 'Today', 'Messages sent', 'Bounce rate', 'Complaint rate'];

const DELIVERY_HEIGHT = 200;
const DELIVERY_TITLE = 'Delivery';
const DELIVERY_DESCRIPTION = 'Mail sent, by what SES did with it';

/**
 * What the suppression list showed last time, by stage: its rows (the first page's at most, as a
 * load reads) and whether there were more. Its next load draws that many, and on a page still
 * reading whether the stage sends at all, the list's card, as it had one.
 */
const Listed = Schema.Struct({ rows: Schema.Finite, more: Schema.Boolean });
type Listed = typeof Listed.Type;
const listedMemory = stageMemory('suppressed', Listed);
const listedKey = (route: typeof EmailRoute.Type) => `${route.params.app}/${stageOf(route)}`;
/** The addresses one read lists (the API's page). */
const SUPPRESSED_PAGE = 100;

const RememberListed = Command.make(
  'RememberSuppressed',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

const EmailMessage = UiSchema.TaggedEnum({
  ClickedResume: {},
  /** `after`: the address listed after it (else before it), which focus goes on to once it's removed. */
  ClickedRemove: { address: Schema.String, after: Schema.NullOr(Schema.String) },
  ClickedConfirmRemove: {},
  ClosedRemove: {},
  ClickedMore: {},
  Done: { toast: Schema.String },
  Failed: { title: Schema.String, reason: Schema.optional(Schema.String) },
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedSuppressed: {},
});
type Msg = typeof EmailMessage.Type;

export const EmailPage = Html.component({
  name: 'EmailPage',
  props: Schema.Struct({ route: EmailRoute }),
  model: Schema.Struct({
    /** The address the dialog asks about, kept while it closes. */
    removing: Schema.NullOr(Schema.String),
    open: Schema.Boolean,
    /** `ClickedRemove`'s `after`. */
    after: Schema.NullOr(Schema.String),
    /** What this browser remembers the suppression list showing (`key`: its stage). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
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
      onChange: () => EmailMessage.ChangedSuppressed(),
    },
  },
  restore: (model) => ({ ...model, removing: null, open: false, after: null }),
}).make({
  // What the list showed last time, read before the first paint so its loading state holds it.
  init: ({ props }) => {
    const key = listedKey(props.route);
    const listed = listedMemory.read(key);
    return { removing: null, open: false, after: null, remembered: listed === null ? null : { key, listed } };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', listedKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => EmailMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
  ],
  update: ($, message) => {
    const app = $.props.route.params.app;
    const stage = stageOf($.props.route);
    switch (message._tag) {
      case 'ClickedResume':
        return $.run(
          ResumeEmail.make({ app, stage }).pipe(
            Command.match({
              onSuccess: () => EmailMessage.Done({ toast: `Sending resumed on ${stage}` }),
              onFailure: (failure) => EmailMessage.Failed({ title: failureMessage(failure) }),
            }),
          ),
        );
      case 'ClickedRemove':
        return $.evolve({ removing: message.address, open: true, after: message.after });
      case 'ClosedRemove':
        return $.evolve({ open: false });
      case 'ClickedConfirmRemove': {
        const address = $.model.removing;
        if (address === null || !$.model.open) return $.model;
        // The dialog closes and the row goes at once (`Unsuppress`'s optimistic patch); a failure
        // puts the row back and says why in a toast. The Remove pressed goes with its row, and focus
        // goes on to the next address's, or the card once none are left.
        const after = $.model.after;
        return $.evolve({ open: false })
          .run(
            Unsuppress.make({ app, stage, address }).pipe(
              Command.match({
                onSuccess: () =>
                  EmailMessage.Done({ toast: `${address} can receive mail from ${stage} again` }),
                onFailure: (failure) =>
                  EmailMessage.Failed({
                    title: `Couldn't remove ${address}`,
                    reason: failureMessage(failure),
                  }),
              }),
            ),
          )
          .run(
            HtmlCommand.Focus.make({ ref: after === null ? SuppressedPanel : RemoveButton.at(after) }).pipe(
              Command.asNoop,
            ),
          );
      }
      case 'ClickedMore':
        return $.loadMore('suppressed');
      case 'Done':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `email:${message.toast}`, title: message.toast, type: 'success' },
        });
      case 'Failed':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `email-failed:${message.title}`,
            title: message.title,
            ...(message.reason === undefined ? {} : { description: message.reason }),
            type: 'error',
          },
        });
      case 'ReadRemembered':
        return message.listed === null || $.model.remembered?.key === message.key
          ? $.model
          : $.evolve({ remembered: { key: message.key, listed: message.listed } });
      case 'ChangedSuppressed': {
        const result = $.queries.suppressed;
        if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
        const key = listedKey($.props.route);
        const n = result.value.items.length;
        const listed = {
          rows: Math.min(n, SUPPRESSED_PAGE),
          more: n > SUPPRESSED_PAGE || result.value.more._tag !== 'End',
        };
        const was = $.model.remembered;
        return was?.key === key && was.listed.rows === listed.rows && was.listed.more === listed.more
          ? $.model
          : $.evolve({ remembered: { key, listed } }).run(
              RememberListed.make({ key, listed }).pipe(Command.asNoop),
            );
      }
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
    const remembered = model.remembered?.key === listedKey(route) ? model.remembered.listed : null;
    // The header's line in every state, so it's as tall as it loaded: its sender once that's known.
    const about = [`SES activity of ${stage}'s mail.`];
    if (AsyncResult.isInitial(result)) {
      // The loaded page's shape: the sender line, the figures, the chart's frame and the list.
      return Page(h, {
        children: [
          PageHeader(h, {
            title: 'Email',
            about: [
              h.span
                .class('flex h-5 items-center')
                .children(h.span.class('skeleton block h-3.5 w-72 max-w-full').attr('aria-hidden', 'true')),
            ],
          }),
          h.div
            .class('stats')
            .attr('aria-busy', 'true')
            .children(
              FIGURES.map((label) => h.div.key(label).class('panel').children(StatLoading(h, label))),
            ),
          Panel(h, {
            title: DELIVERY_TITLE,
            description: DELIVERY_DESCRIPTION,
            children: [ChartSkeleton(h, DELIVERY_HEIGHT + LEGEND_SLOT_PX)],
          }),
          // A stage that had a list has a sender: its card is there from the first paint.
          remembered === null ? null : suppressionList(h, AsyncResult.initial(), remembered),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      // The page keeps its header; the failure is a framed card where the figures would be, keyed so
      // it mounts there rather than moving one of the loading cards into place.
      const failure = failureOf(result);
      return Page(h, {
        children: [
          PageHeader(h, { title: 'Email', about }),
          Panel(h, {
            label: 'Email',
            children: [
              ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the email activity",
                  ...(failure === undefined ? {} : { failure }),
                },
              }),
            ],
          }).key('failed'),
        ],
      });
    }
    const s = result.value;
    if (!s.enabled) {
      return Page(h, {
        children: [
          PageHeader(h, { title: 'Email', about }),
          Panel(h, {
            label: 'Email',
            children: [
              EmptyState(h, {
                icon: 'envelope',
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
          }).key('disabled'),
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
    // Now, as the answer came (it doesn't say when it was read): the last bucket still counting is
    // hatched and the axis ends here, unless the window ended before its last bucket did.
    const now = Math.min(
      result.timestamp,
      (s.points.length === 0 ? 0 : Date.parse(s.points.at(-1)!.ts)) + step,
    );
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Email',
          about:
            s.from === undefined
              ? about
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
              empty: 'No mail sent in this range',
              ariaLabel: 'Emails sent, by whether they were delivered, bounced or reported as spam',
              time,
              window: drawnWindow(time, now),
              now,
              utc: h.reads.prefs.utc,
            }),
          ],
        }),
        s.sending === undefined ? null : suppressionList(h, h.queries.suppressed, remembered),
        model.removing === null
          ? null
          : ConfirmDialog(h, {
              key: `remove:${model.removing}`,
              open: model.open,
              title: `Remove ${model.removing}?`,
              description: `SES sends mail from ${stage} to this address again.`,
              confirmLabel: 'Remove address',
              danger: true,
              running: false,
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

const LOADING_ADDRESSES = ['jo.marsh@example.com', 'billing@acme.co', 'noreply@mailer.dev'];

/**
 * The list while it's read: its table, headings and all, with rows in the elements loaded ones
 * draw (shimmers for their words, the reason's chip and Remove unseen under theirs), as many as it
 * showed last time, and Load more's bar when there was more.
 */
const listLoading = (h: Html.H<Msg>, listed: Listed) =>
  h.div
    .attr('aria-busy', 'true')
    .children(
      h.table
        .class('tbl')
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
            Array.from({ length: Math.min(listed.rows, SUPPRESSED_PAGE) }, (_, i) =>
              h.tr
                .key(String(i))
                .children(
                  h.td
                    .class('w-full max-w-0')
                    .children(
                      h.span
                        .class('mono block truncate')
                        .children(SkeletonText(h, LOADING_ADDRESSES[i % LOADING_ADDRESSES.length]!)),
                    ),
                  h.td.children(Ghost(h, 'rounded-full', [StatusChip(h, 'warn', 'Bounce')])),
                  h.td
                    .class('t-secondary whitespace-nowrap max-sm:hidden')
                    .children(SkeletonText(h, '3 days ago')),
                  h.td
                    .class('w-0 py-0 text-right')
                    .children(
                      Ghost(h, 'rounded-(--radius-control)', [Button(h, { size: 's' }).children('Remove')]),
                    ),
                ),
            ),
          ),
        ),
      listed.more
        ? h.div
            .class('border-t border-[var(--divider-2)] px-4 py-2.5')
            .children(
              Ghost(h, 'rounded-(--radius-control)', [Button(h, { size: 's' }).children('Load more')]),
            )
        : null,
    );

/** The list's head and a row, px (`.tbl`), and its empty state's room (`.empty`). */
const HEAD_PX = 34;
const ROW_PX = 34.6;
const EMPTY_PX = 140;

/**
 * The room a failed read keeps for the list: what its loading state drew (its empty state's, or as
 * many rows as last time, as far as a first visit's three), so the card doesn't change size around
 * its failure, nor stay as long as a long list for one line.
 */
const failedRoom = (remembered: Listed | null): number => {
  const rows = Math.min(remembered?.rows ?? 3, 3);
  return rows === 0 ? EMPTY_PX : Math.round(HEAD_PX + rows * ROW_PX);
};

/** What focus goes on to once an address is removed: the next one's Remove, or the card. */
const RemoveButton = Html.ref('SuppressedRemove', 'button');
const SuppressedPanel = Html.ref('Suppressed', 'section');

const suppressionList = (
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<
    { readonly items: ReadonlyArray<SuppressedAddress>; readonly more: { readonly _tag: string } },
    ApiFailure
  >,
  remembered: Listed | null,
) => {
  const rows = AsyncResult.isSuccess(result) ? result.value.items : [];
  const more = AsyncResult.isSuccess(result) ? result.value.more : undefined;
  const hasMore = more !== undefined && more._tag !== 'End';
  const tone = (reason: SuppressedAddress['reason']): Tone => (reason === 'complaint' ? 'bad' : 'warn');
  return (
    Panel(h, {
      title: 'Suppression list',
      description: 'Addresses SES no longer sends to from this stage, after a bounce or a complaint',
      flush: true,
      children: [
        AsyncResult.isInitial(result)
          ? remembered?.rows === 0
            ? EmptyLoading(h)
            : listLoading(h, remembered ?? { rows: 3, more: false })
          : // A list that couldn't be read isn't known to be empty: its failure, not its empty state.
            AsyncResult.isFailure(result) && rows.length === 0
            ? ErrorState(h, {
                key: 'error:suppressed',
                props: {
                  title: "Couldn't load the suppression list",
                  inline: true,
                  height: failedRoom(remembered),
                  ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                },
              })
            : rows.length === 0
              ? EmptyState(h, { icon: 'envelope', title: 'No suppressed addresses' })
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
                      rows.map((r, at) =>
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
                              .ref(RemoveButton.at(r.address))
                              .attr('aria-label', `Remove ${r.address}`)
                              .on(
                                'click',
                                EmailMessage.ClickedRemove({
                                  address: r.address,
                                  after: (rows[at + 1] ?? rows[at - 1])?.address ?? null,
                                }),
                              )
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
    })
      // Where focus goes once the last address is removed, and its row with it.
      .ref(SuppressedPanel)
      .attr('tabindex', '-1')
  );
};
