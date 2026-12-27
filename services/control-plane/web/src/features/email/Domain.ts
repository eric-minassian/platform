/**
 * What a stage sends from: the domain and its DNS records as SES and DNS have them now, and whether
 * SES lets the stage send. Its bounce and complaint rates over the range are beside the rates SES
 * acts at, since passing them is what pauses it; it's paused and resumed by hand here too.
 */
import {
  type EmailDomainResponse,
  type EmailPoint,
  type EmailStatsResponse,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, fmtPct, plural, relTime } from '#domain/format';
import { drawnWindow } from '#domain/view';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { PointsChart, type PointSeries } from '../../charts/PointsChart.ts';
import { CheckEmailDomain, GetEmail, GetEmailDomain, PauseEmail, ResumeEmail } from '../../queries/email.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, HeldColumns, heldRoom, heldRows, HeldWidth, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Kpis } from '../../ui/Kpis.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, Section, SkeletonText, Status, wrapsAtDots } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { searchProps } from '../logs/Histogram.ts';
import { nameParts, rateNote, rateTone, RECORD_WHY, recordState } from './records.ts';

type Outcome = 'delivered' | 'bounced' | 'complained' | 'pending';

/** What became of the mail, bottom of a bar first; together the parts are what was sent. */
const OUTCOMES: ReadonlyArray<PointSeries<Outcome>> = [
  { key: 'delivered', label: 'Delivered', color: 'var(--chart-neutral)' },
  { key: 'bounced', label: 'Bounced', color: 'var(--warn-edge)' },
  { key: 'complained', label: 'Complained', color: 'var(--bad-edge)' },
  { key: 'pending', label: 'No outcome yet', color: 'var(--muted-edge)' },
];

/**
 * Each bucket's mail by what became of it, in parts that add up to what was sent: delivered,
 * bounced, delivered and then reported as spam (SES counts a complaint against mail it delivered,
 * so complaints come out of deliveries), and neither delivered nor bounced yet.
 */
export const outcomesOf = (points: ReadonlyArray<EmailPoint>) =>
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

const CHART_HEIGHT = 160;

const DomainMessage = UiSchema.TaggedEnum({
  ClickedCheck: {},
  ClickedSending: { ask: Schema.Literals(['pause', 'resume']) },
  Confirmed: {},
  Closed: {},
  Done: { did: Schema.Literals(['pause', 'resume']) },
  Failed: { reason: Schema.String },
});
type Msg = typeof DomainMessage.Type;

const CLOSED = { ask: 'pause' as 'pause' | 'resume', open: false, error: null };

