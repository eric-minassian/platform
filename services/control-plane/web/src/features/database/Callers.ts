/**
 * Who reads and writes a collection, or a store, over the last day: a line from each caller, as wide
 * as it calls often; the reads and the writes by hour; and every caller in a table. It's from the
 * calls the app's SDK counts (`uses.ts` in core), so a stage nothing has called has none; a public
 * store's readers come through the edge too, which counts them for the day.
 */
import '../../styles/data.css';
import { parseNodeId, QUERY_RESOLUTION_MS, type UsesResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Mount } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, plural } from '#domain/format';
import { nodeWords } from '#domain/nodes';
import { callBuckets, countedMinutes } from '#domain/uses';
import { ChartLegend } from '../../charts/Legend.ts';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { Here, logsHref, mapHref, nodeHref } from '../../links.ts';
import { GetUses } from '../../queries/uses.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldHeights, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { NodeName } from '../../ui/NodeName.ts';
import { EmptyState, Panel, QuietLink, Section, Skeleton } from '../../ui/parts.ts';

/** The day it covers, wherever the page's own range stands. */
export const LAST_DAY = { range: '24h', live: 0 } as const;

/** One caller, reading or writing. */
interface Caller {
  readonly from: string;
  readonly writes: boolean;
  readonly calls: number;
  readonly errors: number;
  readonly ms: number;
  /**
   * They're visitors, through the edge: the share of theirs it had in its cache. Their calls aren't timed.
   */
  readonly cached?: number;
}

/** What the edge answered from its cache, in whole percent: 100 only when that was all of it. */
export const cachedShare = ({ requests, hits }: { readonly requests: number; readonly hits: number }) =>
  requests === 0 ? 0 : Math.floor((hits / requests) * 100);

const wordsOf = (caller: Caller): Pick<ReturnType<typeof nodeWords>, 'name' | 'icon' | 'plain'> =>
  caller.cached === undefined ? nodeWords(caller.from) : { name: 'Visitors', icon: 'users', plain: true };

/** Callers a flow draws; the table under it has them all. */
const DRAWN = 8;
const ROW = 58;

