/**
 * What an app costs: this month against the last by AWS service, the bill
 * shared out to the nodes of the stage's map, and what its servers would cost
 * a month in each compute mode (the chooser's daily estimate, and how far
 * along a switch is).
 */
import '../../../styles/cost.css';
import type { CostResponse, StageCompute } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Head, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  EDGE,
  monthCost,
  movedMost,
  type MonthCost,
  type NodeCost,
  type NodeWork,
  OTHER_COLOR,
  serviceColors,
  serviceWords,
  TELEMETRY,
} from '#domain/cost';
import { COMPUTE_LABEL } from '#domain/deployments';
import { type ApiFailure, failureOf } from '#domain/errors';
import { costFormat, fmtBytes, fmtMs, fmtNum, fmtUsd, fmtUsdEstimate, plural, relTime } from '#domain/format';
import { nodeWords } from '#domain/nodes';
import { neverDeployed } from '#domain/status';
import type { IconName } from '#ui/icons';
import { DailyCostChart } from '../../../charts/DailyCostChart.ts';
import { ChartSkeleton } from '../../../charts/Legend.ts';
import { NothingLive } from '../../../features/app/NothingLive.ts';
import {
  type Here,
  hereOf,
  logsHref,
  mapHref,
  nodeHref,
  pageHref,
  pageTitle,
  stageOf,
} from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { CostLive, GetCost } from '../../../queries/cost.ts';
import { GetNodeCosts, NodeCostsLive } from '../../../queries/nodeCosts.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { heldHeight, HoldsHeights } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Icon } from '../../../ui/Icon.ts';
import { type Figure, Kpis } from '../../../ui/Kpis.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, Panel, QuietLink, Section, Skeleton } from '../../../ui/parts.ts';
import { LinkRow, RowName } from '../../../ui/rows.ts';
import { Term } from '../../../ui/Term.ts';

const CostRoute = AppRoute.subset(['Cost']);

/** The days the chart draws: the month so far and enough of the last to compare. */
const CHART_DAYS = 30;
const CHART_HEIGHT = 168;
/** The services the chart stacks by name; the rest are Other. */
const NAMED = 4;
const OTHER = 'Other';

const CostMessage = UiSchema.TaggedEnum({ ToggledService: { name: Schema.String } });