export const Domain = Html.component({
  name: 'EmailDomain',
  props: Schema.Struct({ app: AppName, stage: StageName, time: searchProps.time }),
  model: Schema.Struct({
    /** Which review is open, kept while it closes. */
    ask: Schema.Literals(['pause', 'resume']),
    open: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: DomainMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    domain: { query: GetEmailDomain, args: ({ props: { app, stage } }) => ({ app, stage }) },
    stats: {
      query: GetEmail,
      args: ({ props: { app, stage, time }, reads }) => ({
        app,
        stage,
        window: windowArgs(time, reads.prefs.refreshMs),
      }),
    },
  },
  restore: () => CLOSED,
}).make({
  init: () => CLOSED,
  update: {
    ClickedCheck: ($) => $.run(CheckEmailDomain.make().pipe(Command.asNoop)),
    ClickedSending: ($, { ask }) => $.evolve({ ask, open: true, error: null }),
    Closed: ($) => $.evolve({ open: false }),
    Confirmed: ($) => {
      const { app, stage } = $.props;
      const { ask } = $.model;
      const next = $.evolve({ error: null });
      const told = {
        onSuccess: () => DomainMessage.Done({ did: ask }),
        onFailure: (failure: ApiFailure) => DomainMessage.Failed({ reason: failureMessage(failure) }),
      };
      return ask === 'pause'
        ? next.run(PauseEmail.make({ app, stage }).pipe(Command.match(told)))
        : next.run(ResumeEmail.make({ app, stage }).pipe(Command.match(told)));
    },
    Done: ($, { did }) =>
      $.evolve({ open: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'email-sending',
          title: `Sending ${did === 'pause' ? 'paused' : 'resumed'} on ${$.props.stage}`,
          type: 'success',
        },
      }),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const result = h.queries.domain;
    const domain = Option.getOrUndefined(AsyncResult.value(result));
    const stats = h.queries.stats;
    const s = Option.getOrUndefined(AsyncResult.value(stats));
    const paused = s?.sending?.status === 'paused';
    const held = `mail-domain:${app}/${stage}`;
    const heading = awaited(result, stats);
    return PageBody(h, {
      children: [
        h.section
          .key('domain')
          .class('section')
          .attr('aria-label', 'Domain')
          .children(
            h.div
              .class('mail-head mail-domain-head')
              .style(heldRoom(held, heading))
              .onMount(HoldsHeights({ key: held, reading: heading }))
              .children(
                HeldWidth(h, {
                  key: `mail-domain-name:${app}/${stage}`,
                  reading: awaited(result),
                  children: h.span
                    .class('mail-domain-name')
                    .children(
                      ...(domain === undefined
                        ? [
                            h.h2
                              .class('section-title')
                              .children(
                                AsyncResult.isFailure(result)
                                  ? 'Domain'
                                  : SkeletonText(h, 'mail.example.com'),
                              ),
                          ]
                        : [
                            h.h2.class('section-title').children(domain.domain),
                            Status(
                              h,
                              domain.verified ? 'ok' : 'bad',
                              domain.verified ? 'Verified' : 'Not verified',
                            ),
                          ]),
                    ),
                }),
                s?.from === undefined
                  ? s === undefined && !AsyncResult.isFailure(stats)
                    ? h.span
                        .key('reading')
                        .class('mail-sender')
                        .children(SkeletonText(h, 'Sending as App <app@example.com>'))
                    : null
                  : h.span
                      .class('mail-sender truncate')
                      .attr('title', s.from)
                      .children(`Sending as ${s.from}`),
                h.span.class('mail-domain-end').children(
                  domain === undefined && AsyncResult.isFailure(result)
                    ? null
                    : HeldWidth(h, {
                        key: `${held}:checked`,
                        reading: domain === undefined,
                        children:
                          domain === undefined
                            ? SkeletonText(h, 'Checked just now')
                            : h.time
                                .attrs({ datetime: domain.checkedAt, title: fmtDateTime(domain.checkedAt) })
                                .children(`Checked ${relTime(domain.checkedAt)}`),
                      }),
                  Button(h, { size: 's', icon: 'refresh-cw', spinning: result.waiting })
                    .on('click', () => (result.waiting ? undefined : DomainMessage.ClickedCheck()))
                    .children('Check now'),
                ),
              ),
            h.div.class('table-frame').children(
              domain === undefined && AsyncResult.isFailure(result)
                ? ErrorState(h, {
                    key: 'domain-failed',
                    props: {
                      title: 'Couldn’t check the DNS records',
                      failure: failureOf(result),
                      inline: true,
                    },
                  })
                : records(h, domain, held).key('records'),
            ),
          ),
        Section(h, {
          title: 'Sending',
          beside: [
            s?.sending === undefined
              ? null
              : h.span
                  .class('mail-sending')
                  .children(Status(h, paused ? 'bad' : 'ok', paused ? 'Paused' : 'Enabled')),
          ],
          end: [
            // Only AWS lifts a pause of its own.
            s?.sending === undefined || s.sending.pausedBy === 'aws'
              ? null
              : Button(h, { size: 's', icon: paused ? 'play' : 'pause' })
                  .id(h.id('sending'))
                  .on('click', DomainMessage.ClickedSending({ ask: paused ? 'resume' : 'pause' }))
                  .children(paused ? 'Resume sending' : 'Pause sending'),
          ],
          children: [
            h.div.class('panel mail-health').children(
              s === undefined && AsyncResult.isFailure(stats)
                ? ErrorState(h, {
                    key: 'stats-failed',
                    props: {
                      title: 'Couldn’t load the email activity',
                      failure: failureOf(stats),
                      inline: true,
                    },
                  })
                : health(h, s, {
                    time,
                    utc: h.reads.prefs.utc,
                    at: AsyncResult.isSuccess(stats) ? stats.timestamp : undefined,
                    held,
                  }).key('health'),
            ),
          ],
        }).key('sending'),
        ReviewDialog(h, {
          key: 'sending',
          open: model.open,
          title: model.ask === 'pause' ? 'Pause sending' : 'Resume sending',
          where: { app, stage },
          target: ['email'],
          description:
            model.ask === 'pause'
              ? `Nothing goes out from ${stage} until someone resumes it: each Email.send fails, and what it would have sent isn’t queued.`
              : `Mail from ${stage} goes out again. What failed while it was paused isn’t sent.`,
          confirmLabel: model.ask === 'pause' ? 'Pause sending' : 'Resume sending',
          running: h.isRunning(PauseEmail) || h.isRunning(ResumeEmail),
          error: model.error,
          returnTo: h.id('sending'),
          onConfirm: DomainMessage.Confirmed(),
          onClose: DomainMessage.Closed(),
        }),
      ],
    });
  },
});

