/**
 * Settings › Domains: the hosts that serve the app's stages, each checked as the page is read (its
 * certificate, its DNS, whether it reaches the edge), and for a host of the app's own the records its
 * DNS provider needs, with what's there now. An app that has never deployed has the one name prod
 * will answer on.
 */
import { type DomainStatus, PROD_STAGE } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { prodHostOf } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { counted, momentFormat, relTime } from '#domain/format';
import { hereOf, pageHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { CheckDomains, ListDomains } from '../../queries/settings.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldHeights, HoldsHeights } from '../../ui/held.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, EmptyState, Section, Skeleton, StageName, Status } from '../../ui/parts.ts';
import { SettingMeta, SettingsColumn } from './rows.ts';

const DomainsMessage = UiSchema.TaggedEnum({ ClickedCheck: {} });
type H = Html.H<typeof DomainsMessage.Type>;

const SettingsRoute = AppRoute.subset(['Settings']);

const COLUMNS = ['Hostname', 'Stage', 'Certificate', 'DNS'] as const;

export const Domains = Html.component({
  name: 'Domains',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Null,
  message: DomainsMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    domains: { query: ListDomains, args: ({ props }) => ({ app: props.route.params.app }) },
  },
}).make({
  init: () => null,
  update: ($) => $.run(CheckDomains.make().pipe(Command.asNoop)),
  view: (h) => {
    const { route } = h.props;
    const { app } = route.params;
    const { domains, summary } = h.queries;
    const read = AsyncResult.isSuccess(domains) ? domains.value : undefined;
    const record = AsyncResult.isSuccess(summary) ? summary.value : undefined;
    const failure = failureOf(domains);
    const checking = read !== undefined && domains.waiting;
    const day = (iso: string) => momentFormat(h.reads.prefs?.utc === true, 'minute')(iso).split(',')[0]!;
    // prod's first, as stages are listed everywhere.
    const hosts = (read?.domains ?? []).toSorted(
      (a, b) => Number(b.stage === PROD_STAGE) - Number(a.stage === PROD_STAGE),
    );
    const stages = new Set(hosts.map((domain) => domain.stage)).size;
    const own = hosts.filter((domain) => domain.records.length > 0);
    const undeployed = read !== undefined && hosts.length === 0 && record?.stages.length === 0;
    const first = undeployed ? prodHostOf(record) : undefined;
    const check = Button(h, { size: 's', icon: 'refresh-cw', spinning: checking, disabled: checking })
      .on('click', () => (checking ? undefined : DomainsMessage.ClickedCheck()))
      .children('Check now');
    const note =
      first !== undefined
        ? '1 hostname'
        : read === undefined
          ? failure === undefined
            ? undefined
            : null
          : `${counted(stages, 'stage')} · ${counted(hosts.length, 'hostname')}`;
    return PageBody(h, {
      children: SettingsColumn(h, [
        Section(h, {
          title: 'Domains',
          note: SettingMeta(h, {
            held: `domains:${app}`,
            usual: '2 stages · 2 hostnames',
            words: note,
            help: {
              label: 'About domains',
              text:
                first !== undefined
                  ? `prod is served at ${first}, under the platform’s wildcard, from the first deploy.`
                  : 'Each stage has a host under the platform’s wildcard, with nothing to set up. A hostname of the app’s own is added in platform.config.ts; the records it needs are listed here.',
            },
          }),
          // The records' own heading has it while there are some.
          end: own.length > 0 || first !== undefined || read === undefined ? undefined : [check],
          children: [
            read === undefined && failure !== undefined
              ? ErrorState(h, {
                  key: 'failed',
                  props: { title: 'Couldn’t check the domains', failure, inline: true },
                })
              : first !== undefined
                ? table(h, [
                    h.tr
                      .key(first)
                      .children(
                        h.td.children(
                          h.span.class('set-host').children(first),
                          sub(h, ['Not answering until the first deploy']),
                        ),
                        h.td.children(StageName(h, PROD_STAGE)),
                        cell(
                          h,
                          'Certificate',
                          Status(h, 'ok', 'Wildcard'),
                          `*${first.slice(first.indexOf('.'))}, the platform’s`,
                        ),
                        cell(h, 'DNS', Status(h, 'ok', 'Platform wildcard'), 'No records to add'),
                      ),
                  ])
                : read === undefined
                  ? table(h, reading(h, app)).attr('aria-busy', 'true')
                  : hosts.length === 0
                    ? h.div.class('table-frame').children(
                        EmptyState(h, {
                          icon: 'globe',
                          title: 'No domains',
                          children: ['A stage has its host while something is deployed to it.'],
                        }),
                      )
                    : table(
                        h,
                        hosts.map((domain) => row(h, app, route, domain, read.checkedAt, day)),
                      )
                        .attr('data-dimmed', checking ? '' : undefined)
                        .onMount(HoldsHeights({ key: `${app}/domains`, parts: 'tbody > tr' })),
          ],
        }).class('set-section'),
        ...own.map((domain, i) => records(h, domain, i === 0 ? check : undefined, checking)),
      ]),
    });
  },
});

const sub = <C extends View.Children<typeof DomainsMessage.Type>>(h: H, children: C) =>
  h.div.class('set-sub').children(children);

/** A state and what it's about, under its column's name where the table is a list of cards. */
const cell = (
  h: H,
  label: string,
  state: View.Content<typeof DomainsMessage.Type>,
  ...about: ReadonlyArray<string>
) =>
  h.td.attr('data-label', label).children(
    state,
    about.length === 0
      ? null
      : sub(
          h,
          about.map((words) => h.span.key(words).children(words)),
        ).class('dotted'),
  );