export const Callers = Html.component({
  name: 'Callers',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    /** What's called: `collection:items`, `store:covers`. */
    node: Schema.String,
    /** What it holds, under its name in the drawing. */
    facts: Schema.Array(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  // The callers' own component on a page its prefetch renders without the console around it.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    uses: {
      query: GetUses,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: LAST_DAY, node: props.node }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here, node, facts } = h.props;
    const result = h.queries.uses;
    const failure = failureOf(result);
    const { name } = nodeWords(node);
    const held = `callers:${app}/${stage}/${node}`;
    if (!AsyncResult.isSuccess(result))
      return failure === undefined
        ? h.div
            .key('loading')
            .class('db-callers')
            .attr('aria-hidden', 'true')
            .children(
              // The drawing, its reads and writes, and the operations' table.
              (heldHeights(held) ?? [270, 232, 232, 180]).map((height, at) =>
                h.div
                  .key(String(at))
                  .class(at % 3 === 0 && 'db-callers-wide')
                  .style({ height: `${height}px` })
                  .children(Skeleton(h, 'size-full')),
              ),
            )
        : h.div
            .key('failed')
            .class('db-callers')
            .children(
              h.div.class('db-callers-wide').children(
                ErrorState(h, {
                  key: 'failed',
                  props: { title: `Couldn’t load what calls ${name}`, failure, inline: true },
                }),
              ),
            );
    const { uses, sdk } = result.value;
    // The hour under way is as full as when it was read.
    const now = Date.parse(result.value.to);
    const parsed = parseNodeId(node);
    const edge =
      parsed?.kind === 'store' ? result.value.edge.stores.find((s) => s.store === parsed.name) : undefined;
    const callers = [
      ...uses
        .filter((use) => use.to === node)
        .map((use): Caller => ({ ...use, writes: use.mode === 'write' })),
      ...(edge === undefined || edge.requests === 0
        ? []
        : [
            {
              from: 'edge',
              writes: false,
              calls: edge.requests,
              errors: 0,
              ms: 0,
              cached: cachedShare(edge),
            } satisfies Caller,
          ]),
    ].toSorted((a, b) => b.calls - a.calls);
    if (callers.length === 0)
      return h.div
        .key('none')
        .class('db-callers')
        .onMount(HoldsHeights({ key: held, parts: ':scope > *' }))
        .children(
          h.div.class('db-callers-wide').children(
            EmptyState(h, {
              icon: 'activity',
              title: sdk.counts
                ? `No reads or writes of ${name} on ${stage} in the last 24 hours`
                : `Calls are counted from version ${sdk.min} of the SDK`,
              ...(sdk.counts
                ? {
                    action: [
                      h.a
                        .class('btn')
                        .attrs({ href: logsHref(app, here), 'data-size': 's' })
                        .children('Open logs'),
                    ],
                  }
                : {
                    children: [
                      sdk.live === undefined ? `What ${stage} runs is older.` : `${stage} runs ${sdk.live}.`,
                    ],
                  }),
            }),
          ),
        );
    const sum = (writes: boolean) => callers.reduce((n, c) => (c.writes === writes ? n + c.calls : n), 0);
    const errors = callers.reduce((n, c) => n + c.errors, 0);
    const minutes = Math.max(1, countedMinutes(result.value));
    const utc = h.reads.prefs?.utc ?? false;
    const charts = {
      reads:
        edge === undefined
          ? hourly(result.value, 'reads', { utc, now })
          : edgeReads(result.value, { utc, now }),
      writes: hourly(result.value, 'writes', { utc, now }),
    };
    return h.div
      .key('callers')
      .class('db-callers')
      .onMount(HoldsHeights({ key: held, parts: ':scope > *' }))
      .children(
        h.div.class('db-callers-wide').children(
          Panel(h, {
            title: 'Callers',
            count: callers.length,
            note: [
              'last 24 hours',
              HelpTip(h, {
                key: 'help',
                props: {
                  label: 'About callers',
                  text: 'Counted by the app’s SDK as it calls. A wider line calls more often; a dashed one writes.',
                },
              }),
            ],
            more: { href: mapHref(app, here, { item: node }), text: 'Map' },
            children: [flow(h, callers, { name, icon: nodeWords(node).icon, facts, minutes })],
          }),
        ),
        ...(['reads', 'writes'] as const).map((figure) =>
          Panel(h, {
            title: figure === 'reads' ? 'Reads' : 'Writes',
            note: 'per hour',
            actions: [h.span.class('db-callers-sum tabular').children(fmtNum(sum(figure === 'writes')))],
            children: [
              TimeChart(h, charts[figure], { empty: `No ${figure} in the last 24 hours` }),
              charts[figure].series.length < 2
                ? null
                : ChartLegend(h, {
                    items: charts[figure].series.map(({ key, label, color }) => ({ id: key, label, color })),
                    line: true,
                  }),
            ],
          }).key(figure),
        ),
        h.div.class('db-callers-wide').children(
          Section(h, {
            title: 'Operations',
            note: `${errors === 0 ? 'no errors' : plural(errors, 'error')} · last 24 hours`,
            children: [
              h.div.class('table-frame').children(
                h.table
                  .class('tbl db-operations')
                  .attr('aria-label', `What calls ${name}`)
                  .children(
                    h.thead.children(
                      h.tr.children(
                        h.th.attr('scope', 'col').children('Caller'),
                        h.th.attr('scope', 'col').children('Operation'),
                        h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Calls'),
                        h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Average'),
                        h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Errors'),
                        h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Logs')),
                      ),
                    ),
                    h.tbody.children(
                      callers.map((caller) => {
                        const { cached } = caller;
                        if (cached !== undefined)
                          return h.tr
                            .key('edge')
                            .children(
                              h.td.children(
                                h.span
                                  .class('node-name')
                                  .children(Icon(h, 'users'), h.span.children('Visitors')),
                              ),
                              h.td.children(
                                'read ',
                                h.span
                                  .class('t-secondary whitespace-nowrap')
                                  .children(`through the edge, ${cached}% cached`),
                              ),
                              h.td
                                .attrs({ 'data-numeric': '', 'data-word': 'calls' })
                                .children(fmtNum(caller.calls)),
                              h.td.attrs({ 'data-numeric': '', 'data-word': 'average' }).children('—'),
                              h.td.attrs({ 'data-numeric': '', 'data-word': 'errors' }).children('—'),
                              h.td.class('db-operations-logs'),
                            );
                        const href = nodeHref(app, here, caller.from);
                        return h.tr.key(`${caller.from} ${caller.writes}`).children(
                          h.td.children(
                            href === undefined
                              ? NodeName(h, caller.from)
                              : h.a.class('link-plain').attr('href', href).children(NodeName(h, caller.from)),
                          ),
                          h.td.children(caller.writes ? 'write' : 'read'),
                          h.td
                            .attrs({ 'data-numeric': '', 'data-word': caller.calls === 1 ? 'call' : 'calls' })
                            .children(fmtNum(caller.calls)),
                          h.td
                            .attrs({ 'data-numeric': '', 'data-word': 'average' })
                            .children(caller.calls === 0 ? '—' : fmtMs(caller.ms / caller.calls)),
                          h.td
                            .attrs({
                              'data-numeric': '',
                              'data-word': caller.errors === 1 ? 'error' : 'errors',
                              'data-tone': caller.errors > 0 ? 'bad' : undefined,
                            })
                            .children(fmtNum(caller.errors)),
                          h.td.class('db-operations-logs').children(
                            QuietLink(
                              h,
                              logsHref(app, here, {
                                f: caller.from.startsWith('route:')
                                  ? { routes: [nodeWords(caller.from).name] }
                                  : { kind: 'job', jobs: [caller.from] },
                              }),
                              'Logs',
                            ).attr('aria-label', `${nodeWords(caller.from).name} in Logs`),
                          ),
                        );
                      }),
                    ),
                  ),
              ),
            ],
          }),
        ),
      );
  },
});

