/**
 * One flag: who gets it on a stage and what each read of it got, the experiments it ran, and its
 * history on every stage. Production and a preview are a press apart. A preview's change is made at
 * once, with Undo; production's waits in the bar for its review, with those of the other flags.
 */
import '../../../styles/flags.css';
import { type FlagSummary, PROD_STAGE } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { flagsQueued, PROD, queuedFor } from '../../../features/flags/changes.ts';
import { FlagCommandsLive } from '../../../features/flags/commands.ts';
import { DeleteRules } from '../../../features/flags/DeleteRules.ts';
import { EvaluatedIn, evaluationsOf } from '../../../features/flags/Evaluated.ts';
import { Experiments } from '../../../features/flags/Experiments.ts';
import { EXPOSURES_HEIGHT, FlagExposures } from '../../../features/flags/Exposures.ts';
import { FlagHistory } from '../../../features/flags/History.ts';
import { FlagReview } from '../../../features/flags/Review.ts';
import { FlagRules, rulesHeld } from '../../../features/flags/Rules.ts';
import { previewBeside } from '../../../features/flags/stages.ts';
import { deploymentHref, flagHref, hereOf, pageHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { AnalyticsLive } from '../../../queries/analytics.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { EventsLive } from '../../../queries/events.ts';
import { FlagsLive, ListFlags } from '../../../queries/flags.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { WorkKey } from '../../../shell/WorkKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Segments } from '../../../ui/Filters.ts';
import { awaited, heldHeights, HoldsHeights } from '../../../ui/held.ts';
import { HelpTipPlace } from '../../../ui/HelpTip.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, Section, Skeleton, SkeletonText } from '../../../ui/parts.ts';

const FlagRoute = AppRoute.subset(['Flag']);

const FlagMessage = UiSchema.TaggedEnum({
  PickedStage: { stage: Schema.String },
  OpenedExperiment: { id: Schema.NullOr(Schema.String) },
  DeletedRules: {},
});
type FlagMessage = typeof FlagMessage.Type;

const flagIn = (
  flags: AsyncResult.AsyncResult<{ readonly flags: ReadonlyArray<FlagSummary> }, unknown>,
  name: string,
) => (AsyncResult.isSuccess(flags) ? flags.value.flags.find((flag) => flag.name === name) : undefined);

