/**
 * One flag on one stage: its switch, its last day's exposures by variant, its
 * rules (how much of the stage is rolled out, the variant they get, the users
 * it pins), and its experiments: starting one with a goal, a split and a
 * rollout, each variant's results against the control, stopping one by
 * shipping a variant or turning the flag off, and the past ones. The
 * experiment shown lives in the URL.
 */
import { FlagSummary, ListedExperiment } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct, relTime } from '#domain/format';
import { StatsLoading } from '../../../features/analytics/parts.ts';
import { Experiments, ExperimentsLoading } from '../../../features/flags/Experiments.ts';
import {
  DeleteFlag,
  Exposures,
  exposedVariants,
  FlagSwitch,
  flagFromShape,
  heldOf,
  FlagUndo,
  listedMemory,
  RememberListed,
  variantColor,
  variantsOf,
} from '../../../features/flags/parts.ts';
import { Rules, RulesLoading } from '../../../features/flags/Rules.ts';
import { type Here, hereOf, pageHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetExperiment, ListExperiments, ListFlags } from '../../../queries/flags.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, Button, EmptyState, Ghost, Panel, Skeleton, SkeletonText } from '../../../ui/parts.ts';

const FlagRoute = AppRoute.subset(['Flag']);

/**
 * What the page last drew of a flag, kept in this browser by app, stage and flag, so its next load
 * draws the cards in their shape: the flag (its kind, rules and pins, its variants' figures), the
 * experiment running on it, and how many had stopped.
 */
const Seen = Schema.Struct({
  flag: FlagSummary,
  running: Schema.NullOr(ListedExperiment),
  past: Schema.Finite,
});
type Seen = typeof Seen.Type;

const seenMemory = stageMemory('flag', Seen);

const RememberSeen = Command.make(
  'RememberFlagSeen',
  { args: { key: Schema.String, seen: Seen } },
  ({ key, seen }) => seenMemory.write(key, seen),
);

/** Whose memory: the app's stage's flag. */
const flagKey = (route: typeof FlagRoute.Type) =>
  `${route.params.app}/${stageOf(route)}/${route.params.flag}`;

const rememberedOf = (key: string) => {
  const seen = seenMemory.read(key);
  return seen === null ? null : { key, seen };
};

/** Whose flags: the app's stage. */
const listKey = (route: typeof FlagRoute.Type) => `${route.params.app}/${stageOf(route)}`;

const listedOf = (key: string) => {
  const flags = listedMemory.read(key);
  return flags === null ? null : { key, flags };
};

const FlagMessage = UiSchema.TaggedEnum({
  ReadRemembered: { key: Schema.String, seen: Schema.NullOr(Seen) },
  ReadListed: { key: Schema.String, flags: Schema.NullOr(Schema.Array(FlagSummary)) },
  /** The flags or the experiments answered: what the page draws is remembered. */
  Answered: {},
  SelectedExperiment: { id: Schema.String },
  /** The Rules card's View experiment: the running one's card. */
  ViewedExperiment: {},
  DeletedFlag: {},
});
type FlagMessage = typeof FlagMessage.Type;

