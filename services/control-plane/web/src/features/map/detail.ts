/**
 * What the map's inspector says of a part, or of the calls between two: its figures, what's wrong
 * with it, what it calls and what calls it, and the page that owns it.
 */
import {
  type BreakdownResponse,
  type DataCollections,
  type Issue,
  type LimitsResponse,
  type MetricsView,
  parseNodeId,
  type ResolvedManifest,
  type StageRecord,
  type StorageUsageResponse,
  type UsesResponse,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { bucketWord, fmtVital, VITAL_LABELS } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import type { ApiFailure } from '#domain/errors';
import { fmtBytes, fmtMs, fmtNum, fmtPct, plural, relTime } from '#domain/format';
import { countWords, ISSUE_KINDS, issueStatus, issueTitle, spanWords } from '#domain/issues';
import { nodeWords, pickedOnMap } from '#domain/nodes';
import { callBuckets } from '#domain/uses';
import { resolutionOf } from '#domain/view';
import type { IconName } from '#ui/icons';
import { PointsChart } from '../../charts/PointsChart.ts';
import {
  type Here,
  issueHref,
  logsHref,
  metricsHref,
  nodeHref,
  pageHref,
  settingsHref,
  storeHref,
} from '../../links.ts';
import { Code } from '../../ui/Code.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { KeyValues, Meter, Skeleton, WithCode } from '../../ui/parts.ts';
import { MetricView } from '../metrics/MetricView.ts';
import { type MapView, PartLink } from './canvas.ts';
import { averageOf, callRate, mapUsd, serverCost, statusWords, uptimeWords } from './figures.ts';
import {
  EDGE,
  isFailing,
  isOwnCalls,
  type MapNode,
  type MapWire,
  MORE_ROUTES,
  OTHER_HOSTS,
  SERVER,
  VISITORS,
} from './graph.ts';
import type { Undeclared } from './undeclared.ts';

export interface PartDetail<M> extends MapView<M> {
  readonly app: AppName;
  readonly stage: StageName;
  readonly here: Here;
  readonly manifest: ResolvedManifest | undefined;
  readonly record: StageRecord | undefined;
  /** Hosts that serve prod besides its own. */
  readonly hosts: ReadonlyArray<string>;
  readonly uses: UsesResponse | undefined;
  /** The selected wire's calls, over time. */
  readonly calls: AsyncResult.AsyncResult<UsesResponse, ApiFailure>;
  readonly pages: AsyncResult.AsyncResult<BreakdownResponse, ApiFailure>;
  readonly vitals: AsyncResult.AsyncResult<VitalsResponse, ApiFailure>;
  readonly limits: LimitsResponse | undefined;
  readonly collections: DataCollections | undefined;
  readonly usage: StorageUsageResponse | undefined;
  readonly window: { readonly from: number; readonly to: number };
  readonly now: number;
  readonly utc: boolean;
}

/** What the inspector calls the selection: its title, what kind of thing it is, and its icon. */
export const headOf = (
  node: MapNode | undefined,
  wire: MapWire | undefined,
): {
  readonly icon?: IconName;
  readonly title: string;
  readonly mono: boolean;
  readonly kind: string;
} => {
  if (wire !== undefined) return { icon: 'route', title: nameOf(wire.id), mono: false, kind: 'calls' };
  if (node === undefined) return { title: 'Nothing here', mono: false, kind: '' };
  return {
    icon: node.icon,
    title: node.name,
    mono: node.mono,
    kind: node.type === 'route' && node.id !== MORE_ROUTES ? 'route' : (node.what ?? ''),
  };
};

const nameOf = (id: string): string => pickedOnMap(id).name;

interface Figure {
  readonly label: string;
  readonly value: string;
  readonly tone?: 'bad' | 'warn' | undefined;
  readonly title?: string | undefined;
}
const Figures = <M>(h: Html.H<M>, figures: ReadonlyArray<Figure>) =>
  h.dl
    .key('figures')
    .class('map-ifigs')
    .children(
      figures.map((figure) =>
        h.div
          .key(figure.label)
          .attr('title', figure.title)
          .children(
            h.dt.children(
              figure.tone === undefined ? null : h.span.class('dot').attr('data-tone', figure.tone),
              figure.label,
            ),
            h.dd.children(figure.value),
          ),
      ),
    );

const Part = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  title: string,
  note: string | undefined,
  children: C,
) =>
  h.section
    .key(title)
    .class('insp-section')
    .children(
      h.h3
        .class('map-ihead')
        .children(title, note === undefined ? null : h.span.class('t-secondary').children(note)),
      ...children,
    );

/** A list still being read, or that couldn't be, where its rows go. */
const waiting = <M>(h: Html.H<M>, failure: ApiFailure | undefined, title: string) =>
  failure === undefined
    ? h.div
        .key('waiting')
        .class('map-rows')
        .attr('aria-busy', 'true')
        .children(
          [0, 1, 2].map((i) =>
            h.div.key(String(i)).children(Skeleton(h, 'h-2.5 w-28'), Skeleton(h, 'h-2.5 w-10')),
          ),
        )
    : ErrorState(h, { key: `failed:${title}`, props: { title, failure, inline: true } });