export const FlagPage = Html.component({
  name: 'FlagPage',
  props: Schema.Struct({ route: FlagRoute }),
  model: Schema.Null,
  message: FlagMessage,
  reads: { work: { owner: WorkKey, optional: true } },
  queries: {
    flags: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      // What its rules are set from is what its own stage serves, never another's.
      dropPrevious: true,
    },
    uses: {
      query: GetUses,
      args: ({ props }) => evaluationsOf(props.route.params.app, stageOf(props.route)),
      dropPrevious: true,
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    // The other stage's, for the way over to it, and production's queue wherever the page is.
    other: {
      query: ListFlags,
      args: ({ props, queries }) => {
        const stage = stageOf(props.route);
        const other =
          stage === PROD_STAGE
            ? previewBeside(AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined, stage)
            : PROD;
        return other === undefined ? undefined : { app: props.route.params.app, stage: other };
      },
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const { route } = $.props;
      return FlagMessage.match(message, {
        // Its experiments are the stage's own: the one open goes with it.
        PickedStage: ({ stage }) =>
          $.run(
            Router.patchSearch(FlagRoute, route, {
              stage: stage === PROD_STAGE ? undefined : (stage as StageName),
              experiment: undefined,
            }).pipe(Command.asNoop),
          ),
        OpenedExperiment: ({ id }) =>
          $.run(
            Router.patchSearch(
              FlagRoute,
              route,
              { experiment: id ?? undefined },
              { history: 'replace' },
            ).pipe(Command.asNoop),
          ),
        // Its page has nothing left to show once its rules are gone.
        DeletedRules: () => {
          const { stage, range, from, to } = route.search;
          return $.run(
            Router.push(
              AppRoute,
              AppRoute.Flags({ params: { app: route.params.app }, search: { stage, range, from, to } }),
            ).pipe(Command.asNoop),
          );
        },
      });
    },
    // A flag the stage doesn't have is titled as not found, not by the name typed.
    head: ({ props, queries }) => [
      Head.title(
        AsyncResult.isSuccess(queries.flags) && flagIn(queries.flags, props.route.params.flag) === undefined
          ? pageTitle('Not found', props.route)
          : `${props.route.params.flag} · Flags · ${props.route.params.app}`,
      ),
    ],
    view: (h) => {
      const { route } = h.props;
      const { app, flag: name } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const { flags, other } = h.queries;
      const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      const failure = failureOf(flags);
      const flag = flagIn(flags, name);
      const elsewhere = flagIn(other, name);
      const beside = previewBeside(summary, stage);
      const otherStage = stage === PROD_STAGE ? beside : PROD;
      // A past experiment opened in place is part of how tall they are.
      const held = `flag:${app}/${stage}/${name}/${route.search.experiment ?? ''}`;
      if (AsyncResult.isSuccess(flags) && flag === undefined)
        return Page(h, {
          children: [
            NotFound(h, {
              title: missing(h, 'flag', name, `on ${stage}`),
              body: `Its live deployment doesn’t declare it, and no rules of it are kept.${elsewhere === undefined || otherStage === undefined ? '' : ` ${otherStage} has it.`}`,
              action:
                elsewhere === undefined || otherStage === undefined
                  ? { href: pageHref(app, 'Flags', here), label: 'All flags' }
                  : {
                      href: flagHref(app, { ...here, stage: otherStage }, name),
                      label: `Open it on ${otherStage}`,
                    },
            }),
          ],
        });
      const liveId = summary?.stages.find((each) => each.stage === stage)?.currentDeployment;
      const prodFlags = stage === PROD_STAGE ? flags : other;
      const onProd = flagIn(prodFlags, name);
      const waiting =
        onProd !== undefined && queuedFor(onProd, flagsQueued(h.reads.work?.places, app)) !== undefined;
      const known = flag ?? elsewhere;
      return Page(h, {
        children: [
          ItemHeader(h, {
            title: name,
            held: `${app}/${stage}/flags/${name}`,
            ...(flag?.declared === true && liveId !== undefined
              ? {
                  field: h.a
                    .class('flag-source')
                    .attrs({
                      href: deploymentHref(app, here, liveId),
                      title: `Declared in plat.config.ts, as deployed to ${stage}`,
                      'data-hit': '',
                    })
                    .children(name),
                }
              : {}),
            noun: 'Flag',
            ...(flag === undefined || flag.declared ? {} : { beside: [Badge(h, 'Not declared', 'warn')] }),
            facts:
              known === undefined
                ? failure === undefined
                  ? undefined
                  : []
                : [
                    known.variants === undefined ? 'Boolean' : `Variants ${known.variants.join(' · ')}`,
                    known.description ?? null,
                    EvaluatedIn(h, { uses: h.queries.uses, app, here, stage, flag: name }),
                  ],
            usual: [
              'Boolean',
              'What it turns on, in its config’s own words, a line of it',
              'Evaluated in GET /api/search',
            ],
            actions: [
              flag === undefined || flag.declared
                ? null
                : DeleteRules(h, {
                    key: 'delete',
                    props: { app, stage, flag },
                    onEmit: { Deleted: () => FlagMessage.DeletedRules() },
                  }),
              // Only a stage that has it: the other's page would say it isn't there.
              awaited(h.queries.summary)
                ? undefined
                : otherStage === undefined || (elsewhere === undefined && !AsyncResult.isInitial(other))
                  ? null
                  : Segments<FlagMessage, string>(h, {
                      label: 'Stage',
                      value: stage,
                      choices: (stage === PROD_STAGE ? [stage, otherStage] : [otherStage, stage]).map(
                        (each) => ({
                          value: each,
                          label: each,
                          stage: true,
                          mark: each === PROD_STAGE && waiting ? 'Changes not applied' : undefined,
                        }),
                      ),
                      onPick: (picked) => FlagMessage.PickedStage({ stage: picked }),
                    }),
            ],
            // Two stages to pick from, which the facts wrap beside on a phone.
            likely: [null, 131],
          }),
          failure !== undefined && flag === undefined
            ? ErrorState(h, { key: 'failed', props: { title: `Couldn’t load ${name}`, failure } })
            : h.div
                .key('body')
                .class('flag-cols')
                .children(
                  flag === undefined
                    ? h.div
                        .key('reading')
                        .class('flag-main')
                        .children(
                          ...loading(h, stage, heldHeights(held), heldHeights(rulesHeld(app, stage, name))),
                        )
                    : h.div
                        .key('read')
                        .class('flag-main')
                        .onMount(HoldsHeights({ key: held, parts: SECTIONS }))
                        .children(
                          FlagRules(h, { key: `rules:${stage}`, props: { app, stage, flag } }),
                          Experiments(h, {
                            key: `experiments:${stage}`,
                            props: {
                              app,
                              stage,
                              flag,
                              time: timeOf(route),
                              ...(route.search.experiment === undefined
                                ? {}
                                : { experiment: route.search.experiment }),
                            },
                            onEmit: { Opened: ({ id }) => FlagMessage.OpenedExperiment({ id }) },
                          }),
                          FlagExposures(h, { key: `exposures:${stage}`, props: { app, stage, flag } }),
                        ),
                  h.div
                    .class('flag-side')
                    .children(FlagHistory(h, { key: 'history', props: { app, here, flag: name } })),
                ),
          AsyncResult.isSuccess(prodFlags)
            ? FlagReview(h, { key: 'review', props: { app, flags: prodFlags.value.flags } })
            : null,
        ],
      });
    },
  })
  .pipe(Component.provide([AnalyticsLive, EventsLive, FlagCommandsLive, FlagsLive, UsesLive]));

/** The page's sections, in order: each kept as tall as it last was while the flag is read. */
const SECTIONS = ':scope > .section';

/** The page's sections while the flag is read, each as tall as it was, or as an on/off flag's. */
const loading = (
  h: Html.H<FlagMessage>,
  stage: string,
  held: ReadonlyArray<number> | null,
  rules: ReadonlyArray<number> | null,
) => {
  const tall = (at: number) => {
    const height = held?.[at];
    return height === undefined ? {} : { height: `${height}px` };
  };
  return [
    Section(h, {
      title: `Who gets it on ${stage}`,
      children: [
        h.ol
          .class('flag-rules')
          .attr('aria-busy', 'true')
          .children(
            ['Pinned users always get it on', 'Everyone else gets it on at'].map((words, i) =>
              h.li
                .key(words)
                .class('flag-rule')
                .style({ height: rules?.[i] === undefined ? undefined : `${rules[i]}px` })
                .children(
                  h.span
                    .class('flag-rule-n')
                    .attr('aria-hidden', 'true')
                    .children(String(i + 1)),
                  h.div
                    .class('flag-rule-body')
                    .children(
                      h.div.class('flag-rule-head').children(SkeletonText(h, words)),
                      Skeleton(h, i === 0 ? 'h-[26px] w-52' : 'h-[42px] w-full'),
                    ),
                ),
            ),
          ),
      ],
    })
      .key('rules-loading')
      .style(tall(0)),
    Section(h, {
      title: 'Experiment',
      beside: [HelpTipPlace(h)],
      end: [Skeleton(h, 'h-7 w-[121px]')],
      children: [h.p.class('flag-exp-line').children(SkeletonText(h, 'None is running on this flag.'))],
    })
      .key('experiment-loading')
      .style(tall(1)),
    Section(h, {
      title: `Exposures on ${stage}`,
      beside: [HelpTipPlace(h)],
      note: 'per hour · last 24 hours',
      children: [
        h.div.class('h-7'),
        h.div.style({ height: `${EXPOSURES_HEIGHT}px` }).children(Skeleton(h, 'h-full w-full')),
      ],
    })
      .key('exposures-loading')
      .style(tall(2)),
  ];
};