export const FlagPage = Html.component({
  name: 'FlagPage',
  props: Schema.Struct({ route: FlagRoute }),
  model: Schema.Struct({
    /** What this browser remembers of the flag (`key` is its `app/stage/flag`). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, seen: Seen })),
    /**
     * The stage's flags as this browser last read them (`key` is its `app/stage`), the Flags list's
     * or another flag page's: whether this one is there at all, and its shape when it is.
     */
    listed: Schema.NullOr(Schema.Struct({ key: Schema.String, flags: Schema.Array(FlagSummary) })),
    /** View experiment's presses: the Experiments card focuses its card on each. */
    reveal: Schema.Finite,
  }),
  message: FlagMessage,
  queries: {
    flags: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => FlagMessage.Answered(),
    },
    // The experiments are read alongside the flags rather than after them, the running ones with
    // their results; a past one the link names has its results read alongside too.
    experiments: {
      query: ListExperiments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => FlagMessage.Answered(),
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
  // What this browser remembers of the flag is read before the first paint, so the cards are drawn
  // in its shape from the start; and again for each flag shown after.
  init: ({ props }) => ({
    remembered: rememberedOf(flagKey(props.route)),
    listed: listedOf(listKey(props.route)),
    reveal: 0,
  }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', flagKey(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => FlagMessage.ReadRemembered({ key, seen: seenMemory.read(key) }))),
    ),
    Subscription.make('listed', listKey(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => FlagMessage.ReadListed({ key, flags: listedMemory.read(key) }))),
    ),
  ],
  update: ($, message) => {
    const route = $.props.route;
    return FlagMessage.match(message, {
      ReadRemembered: ({ key, seen }) =>
        seen === null || $.model.remembered?.key === key ? $.model : $.evolve({ remembered: { key, seen } }),
      ReadListed: ({ key, flags }) =>
        flags === null || $.model.listed?.key === key ? $.model : $.evolve({ listed: { key, flags } }),
      Answered: () => {
        const flags = $.queries.flags;
        if (!AsyncResult.isSuccess(flags)) return $.model;
        const all = flags.value.flags;
        // The stage's flags, for the next load of any of them (this one included, found or not).
        const stageKey = listKey(route);
        const listed =
          $.model.listed?.key === stageKey && JSON.stringify($.model.listed.flags) === JSON.stringify(all)
            ? null
            : { key: stageKey, flags: all };
        const flag = all.find((f) => f.name === route.params.flag);
        const key = flagKey(route);
        const was = $.model.remembered?.key === key ? $.model.remembered.seen : null;
        const experiments = $.queries.experiments;
        // Until the experiments answer, what was remembered of them stands.
        const ran =
          flag !== undefined && AsyncResult.isSuccess(experiments)
            ? experiments.value.experiments.filter((x) => x.flag === flag.name)
            : undefined;
        const now: Seen | undefined =
          flag === undefined
            ? undefined
            : {
                flag,
                running:
                  ran === undefined
                    ? (was?.running ?? null)
                    : (ran.find((x) => x.status === 'running') ?? null),
                past: ran === undefined ? (was?.past ?? 0) : ran.filter((x) => x.status === 'stopped').length,
              };
        const seen =
          now === undefined || (was !== null && JSON.stringify(was) === JSON.stringify(now)) ? null : now;
        if (listed === null && seen === null) return $.model;
        return $.evolve({
          ...(listed === null ? {} : { listed }),
          ...(seen === null ? {} : { remembered: { key, seen } }),
        }).run(
          ...(listed === null ? [] : [RememberListed.make(listed).pipe(Command.asNoop)]),
          ...(seen === null ? [] : [RememberSeen.make({ key, seen }).pipe(Command.asNoop)]),
        );
      },
      SelectedExperiment: (msg) =>
        $.run(Router.patchSearch(FlagRoute, route, { experiment: msg.id }).pipe(Command.asNoop)),
      // Its card shows the running one unless the link named a past one; focus brings it into view.
      ViewedExperiment: () =>
        $.evolve({ reveal: $.model.reveal + 1 }).run(
          ...(route.search.experiment === undefined
            ? []
            : [Router.patchSearch(FlagRoute, route, { experiment: undefined }).pipe(Command.asNoop)]),
        ),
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
  // A flag the stage doesn't have is titled as not found, not by the name typed.
  head: ({ props, queries }) => [
    Head.title(
      AsyncResult.isSuccess(queries.flags) &&
        !queries.flags.value.flags.some((f) => f.name === props.route.params.flag)
        ? pageTitle('Not found', props.route)
        : `${props.route.params.flag} · Flags · ${props.route.params.app}`,
    ),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const name = route.params.flag;
    const stage = stageOf(route);
    const here = hereOf(route);
    const result = h.queries.flags;
    const seen = model.remembered?.key === flagKey(route) ? model.remembered.seen : null;
    // The stage's flags when this browser last read them: the freshest word on this one's shape, or
    // that the stage didn't have it.
    const listed = model.listed?.key === listKey(route) ? model.listed.flags : null;
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      // Drawn as this browser last saw the flag, else as the link that brought here says it is
      // (the list's links carry its shape), else as the likeliest kind, an on-or-off one.
      const read = listed?.find((f) => f.name === name) ?? seen?.flag;
      const known = read ?? flagFromShape(name, route.search);
      const held = known === undefined ? undefined : heldOf(known);
      return Page(h, {
        children:
          failure === undefined && listed !== null && known === undefined
            ? // Not there last time: drawn as not found, rather than as a flag that turns out missing.
              notFound(h, { app, name, stage, here, loading: true })
            : failure === undefined
              ? [
                  header(h, name, aboutLoading(h, known, read === undefined), {
                    declared: known?.declared,
                    // The switch's room: on a phone it's a line under the name.
                    actions: [
                      h.span
                        .class('flag-switch')
                        .attr('aria-hidden', 'true')
                        .children(
                          Ghost(h, 'rounded-full', [h.span.class('toggle')]),
                          h.span
                            .class('t-small')
                            .children(
                              SkeletonText(
                                h,
                                `${known?.state.enabled === false ? 'Off' : 'On'}${held === undefined ? '' : ` · ${held}`}`,
                              ),
                            ),
                        ),
                      known === undefined || known.declared
                        ? null
                        : Ghost(h, 'rounded-(--radius-control)', [
                            Button(h, { icon: 'remove' }).attr('tabindex', '-1').children('Delete rules…'),
                          ]),
                    ],
                  }),
                  // The total, then each variant's, named once read; a variant's share is noted under
                  // it only when anyone read the flag.
                  // Each part keyed: the loaded page leads with FlagUndo, so parts matched by place
                  // would each take over the node of the one before. The figures are new nodes when
                  // they land, as every page's skeletons are, rather than these moved.
                  StatsLoading(
                    h,
                    [
                      'Exposures, 24 hours',
                      ...(known === undefined ? [null, null] : shownVariants(known).map(() => null)),
                    ],
                    'words',
                    known === undefined
                      ? undefined
                      : [true, ...shownVariants(known).map(() => exposureTotal(known) > 0)],
                  )
                    .key('flag-stats-loading')
                    .class('flag-stats'),
                  RulesLoading(h, known),
                  ExperimentsLoading(h, { flag: known, running: seen?.running, past: seen?.past }),
                ]
              : [
                  header(h, name, []),
                  Panel(h, {
                    label: name,
                    children: [
                      ErrorState(h, {
                        key: 'error',
                        props: { title: `Couldn't load ${name}`, failure: failure },
                      }),
                    ],
                  }),
                ],
      });
    }
    const flag = result.value.flags.find((f) => f.name === name);
    if (flag === undefined) {
      return Page(h, { children: notFound(h, { app, name, stage, here, loading: false }) });
    }
    const variants = variantsOf(flag);
    return Page(h, {
      children: [
        FlagUndo(h, { key: 'undo', props: { app } }),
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
        exposureFigures(h, flag),
        Rules(h, {
          key: `rules:${flag.name}`,
          props: { app, stage, flag },
          onEmit: { ViewedExperiment: () => FlagMessage.ViewedExperiment() },
        }),
        Experiments(h, {
          key: 'experiments',
          props: {
            app,
            stage,
            flag,
            time: timeOf(route),
            ...(route.search.experiment === undefined ? {} : { experiment: route.search.experiment }),
            ...(seen === null ? {} : { remembered: { running: seen.running, past: seen.past } }),
            reveal: model.reveal,
          },
          onEmit: { Selected: ({ id }) => FlagMessage.SelectedExperiment({ id }) },
        }),
      ],
    });
  },
});

/** The variants with a figure of their own: the declared ones, and any others read. */
const shownVariants = (flag: FlagSummary) => exposedVariants(variantsOf(flag), flag.exposures);

/** How many reads of the flag in the last day. */
const exposureTotal = (flag: FlagSummary) =>
  shownVariants(flag).reduce((n, v) => n + (flag.exposures[v] ?? 0), 0);

/** What a flag the stage doesn't have says, after its title. */
const NOT_FOUND = "Its stage's live deployment doesn't declare it, and it has no rules kept.";

/**
 * A flag the stage doesn't have: its name, and a card saying so. While it's read (`loading`, when it
 * wasn't there last time either), the card's lines are shimmers in their words' shape.
 */
const notFound = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly name: string;
    readonly stage: string;
    readonly here: Here;
    readonly loading: boolean;
  },
) => {
  const { app, name, stage, here, loading } = options;
  const title = `No flag ${name} on ${stage}`;
  return [
    header(h, name, []),
    Panel(h, {
      label: name,
      children: [
        loading
          ? h.div
              .key('empty-loading')
              .class('empty')
              .attr('aria-busy', 'true')
              .children(
                Skeleton(h, 'mb-2 size-9 rounded-[10px]'),
                h.p.class('empty-title').children(SkeletonText(h, title)),
                h.div.class('empty-body').children(SkeletonText(h, `${NOT_FOUND} All flags`)),
              )
          : EmptyState(h, {
              icon: 'flag',
              title,
              children: [
                `${NOT_FOUND} `,
                h.a
                  .class('link')
                  .attr('href', pageHref(app, 'Flags', here))
                  .children('All flags'),
              ],
            }),
      ],
    })
      // Its own node, not the loading flag's Rules card in its place, so nothing it replaces moves.
      .key('flag-not-found'),
  ];
};