/** Open issues about it, each a link to its page. */
const Issues = <M>(h: Html.H<M>, view: PartDetail<M>, issues: ReadonlyArray<Issue>) =>
  issues.length === 0
    ? null
    : Part(h, 'Issues', undefined, [
        h.ul.class('map-issues').children(
          issues.map((issue) => {
            const status = issueStatus(issue);
            const count = countWords(issue);
            return h.li
              .key(issue.id)
              .children(
                h.a
                  .attr('href', issueHref(view.app, view.here, issue.id))
                  .children(
                    h.span
                      .class('map-issue-icon')
                      .attr('data-tone', status.tone)
                      .children(Icon(h, ISSUE_KINDS[issue.kind].icon)),
                    h.span
                      .class('map-issue-text')
                      .children(
                        h.span.class('map-issue-title').children(issueTitle(issue)),
                        h.span
                          .class('t-secondary')
                          .children(
                            [
                              issue.status === 'firing' ? 'Firing' : undefined,
                              count,
                              issue.firstSeen === undefined ? undefined : `began ${relTime(issue.firstSeen)}`,
                            ]
                              .filter((each) => each !== undefined)
                              .join(' · '),
                          ),
                        issue.message === undefined || issue.message === ''
                          ? null
                          : h.span.class('map-issue-message').children(issue.message),
                      ),
                    Icon(h, 'chevron-right', 's'),
                  ),
              );
          }),
        ),
      ]);

const firingFirst = (issues: ReadonlyArray<Issue>) => {
  const firing = issues.filter(({ status }) => status === 'firing');
  return [firing, issues.filter((issue) => !firing.includes(issue))] as const;
};

/** An alert that's firing, in a sentence: what it measured, and since when. */
const Firing = <M>(h: Html.H<M>, view: PartDetail<M>, issue: Issue) =>
  h.a
    .key(issue.id)
    .class('map-alert')
    .attr('href', issueHref(view.app, view.here, issue.id))
    .children(
      h.span.class('dot').attr('data-tone', 'bad'),
      h.span.children(
        h.b.children(issueTitle(issue)),
        // A line never starts with a separator.
        issue.message === undefined || issue.message === ''
          ? null
          : ` · ${issue.message}`.replaceAll(' · ', '\u00a0· '),
        '.',
        issue.firstSeen === undefined
          ? null
          : ` Firing for ${spanWords(view.now - Date.parse(issue.firstSeen))}.`,
      ),
      Icon(h, 'chevron-right', 's'),
    );

/** The rest of a part's calls when it has more than fit: a server's or a busy collection's. */
const CALLS_SHOWN = 12;

/** Calls out of a part or into it, a row each, opening the wire between them. */
const Calls = <M>(
  h: Html.H<M>,
  view: PartDetail<M>,
  title: string,
  wires: ReadonlyArray<MapWire>,
  end: 'from' | 'to',
) => {
  if (wires.length === 0) return null;
  const rows = wires.toSorted((a, b) => b.calls - a.calls);
  const past = rows.length - CALLS_SHOWN;
  return Part(h, title, undefined, [
    h.ul.class('map-calls').children(
      rows.slice(0, past > 1 ? CALLS_SHOWN : rows.length).map((wire) => {
        const id = wire[end];
        const words =
          id === EDGE || id === VISITORS || id === SERVER || id === MORE_ROUTES ? undefined : nodeWords(id);
        const failing = isFailing(wire);
        const average = averageOf([wire]);
        return h.li.key(wire.id).children(
          PartLink(h, view, wire.id)
            .attr('data-item', undefined)
            .children(
              Icon(h, end === 'to' ? 'arrow-right' : 'corner-down-right', 's'),
              h.span
                .class('map-call-who')
                .children(
                  h.span
                    .class('map-call-name', words !== undefined && words.plain === undefined && 'mono')
                    .children(nameOf(id)),
                  h.span
                    .class('t-secondary')
                    .children(
                      [words?.what, modesOf(wire)]
                        .filter((each) => each !== undefined && each !== '')
                        .join(' · '),
                    ),
                ),
              h.span
                .class('map-call-figure')
                .attr('data-tone', failing ? 'bad' : undefined)
                .children(
                  h.span.children(
                    failing
                      ? (statusWords([wire]) ?? plural(wire.errors, 'failed', 'failed'))
                      : callRate(wire, view.figures),
                  ),
                  h.span
                    .class('t-secondary')
                    .children(
                      failing
                        ? `of ${fmtNum(wire.calls)}`
                        : average === undefined
                          ? wire.hits === undefined
                            ? null
                            : `${fmtPct(wire.hits / wire.calls)} from cache`
                          : `${fmtMs(average)} a call`,
                    ),
                ),
            ),
        );
      }),
      past > 1 ? h.li.key('more').class('map-calls-more').children(`${past} more, less often`) : null,
    ),
  ]);
};

