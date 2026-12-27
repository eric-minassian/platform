/**
 * What the platform costs: each app's part of every day, stacked, and the shared platform (router,
 * tables, buckets: what isn't tagged to an app) as a line of its own, since no app runs it up. The
 * days are each app's own Cost page's (the same query, so the same cached answer).
 */
import type { AppSummary, CostResponse } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { GREYS } from '#domain/cost';
import { stagesUp } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { fmtUsd, monthName } from '#domain/format';
import { DailyCostChart } from '../../charts/DailyCostChart.ts';
import { ChartSkeleton } from '../../charts/Legend.ts';
import { hereOf, pageHref } from '../../links.ts';
import { ListApps } from '../../queries/apps.ts';
import { GetCost } from '../../queries/cost.ts';
import { GetAdminOverview } from '../../queries/platform.ts';
import { AppRoute } from '../../routes.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldBoxes, heldRoom, HoldsBoxes, HoldsHeights } from '../../ui/held.ts';
import { EmptyState, QuietLink, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';

const DAYS = 30;
const HEIGHT = 194;
/** The most parts a stack has, one grey each: past it, the smallest apps are one part. */
const PARTS = 4;
const REST = ':rest';

const CostMessage = UiSchema.TaggedEnum({
  PickedApp: { app: Schema.String },
  PointedAt: { app: Schema.NullOr(Schema.String) },
});

export const CostByApp = Html.component({
  name: 'PlatformCost',
  props: Schema.Struct({ route: AppRoute.subset(['Platform']) }),
  model: Schema.Struct({
    /** The app brought forward: the one picked, or while the pointer is on another's name, that one. */
    picked: Schema.NullOr(Schema.String),
    over: Schema.NullOr(Schema.String),
  }),
  message: CostMessage,
  restore: (model) => ({ ...model, over: null }),
  queries: {
    overview: { query: GetAdminOverview, args: () => ({}) },
    apps: { query: ListApps, args: () => ({}) },
    costs: {
      queryMany: GetCost,
      args: ({ queries }) =>
        AsyncResult.isSuccess(queries.apps)
          ? queries.apps.value
              .filter((s) => stagesUp(s).length > 0 || (s.costMonthToDateUsd ?? 0) > 0)
              .map((s) => ({ app: AppName.make(s.app.name) }))
          : [],
    },
  },
}).make({
  init: () => ({ picked: null, over: null }),
  update: {
    PickedApp: ($, { app }) => $.evolve({ picked: (picked) => (picked === app ? null : app) }),
    PointedAt: ($, { app }) => $.evolve({ over: app }),
  },
  view: (h, model) => {
    const { apps, costs, overview } = h.queries;
    const { time } = hereOf(h.props.route);
    const read = costs.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) ? [{ app: args.app, cost: result.value }] : [],
    );
    const unread = costs.filter(({ result }) => AsyncResult.isFailure(result));
    const failure = failureOf(apps) ?? (read.length === 0 ? failureOf(unread[0]?.result ?? apps) : undefined);
    const reading =
      failure === undefined &&
      (!AsyncResult.isSuccess(apps) || costs.some(({ result }) => AsyncResult.isInitial(result)));
    const { total, shared } = AsyncResult.isSuccess(overview)
      ? overview.value.cost
      : { total: undefined, shared: undefined };
    const summing = reading || AsyncResult.isInitial(overview);
    const month = monthName(Date.now());
    const parts = partsOf(read, AsyncResult.isSuccess(apps) ? apps.value : []);
    const front = model.over ?? model.picked;
    const picked = parts.find((part) => part.key === model.picked);
    // Whose page the head leads to: the app picked, else the one that costs most.
    const target = picked !== undefined && picked.key !== REST ? picked.key : parts[0]?.key;
    const spent = parts.reduce((n, part) => n + part.usd, 0) + (shared?.monthToDateUsd ?? 0);
    const dates = datesOf(read);
    return Section(h, {
      title: 'Cost by app',
      note: `per day · ${DAYS} days`,
      end:
        target === undefined || reading
          ? []
          : [QuietLink(h, pageHref(AppName.make(target), 'Cost', { time }), `${target}’s cost`)],
      children: [
        failure !== undefined
          ? h.div.class('table-frame').children(
              ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t load the cost', failure, inline: true },
              }),
            )
          : !reading && dates.length === 0
            ? h.div.class('table-frame').children(
                EmptyState(h, {
                  icon: 'coins',
                  title: 'No cost recorded yet',
                  children: ['Costs come from the AWS bill, which is a day behind.'],
                }),
              )
            : h.div.class('plat-cost').children(
                h.div
                  .class('plat-spent')
                  .onMount(HoldsBoxes({ key: 'plat-spent', reading: summing }))
                  .children(
                    h.b
                      .style({
                        minWidth: summing ? `${heldBoxes('plat-spent')?.[0]?.[0] ?? 0}px` : undefined,
                      })
                      .children(summing ? SkeletonText(h, '$8.45') : fmtUsd(total?.monthToDateUsd ?? spent)),
                    h.span.children(
                      `${month} so far`,
                      picked === undefined
                        ? null
                        : [
                            ' · ',
                            h.span.class('plat-picked').children(`${picked.label} ${fmtUsd(picked.usd)}`),
                          ],
                    ),
                  ),
                h.div
                  .class('plat-keys')
                  .style(heldRoom('plat-keys', reading))
                  .onMount(HoldsHeights({ key: 'plat-keys', reading }))
                  .attrs({ role: 'group', 'aria-label': 'Apps' })
                  .children(
                    reading
                      ? Array.from({ length: 3 }, (_, i) =>
                          h.span.key(String(i)).class('plat-key').children(Skeleton(h, 'h-2 w-16')),
                        )
                      : parts.map((part) =>
                          h.button
                            .key(part.key)
                            .class('plat-key')
                            .attrs({
                              type: 'button',
                              'aria-pressed': part.key === model.picked ? 'true' : 'false',
                            })
                            .on('click', CostMessage.PickedApp({ app: part.key }))
                            .on('pointerenter', CostMessage.PointedAt({ app: part.key }))
                            .on('pointerleave', CostMessage.PointedAt({ app: null }))
                            .children(
                              h.span
                                .class('cost-swatch')
                                .attr('aria-hidden', 'true')
                                .style({ '--swatch': part.color }),
                              part.label,
                            ),
                        ),
                  ),
                reading
                  ? ChartSkeleton(h, HEIGHT)
                  : DailyCostChart(h, {
                      series: parts.map((part) => ({
                        key: part.key,
                        label: part.label,
                        color: part.color,
                        days: dates.map((date) => ({ date, usd: part.days.get(date) ?? 0 })),
                      })),
                      ariaLabel: `Cost per day by app: ${parts.map((part) => part.label).join(', ')}`,
                      height: HEIGHT,
                      ends: true,
                      ...(front === null || !parts.some((part) => part.key === front)
                        ? {}
                        : { highlight: front }),
                    }),
                unread.length === 0
                  ? null
                  : h.p
                      .class('plat-note')
                      .children(
                        `Without ${unread.map(({ args }) => args.app).join(', ')}, whose cost couldn’t be read.`,
                      ),
                shared === null
                  ? null
                  : h.p
                      .class('plat-shared')
                      .children(
                        'Shared platform',
                        h.b.children(
                          shared === undefined ? SkeletonText(h, '$0.98') : fmtUsd(shared.monthToDateUsd),
                        ),
                        h.span.children(
                          shared === undefined
                            ? SkeletonText(h, `${month} so far · about $0.27 a day`)
                            : [
                                `${month} so far`,
                                perDay(shared) === undefined ? '' : `about ${fmtUsd(perDay(shared))} a day`,
                                'not in the stack above',
                              ]
                                .filter(Boolean)
                                .join(' · '),
                        ),
                      ),
              ),
      ],
    });
  },
});

