/**
 * One flag on one stage: its switch, its last day's exposures by variant, its
 * rules (how much of the stage is rolled out, the variant they get, the users
 * it pins), and its experiments: starting one with a goal, a split and a
 * rollout, each variant's results against the control, stopping one by
 * shipping a variant or turning the flag off, and the past ones. The
 * experiment shown lives in the URL.
 */
import type { FlagSummary } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct, relTime } from '#domain/format';
import { StatsLoading } from '../../../features/analytics/parts.ts';
import { Experiments } from '../../../features/flags/Experiments.ts';
import {
  DeleteFlag,
  Exposures,
  exposedVariants,
  FlagSwitch,
  variantColor,
  variantsOf,
} from '../../../features/flags/parts.ts';
import { Rules } from '../../../features/flags/Rules.ts';
import { hereOf, pageHref, stageOf, timeOf } from '../../../links.ts';
import { GetExperiment, ListExperiments, ListFlags } from '../../../queries/flags.ts';
import { AppRoute } from '../../../routes.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, Flash, Panel, Skeleton } from '../../../ui/parts.ts';

const FlagRoute = AppRoute.subset(['Flag']);

const FlagMessage = UiSchema.TaggedEnum({
  SelectedExperiment: { id: Schema.String },
  DeletedFlag: {},
});
type FlagMessage = typeof FlagMessage.Type;

export const FlagPage = Html.component({
  name: 'FlagPage',
  props: Schema.Struct({ route: FlagRoute }),
  model: Schema.Null,
  message: FlagMessage,
  queries: {
    flags: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    // The experiments are read alongside the flags rather than after them, the running ones with
    // their results; a past one the link names has its results read alongside too.
    experiments: {
      query: ListExperiments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    linked: {
      query: GetExperiment,
      args: ({ props, queries }) => {
        const id = props.route.search.experiment;
        if (id === undefined || !AsyncResult.isSuccess(queries.flags)) return undefined;
        const flag = queries.flags.value.flags.find((f) => f.name === props.route.params.flag);
        return flag === undefined || flag.state.experiment?.id === id
          ? undefined
          : { app: props.route.params.app, stage: stageOf(props.route), id };
      },
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const route = $.props.route;
    return FlagMessage.match(message, {
      SelectedExperiment: (msg) =>
        $.run(Router.patchSearch(FlagRoute, route, { experiment: msg.id }).pipe(Command.asNoop)),
      // Its own page has nothing left to show once its rules are gone.
      DeletedFlag: () => {
        const { params, search } = route;
        return $.run(
          Router.push(
            AppRoute,
            AppRoute.Flags({
              params: { app: params.app },
              search: { stage: search.stage, range: search.range, from: search.from, to: search.to },
            }),
          ).pipe(Command.asNoop),
        );
      },
    });
  },
  head: ({ props }) => [Head.title(`${props.route.params.flag} · Flags · ${props.route.params.app}`)],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const name = route.params.flag;
    const stage = stageOf(route);
    const here = hereOf(route);
    const result = h.queries.flags;
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children:
          failure === undefined
            ? [
                header(h, name, [Skeleton(h, 'h-3.5 w-72 max-w-full')]),
                StatsLoading(h, 3),
                h.div.key('rules').class('panel skeleton h-48'),
                h.div.key('experiments').class('panel skeleton h-40'),
              ]
            : [
                header(h, name, []),
                Panel(h, {
                  label: name,
                  children: [
                    h.p.class('t-secondary py-4').attr('role', 'alert').children(failureMessage(failure)),
                  ],
                }),
              ],
      });
    }
    const flag = result.value.flags.find((f) => f.name === name);
    if (flag === undefined) {
      return Page(h, {
        children: [
          header(h, name, []),
          Panel(h, {
            label: name,
            children: [
              EmptyState(h, {
                icon: 'flag',
                title: `No flag ${name} on ${stage}`,
                children: [
                  'Its stage’s live deployment doesn’t declare it, and it has no rules kept. ',
                  h.a
                    .class('link')
                    .attr('href', pageHref(app, 'Flags', here))
                    .children('All flags'),
                ],
              }),
            ],
          }),
        ],
      });
    }
    const variants = variantsOf(flag);
    return Page(h, {
      children: [
        header(
          h,
          name,
          [
            flag.variants === undefined ? 'On or off: ' : 'Variants: ',
            h.span.children(
              variants.map((v, i) =>
                h.span
                  .key(v)
                  .children(
                    i > 0 ? ', ' : '',
                    h.code.class('mono text-[var(--text)]').children(v),
                    i === 0 ? ' (default)' : '',
                  ),
              ),
            ),
            flag.updatedAt === undefined
              ? ''
              : ` · changed ${relTime(flag.updatedAt)}${flag.updatedBy === undefined ? '' : ` by ${flag.updatedBy}`}`,
          ],
          {
            declared: flag.declared,
            actions: [
              FlagSwitch(h, { key: 'switch', props: { app, stage, flag } }),
              flag.declared
                ? null
                : DeleteFlag(h, {
                    key: 'delete',
                    props: { app, stage, name: flag.name },
                    onEmit: { Deleted: () => FlagMessage.DeletedFlag() },
                  }),
            ],
          },
        ),
        flag.declared
          ? null
          : Flash(h, {
              tone: 'warn',
              children: [
                'The live deployment no longer declares this flag, so servers and browsers get its default. Its rules are kept until you delete them, in case it comes back.',
              ],
            }),
        exposureFigures(h, flag),
        Rules(h, {
          // A saved change (or anyone else's) starts the draft again from what the stage now serves.
          key: `rules:${flag.updatedAt ?? ''}:${JSON.stringify(flag.state)}`,
          props: { app, stage, flag },
        }),
        Experiments(h, {
          key: 'experiments',
          props: {
            app,
            stage,
            flag,
            time: timeOf(route),
            ...(route.search.experiment === undefined ? {} : { experiment: route.search.experiment }),
          },
          onEmit: { Selected: ({ id }) => FlagMessage.SelectedExperiment({ id }) },
        }),
      ],
    });
  },
});