const MODE_WORDS = { read: 'reads', write: 'writes', send: 'sends', call: 'fetches' } as const;
const modesOf = (wire: MapWire): string =>
  [...new Set(wire.uses.map((use) => MODE_WORDS[use.mode]))].join(' and ');

const Rows = <M>(
  h: Html.H<M>,
  rows: ReadonlyArray<{ readonly key: string; readonly name: string; readonly figure: string }>,
) =>
  h.ul
    .class('map-rows')
    .children(
      rows.map((row) =>
        h.li
          .key(row.key)
          .children(
            h.span.class('mono').children(row.name),
            h.span.class('t-secondary').children(row.figure),
          ),
      ),
    );

/** A share of the largest, by name: a collection's operations, a store's folders. */
const Shares = <M>(
  h: Html.H<M>,
  rows: ReadonlyArray<{
    readonly key: string;
    readonly name: string;
    readonly value: number;
    readonly figure: string;
  }>,
  /** What a full bar is; the largest value without it. */
  full?: number,
) => {
  const most = full ?? Math.max(1, ...rows.map((row) => row.value));
  return h.ul
    .class('map-shares')
    .children(
      rows.map((row) =>
        h.li
          .key(row.key)
          .children(
            h.span.class('mono').children(row.name),
            Meter(h, row.value / most, `${row.name}: ${row.figure}`),
            h.span.class('map-share-figure').children(row.figure),
          ),
      ),
    );
};

const chart = <M>(
  h: Html.H<M>,
  view: PartDetail<M>,
  key: string,
  draws: MetricsView,
  empty: string,
  firingSince?: number,
) =>
  MetricView(h, {
    key: `chart:${key}`,
    props: {
      app: view.app,
      stage: view.stage,
      time: view.here.time,
      view: draws,
      height: 120,
      legend: true,
      empty,
      zoomable: false,
      ...(firingSince === undefined ? {} : { rule: { label: 'Alert', threshold: null, firingSince } }),
    },
  });

const outOf = <M>(view: PartDetail<M>, id: string) => view.graph.wires.filter((wire) => wire.from === id);
const into = <M>(view: PartDetail<M>, id: string) => view.graph.wires.filter((wire) => wire.to === id);

const none = '—';

const visitorsDetail = <M>(h: Html.H<M>, view: PartDetail<M>) => {
  const { figures } = view;
  const errors = figures.pageErrors?.events;
  const issues = [...figures.issues].flatMap(([where, of]) => (where.startsWith('page:') ? of : []));
  if (view.manifest !== undefined && view.manifest.analytics === undefined)
    return [
      Figures(h, [
        { label: 'Requests', value: figures.edge === undefined ? none : fmtNum(figures.edge.requests) },
      ]),
      h.p
        .key('uncounted')
        .class('map-note')
        .children(
          ...WithCode(
            h,
            'Visitors aren’t counted: set `analytics` in `plat.config.ts` and deploy to count them.',
          ),
        ),
      Issues(h, view, issues),
    ];
  const pages = AsyncResult.isSuccess(view.pages) ? view.pages.value.rows.slice(0, 6) : undefined;
  const vitals = AsyncResult.isSuccess(view.vitals) ? view.vitals.value.vitals : undefined;
  return [
    Figures(h, [
      {
        label: 'Visitors',
        value: figures.visitors === undefined ? none : fmtNum(figures.visitors.visitors),
      },
      { label: 'Online', value: figures.visitors === undefined ? none : fmtNum(figures.visitors.live) },
      {
        label: 'JS errors',
        value: errors === undefined ? none : fmtNum(errors),
        tone: errors === undefined || errors === 0 ? undefined : 'warn',
      },
    ]),
    Issues(h, view, issues),
    pages !== undefined && pages.length === 0
      ? null
      : Part(h, 'Top pages', undefined, [
          pages === undefined
            ? waiting(h, failureOf(view.pages), 'Couldn’t load the pages')
            : Rows(
                h,
                pages.map((row) => ({
                  key: row.value,
                  name: row.value,
                  figure: plural(row.views ?? 0, 'view'),
                })),
              ),
        ]),
    Part(h, 'Vitals', 'p75', [
      vitals === undefined
        ? waiting(h, failureOf(view.vitals), 'Couldn’t load the vitals')
        : Figures(
            h,
            (['lcp', 'inp', 'cls'] as const).map((vital) => ({
              label: VITAL_LABELS[vital],
              value: fmtVital(vital, vitals.find((each) => each.vital === vital)?.p75),
            })),
          ),
    ]),
  ];
};