type H = Html.H<Msg>;

/** Three DKIM keys, SPF, the bounces' MX and DMARC: what a platform's domain always has. */
const WAITING = [
  ...Array.from({ length: 3 }, () => ({
    type: 'CNAME',
    name: ['k4xq2vbn7wzj3hct.', '_domainkey', '.mail.example.com'],
    value: ['k4xq2vbn7wzj3hct.dkim.', 'amazonses.com'],
  })),
  { type: 'TXT', name: ['bounce', '.mail.example.com'], value: ['v=spf1 include:amazonses.', 'com ~all'] },
  {
    type: 'MX',
    name: ['bounce', '.mail.example.com'],
    value: ['10 feedback-smtp.us-east-1.', 'amazonses.com'],
  },
  {
    type: 'TXT',
    name: ['_dmarc', '.mail.example.com'],
    value: ['v=DMARC1; p=quarantine; adkim=r; aspf=r'],
  },
] as const;

/**
 * A part of a record, with a button that copies it. Shown whole, however long: a record is compared letter
 * by letter with what a DNS provider's page says.
 */
const copyable = (
  h: H,
  options: {
    readonly key: string;
    readonly text: string;
    readonly what: string;
    readonly shown?: View.Input<Msg> | undefined;
  },
) =>
  h.span.class('mail-value').children(
    h.span.class('mono').children(options.shown ?? wrapsAtDots(h, options.text)),
    CopyButton(h, {
      key: options.key,
      props: { text: options.text, what: options.what, size: 'xs', quiet: true },
    }),
  );

/** A record's text to come, as wide and as tall as with its copy button. */
const waitingFor = (h: H, parts: ReadonlyArray<string>) =>
  h.span
    .class('mail-value mail-value-wait')
    .children(
      h.span
        .class('mono')
        .children(parts.flatMap((part, i) => [i === 0 ? null : h.wbr, SkeletonText(h, part)])),
    );

const records = (h: H, domain: EmailDomainResponse | undefined, held: string) =>
  h.table
    .class('tbl mail-records')
    .attrs({ 'aria-label': 'DNS records', 'aria-busy': domain === undefined ? 'true' : undefined })
    .children(
      HeldColumns(h, { key: `${held}:records`, reading: domain === undefined }),
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').class('mail-c-type').children('Type'),
          h.th.attr('scope', 'col').class('mail-c-name').children('Name'),
          h.th
            .attr('scope', 'col')
            .class('mail-c-value')
            // On a phone the name is in it too.
            .children(
              h.span.class('max-md:hidden').children('Value'),
              h.span.class('md:hidden').children('Record'),
            ),
          h.th.attr('scope', 'col').class('mail-c-state').children('Status'),
          h.th.attr('scope', 'col').class('mail-c-why').children('Why'),
        ),
      ),
      h.tbody.children(
        domain === undefined
          ? heldRows(`${held}:records`, WAITING.length).map((room, i) => {
              const { type, name, value } = WAITING[i % WAITING.length]!;
              return h.tr
                .key(`reading:${i}`)
                .style(room)
                .children(
                  h.td.class('mail-c-type').children(SkeletonText(h, type)),
                  h.td.class('mail-c-name').children(waitingFor(h, name)),
                  h.td
                    .class('mail-c-value')
                    .children(
                      h.span
                        .class('mail-under-name')
                        .children(waitingFor(h, [`${type} ${name[0]}`, ...name.slice(1)])),
                      waitingFor(h, value),
                    ),
                  h.td.class('mail-c-state').children(SkeletonText(h, 'o Found')),
                  h.td.class('mail-c-why').children(SkeletonText(h, 'Signs outgoing mail (DKIM)')),
                );
            })
          : domain.records.map((record) => {
              const state = recordState(record);
              const [own, under] = nameParts(record.name, domain.domain);
              const other = record.ok ? undefined : record.found?.[0];
              const id = `${record.purpose}:${record.name}`;
              const what = 'the record’s name';
              const name = [h.span.class('mail-own').children(wrapsAtDots(h, own)), h.wbr, under];
              return h.tr.key(id).children(
                h.td.class('mail-c-type').children(h.span.class('mono').children(record.type)),
                h.td.class('mail-c-name').children(
                  copyable(h, {
                    key: `name:${id}`,
                    text: record.name,
                    what,
                    shown: name,
                  }),
                ),
                h.td.class('mail-c-value').children(
                  h.span.class('mail-under-name').children(
                    copyable(h, {
                      key: `under:${id}`,
                      text: record.name,
                      what,
                      shown: [`${record.type} `, ...name],
                    }),
                  ),
                  copyable(h, { key: `value:${id}`, text: record.value, what: 'the record’s value' }),
                  other === undefined
                    ? null
                    : h.span
                        .class('mail-found')
                        .children('DNS has ', h.span.class('mono').children(wrapsAtDots(h, other))),
                ),
                h.td.class('mail-c-state').children(
                  h.span.class('mail-state').children(
                    Status(h, state.tone, state.word),
                    state.help === undefined
                      ? null
                      : HelpTip(h, {
                          key: `help:${id}`,
                          props: { label: `About ${state.word.toLowerCase()}`, text: state.help },
                        }),
                  ),
                ),
                h.td.class('mail-c-why').children(RECORD_WHY[record.purpose]),
              );
            }),
      ),
    );

