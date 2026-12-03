/**
 * What an app costs: Cost Explorer's daily cost of everything tagged to it,
 * and what its servers would cost a month in each compute mode (the chooser's
 * daily estimate, and how far along a switch is).
 */
import type { StageCompute } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtUsd, fmtUsdEstimate, relTime } from '#domain/format';
import { DailyCostChart } from '../../../charts/DailyCostChart.ts';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../../charts/Legend.ts';
import { COMPUTE_LABEL } from '../../../features/deployments/parts.ts';
import { pageTitle } from '../../../links.ts';
import { GetCost } from '../../../queries/cost.ts';
import { AppRoute } from '../../../routes.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, PageHeader, Panel, Skeleton, Stat } from '../../../ui/parts.ts';

const CostRoute = AppRoute.subset(['Cost']);

export const CostPage = Html.component({
  name: 'CostPage',
  props: Schema.Struct({ route: CostRoute }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { cost: { query: GetCost, args: ({ props }) => ({ app: props.route.params.app }) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  head: ({ props }) => [Head.title(pageTitle('Cost', props.route))],
  view: (h) => {
    const app = h.props.route.params.app;
    const result = h.queries.cost;
    const header = PageHeader(h, {
      title: 'Cost',
      description: "Cost Explorer's figures for resources tagged to this app, refreshed daily.",
    });
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [
          header,
          h.div
            .class('stats')
            .attr('aria-busy', 'true')
            .children(
              Array.from({ length: 3 }, (_, i) =>
                h.div
                  .key(String(i))
                  .class('panel stat')
                  .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-24')),
              ),
            ),
          Panel(h, { title: 'Cost per day', children: [ChartSkeleton(h, 200 + LEGEND_SLOT_PX)] }),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Cost',
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "The cost couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    const c = result.value;
    const last7 = c.days.slice(-7).reduce((a, d) => a + d.usd, 0);
    const average = c.days.length > 0 ? c.days.reduce((a, d) => a + d.usd, 0) / c.days.length : 0;
    return Page(h, {
      children: [
        header,
        h.div.class('stats').children(
          h.div.class('panel').children(
            Stat(h, {
              label: 'Month to date',
              value: fmtUsd(c.monthToDateUsd),
              note: 'this calendar month, UTC',
            }),
          ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Last 7 days',
              value: fmtUsd(last7),
              note: 'the latest day may be partial',
            }),
          ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Daily average',
              value: fmtUsd(average),
              note: `over ${c.days.length} days`,
            }),
          ),
        ),
        Panel(h, {
          title: 'Cost per day',
          description: 'Resources tagged to the app',
          children: [
            DailyCostChart(h, {
              series: [{ key: 'usd', label: 'Cost', color: 'var(--chart-1)', days: c.days }],
              ariaLabel: `${app} cost per day`,
            }),
            h.footer
              .class('panel-footer t-small t-secondary -mx-4 -mb-4 mt-4')
              .children('Shared platform resources (router, tables, buckets) count under Platform.'),
          ],
        }),
        c.compute === undefined || c.compute.length === 0 ? null : computePanel(h, c.compute),
      ],
    });
  },
});

/** A mode's estimate; the cheaper of the two says so in a badge, not in a coloured figure. */
const estimate = <M>(h: Html.H<M>, usd: number, cheaper: boolean, detail: string) =>
  h.div.children(
    h.div
      .class('flex items-center justify-end gap-2')
      .children(cheaper ? Badge(h, 'Cheaper') : null, `≈ ${fmtUsdEstimate(usd)}`),
    h.div.class('t-small t-secondary').children(detail),
  );

const computePanel = <M>(h: Html.H<M>, stages: ReadonlyArray<StageCompute>) =>
  Panel(h, {
    title: 'Server compute, per month',
    description: "Each mode priced daily from the stage's recent traffic, before the free tier",
    flush: true,
    children: [
      h.table
        .class('tbl')
        .attr('aria-label', 'Server compute')
        .children(
          h.thead.children(
            h.tr.children(
              h.th.attr('scope', 'col').children('Stage'),
              h.th.attr('scope', 'col').children('Runs in'),
              h.th.attr('scope', 'col').children(h.span.class('mono t-small').children('web.compute')),
              h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Request mode'),
              h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Instance mode'),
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
                h.td.class('mono').children(s.setting),
                h.td
                  .attr('data-numeric', '')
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
                  .attr('data-numeric', '')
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
                h.td.attr('data-numeric', '').children(
                  e === undefined
                    ? none
                    : h.div.children(
                        h.div.children(fmtNum(e.requestsPerMonth)),
                        // When it was priced is the panel's "daily": the age stays in the title, off the figure.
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
      h.footer
        .class('panel-footer t-small t-secondary')
        .children(
          'On ',
          h.code.class('mono').children('auto'),
          ', a stage moves to the other mode once it has cost 25% less three days running. Previews always run in request mode.',
        ),
    ],
  });