const edgeDetail = <M>(h: Html.H<M>, view: PartDetail<M>) => {
  const { figures, record, hosts, limits } = view;
  const { edge } = figures;
  const names = [...hosts, ...(record === undefined ? [] : [record.host])].filter(
    (host, i, all) => all.indexOf(host) === i,
  );
  const stores = edge?.stores.filter((store) => store.requests > 0) ?? [];
  return [
    Figures(h, [
      { label: 'Requests', value: edge === undefined ? none : fmtNum(edge.requests) },
      { label: 'Uptime', value: figures.uptime === undefined ? none : uptimeWords(figures.uptime) },
      {
        label: 'Cache hit',
        value: edge === undefined || edge.requests === 0 ? none : fmtPct(edge.hits / edge.requests),
      },
    ]),
    Issues(h, view, figures.issues.get(EDGE) ?? []),
    names.length === 0
      ? null
      : Part(h, 'Domains', undefined, [
          Rows(
            h,
            names.map((host) => ({ key: host, name: host, figure: view.stage })),
          ),
        ]),
    limits === undefined || limits.limits.length === 0
      ? null
      : Part(h, 'Rate limits', undefined, [
          Shares(
            h,
            limits.limits.map((limit) => ({
              key: limit.name,
              name: limit.name,
              value: limit.denied / Math.max(1, limit.allowed + limit.denied),
              figure: `${fmtNum(limit.denied)} denied of ${fmtNum(limit.allowed + limit.denied)}`,
            })),
            1,
          ).attr('data-wide', ''),
        ]),
    stores.length === 0
      ? null
      : Part(h, 'Public stores', undefined, [
          Rows(
            h,
            stores.map((store) => ({
              key: store.store,
              name: store.store,
              figure: `${fmtNum(store.requests)} · ${fmtPct(store.hits / store.requests)} from cache`,
            })),
          ),
        ]),
  ];
};

const serverDetail = <M>(h: Html.H<M>, view: PartDetail<M>) => {
  const { figures, manifest, graph } = view;
  const rate = figures.requests === 0 ? 0 : figures.failed / figures.requests;
  const web = manifest?.web;
  const compute = view.record?.compute;
  const calls = new Map<string, MapWire>();
  for (const wire of graph.wires)
    if (wire.from === MORE_ROUTES || parseNodeId(wire.from)?.kind === 'route') {
      const sum = calls.get(wire.to);
      calls.set(wire.to, {
        ...wire,
        calls: wire.calls + (sum?.calls ?? 0),
        errors: wire.errors + (sum?.errors ?? 0),
      });
    }
  return [
    Figures(h, [
      { label: 'Requests', value: fmtNum(figures.requests) },
      { label: 'p95', value: fmtMs(figures.latency?.p95) },
      { label: '5xx', value: fmtPct(rate), tone: rate >= 0.01 ? 'bad' : undefined },
    ]),
    Issues(h, view, figures.issues.get('route') ?? []),
    graph.routes.length === 0
      ? null
      : Part(h, 'Routes', undefined, [
          h.table.class('map-rtable').children(
            h.thead.children(
              h.tr.children(
                h.th.attr('scope', 'col').children('Route'),
                h.th.attr('scope', 'col').children('Requests'),
                h.th.attr('scope', 'col').children('p95'),
                h.th.attr('scope', 'col').children('5xx'),
              ),
            ),
            h.tbody.children(
              graph.routes
                .filter((route) => route.id !== MORE_ROUTES)
                .map((route) => {
                  const stats = figures.routes.get(route.id);
                  const failed = stats === undefined || stats.req === 0 ? 0 : stats.s5xx / stats.req;
                  return h.tr
                    .key(route.id)
                    .children(
                      h.td.children(
                        PartLink(h, view, route.id)
                          .attr('data-item', undefined)
                          .class('mono')
                          .children(route.name),
                      ),
                      h.td.children(fmtNum(stats?.req ?? 0)),
                      h.td.children(fmtMs(stats?.p95)),
                      h.td.attr('data-tone', failed >= 0.01 ? 'bad' : undefined).children(fmtPct(failed)),
                    );
                }),
            ),
          ),
        ]),
    web?.server === undefined
      ? null
      : Part(h, 'Runtime', undefined, [
          KeyValues(h, [
            ['Entry', h.span.class('mono').children(web.server)],
            ['Memory', `${fmtNum(web.memoryMb)} MB`],
            ['Timeout', `${web.timeoutSeconds}s`],
            compute === undefined
              ? ['Compute', null]
              : ['Compute', compute === 'request' ? 'A request at a time' : 'Shared by requests'],
            figures.cost === undefined
              ? ['Cost this month', null]
              : ['Cost this month', mapUsd(serverCost(figures.cost.nodes))],
          ]),
        ]),
  ];
};