/** A figure's values, or none where every one is nothing: there's no line or bar to draw. */
const drawn = (values: ReadonlyArray<number>) => (values.some((v) => v > 0) ? values : []);

type At = Pick<TimeChartArgs, 'utc' | 'now'>;

const chart = (
  figure: 'reads' | 'writes',
  at: At,
  given: Pick<TimeChartArgs, 'timestamps' | 'kind' | 'series'>,
): TimeChartArgs => ({
  ...given,
  stepMs: QUERY_RESOLUTION_MS['1h'],
  unit: 'count',
  log: false,
  height: 140,
  ariaLabel: `${figure === 'reads' ? 'Reads' : 'Writes'} per hour`,
  markers: [],
  zoomable: false,
  ...at,
});

/** An hour's calls as its bar. */
const hourly = (read: UsesResponse, figure: 'reads' | 'writes', at: At): TimeChartArgs => {
  const { timestamps, values } = callBuckets(read);
  return chart(figure, at, {
    timestamps,
    kind: 'bar',
    series: [
      {
        key: figure,
        label: figure === 'reads' ? 'Reads' : 'Writes',
        color: 'var(--data)',
        values: drawn(values(read.buckets ?? [], (hour) => hour[figure])),
      },
    ],
  });
};

/** A public store's reads: what the edge served, what it had to fetch for it, and the app's own. */
const edgeReads = (read: UsesResponse, at: At): TimeChartArgs => {
  const { timestamps, values } = callBuckets(read);
  const served = read.edge.buckets ?? [];
  const own = drawn(values(read.buckets ?? [], (hour) => hour.reads));
  const count = { counts: true } as const;
  return chart('reads', at, {
    timestamps,
    kind: 'line',
    series: [
      {
        ...count,
        key: 'served',
        label: 'Served by the edge',
        color: 'var(--data)',
        values: drawn(values(served, (hour) => hour.requests)),
      },
      {
        ...count,
        key: 'missed',
        label: 'Cache misses',
        color: 'var(--data-strong)',
        values: drawn(values(served, (hour) => hour.requests - hour.hits)),
      },
      ...(own.length === 0
        ? []
        : [{ ...count, key: 'own', label: 'Read by the app', color: 'var(--chart-3)', values: own }]),
    ],
  });
};

/** How often, by the minute while that says something. */
const often = (calls: number, minutes: number): string => {
  const rate = calls / minutes;
  return rate >= 0.1
    ? `${rate >= 10 ? fmtNum(Math.round(rate)) : rate.toFixed(1)}/min`
    : `${fmtNum(calls)} a day`;
};