const header = <M, D extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  name: string,
  about: D,
  options: { readonly declared?: boolean; readonly actions?: A } = {},
) =>
  h.header.class('flex flex-wrap items-end gap-x-4 gap-y-2').children(
    // The name and its words keep room for themselves: on a phone, the actions wrap under them.
    h.div
      .class('grid min-w-0 flex-1 basis-[min(100%,20rem)] gap-0.5')
      .children(
        h.div
          .class('flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1')
          .children(
            h.h1.class('t-heading-xl min-w-0 font-mono break-all').children(name),
            options.declared === false ? Badge(h, 'Not declared', 'warn') : null,
          ),
        h.p.class('t-secondary').children(about),
      ),
    options.actions === undefined
      ? null
      : h.div.class('flex flex-wrap items-center gap-3').children(options.actions),
  );

/**
 * The last day's exposures: how many users and sessions read the flag, split by variant (the bar),
 * then each variant's count and share, in the flag's own colours.
 */
const exposureFigures = (h: Html.H<FlagMessage>, flag: FlagSummary) => {
  const known = exposedVariants(variantsOf(flag), flag.exposures);
  const total = known.reduce((n, v) => n + (flag.exposures[v] ?? 0), 0);
  return h.div.class('stats').children(
    h.div
      .key('total')
      .class('panel stat')
      .children(
        h.div.class('stat-label').children('Exposures, 24 hours'),
        h.div.class('stat-value').children(fmtNum(total)),
        h.div
          .class('stat-note')
          .children(
            total > 0
              ? h.span
                  .class('flex h-4 w-full items-center')
                  .children(Exposures(h, { variants: known, exposures: flag.exposures, legend: false }))
              : 'Not read in 24 hours',
          ),
      ),
    known.map((v, i) => {
      const n = flag.exposures[v] ?? 0;
      return h.div
        .key(`v:${v}`)
        .class('panel stat')
        .children(
          h.div.class('stat-label flex min-w-0 items-center gap-1.5').children(
            h.span
              .class('legend-swatch shrink-0')
              .attr('aria-hidden', 'true')
              .style({ background: variantColor(known, v) }),
            h.span.class('mono truncate text-[var(--text)]').children(v),
            i === 0 ? h.span.class('shrink-0').children('· default') : null,
          ),
          h.div.class('stat-value').children(fmtNum(n)),
          // Nothing read: the 0 says it, and the first figure says why.
          total > 0 ? h.div.class('stat-note').children(`${fmtPct(n / total)} of exposures`) : null,
        );
    }),
  );
};