const routeDetail = <M>(h: Html.H<M>, view: PartDetail<M>, node: MapNode) => {
  const { figures, graph } = view;
  if (node.id === MORE_ROUTES)
    return [
      h.p
        .key('about')
        .class('map-note')
        .children('The routes with the fewest requests, drawn as one so the busiest can be read.'),
      Part(h, 'Routes', undefined, [
        Rows(
          h,
          graph.foldedRoutes.map((id) => ({
            key: id,
            name: nodeWords(id).name,
            figure: plural(figures.routes.get(id)?.req ?? 0, 'request'),
          })),
        ),
      ]),
      Calls(h, view, 'Calls', outOf(view, node.id), 'to'),
    ];
  const { name } = parseNodeId(node.id)!;
  const stats = figures.routes.get(node.id);
  const rate = stats === undefined || stats.req === 0 ? 0 : stats.s5xx / stats.req;
  const calls = outOf(view, node.id);
  return [
    Figures(h, [
      { label: 'Requests', value: fmtNum(stats?.req ?? 0) },
      { label: 'p95', value: fmtMs(stats?.p95) },
      { label: '5xx', value: fmtPct(rate), tone: rate >= 0.01 ? 'bad' : undefined },
    ]),
    Issues(h, view, figures.issues.get(node.id) ?? []),
    Part(h, 'Requests', undefined, [
      chart(h, view, node.id, routeRequests(name), 'No requests in this range'),
    ]),
    Calls(h, view, 'Calls', calls, 'to'),
    calls.length === 0 && view.uses?.sdk.counts === true
      ? h.p.key('nothing').class('map-note').children('It called nothing in this range.')
      : null,
  ];
};
const routeRequests = (route: string): MetricsView => ({
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'requests', stat: 'count', filter: { routes: [route] }, groupBy: 'status' }],
  chart: 'bar',
});

const jobDetail = <M>(h: Html.H<M>, view: PartDetail<M>, node: MapNode) => {
  const { figures } = view;
  const [firing, issues] = firingFirst(figures.issues.get(node.id) ?? []);
  const began = firing.flatMap(({ firstSeen }) => (firstSeen === undefined ? [] : [Date.parse(firstSeen)]));
  const { kind, name } = parseNodeId(node.id)!;
  const job = figures.jobs?.get(node.id);
  const runs = job === undefined ? 0 : job.ok + job.error;
  const schedule = kind === 'cron' ? figures.schedules.get(name) : undefined;
  const queue = kind === 'queue' ? view.manifest?.queues[name] : undefined;
  return [
    ...firing.map((issue) => Firing(h, view, issue)),
    Figures(h, [
      { label: runs === 1 ? 'Run' : 'Runs', value: figures.jobs === undefined ? none : fmtNum(runs) },
      {
        label: 'Failed',
        value: figures.jobs === undefined ? none : fmtNum(job?.error ?? 0),
        tone: (job?.error ?? 0) > 0 ? 'bad' : undefined,
      },
      { label: 'p95', value: fmtMs(job?.p95) },
    ]),
    Part(h, 'Runs', undefined, [
      chart(
        h,
        view,
        node.id,
        {
          kind: 'metrics',
          queries: [
            { id: 'a', metric: 'jobs', stat: 'count', filter: { jobs: [node.id] }, groupBy: 'outcome' },
          ],
          chart: 'bar',
        },
        'No runs in this range',
        began.length === 0 ? undefined : Math.min(...began),
      ),
    ]),
    Issues(h, view, issues),
    schedule === undefined && queue === undefined
      ? null
      : Part(h, schedule === undefined ? 'Settings' : 'Schedule', undefined, [
          KeyValues(h, [
            ['Runs at', schedule === undefined ? null : h.span.class('mono').children(schedule)],
            ['Last run', schedule === undefined || job?.lastRun === undefined ? null : relTime(job.lastRun)],
            ['Attempts', queue === undefined ? null : String(queue.maxAttempts)],
          ]),
        ]),
    Calls(h, view, kind === 'event' ? 'Published by' : 'Sent by', into(view, node.id), 'from'),
    Calls(h, view, 'Calls', outOf(view, node.id), 'to'),
  ];
};

const collectionDetail = <M>(h: Html.H<M>, view: PartDetail<M>, node: MapNode) => {
  const { figures } = view;
  const { name } = parseNodeId(node.id)!;
  const read = view.collections?.collections.find((each) => each.name === name);
  const callers = into(view, node.id);
  const average = averageOf(callers);
  const operations = operationsOf(callers);
  const incomplete = figures.incomplete.get(node.id);
  const definition = read?.definition;
  const approx = read?.size?.exact === false ? '~' : '';
  return [
    Figures(h, [
      {
        label: 'Documents',
        value: read?.size === undefined ? none : `${approx}${fmtNum(read.size.documents)}`,
        title:
          read?.size === undefined
            ? undefined
            : `${approx === '' ? '' : 'About '}${read.size.documents.toLocaleString('en')}`,
      },
      { label: 'Size', value: read?.size === undefined ? none : `${approx}${fmtBytes(read.size.bytes)}` },
      { label: 'A call takes', value: fmtMs(average), title: 'On average' },
    ]),
    incomplete === undefined
      ? null
      : h.p
          .key('incomplete')
          .class('map-alert')
          .children(
            h.span.class('dot').attr('data-tone', 'warn'),
            h.span.children(
              h.span.class('mono').children(incomplete.name),
              incomplete.documents > 1
                ? ` and ${plural(incomplete.documents - 1, 'more', 'more')} have no `
                : ' has no ',
              h.span.class('mono').children(incomplete.fields.join(', ')),
              incomplete.fields.length === 1 ? ', a required field.' : ', which are required.',
            ),
          ),
    Issues(h, view, figures.issues.get(node.id) ?? []),
    operations.length === 0 ? null : Part(h, 'Operations', undefined, [Shares(h, operations)]),
    Calls(h, view, 'Callers', callers, 'from'),
    definition === undefined
      ? null
      : Part(h, 'Keys', undefined, [
          KeyValues(h, [
            ['Key', h.span.class('mono').children([...definition.partition, ...definition.sort].join(' / '))],
            ...definition.indexes.map(
              (index) =>
                [
                  `Index ${index.name}`,
                  h.span.class('mono').children([...index.partition, ...index.sort].join(' / ')),
                ] as const,
            ),
            [
              'Expires at',
              definition.ttl === undefined ? null : h.span.class('mono').children(definition.ttl),
            ],
          ]),
        ]),
  ];
};