const table = <C extends View.Children<typeof DomainsMessage.Type>>(h: H, rows: C) =>
  h.div.class('table-frame set-table').children(
    h.table
      .class('tbl domains')
      .attr('aria-label', 'Domains')
      .children(
        h.thead.children(h.tr.children(COLUMNS.map((label) => h.th.attr('scope', 'col').children(label)))),
        h.tbody.children(rows),
      ),
  );

const reading = (h: H, app: string) =>
  (heldHeights(`${app}/domains`) ?? [57, 57]).map((height, i) =>
    h.tr
      .key(String(i))
      .style({ height: `${height}px` })
      .children(
        h.td.children(Skeleton(h, 'h-3 w-36 max-w-full')),
        h.td.children(Skeleton(h, 'h-3 w-10')),
        h.td
          .attr('data-label', 'Certificate')
          .children(Skeleton(h, 'h-3 w-14'), Skeleton(h, 'mt-2 h-2.5 w-44 max-w-full')),
        h.td
          .attr('data-label', 'DNS')
          .children(Skeleton(h, 'h-3 w-16'), Skeleton(h, 'mt-2 h-2.5 w-24 max-w-full')),
      ),
  );

const row = (
  h: H,
  app: AppName,
  route: typeof SettingsRoute.Type,
  domain: DomainStatus,
  checkedAt: string,
  day: (iso: string) => string,
) => {
  const { certificate, host, records: needed } = domain;
  const missing = needed.filter((record) => !record.ok).length;
  const wildcard = certificate?.subject.startsWith('*.') === true;
  return h.tr.key(host).children(
    h.td.children(
      h.a
        .class('set-host')
        .attr('href', pageHref(app, 'Overview', { ...hereOf(route), stage: domain.stage as never }))
        .children(host),
      domain.reachable
        ? null
        : h.div
            .class('set-sub')
            .attr('data-tone', 'bad')
            .children(domain.problem ?? 'Doesn’t reach the platform'),
    ),
    h.td.children(StageName(h, domain.stage)),
    certificate === null
      ? cell(h, 'Certificate', Status(h, 'bad', 'None'), 'No TLS handshake')
      : cell(
          h,
          'Certificate',
          Status(h, 'ok', wildcard ? 'Wildcard' : 'Issued'),
          ...(wildcard ? [`${certificate.subject}${needed.length === 0 ? ', the platform’s' : ''}`] : []),
          ...(certificate.key === undefined ? [] : [certificate.key]),
          `expires ${day(certificate.expiresAt)}`,
        ),
    needed.length === 0
      ? cell(h, 'DNS', Status(h, 'ok', 'Platform wildcard'), 'No records to add')
      : cell(
          h,
          'DNS',
          missing === 0
            ? Status(h, 'ok', 'Verified')
            : Status(h, 'warn', missing === 1 ? '1 record to add' : `${missing} records to add`),
          `Checked ${relTime(checkedAt)}`,
        ),
  );
};

/**
 * A name or value read whole and compared at the provider: it wraps only after a dot, and copies beside it.
 */
const dnsText = (h: H, text: string, what: string) =>
  h.span.class('dns-text').children(
    h.span.class('mono').children(
      ...text.split('.').flatMap((part, i, all) => [
        h.span
          .key(String(i))
          .class('set-nowrap')
          .children(i < all.length - 1 ? `${part}.` : part),
        ...(i < all.length - 1 ? [h.wbr] : []),
      ]),
    ),
    CopyButton(h, { key: `copy:${what}`, props: { text, what, size: 'xs' } }),
  );

/** The records a host of the app's own needs at its DNS provider, and what's there now. */
const records = (
  h: H,
  domain: DomainStatus,
  check: View.Content<typeof DomainsMessage.Type> | undefined,
  checking: boolean,
) =>
  Section(h, {
    title: `DNS records for ${domain.host}`,
    note: 'at your DNS provider',
    end: check === undefined ? undefined : [check],
    children: [
      h.div
        .class('table-frame set-table')
        .attr('data-dimmed', checking ? '' : undefined)
        .children(
          h.table
            .class('tbl dns')
            .attr('aria-label', `DNS records for ${domain.host}`)
            .children(
              h.thead.children(
                h.tr.children(
                  ['Type', 'Name', 'Value', 'Status', 'Why'].map((label) =>
                    h.th.key(label).attr('scope', 'col').children(label),
                  ),
                ),
              ),
              h.tbody.children(
                domain.records.map((record, i) =>
                  h.tr
                    .key(`${record.type}:${record.name}`)
                    .children(
                      h.td.class('mono').children(record.type),
                      h.td.children(dnsText(h, record.name, `the name of record ${i + 1}`)),
                      h.td.children(dnsText(h, record.value, `the value of record ${i + 1}`)),
                      h.td.children(
                        record.ok
                          ? Status(h, 'ok', 'Found')
                          : record.found === undefined || record.found.length === 0
                            ? Status(h, 'warn', 'Not found')
                            : [Status(h, 'warn', 'Differs'), sub(h, [`Answers ${record.found.join(', ')}`])],
                      ),
                      h.td.children(`Routes ${record.name} to the edge`),
                    ),
                ),
              ),
            ),
        ),
    ],
  })
    .key(domain.host)
    .class('set-section');