export const CostPage = Html.component({
  name: 'CostPage',
  props: Schema.Struct({ route: CostRoute }),
  model: Schema.Struct({
    /** Services left out of the chart, by the name the legend gives them. */
    hidden: Schema.Array(Schema.String),
  }),
  message: CostMessage,
  queries: {
    cost: { query: GetCost, args: ({ props }) => ({ app: props.route.params.app }) },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    nodes: {
      query: GetNodeCosts,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      // Another stage's nodes aren't this one's.
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => ({ hidden: [] }),
    update: {
      ToggledService: ($, { name }) =>
        $.evolve({
          hidden: (hidden) =>
            hidden.includes(name) ? hidden.filter((each) => each !== name) : [...hidden, name],
        }),
    },
    head: ({ props }) => [Head.title(pageTitle('Cost', props.route))],
    view: (h, model) => {
      const { route } = h.props;
      const app = route.params.app;
      const result = h.queries.cost;
      const failure = failureOf(result);
      if (!AsyncResult.isSuccess(result) && failure !== undefined) {
        return Page(h, {
          title: 'Cost',
          children: ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load the cost', failure } }),
        });
      }
      const cost = AsyncResult.isSuccess(result) ? result.value : undefined;
      const now = Date.now();
      const month = monthCost(cost?.days ?? [], now);
      const parts = cost === undefined ? undefined : partsOf(cost);
      const held = `${app}/${stageOf(route)}/cost`;
      const compute = cost?.compute ?? [];
      if (cost !== undefined && cost.days.length === 0 && compute.length === 0)
        return Page(h, {
          title: 'Cost',
          children: [
            AsyncResult.isSuccess(h.queries.summary) && neverDeployed(h.queries.summary.value)
              ? NothingLive(h, route)
              : EmptyState(h, {
                  icon: 'coins',
                  title: 'No cost recorded yet',
                  children: ['Costs come from the AWS bill, which is a day behind.'],
                }),
          ],
        });
      return Page(h, {
        title: 'Cost',
        children: [
          h.div.class('cost-page').children(
            Panel(h, {
              title: `${month.name} so far`,
              note: [
                `${shortDate(month.start)} to ${shortDate(now)}, UTC`,
                month.before === undefined
                  ? null
                  : h.span.class('max-md:hidden').children(` · compared with ${month.before.name}`),
              ],
              flush: true,
              children: [
                Kpis(h, {
                  label: `${month.name} so far`,
                  figures: figuresOf<typeof CostMessage.Type>(
                    cost === undefined ? undefined : month,
                    month.name,
                  ),
                }),
                h.div
                  .class('cost-chart')
                  .onMount(HoldsHeights({ key: `${held}/chart` }))
                  .style({ minHeight: cost === undefined ? heldHeight(`${held}/chart`) : undefined })
                  .children(
                    cost === undefined
                      ? ChartSkeleton(h, CHART_HEIGHT)
                      : chart(h, app, cost, parts, model.hidden),
                    cost === undefined ? h.div.class('cost-legend').children(legendLoading(h)) : null,
                    parts === undefined || parts.length < 2
                      ? null
                      : legend(h, parts, costFormat(cost?.monthToDateUsd ?? 0), model.hidden),
                    cost === undefined ? null : change(h, cost, month, now),
                  ),
              ],
            }),
            cost !== undefined && parts === undefined
              ? null
              : Section(h, {
                  title: 'By resource',
                  note: `from the AWS bill, every stage · ${month.name} so far`,
                  children: [
                    parts === undefined
                      ? tableLoading(h, `${held}/resources`, 5, resourceColumns(month.name))
                      : resources(h, parts, costFormat(cost?.monthToDateUsd ?? 0), month.name).onMount(
                          HoldsHeights({ key: `${held}/resources` }),
                        ),
                  ],
                }),
            cost !== undefined && parts === undefined
              ? null
              : Section(h, {
                  title: 'By part of the map',
                  note: [
                    h.span.children(`an estimate from ${stageOf(route)}’s traces · ${month.name} so far`),
                    HelpTip(h, {
                      key: 'nodes-help',
                      props: {
                        label: 'How a part’s cost is estimated',
                        text: 'AWS bills a service, not a route or a job. Each service’s bill is shared out by what the parts did in the last 24 hours: Lambda by server time, DynamoDB and S3 by reads, writes and storage. The map’s cost lens shows the same figures.',
                      },
                    }),
                  ],
                  end: [QuietLink(h, mapHref(app, hereOf(route), { lens: 'cost' }), 'Map')],
                  children: [
                    AsyncResult.isSuccess(h.queries.nodes)
                      ? nodes(h, app, hereOf(route), h.queries.nodes.value, month.name).onMount(
                          HoldsHeights({ key: `${held}/nodes` }),
                        )
                      : AsyncResult.isInitial(h.queries.nodes)
                        ? tableLoading(h, `${held}/nodes`, 8, nodeColumns(month.name))
                        : nodesFailed(h, failureOf(h.queries.nodes)),
                  ],
                }),
            compute.length === 0 ? null : computeSection(h, compute),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide([CostLive, NodeCostsLive]));

const shortDate = (ms: number) =>
  new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(ms);

/** `−$0.04`, with a real minus. */
const signed = (value: number, text: string) => `${value < 0 ? '−' : '+'}${text}`;

/** The month's figures; undefined while they're read. */
const figuresOf = <M>(month: MonthCost | undefined, name: string): ReadonlyArray<Figure<M>> => {
  const before = month?.before;
  const vs = before === undefined ? undefined : `vs ${before.name}`;
  const against = (value: string | undefined) => (vs === undefined ? undefined : value);
  // Against a month the bill has in part, only a day compares with a day.
  const forecast =
    month?.forecast !== undefined && before?.whole && before.usd > 0
      ? (month.forecast - before.usd) / before.usd
      : undefined;
  const daily = month?.rate !== undefined && before !== undefined ? month.rate - before.perDay : undefined;
  return [
    {
      key: 'spent',
      label: 'Spent',
      value: month === undefined ? undefined : fmtUsd(month.spent),
      note: month === undefined ? undefined : `${month.counted} of ${month.days} days`,
    },
    {
      key: 'forecast',
      label: `${name} forecast`,
      value: month === undefined ? undefined : fmtUsd(month.forecast),
      note: against(
        forecast === undefined
          ? undefined
          : Math.abs(forecast) < 0.005
            ? `The same as ${before?.name}`
            : `${signed(forecast, `${Math.round(Math.abs(forecast) * 100)}%`)} ${vs}`,
      ),
    },
    {
      key: 'day',
      label: 'A day now',
      value: month === undefined ? undefined : fmtUsd(month.rate),
      note: against(
        daily === undefined
          ? undefined
          : Math.abs(daily) < 0.005
            ? `The same as ${before?.name}`
            : `${signed(daily, fmtUsd(Math.abs(daily)))} ${vs}`,
      ),
      title: 'The average of the last 7 whole days',
    },
    ...(month !== undefined && before === undefined
      ? []
      : [
          {
            key: 'before',
            label: before?.name ?? 'Last month',
            value: before === undefined ? undefined : fmtUsd(before.usd),
            note:
              before === undefined
                ? undefined
                : `${fmtUsd(before.perDay)} a day${before.whole ? '' : `, since ${shortDate(Date.parse(before.since))}`}`,
          },
        ]),
  ];
};

/** A part of the bill as the chart and the tables draw it. */
interface Part {
  readonly name: string;
  readonly what: string | undefined;
  readonly color: string;
  /** Of the month so far. */
  readonly usd: number;
  readonly days: ReadonlyArray<number>;
  /** The services folded into Other. */
  readonly of: ReadonlyArray<{
    readonly name: string;
    readonly what: string | undefined;
    readonly usd: number;
  }>;
}

/**
 * The bill's parts, the largest first and the small ones as Other; undefined when it isn't split by service.
 */
const partsOf = (cost: CostResponse): ReadonlyArray<Part> | undefined => {
  if (cost.services === undefined || cost.services.length === 0) return undefined;
  const services = cost.services.map((s) => ({ ...serviceWords(s.service), ...s }));
  // One alone past the named four isn't worth folding.
  const named = services.length <= NAMED + 1 ? services : services.slice(0, NAMED);
  const rest = services.slice(named.length);
  const colors = serviceColors(named.map((s) => s.name));
  return [
    ...named.map((s, i) => ({
      name: s.name,
      what: s.what,
      color: colors[i]!,
      usd: s.monthToDateUsd,
      days: s.usd,
      of: [],
    })),
    ...(rest.length === 0
      ? []
      : [
          {
            name: OTHER,
            what: undefined,
            color: OTHER_COLOR,
            usd: rest.reduce((n, s) => n + s.monthToDateUsd, 0),
            days: cost.days.map((_, i) => rest.reduce((n, s) => n + (s.usd[i] ?? 0), 0)),
            of: rest.map((s) => ({ name: s.name, what: s.what, usd: s.monthToDateUsd })),
          },
        ]),
  ];
};

const chart = <M>(
  h: Html.H<M>,
  app: string,
  cost: CostResponse,
  parts: ReadonlyArray<Part> | undefined,
  hidden: ReadonlyArray<string>,
) => {
  const from = Math.max(0, cost.days.length - CHART_DAYS);
  const dates = cost.days.slice(from);
  const shown = parts?.filter((part) => !hidden.includes(part.name));
  if (shown !== undefined && shown.length === 0 && dates.length > 0)
    return h.div
      .class('cost-empty')
      .style({ height: `${CHART_HEIGHT}px` })
      .children('Every resource is hidden. Pick one in the legend.');
  return DailyCostChart(h, {
    series:
      shown === undefined
        ? [{ key: 'usd', label: 'Cost', color: 'var(--chart-1)', days: dates }]
        : shown.map((part) => ({
            key: part.name,
            label: part.name,
            color: part.color,
            days: dates.map((d, i) => ({ date: d.date, usd: part.days[from + i] ?? 0 })),
          })),
    ariaLabel: `${app} cost per day${shown === undefined ? '' : ` by service: ${shown.map((s) => s.name).join(', ')}`}`,
    height: CHART_HEIGHT,
  });
};

const legendLoading = <M>(h: Html.H<M>) =>
  Array.from({ length: 4 }, (_, i) =>
    h.span.key(String(i)).class('cost-key').children(Skeleton(h, 'h-2 w-24')),
  );

/** The chart's parts and what each came to; a press leaves one out of the chart, or puts it back. */
const legend = (
  h: Html.H<typeof CostMessage.Type>,
  parts: ReadonlyArray<Part>,
  usd: (value: number) => string,
  hidden: ReadonlyArray<string>,
) =>
  h.div
    .class('cost-legend')
    .attrs({ role: 'group', 'aria-label': 'Services in the chart' })
    .children(
      parts.map((part) => {
        const shown = !hidden.includes(part.name);
        return h.button
          .key(part.name)
          .class('cost-key')
          .attrs({
            type: 'button',
            'aria-pressed': shown ? 'true' : 'false',
            title: `${shown ? 'Hide' : 'Show'} ${part.name}`,
          })
          .on('click', CostMessage.ToggledService({ name: part.name }))
          .children(
            h.span.class('cost-swatch').attr('aria-hidden', 'true').style({ '--swatch': part.color }),
            h.span.children(part.name),
            h.span.class('t-secondary tabular').children(usd(part.usd)),
          );
      }),
    );

/** Which service made most of the change from last month, when one did. */
const change = <M>(h: Html.H<M>, cost: CostResponse, month: MonthCost, now: number) => {
  const moved = movedMost(cost, now);
  if (moved === undefined || month.before === undefined) return null;
  const usd = costFormat(Math.max(moved.now, moved.before));
  return h.p
    .class('cost-change')
    .children(
      `${serviceWords(moved.service).name} costs ${usd(moved.now)} a day in ${month.name}, ${
        moved.now < moved.before ? 'down' : 'up'
      } from ${usd(moved.before)} in ${month.before.name}. That is most of the difference between the two.`,
    );
};

/** A share of the month: a bar on the table's own scale (its largest row fills it), and the percent. */
const share = <M>(h: Html.H<M>, usd: number, most: number, total: number) => {
  const of = total === 0 ? 0 : usd / total;
  return h.td.class('cost-share').children(
    h.span
      .class('cost-bar')
      .attr('aria-hidden', 'true')
      .children(h.span.style({ width: `${most === 0 ? 0 : Math.max(1, (usd / most) * 100)}%` })),
    h.span.class('cost-percent').children(of > 0 && of < 0.005 ? '<1%' : `${Math.round(of * 100)}%`),
  );
};

type Columns = readonly [name: string, detail: string, month: string];
const resourceColumns = (month: string): Columns => ['Resource', 'What it bills', month];
const nodeColumns = (month: string): Columns => ['Part', 'Last 24 hours', month];

const costHead = <M>(h: Html.H<M>, columns: Columns) =>
  h.thead.children(
    h.tr.children(
      h.th.class('cost-name').attr('scope', 'col').children(columns[0]),
      h.th.class('cost-detail').attr('scope', 'col').children(columns[1]),
      h.th.class('cost-usd').attrs({ scope: 'col', 'data-numeric': '' }).children(columns[2]),
      h.th.class('cost-share').attr('scope', 'col').children('Share'),
    ),
  );

const costTable = <M, B extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly columns: Columns;
    readonly rows: B;
    readonly foot?: string | undefined;
  },
) =>
  h.div
    .class('table-frame')
    .children(
      h.table
        .class('tbl cost-table')
        .attr('aria-label', options.label)
        .children(costHead(h, options.columns), h.tbody.children(options.rows)),
      options.foot === undefined ? null : h.div.class('index-foot cost-foot').children(options.foot),
    );

const resources = <M>(
  h: Html.H<M>,
  parts: ReadonlyArray<Part>,
  usd: (value: number) => string,
  month: string,
) => {
  const total = parts.reduce((n, part) => n + part.usd, 0);
  const most = Math.max(0, ...parts.map((part) => part.usd));
  const row = (
    part: Omit<Part, 'days' | 'color' | 'of'> & { readonly color?: string; readonly count?: number },
  ) =>
    h.tr
      .key(part.name)
      .attr('data-sub', part.color === undefined ? '' : undefined)
      .children(
        h.td.children(
          h.span
            .class('cost-label')
            .children(
              part.color === undefined
                ? null
                : h.span.class('cost-swatch').attr('aria-hidden', 'true').style({ '--swatch': part.color }),
              part.name,
              part.count === undefined ? null : h.span.class('t-secondary').children(String(part.count)),
            ),
        ),
        h.td.class('cost-detail').children(part.what ?? ''),
        h.td.attr('data-numeric', '').children(usd(part.usd)),
        share(h, part.usd, most, total),
      );
  return costTable(h, {
    label: 'Cost by resource',
    columns: resourceColumns(month),
    rows: parts.flatMap((part) => [
      row(
        part.of.length === 0
          ? part
          : { ...part, count: part.of.length, what: listOf(part.of.map((each) => each.name)) },
      ),
      ...part.of.map((each) => row(each)),
    ]),
    foot: 'What every app shares (the router, its tables and buckets) counts under Platform.',
  });
};

/** "Firehose and CloudWatch", "SQS, KMS and Route 53". */
const listOf = (names: ReadonlyArray<string>): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

const GROUPS: ReadonlyArray<{
  readonly name: string;
  readonly icon: IconName;
  readonly kinds: ReadonlyArray<string>;
}> = [
  { name: 'Edge', icon: 'globe', kinds: [EDGE] },
  { name: 'Server', icon: 'server', kinds: ['route'] },
  { name: 'Jobs', icon: 'list-checks', kinds: ['queue', 'event', 'cron', 'invoke'] },
  { name: 'Data', icon: 'database', kinds: ['collection', 'store'] },
  { name: 'Realtime', icon: 'radio-tower', kinds: ['channel'] },
  { name: 'Email', icon: 'mail', kinds: ['email'] },
  { name: 'Telemetry', icon: 'logs', kinds: [TELEMETRY] },
];

/** What a node did over the last day, as its row says it. */
const driverOf = (work: NodeWork | undefined): string => {
  if (work === undefined) return '';
  const p95 = work.p95 === undefined ? undefined : `p95 ${fmtMs(work.p95)}`;
  const some = (n: number | undefined, one: string, many?: string) =>
    n === undefined || n === 0 ? undefined : plural(n, one, many);
  const said =
    work.requests !== undefined
      ? [plural(work.requests, 'request'), p95]
      : work.runs !== undefined
        ? [plural(work.runs, 'run'), p95, work.failed ? `${fmtNum(work.failed)} failed` : undefined]
        : work.sent !== undefined
          ? [plural(work.sent, work.id === 'email' ? 'message' : 'publish request')]
          : [
              work.bytes === undefined ? undefined : fmtBytes(work.bytes),
              some(work.reads, 'read'),
              some(work.writes, 'write'),
            ];
  return said.filter((part) => part !== undefined).join(' · ');
};

const nodes = <M>(
  h: Html.H<M>,
  app: AppName,
  here: Here,
  read: {
    readonly nodes: ReadonlyArray<NodeCost>;
    readonly rest: ReadonlyArray<NodeCost>;
    readonly work: ReadonlyArray<NodeWork>;
  },
  month: string,
) => {
  const work = new Map(read.work.map((w) => [w.id, w]));
  const total = [...read.nodes, ...read.rest].reduce((n, node) => n + node.usd, 0);
  const usd = costFormat(total);
  const groups = GROUPS.map((group) => {
    const of = read.nodes.filter((node) => group.kinds.includes(node.id.split(':', 1)[0]!));
    return { ...group, of, usd: of.reduce((n, node) => n + node.usd, 0) };
  }).filter((group) => group.of.length > 0);
  const rest = read.rest.reduce((n, node) => n + node.usd, 0);
  // Groups and their nodes share one scale: the largest group fills the bar.
  const most = Math.max(rest, ...groups.map((group) => group.usd));
  const cells = (node: { readonly usd: number }, detail: string) => [
    h.td.class('cost-detail').children(detail),
    h.td.attr('data-numeric', '').children(usd(node.usd)),
    share(h, node.usd, most, total),
  ];
  // A part of the bill that's one thing by itself: a row of its own, not a group of one.
  const alone: Readonly<Record<string, { readonly what: string; readonly href: string }>> = {
    [EDGE]: { what: 'Requests and data out', href: pageHref(app, 'Traffic', here) },
    [TELEMETRY]: { what: 'Logs and metrics', href: logsHref(app, here) },
  };
  /** A group's name, and beside it how many nodes it has or where the one thing in it is. */
  const heading = (icon: IconName, name: string, beside: number | (typeof alone)[string]) =>
    h.td.children(
      h.span
        .class('cost-label')
        .children(
          Icon(h, icon),
          h.span.class('cost-group-name').children(name),
          typeof beside === 'number'
            ? h.span.class('t-secondary').children(String(beside))
            : h.a.class('link').attrs({ href: beside.href, 'data-plain': '' }).children(beside.what),
        ),
    );
  return costTable(h, {
    label: 'Cost by part',
    columns: nodeColumns(month),
    rows: [
      ...groups.flatMap((group) => {
        const single = alone[group.kinds[0]!];
        if (single !== undefined)
          return [
            h.tr
              .key(group.name)
              .attr('data-group', '')
              .children(heading(group.icon, group.name, single), ...cells(group, '')),
          ];
        return [
          h.tr
            .key(group.name)
            .attr('data-group', '')
            .children(heading(group.icon, group.name, group.of.length), ...cells(group, '')),
          ...group.of.map((node) => {
            const words = nodeWords(node.id);
            const href = nodeHref(app, here, node.id);
            const name = words.plain ? words.name : h.span.class('mono').children(words.name);
            return (href === undefined ? h.tr : LinkRow(h))
              .key(node.id)
              .attr('data-node', '')
              .children(
                h.td.children(
                  h.span
                    .class('cost-label')
                    .children(
                      href === undefined ? h.span.children(name) : RowName(h, href).children(name),
                      words.what === undefined
                        ? null
                        : h.span.class('cost-kind t-secondary').children(words.what),
                    ),
                ),
                ...cells(node, driverOf(work.get(node.id))),
              );
          }),
        ];
      }),
      read.rest.length === 0
        ? null
        : h.tr
            .key('rest')
            .attr('data-group', '')
            .children(
              heading('circle-dashed', 'Not on the map', read.rest.length),
              ...cells({ usd: rest }, listOf(read.rest.map((node) => serviceWords(node.id).name))),
            ),
    ],
  });
};

const nodesFailed = <M>(h: Html.H<M>, failure: ApiFailure | undefined) =>
  h.div.class('table-frame').children(
    ErrorState(h, {
      key: 'nodes-failed',
      props: {
        title: 'Couldn’t load the cost by part',
        inline: true,
        ...(failure === undefined ? {} : { failure }),
      },
    }),
  );

/** A table's room while it's read: as tall as it was last drawn here. */
const tableLoading = <M>(h: Html.H<M>, held: string, rows: number, columns: Columns) =>
  h.div
    .class('table-frame')
    .attr('aria-busy', 'true')
    .style({ minHeight: heldHeight(held) })
    .children(
      h.table
        .class('tbl cost-table')
        .attr('aria-hidden', 'true')
        .children(
          costHead(h, columns),
          h.tbody.children(
            Array.from({ length: rows }, (_, i) =>
              h.tr
                .key(String(i))
                .children(
                  h.td.children(Skeleton(h, ['h-2.5 w-28', 'h-2.5 w-40', 'h-2.5 w-20'][i % 3]!)),
                  h.td.class('cost-detail').children(Skeleton(h, 'h-2.5 w-40')),
                  h.td.children(Skeleton(h, 'ml-auto h-2.5 w-12')),
                  h.td.class('cost-share').children(Skeleton(h, 'h-1 w-20')),
                ),
            ),
          ),
        ),
    );

/** A mode's estimate; the cheaper of the two says so in a badge, not in a coloured figure. */
const estimate = <M>(h: Html.H<M>, usd: number, cheaper: boolean, detail: string) =>
  h.div.children(
    h.div
      .class('flex items-center justify-end gap-2')
      .children(cheaper ? Badge(h, 'Cheaper') : null, `≈ ${fmtUsdEstimate(usd)}`),
    h.div.class('t-small t-secondary').children(detail),
  );

const computeSection = <M>(h: Html.H<M>, stages: ReadonlyArray<StageCompute>) =>
  Section(h, {
    title: 'Server compute, per month',
    note: 'each mode priced daily from the stage’s recent traffic, before the free tier',
    children: [
      h.div.class('table-frame cost-compute').children(
        h.table
          .class('tbl')
          .attr('aria-label', 'Server compute')
          .children(
            h.thead.children(
              h.tr.children(
                h.th.attr('scope', 'col').children('Stage'),
                h.th.attr('scope', 'col').children('Runs in'),
                h.th.attr('scope', 'col').children(h.span.class('mono t-small').children('web.compute')),
                h.th
                  .attrs({ scope: 'col', 'data-numeric': '' })
                  .children(Term(h, { key: 'request', props: { term: 'request' } })),
                h.th
                  .attrs({ scope: 'col', 'data-numeric': '' })
                  .children(Term(h, { key: 'instance', props: { term: 'instance' } })),
                h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Requests a month'),
              ),
            ),
            h.tbody.children(
              stages.map((s) => {
                const e = s.estimate;
                const none = h.span.class('t-secondary').children('—');
                return h.tr.key(s.stage).children(
                  h.td.class('mono').children(s.stage),
                  h.td.children(
                    Badge(h, COMPUTE_LABEL[s.compute]),
                    s.streak === undefined
                      ? null
                      : h.div
                          .class('t-small t-secondary mt-1')
                          .children(
                            `${COMPUTE_LABEL[s.streak.to].toLowerCase()} cheaper, day ${s.streak.days} of 3`,
                          ),
                  ),
                  h.td.class('mono').attr('data-label', 'web.compute').children(s.setting),
                  h.td
                    .attrs({ 'data-numeric': '', 'data-label': 'Request mode' })
                    .children(
                      e === undefined
                        ? none
                        : estimate(
                            h,
                            e.request.monthlyUsd,
                            e.request.monthlyUsd < e.instance.monthlyUsd,
                            `${fmtNum(e.request.coldStartsPerMonth)} cold starts`,
                          ),
                    ),
                  h.td
                    .attrs({ 'data-numeric': '', 'data-label': 'Instance mode' })
                    .children(
                      e === undefined
                        ? none
                        : estimate(
                            h,
                            e.instance.monthlyUsd,
                            e.instance.monthlyUsd < e.request.monthlyUsd,
                            `${fmtNum(e.instance.environmentHoursPerMonth)} environment hours`,
                          ),
                    ),
                  h.td.attrs({ 'data-numeric': '', 'data-label': 'Requests a month' }).children(
                    e === undefined
                      ? none
                      : h.div.children(
                          h.div.children(fmtNum(e.requestsPerMonth)),
                          // When it was priced is the panel's "daily": the age stays in the title, off the
                          // figure.
                          h.div
                            .class('t-small t-secondary')
                            .attr('title', `Estimated ${relTime(e.at)}`)
                            .children(`based on the last ${e.days === 1 ? 'day' : `${e.days} days`}`),
                        ),
                  ),
                );
              }),
            ),
          ),
        h.div
          .class('index-foot cost-foot')
          .children(
            h.span.children(
              'On ',
              h.code.class('mono').children('auto'),
              ', a stage moves to the other mode once it has cost 25% less three days running. Previews always run in request mode.',
            ),
          ),
      ),
    ],
  });