const operationsOf = (wires: ReadonlyArray<MapWire>) => {
  const counts = new Map<string, number>();
  for (const wire of wires)
    for (const use of wire.uses)
      counts.set(MODE_WORDS[use.mode], (counts.get(MODE_WORDS[use.mode]) ?? 0) + use.calls);
  return [...counts]
    .toSorted((a, b) => b[1] - a[1])
    .map(([name, value]) => ({ key: name, name, value, figure: fmtNum(value) }));
};

const storeDetail = <M>(h: Html.H<M>, view: PartDetail<M>, node: MapNode) => {
  const { figures } = view;
  const { name } = parseNodeId(node.id)!;
  const store = view.usage?.stores.find((each) => each.store === name);
  const served = figures.edge?.stores.find((each) => each.store === name);
  const options = view.manifest?.storageOptions[name];
  const callers = into(view, node.id);
  const counted = store?.total.exact === false ? '+' : '';
  return [
    Figures(h, [
      { label: 'Files', value: store === undefined ? none : `${fmtNum(store.total.files)}${counted}` },
      { label: 'Size', value: store === undefined ? none : `${fmtBytes(store.total.bytes)}${counted}` },
      options?.public && served !== undefined && served.requests > 0
        ? { label: 'Cache hit', value: fmtPct(served.hits / served.requests) }
        : { label: 'A call takes', value: fmtMs(averageOf(callers)), title: 'On average' },
    ]),
    Issues(h, view, figures.issues.get(node.id) ?? []),
    store === undefined || store.folders.length === 0
      ? null
      : Part(h, 'Folders', undefined, [
          Shares(
            h,
            store.folders.slice(0, 6).map((folder) => ({
              key: folder.prefix,
              name: folder.prefix === '' ? 'no folder' : folder.prefix,
              value: folder.bytes,
              figure: fmtBytes(folder.bytes),
            })),
          ),
        ]),
    Calls(h, view, 'Writers and readers', callers, 'from'),
    options === undefined
      ? null
      : Part(h, 'Access', undefined, [
          h.p
            .class('map-note')
            .children(
              options.public
                ? 'Public: the edge serves its files to anyone with their address.'
                : 'Private: its files are read through signed links.',
              options.expireAfterDays === undefined
                ? null
                : ` Files are deleted ${plural(options.expireAfterDays, 'day')} after they’re written.`,
            ),
        ]),
  ];
};

/** A channel, the app's email, or a host it calls: what was called, how often and who by. */
const calledDetail = <M>(h: Html.H<M>, view: PartDetail<M>, node: MapNode) => {
  const { figures, graph } = view;
  const callers = into(view, node.id);
  const calls = callers.reduce((n, wire) => n + wire.calls, 0);
  const errors = callers.reduce((n, wire) => n + wire.errors, 0);
  const failing = callers.some(isFailing);
  const answers = new Map<string, number>();
  for (const wire of callers)
    for (const use of wire.uses)
      for (const [status, n] of Object.entries(use.status ?? {}))
        answers.set(status, (answers.get(status) ?? 0) + n);
  return [
    Figures(h, [
      {
        label: node.type === 'email' ? 'Sent' : node.type === 'channel' ? 'Published' : 'Fetches',
        value: fmtNum(calls),
      },
      { label: 'Failed', value: fmtNum(errors), tone: failing ? 'bad' : undefined },
      { label: 'A call takes', value: fmtMs(averageOf(callers)), title: 'On average' },
    ]),
    Issues(h, view, figures.issues.get(node.id) ?? []),
    answers.size === 0
      ? null
      : Part(h, 'Error answers', undefined, [
          Shares(
            h,
            [...answers]
              .toSorted((a, b) => b[1] - a[1])
              .map(([status, n]) => ({ key: status, name: status, value: n, figure: fmtNum(n) })),
          ),
        ]),
    node.id === OTHER_HOSTS && graph.foldedHosts.length > 0
      ? Part(h, 'Hosts', undefined, [
          Rows(
            h,
            graph.foldedHosts.map((id) => ({
              key: id,
              name: nodeWords(id).name,
              figure: plural(
                (view.uses?.uses ?? []).reduce((n, use) => (use.to === id ? n + use.calls : n), 0),
                'call',
              ),
            })),
          ),
        ])
      : null,
    Calls(
      h,
      view,
      node.type === 'host' ? 'Called by' : node.type === 'email' ? 'Sent by' : 'Published by',
      callers,
      'from',
    ),
  ];
};