/** One part of the stack: an app, or the small ones together. */
interface Part {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  /** This month so far. */
  readonly usd: number;
  readonly days: ReadonlyMap<string, number>;
}

interface AppCost {
  readonly app: string;
  readonly cost: CostResponse;
}

/** The last days any app's bill has. */
const datesOf = (read: ReadonlyArray<AppCost>) =>
  [...new Set(read.flatMap(({ cost }) => cost.days.map((d) => d.date)))].toSorted().slice(-DAYS);

/** The month's costliest first, the smallest together when there are more than the greys can tell apart. */
const partsOf = (read: ReadonlyArray<AppCost>, apps: ReadonlyArray<AppSummary>): ReadonlyArray<Part> => {
  const all = read
    .filter(({ cost }) => cost.days.some((d) => d.usd > 0))
    .map(({ app, cost }) => ({
      key: app,
      label: app,
      // As the apps' own list has it.
      usd: apps.find((s) => s.app.name === app)?.costMonthToDateUsd ?? cost.monthToDateUsd,
      days: new Map(cost.days.map((d) => [d.date, d.usd])),
    }))
    .toSorted((a, b) => b.usd - a.usd || a.key.localeCompare(b.key));
  const named = all.length <= PARTS ? all : all.slice(0, PARTS - 1);
  const rest = all.slice(named.length);
  const days = new Map<string, number>();
  for (const part of rest) for (const [date, usd] of part.days) days.set(date, (days.get(date) ?? 0) + usd);
  return [
    ...named,
    ...(rest.length === 0
      ? []
      : [
          {
            key: REST,
            label: `${rest.length} others`,
            usd: rest.reduce((n, part) => n + part.usd, 0),
            days,
          },
        ]),
  ].map((part, i) => ({ ...part, color: GREYS[i]! }));
};

/** What a whole day costs lately; the latest day's figures are still coming in. */
const perDay = (cost: CostResponse): number | undefined => {
  const days = cost.days.slice(0, -1).slice(-7);
  return days.length === 0 ? undefined : days.reduce((n, d) => n + d.usd, 0) / days.length;
};