const health = (
  h: H,
  s: EmailStatsResponse | undefined,
  options: {
    readonly time: (typeof searchProps.time)['Type'];
    readonly utc: boolean;
    readonly at: number | undefined;
    /** Whose chart's height is kept. */
    readonly held: string;
  },
) => {
  const totals = s?.totals;
  const rate = (n: number | undefined) =>
    totals === undefined || n === undefined || totals.sends === 0 ? null : n / totals.sends;
  const share = (of: 'bounce' | 'complaint', n: number | undefined) => {
    const value = rate(n);
    return totals === undefined
      ? undefined
      : h.span.attr('data-tone', rateTone(value, of)).children(fmtPct(value));
  };
  const count = (n: number | undefined, one: string) => (n === undefined ? undefined : plural(n, one));
  return h.div.children(
    Kpis(h, {
      label: 'Sending over the range',
      figures: [
        {
          key: 'sent',
          label: 'Messages sent',
          value: totals === undefined ? undefined : fmtNum(totals.sends),
          note: totals === undefined ? undefined : `${fmtNum(totals.deliveries)} delivered`,
        },
        {
          key: 'bounces',
          label: 'Bounce rate',
          value: share('bounce', totals?.bounces),
          note: `${count(totals?.bounces, 'bounce')}, ${rateNote(rate(totals?.bounces), 'bounce')}`,
        },
        {
          key: 'complaints',
          label: 'Complaint rate',
          value: share('complaint', totals?.complaints),
          note: `${count(totals?.complaints, 'complaint')}, ${rateNote(rate(totals?.complaints), 'complaint')}`,
        },
      ],
    }),
    // Its legend takes the lines its outcomes need.
    h.div
      .class('mail-chart')
      .style(heldRoom(`${options.held}:chart`, s === undefined))
      .onMount(HoldsHeights({ key: `${options.held}:chart`, reading: s === undefined }))
      .children(
        s === undefined || options.at === undefined
          ? ChartSkeleton(h, CHART_HEIGHT + LEGEND_SLOT_PX)
          : chart(h, s, { ...options, at: options.at }),
      ),
  );
};

/** One bar per bucket, as tall as what was sent, in parts by outcome. */
const chart = (
  h: H,
  s: EmailStatsResponse,
  {
    time,
    utc,
    at,
  }: {
    readonly time: (typeof searchProps.time)['Type'];
    readonly utc: boolean;
    readonly at: number;
  },
) => {
  const points = outcomesOf(s.points);
  const last = s.points.at(-1);
  // Now, as the answer came (it doesn't say when it was read): the last bucket still counting is
  // hatched and the axis ends here, unless the window ended before its last bucket did.
  const now = Math.min(at, (last === undefined ? 0 : Date.parse(last.ts)) + QUERY_RESOLUTION_MS[s.res]);
  return PointsChart(h, {
    points,
    res: s.res,
    // "No outcome yet" only when some mail has none: otherwise every bar is settled.
    series: OUTCOMES.filter((o) => o.key !== 'pending' || points.some((p) => p.pending > 0)),
    unit: 'count',
    height: CHART_HEIGHT,
    empty: 'No mail sent in this range',
    ariaLabel: 'Messages sent, by whether they were delivered, bounced or marked as spam',
    time,
    window: drawnWindow(time, now),
    now,
    utc,
  });
};