/**
 * The line under the name while the flag is read, in its words' faces (the variants' code is a touch
 * taller than the words round it): the words this browser last saw, else an on-or-off flag's.
 */
// `guessed`: the flag is only what its link says, which leaves out who changed it last and when.
const aboutLoading = <M>(h: Html.H<M>, flag: FlagSummary | undefined, guessed: boolean) => {
  const words = (text: string) => SkeletonText(h, text);
  const changed = ' · changed 2d ago by someone';
  if (flag === undefined) {
    return [
      words('On or off: '),
      h.code.class('mono').children(words('false')),
      words(' (default), '),
      h.code.class('mono').children(words('true')),
      words(changed),
    ];
  }
  return [
    words(flag.variants === undefined ? 'On or off: ' : 'Variants: '),
    h.span.children(
      variantsOf(flag).map((v, i) =>
        h.span
          .key(v)
          .children(
            i > 0 ? words(', ') : null,
            h.code.class('mono').children(words(v)),
            i === 0 ? words(' (default)') : null,
          ),
      ),
    ),
    flag.updatedAt === undefined
      ? guessed
        ? words(changed)
        : null
      : words(
          ` · changed ${relTime(flag.updatedAt)}${flag.updatedBy === undefined ? '' : ` by ${flag.updatedBy}`}`,
        ),
  ];
};