/** The most bars the inspector has room for: more, and the chart would join some, with its title naming one. */
const INSPECTOR_BARS = 40;

/** A wire's calls over time, as its chart's points. */
const callPoints = (read: UsesResponse, over: ReturnType<typeof callBuckets>) => {
  const rows = read.buckets ?? [];
  const all = over.values(rows, (row) => row.reads + row.writes);
  const failed = over.values(rows, (row) => row.failed ?? 0);
  return over.timestamps.map((t, i) => ({
    ts: new Date(t).toISOString(),
    ok: all[i]! - failed[i]!,
    failed: failed[i]!,
  }));
};

const wireDetail = <M>(h: Html.H<M>, view: PartDetail<M>, wire: MapWire) => {
  const { figures } = view;
  const takes = wire.to === SERVER ? figures.latency?.p50 : averageOf([wire]);
  const failing = isFailing(wire);
  const said = wire.errors > 0 ? statusWords([wire]) : undefined;
  const end = (id: string) => (id === EDGE ? undefined : figures.issues.get(id === SERVER ? 'route' : id));
  // Its ends' issues are about these calls only when these are what fails.
  const issues = failing ? [...(end(wire.from) ?? []), ...(end(wire.to) ?? [])] : [];
  const read = AsyncResult.isSuccess(view.calls) ? view.calls.value : undefined;
  const over = read && callBuckets(read, resolutionOf(view.here.time, INSPECTOR_BARS));
  return [
    Figures(h, [
      { label: 'Calls', value: fmtNum(wire.calls), title: callRate(wire, figures) },
      ...(wire.hits !== undefined
        ? [{ label: 'Cache hit', value: fmtPct(wire.hits / wire.calls) }]
        : takes === undefined
          ? []
          : [
              {
                label: 'A call takes',
                value: fmtMs(takes),
                title: wire.to === SERVER ? 'The median' : 'On average',
              },
            ]),
      { label: 'Failed', value: fmtNum(wire.errors), tone: failing ? 'bad' : undefined },
    ]),
    said === undefined
      ? null
      : h.p
          .key('failing')
          .class('map-alert')
          .children(
            h.span.class('dot').attr('data-tone', failing ? 'bad' : 'warn'),
            h.span.children(
              h.b.children(`${fmtPct(wire.errors / wire.calls)} of these calls failed`),
              wire.uses.some((use) => Object.keys(use.status ?? {}).length > 0) ? `: ${said}.` : '.',
            ),
          ),
    isOwnCalls(wire)
      ? Part(h, 'Calls', over && `per ${bucketWord(over.res)}`, [
          read === undefined || over === undefined
            ? AsyncResult.isFailure(view.calls)
              ? ErrorState(h, {
                  key: 'calls',
                  props: { title: 'Couldn’t load the calls', failure: failureOf(view.calls), inline: true },
                })
              : Skeleton(h, 'map-chart-wait')
            : PointsChart(h, {
                points: callPoints(read, over),
                res: over.res,
                titled: true,
                series: [
                  { key: 'ok', label: 'Answered', color: 'var(--s2xx)' },
                  { key: 'failed', label: 'Failed', color: 'var(--s5xx)' },
                ],
                unit: 'count',
                height: 120,
                ariaLabel: `Calls from ${nameOf(wire.from)} to ${nameOf(wire.to)}, by ${bucketWord(over.res)}`,
                empty: 'No calls in this range',
                time: view.here.time,
                window: view.window,
                now: view.now,
                utc: view.utc,
              }),
        ])
      : null,
    wire.uses.length > 1 ? Part(h, 'Operations', undefined, [Shares(h, operationsOf([wire]))]) : null,
    Part(h, 'Between', undefined, [
      h.ul.class('map-calls').children(
        (
          [
            ['From', wire.from],
            ['To', wire.to],
          ] as const
        ).map(([label, id]) =>
          h.li.key(label).children(
            PartLink(h, view, id)
              .attr('data-item', undefined)
              .children(
                Icon(h, iconOf(view, id), 's'),
                h.span
                  .class('map-call-who')
                  .children(
                    h.span
                      .class(
                        'map-call-name',
                        parseNodeId(id)?.name !== undefined && parseNodeId(id)?.name !== '' && 'mono',
                      )
                      .children(nameOf(id)),
                  ),
                h.span.class('t-secondary').children(label),
              ),
          ),
        ),
      ),
    ]),
    Issues(h, view, issues),
  ];
};
const iconOf = <M>(view: PartDetail<M>, id: string): IconName =>
  [...view.graph.nodes, ...view.graph.routes].find((node) => node.id === id)?.icon ?? 'server';

