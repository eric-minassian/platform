/** The month's bill so far, what it's on pace for, and which AWS services it goes to. */
import { type CostResponse, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { monthCost, OTHER_COLOR, serviceColors, serviceWords } from '#domain/cost';
import { fmtUsd } from '#domain/format';
import { timeFormat } from '#domain/time';
import { Here, pageHref } from '../../links.ts';
import { GetCost } from '../../queries/cost.ts';
import { heldHeight, HoldsHeights } from '../../ui/held.ts';
import { QuietLink, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Card, CardFailed } from './Card.ts';

/** Services named; the rest are Other, so the legend is two rows of two. */
const NAMED = 3;
const DAY = 86_400_000;

/** The bill's day, which is UTC's. */
const day = timeFormat(true, { month: 'short', day: 'numeric' });

export const Cost = Html.component({
  name: 'OverviewCost',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { cost: { query: GetCost, args: ({ props }) => ({ app: props.app }) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here } = h.props;
    const held = `overview-cost:${app}/${stage}`;
    const result = h.queries.cost;
    const cost = AsyncResult.isSuccess(result) ? result.value : undefined;
    const now = Date.now();
    const month = monthCost(cost?.days ?? [], now);
    const parts = cost === undefined ? [] : partsOf(cost);
    const total = parts.reduce((n, part) => n + part.usd, 0);
    return Card(h, {
      part: 'cost',
      title: 'Cost',
      note: `${month.name} so far`,
      end: [QuietLink(h, pageHref(app, 'Cost', here), 'Cost')],
      children: [
        cost === undefined
          ? AsyncResult.isFailure(result)
            ? CardFailed(h, 'Couldn’t load the cost', result)
            : reading(h, heldHeight(held))
          : h.div
              .key('cost')
              .class('ov-cost')
              .onMount(HoldsHeights({ key: held }))
              .children(
                h.p
                  .class('ov-cost-top')
                  .children(
                    h.b.children(fmtUsd(cost.monthToDateUsd)),
                    month.forecast === undefined
                      ? null
                      : h.span.children(
                          'on pace for ',
                          h.b.children(fmtUsd(month.forecast)),
                          ` by ${day(month.start + (month.days - 1) * DAY)}`,
                        ),
                  ),
                total === 0
                  ? null
                  : h.div
                      .class('ov-cost-bar')
                      .attr('aria-hidden', 'true')
                      .children(
                        parts.map((part) =>
                          h.span
                            .key(part.name)
                            .style({ flex: String(part.usd / total), background: part.color })
                            .attr('title', `${part.name}: ${fmtUsd(part.usd)}`),
                        ),
                      ),
                total === 0
                  ? null
                  : h.dl
                      .class('ov-cost-legend')
                      .attr('aria-label', 'By service')
                      .children(
                        parts.map((part) =>
                          h.div
                            .key(part.name)
                            .attr('title', part.title)
                            .children(
                              h.dt.children(
                                h.span
                                  .class('ov-cost-key')
                                  .attr('aria-hidden', 'true')
                                  .style({ background: part.color }),
                                part.name,
                              ),
                              h.dd.children(fmtUsd(part.usd)),
                            ),
                        ),
                      ),
                // AWS bills the app; it doesn't say which of its stages a cost was for.
                stage === PROD_STAGE ? null : h.p.class('ov-cost-of').children(`For every stage of ${app}`),
              ),
      ],
    });
  },
});

interface Part {
  readonly name: string;
  readonly title: string | undefined;
  readonly usd: number;
  readonly color: string;
}

/** The month by service: the largest three, then the rest together, in the colours of the Cost page. */
const partsOf = (cost: CostResponse): ReadonlyArray<Part> => {
  const services = (cost.services ?? []).filter((each) => each.monthToDateUsd > 0);
  const named = services.length <= NAMED + 1 ? services : services.slice(0, NAMED);
  const rest = services.slice(named.length);
  const colors = serviceColors(named.map(({ service }) => serviceWords(service).name));
  return [
    ...named.map(({ service, monthToDateUsd }, i) => {
      const { name, what } = serviceWords(service);
      return {
        name,
        title: what,
        usd: monthToDateUsd,
        color: colors[i]!,
      };
    }),
    ...(rest.length === 0
      ? []
      : [
          {
            name: 'Other',
            title: rest.map(({ service }) => serviceWords(service).name).join(', '),
            usd: rest.reduce((n, each) => n + each.monthToDateUsd, 0),
            color: OTHER_COLOR,
          },
        ]),
  ];
};

const reading = (h: Html.H<never>, height: string | undefined) =>
  h.div
    .key('reading')
    .class('ov-cost')
    .style({ height })
    .attr('aria-busy', 'true')
    .children(
      h.p.class('ov-cost-top').children(h.b.children(SkeletonText(h, '$0.00'))),
      Skeleton(h, 'h-2 w-full'),
      h.div
        .class('ov-cost-legend')
        .children(
          Array.from({ length: NAMED + 1 }, (_, i) =>
            h.div
              .key(String(i))
              .children(h.span.children(SkeletonText(h, 'DynamoDB')), SkeletonText(h, '$0.00')),
          ),
        ),
    );