/** A line runs straight under its label and bends only after it, so none starts behind words. */
const curve = (straight: number, from: number, to: number): string => {
  const mid = (straight + 1000) / 2;
  return `M0 ${from} H ${straight.toFixed(1)} C ${mid.toFixed(1)} ${from}, ${mid.toFixed(1)} ${to}, 1000 ${to}`;
};

const flow = <M>(
  h: Html.H<M>,
  all: ReadonlyArray<Caller>,
  of: {
    readonly name: string;
    readonly icon: Parameters<typeof Icon>[1];
    readonly facts: ReadonlyArray<string>;
    readonly minutes: number;
  },
) => {
  const callers = all.slice(0, DRAWN);
  const height = Math.max(callers.length * ROW + 20, 140);
  const most = Math.max(...callers.map((c) => c.calls), 1);
  const at = callers.map((_, i) => ({
    from: 10 + i * ROW + ROW / 2 - 6,
    to: height / 2 + (i - (callers.length - 1) / 2) * 10,
  }));
  return h.div
    .class('db-flow')
    .style({ height: `${height}px` })
    .onMount(BendsLines({ lines: at }))
    .children(
      h.ul.class('db-flow-callers').children(
        callers.map((caller) => {
          const words = wordsOf(caller);
          return h.li
            .key(`${caller.from} ${caller.writes}`)
            .class('db-flow-node')
            .children(
              Icon(h, words.icon),
              h.div.class('min-w-0 flex-1').children(
                h.div
                  .class(words.plain ? 'db-flow-who' : 'db-flow-who mono')
                  .attr('title', words.name)
                  .children(words.name),
                h.div
                  .class('db-flow-sub')
                  .children(
                    caller.cached === undefined
                      ? `${caller.writes ? 'writes' : 'reads'} · ${fmtMs(caller.ms / Math.max(1, caller.calls))} average`
                      : 'read through the edge',
                  ),
              ),
            );
        }),
      ),
      h.svg
        .class('db-flow-lines')
        .attrs({ viewBox: `0 0 1000 ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' })
        .children(
          callers.map((caller, i) =>
            h.path.key(`${caller.from} ${caller.writes}`).attrs({
              d: curve(0, at[i]!.from, at[i]!.to),
              'stroke-width': (1.25 + 4.5 * Math.sqrt(caller.calls / most)).toFixed(2),
              'stroke-dasharray': caller.writes ? '5 3' : undefined,
              'vector-effect': 'non-scaling-stroke',
            }),
          ),
        ),
      callers.map((caller, i) =>
        h.span
          .key(`label ${caller.from} ${caller.writes}`)
          .class('db-flow-label tabular')
          .style({ top: `${at[i]!.from}px` })
          .children(
            h.span.class('db-flow-op').children(caller.writes ? 'write' : 'read'),
            caller.cached === undefined
              ? often(caller.calls, of.minutes)
              : `${often(caller.calls, of.minutes)} · ${caller.cached}% cached`,
          ),
      ),
      h.div
        .class('db-flow-target')
        .style({ top: `${height / 2}px` })
        .children(
          h.div
            .class('db-flow-name')
            .children(Icon(h, of.icon), h.span.class('mono truncate').children(of.name)),
          of.facts.map((fact, i) =>
            h.div
              .key(String(i))
              .class(i === 0 ? 'db-flow-first tabular' : 't-secondary tabular truncate')
              .children(fact),
          ),
        ),
    );
};

/** Bends each line past its label, whose width only the browser knows, as the drawing's width changes. */
const BendsLines = Mount.make(
  'BendsLines',
  { args: { lines: Schema.Array(Schema.Struct({ from: Schema.Finite, to: Schema.Finite })) } },
  (box: HTMLElement, { lines }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const svg = box.querySelector('.db-flow-lines');
        const bend = () => {
          const room = svg?.getBoundingClientRect();
          if (svg === null || room === undefined || room.width === 0) return;
          const labels = box.querySelectorAll('.db-flow-label');
          svg.querySelectorAll('path').forEach((path, i) => {
            const line = lines[i];
            const label = labels[i]?.getBoundingClientRect();
            if (line === undefined) return;
            const past =
              label === undefined || label.width === 0
                ? 0
                : Math.min(800, Math.max(0, ((label.right + 4 - room.left) / room.width) * 1000));
            path.setAttribute('d', curve(past, line.from, line.to));
          });
        };
        bend();
        const observer = new ResizeObserver(bend);
        observer.observe(box);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
);