/** What the inspector holds for the selection. */
/** The body while the map is read: three figures and what follows them. */
export const DetailLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('map-detail')
    .attr('aria-busy', 'true')
    .children(
      h.div
        .class('map-ifigs')
        .children(
          [0, 1, 2].map((i) =>
            h.div
              .key(String(i))
              .children(
                h.div.class('py-1').children(Skeleton(h, 'h-2.5 w-14')),
                h.div.class('py-1.5').children(Skeleton(h, 'h-4 w-16')),
              ),
          ),
        ),
      h.section.class('insp-section grid gap-3').children(Skeleton(h, 'h-2.5 w-16'), Skeleton(h, 'h-30')),
    );

export const DetailBody = <M>(
  h: Html.H<M>,
  view: PartDetail<M>,
  node: MapNode | undefined,
  wire: MapWire | undefined,
) =>
  h.div
    .class('map-detail')
    .children(
      wire !== undefined
        ? wireDetail(h, view, wire)
        : node === undefined
          ? h.p
              .class('map-note')
              .children('The map has no part by that name in this range. It may be on another stage.')
          : node.id === VISITORS
            ? visitorsDetail(h, view)
            : node.id === EDGE
              ? edgeDetail(h, view)
              : node.id === SERVER
                ? serverDetail(h, view)
                : node.type === 'route'
                  ? routeDetail(h, view, node)
                  : node.type === 'job'
                    ? jobDetail(h, view, node)
                    : node.type === 'collection'
                      ? collectionDetail(h, view, node)
                      : node.type === 'store'
                        ? storeDetail(h, view, node)
                        : calledDetail(h, view, node),
    );

/** Under it, the pages that own what it shows. */
export const DetailFoot = <M>(
  h: Html.H<M>,
  view: PartDetail<M>,
  node: MapNode | undefined,
  wire: MapWire | undefined,
): ReadonlyArray<View.Content<M>> | null => {
  const { app, here } = view;
  const to = (label: string, href: string) =>
    h.a
      .key(label)
      .class('btn')
      .attrs({ href, 'data-size': 's' })
      .children(label, Icon(h, 'arrow-right', 's'));
  if (wire !== undefined) {
    const kind = parseNodeId(wire.from)?.kind;
    const outcome = wire.errors > 0 ? { outcome: 'error' as const } : {};
    return kind === 'route' && wire.from !== MORE_ROUTES
      ? [
          to(
            'Requests in Logs',
            logsHref(app, here, { f: { routes: [parseNodeId(wire.from)!.name], ...outcome } }),
          ),
        ]
      : kind === 'queue' || kind === 'event' || kind === 'cron' || kind === 'invoke'
        ? [to('Runs in Logs', logsHref(app, here, { f: { kind: 'job', jobs: [wire.from], ...outcome } }))]
        : [to('Requests in Logs', logsHref(app, here, { f: { kind: 'req', ...outcome } }))];
  }
  if (node === undefined) return null;
  switch (node.type) {
    case 'visitors':
      return view.manifest?.analytics === undefined
        ? null
        : [
            to('Open in Traffic', pageHref(app, 'Traffic', here)),
            to('Sessions', pageHref(app, 'Sessions', here)),
          ];
    case 'edge':
      return [
        to('Domains', settingsHref(app, here, 'domains')),
        to('Access', settingsHref(app, here, 'access')),
      ];
    case 'server':
      return [to('Open in Logs', pageHref(app, 'Logs', here)), to('Metrics', metricsHref(app, here))];
    case 'route':
      return node.id === MORE_ROUTES
        ? [to('Open in Logs', pageHref(app, 'Logs', here))]
        : [
            to('Open in Logs', nodeHref(app, here, node.id)!),
            to('Metrics', metricsHref(app, here, routeRequests(parseNodeId(node.id)!.name))),
          ];
    case 'job':
      return [
        to('Open in Jobs', nodeHref(app, here, node.id)!),
        to('Runs in Logs', logsHref(app, here, { f: { kind: 'job', jobs: [node.id] } })),
      ];
    case 'collection':
      return [to('Open in Database', nodeHref(app, here, node.id)!)];
    case 'store':
      return [to('Open in Storage', storeHref(app, here, parseNodeId(node.id)!.name))];
    case 'channel':
      return [to('Open in Realtime', nodeHref(app, here, node.id)!)];
    case 'email':
      return [to('Open in Email', pageHref(app, 'Email', here))];
    case 'host':
    default:
      return null;
  }
};

/** What to add for a part the config doesn't have. */
export const UndeclaredBody = <M>(h: Html.H<M>, app: string, stage: string, part: Undeclared) =>
  h.div.class('map-detail').children(
    h.p
      .key('lede')
      .class('map-lede')
      .children(
        ...WithCode(
          h,
          `${app} doesn’t declare ${part.noun} on ${stage}. Add this to \`plat.config.ts\`, and each stage has it from its next deploy.`,
        ),
      ),
    h.div
      .key('config')
      .class('map-config')
      .children(
        Code(h, { text: part.config, language: 'ts', label: 'plat.config.ts' }),
        CopyButton(h, { key: 'copy', props: { text: part.config, what: 'the config', size: 'xs' } }),
      ),
    Part(h, 'What it adds', undefined, [h.p.class('map-note').children(part.adds)]),
  );