const header = <M, D extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  name: string,
  about: D,
  options: { readonly declared?: boolean | undefined; readonly actions?: A } = {},
) =>
  h.header
    .key('flag-header')
    .class('flex flex-wrap items-end gap-x-4 gap-y-2')
    .children(
      // The name and its words keep room for themselves: on a phone, the actions wrap under them.
      h.div.class('grid min-w-0 flex-1 basis-[min(100%,20rem)] gap-0.5').children(
        h.div.class('flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1').children(
          h.h1.class('t-heading-xl min-w-0 font-mono break-all').children(name),
          // The state, on the flag's name in both its loading and loaded heads; Rules says what it means.
          options.declared === false
            ? Badge(h, 'Not declared', 'warn').attr('title', "The live deployment doesn't declare this flag")
            : null,
        ),
        h.p.class('t-secondary').children(about),
      ),
      options.actions === undefined
        ? null
        : // A control's height whether it holds the switch alone or Delete rules… too, so a flag
          // first drawn as declared doesn't grow when it turns out not to be (a line of its own on a phone).
          h.div.class('flex min-h-(--control-height) flex-wrap items-center gap-3').children(options.actions),
    );

/**
 * The last day's exposures: how many users and sessions read the flag, split by variant (the bar),
 * then each variant's count and share, in the flag's own colours.
 */
const exposureFigures = (h: Html.H<FlagMessage>, flag: FlagSummary) => {
  const known = shownVariants(flag);
  const total = exposureTotal(flag);
  return h.div
    .key('flag-stats')
    .class('stats flag-stats')
    .children(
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
