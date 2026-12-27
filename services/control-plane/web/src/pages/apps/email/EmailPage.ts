/**
 * An app stage's transactional email, in three views: what it sent and how far each message got, the
 * addresses it can't mail, and the domain it sends from with how sending is going. How much of the
 * day's recipients is used, and a pause, are over all three: each decides whether the next message
 * goes out.
 */
import '../../../styles/email.css';
import { EmailEventType, type EmailSending, type EmailStatsResponse } from '@ericminassian/platform-core';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtNum, relTime } from '#domain/format';
import { Domain } from '../../../features/email/Domain.ts';
import { Messages } from '../../../features/email/Messages.ts';
import { Suppressed } from '../../../features/email/Suppressed.ts';
import { emailHref, hereOf, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { EmailLive, GetEmail, ListSuppressed } from '../../../queries/email.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, type EmailTab } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { awaited, HoldsBoxes, Slots } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, Flash, Link, Meter, WithCode } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const EmailRoute = AppRoute.subset(['Email']);

const PAUSED_BY: Record<NonNullable<EmailSending['pausedBy']>, string> = {
  policy: 'by the reputation policy',
  manual: 'by hand',
  aws: 'by AWS',
};

const EmailMessage = UiSchema.TaggedEnum({
  Opened: { item: Schema.NullOr(Schema.String) },
  Filtered: { q: Schema.String, status: Schema.NullOr(EmailEventType) },
});

export const EmailPage = Html.component({
  name: 'EmailPage',
  props: Schema.Struct({ route: EmailRoute }),
  model: Schema.Null,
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
    suppressed: {
      query: ListSuppressed,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
})
  .make({
    init: () => null,
    update: {
      Opened: ($, { item }) =>
        $.run(
          Router.patchSearch(EmailRoute, $.props.route, { item: item ?? undefined }).pipe(Command.asNoop),
        ),
      Filtered: ($, { q, status }) =>
        $.run(
          Router.patchSearch(
            EmailRoute,
            $.props.route,
            { q: q === '' ? undefined : q, status: status ?? undefined, item: undefined },
            { history: 'replace' },
          ).pipe(Command.asNoop),
        ),
    },
    head: ({ props }) => [Head.title(pageTitle('Email', props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app } = route.params;
      const { tab = 'messages', q = '', status, item } = route.search;
      const stage = stageOf(route);
      const here = hereOf(route);
      const result = h.queries.stats;
      const stats = Option.getOrUndefined(AsyncResult.value(result));
      if (stats !== undefined && !stats.enabled)
        return Page(h, {
          title: 'Email',
          children: EmptyState(h, {
            icon: 'mail',
            title: `No email on ${stage}`,
            children: WithCode(h, 'Set `email` in `plat.config.ts` and deploy.'),
          }).key('disabled'),
        });
      const suppressed = Option.getOrUndefined(AsyncResult.value(h.queries.suppressed));
      const link = (to: typeof EmailTab.Type) => emailHref(app, here, to === 'messages' ? {} : { tab: to });
      return Page(h, {
        title: 'Email',
        head:
          stats?.sending?.status === 'paused'
            ? pausedNotice(h, stats.sending, link('domain'), tab)
            : undefined,
        subbar: Subbar(h, {
          label: 'Email views',
          tabs: [
            { label: 'Messages', href: link('messages'), current: tab === 'messages' },
            {
              label: 'Suppressed',
              href: link('suppressed'),
              current: tab === 'suppressed',
              count: suppressed?.items.length,
              reading: awaited(h.queries.suppressed),
            },
            { label: 'Domain', href: link('domain'), current: tab === 'domain' },
          ],
          end: [today(h, app, stats, stats === undefined && AsyncResult.isFailure(result))],
        }),
        body:
          tab === 'suppressed'
            ? Suppressed(h, { key: 'suppressed', props: { app, stage, here } })
            : tab === 'domain'
              ? Domain(h, { key: 'domain', props: { app, stage, time: timeOf(route) } })
              : Messages(h, {
                  key: 'messages',
                  props: { app, stage, here, q, status: status ?? null, item: item ?? null },
                  onEmit: {
                    Opened: (event) => EmailMessage.Opened({ item: event.item }),
                    Filtered: (event) => EmailMessage.Filtered({ q: event.q, status: event.status }),
                  },
                }),
      });
    },
  })
  .pipe(Component.provide(EmailLive));

type H = Html.H<typeof EmailMessage.Type>;

/** The day's recipients against the stage's limit: past it, `Email.send` fails until midnight UTC. */
const today = (h: H, app: string, stats: EmailStatsResponse | undefined, failed: boolean) => {
  const used = stats?.today;
  const held = `email-today:${app}`;
  if (failed || (stats !== undefined && used === undefined)) return h.span.class('hidden');
  const share = used === undefined || used.limit === 0 ? 0 : used.sent / used.limit;
  return h.div
    .class('mail-today')
    .attr('data-tone', share >= 1 ? 'bad' : share >= 0.8 ? 'warn' : undefined)
    .children(
      h.span.class('t-secondary').children('Recipients today'),
      Meter(h, share, 'Recipients today'),
      h.span
        .class('tabular')
        .onMount(HoldsBoxes({ key: held, reading: used === undefined }))
        .children(
          Slots(h, {
            key: held,
            items: [used === undefined ? undefined : `${fmtNum(used.sent)} of ${fmtNum(used.limit)}`],
            usual: ['22 of 200'],
          }),
        ),
      HelpTip(h, {
        key: 'today',
        props: {
          label: 'About recipients today',
          text: 'Everyone a message goes to counts. Past the limit sends fail until it resets at 00:00 UTC.',
        },
      }),
    );
};

const pausedNotice = (h: H, sending: EmailSending, domain: string, tab: typeof EmailTab.Type) => {
  const byAws = sending.pausedBy === 'aws';
  return Flash(h, {
    tone: 'bad',
    alert: true,
    title: `Sending paused ${PAUSED_BY[sending.pausedBy ?? 'policy']}${sending.since === undefined ? '' : ` · ${relTime(sending.since)}`}`,
    children: [
      // SES's words for a pause made by hand say only that.
      sending.cause === undefined || sending.pausedBy === 'manual' ? null : h.p.children(sending.cause),
      byAws
        ? h.p
            .class('t-secondary')
            .children(
              'Only AWS Support can lift this pause, through the case AWS opened in the Support Center.',
            )
        : tab === 'domain'
          ? h.p.children('Nothing goes out until it’s resumed.')
          : h.p.children(
              'Nothing goes out until it’s resumed under ',
              Link(h, domain).children('Domain'),
              '.',
            ),
    ],
  });
};
