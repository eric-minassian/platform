/**
 * A stage's feature flags: every flag the live deployment declares (and the
 * kept rules of ones it dropped), each with its switch, who gets what, the
 * users it pins, its last day's exposures by variant and its running
 * experiment. Changes reach servers and browsers within 30 seconds, without a
 * deploy.
 */
import { FlagSummary } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { relTime } from '#domain/format';
import {
  DeleteFlagDialog,
  Exposures,
  FlagSwitch,
  FlagUndo,
  flagMenu,
  flagShapeOf,
  listedMemory,
  overridesText,
  RememberListed,
  rulesText,
  variantsOf,
} from '../../../features/flags/parts.ts';
import { flagHref, type Here, hereOf, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { ListFlags } from '../../../queries/flags.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyLoading, EmptyState, PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';
import { Row, RowControls, RowLink } from '../../../ui/rows.ts';

const FlagsRoute = AppRoute.subset(['Flags']);

const FlagsMessage = UiSchema.TaggedEnum({
  OpenedFlag: { flag: Schema.String },
  /** `after`: the id of what takes focus once the rules are deleted, and the row with them. */
  AskedDelete: { flag: Schema.String, after: Schema.String },
  ClosedDelete: {},
  ReadListed: { key: Schema.String, flags: Schema.NullOr(Schema.Array(FlagSummary)) },
  /** The flags answered: the stage's are remembered. */
  Answered: {},
});

/** Whose flags: the app's stage. */
const listKey = (route: typeof FlagsRoute.Type) => `${route.params.app}/${stageOf(route)}`;

const listedOf = (key: string) => {
  const flags = listedMemory.read(key);
  return flags === null ? null : { key, flags };
};

export const FlagsPage = Html.component({
  name: 'FlagsPage',
  props: Schema.Struct({ route: FlagsRoute }),
  model: Schema.Struct({
    /**
     * The dropped flag whose rules a delete is asked about. The page keeps the question, past the
     * row that asked (it goes with the rules), and while it closes (`open` false).
     */
    deleting: Schema.NullOr(
      Schema.Struct({ flag: Schema.String, after: Schema.String, open: Schema.Boolean }),
    ),
    /** The stage's flags as this browser last read them (`key` is its `app/stage`): the rows held. */
    listed: Schema.NullOr(Schema.Struct({ key: Schema.String, flags: Schema.Array(FlagSummary) })),
  }),
  message: FlagsMessage,
  restore: (model) => ({ ...model, deleting: null }),
  queries: {
    flags: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => FlagsMessage.Answered(),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
}).make({
  init: ({ props }) => ({ deleting: null, listed: listedOf(listKey(props.route)) }),
  subscriptions: ({ props }) => [
    Subscription.make('listed', listKey(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => FlagsMessage.ReadListed({ key, flags: listedMemory.read(key) }))),
    ),
  ],
  update: ($, message) =>
    FlagsMessage.match(message, {
      ReadListed: ({ key, flags }) =>
        flags === null || $.model.listed?.key === key ? $.model : $.evolve({ listed: { key, flags } }),
      Answered: () => {
        const result = $.queries.flags;
        if (!AsyncResult.isSuccess(result)) return $.model;
        const key = listKey($.props.route);
        const flags = result.value.flags;
        return $.model.listed?.key === key && JSON.stringify($.model.listed.flags) === JSON.stringify(flags)
          ? $.model
          : $.evolve({ listed: { key, flags } }).run(
              RememberListed.make({ key, flags }).pipe(Command.asNoop),
            );
      },
      // The flag's shape goes with it, as its link's does, so its page draws it as it is.
      OpenedFlag: ({ flag }) => {
        const { params, search } = $.props.route;
        const result = $.queries.flags;
        const listed = AsyncResult.isSuccess(result)
          ? result.value.flags.find((f) => f.name === flag)
          : undefined;
        return $.run(
          Router.push(
            AppRoute,
            AppRoute.Flag({
              params: { app: params.app, flag },
              search: {
                stage: search.stage,
                range: search.range,
                from: search.from,
                to: search.to,
                ...(listed === undefined ? {} : flagShapeOf(listed)),
              },
            }),
          ).pipe(Command.asNoop),
        );
      },
      AskedDelete: ({ flag, after }) => $.evolve({ deleting: { flag, after, open: true } }),
      ClosedDelete: () => $.evolve({ deleting: (d) => (d === null ? null : { ...d, open: false }) }),
    }),
  head: ({ props }) => [Head.title(pageTitle('Flags', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const { deleting } = model;
    const here = hereOf(route);
    const result = h.queries.flags;
    const failure = failureOf(result);
    // A stage whose deployment declares no flags gets the layout's message once its manifest is read:
    // until then a read without declared flags holds the skeleton, rather than an empty table first.
    const undecided = AsyncResult.isInitial(h.queries.live) || AsyncResult.isInitial(h.queries.summary);
    const flags = AsyncResult.isSuccess(result) ? result.value.flags : undefined;
    // As many rows as the stage had last time (or the line saying it had none); four on a first visit.
    const rows = model.listed?.key === listKey(route) ? model.listed.flags.length : undefined;
    return Page(h, {
      children: [
        FlagUndo(h, { key: 'undo', props: { app } }),
        PageHeader(h, {
          title: 'Flags',
          about: [
            'Declared in ',
            h.code.class('mono').children('plat.config.ts'),
            ". Changes here reach the stage's servers and browsers within 30 seconds, without a deploy.",
          ],
        }),
        Panel(h, {
          label: 'Flags',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          children: [
            flags === undefined || (undecided && !flags.some((f) => f.declared))
              ? failure !== undefined && flags === undefined
                ? ErrorState(h, {
                    key: 'error',
                    props: { title: "Couldn't load the flags", failure: failure },
                  })
                : rows === 0
                  ? EmptyLoading(h, { body: NO_FLAGS })
                  : flagsLoading(h, rows ?? 4)
              : flags.length === 0
                ? EmptyState(h, {
                    icon: 'flag',
                    title: `No flags on ${stage}`,
                    children: [
                      'Declare them in ',
                      h.code.class('mono').children('plat.config.ts'),
                      ' and deploy.',
                    ],
                  })
                : flagsTable(
                    h,
                    flags.toSorted(
                      (a, b) => Number(b.declared) - Number(a.declared) || a.name.localeCompare(b.name),
                    ),
                    { app, stage, here },
                  ),
          ],
        })
          // Where focus goes once the last flag's rules are deleted, and its row with them.
          .id(flagIds.panel(h))
          .attr('tabindex', '-1'),
        deleting === null
          ? null
          : DeleteFlagDialog(h, {
              key: `delete:${deleting.flag}`,
              props: {
                app,
                stage,
                name: deleting.flag,
                open: deleting.open,
                menuId: flagIds.menu(h, deleting.flag),
                after: deleting.after,
              },
              onEmit: {
                Closed: () => FlagsMessage.ClosedDelete(),
                Deleted: () => FlagsMessage.ClosedDelete(),
              },
            }),
      ],
    });
  },
});

/** The ids of what takes focus once a flag's rules are deleted (`DeleteFlag`'s `after`). */
const flagIds = {
  panel: <M>(h: Html.H<M>) => h.id('flags'),
  row: <M>(h: Html.H<M>, name: string) => h.id('flag-row', name),
  menu: <M>(h: Html.H<M>, name: string) => h.id('flag-menu', name),
};

/**
 * Once `flags[at]`'s rules are deleted, focus goes on to the row of the flag listed after it (else
 * before it). None left, the list itself takes it.
 */
const afterDelete = <M>(h: Html.H<M>, flags: ReadonlyArray<FlagSummary>, at: number) => {
  const beside = flags[at + 1] ?? flags[at - 1];
  return beside === undefined ? flagIds.panel(h) : flagIds.row(h, beside.name);
};

const flagsTable = (
  h: Html.H<typeof FlagsMessage.Type>,
  flags: ReadonlyArray<FlagSummary>,
  options: { readonly app: AppName; readonly stage: StageName; readonly here: Here },
) => {
  const { app, stage, here } = options;
  // Only a dropped flag has a menu: without one, there's no column for them.
  const menus = flags.some((f) => !f.declared);
  return h.table
    .class('tbl flags-table')
    .attr('aria-label', 'Flags')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.class('max-sm:w-full').children('Flag'),
          h.th.children('Status'),
          h.th.class('max-sm:hidden').children('Who gets what'),
          h.th.class('max-sm:hidden w-full').children('Exposures, 24 hours'),
          h.th.class('max-wide:hidden').children('Changed'),
          menus
            ? h.th
                .class('max-sm:hidden')
                .attr('data-shrink', '')
                .children(h.span.class('sr-only').children('Actions'))
            : null,
        ),
      ),
      h.tbody.children(
        flags.map((f, at) => {
          // A click anywhere on the row opens the flag, but on its switch, its menu and its experiment's
          // link; its name is the flag's link, to open in a tab.
          return Row(h, { open: FlagsMessage.OpenedFlag({ flag: f.name }), label: f.name })
            .key(f.name)
            .id(flagIds.row(h, f.name))
            .children(
              h.td.class('max-sm:max-w-0').children(
                h.div.class('flag-name').children(
                  h.span.class('flag-name-line').children(
                    RowLink(h, flagHref(app, here, f.name, undefined, flagShapeOf(f)))
                      .class('mono truncate font-medium')
                      .children(f.name),
                    f.declared ? null : Badge(h, 'Not declared', 'warn'),
                    f.state.experiment === undefined
                      ? null
                      : RowControls(h, [
                          h.a
                            .class('shrink-0')
                            .attr('href', flagHref(app, here, f.name, f.state.experiment.id, flagShapeOf(f)))
                            .children(Badge(h, 'Experiment running')),
                        ]),
                  ),
                  h.span
                    .class('t-small t-secondary truncate max-sm:hidden')
                    .children(f.variants === undefined ? 'On or off' : variantsOf(f).join(' · ')),
                  // A phone shows who gets what here, in place of its own column.
                  h.span.class('t-small t-secondary truncate sm:hidden').children(rulesText(f.state)),
                ),
              ),
              // The switch keeps its own clicks (`FlagSwitch`); its words, "Held on by its
              // experiment", open the row.
              h.td.children(
                FlagSwitch(h, { key: `switch:${f.name}`, props: { app, stage, flag: f, stacked: true } }),
              ),
              h.td
                .class('max-sm:hidden')
                .children(
                  h.div
                    .class('flex min-w-0 flex-col gap-0.5', !f.declared && 'opacity-60')
                    .children(
                      h.span.class('truncate').children(rulesText(f.state)),
                      h.span.class('t-small t-secondary truncate').children(overridesText(f.state)),
                    ),
                ),
              // Takes the room the other columns leave; its legend wraps rather than widening the table.
              h.td
                .class('max-sm:hidden max-w-0')
                .children(
                  h.div
                    .class('w-full max-w-64')
                    .children(Exposures(h, { variants: variantsOf(f), exposures: f.exposures })),
                ),
              h.td.class('max-wide:hidden').children(
                f.updatedAt === undefined
                  ? h.span.class('t-secondary').children('Never')
                  : h.span.class('flex flex-col whitespace-nowrap').children(
                      h.span.class('t-secondary').children(relTime(f.updatedAt)),
                      // Who changed it, on a line of its own: the same two lines whether or not it says.
                      h.span.class('t-small t-secondary truncate').children(f.updatedBy ?? '​'),
                    ),
              ),
              // A dropped flag's menu, holding the delete of its rules; a declared one's would only repeat
              // the row's links. On a phone a flag's page has its Delete.
              !menus
                ? null
                : f.declared
                  ? h.td.class('max-sm:hidden').attr('data-shrink', '')
                  : h.td
                      .class('max-sm:hidden')
                      .attr('data-shrink', '')
                      .children(
                        RowControls(h, [
                          flagMenu(h, {
                            name: f.name,
                            id: flagIds.menu(h, f.name),
                            onDelete: FlagsMessage.AskedDelete({
                              flag: f.name,
                              after: afterDelete(h, flags, at),
                            }),
                          }),
                        ]),
                      ),
            );
        }),
      ),
    );
};

/** The empty list's line, as its loading state draws it. */
const NO_FLAGS = 'Declare them in plat.config.ts and deploy.';

const flagsLoading = <M>(h: Html.H<M>, rows: number) =>
  h.div
    .class('flex flex-col')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: rows }, (_, i) =>
        h.div
          .key(String(i))
          .class('flex h-[62px] items-center gap-6 border-b border-[var(--divider-2)] px-4')
          .children(
            h.div.class('grid w-48 gap-1.5').children(Skeleton(h, 'h-3.5 w-32'), Skeleton(h, 'h-3 w-24')),
            Skeleton(h, 'h-4 w-16'),
            Skeleton(h, 'h-3.5 w-36 max-sm:hidden'),
            Skeleton(h, 'h-1.5 w-48 max-sm:hidden'),
          ),
      ),
    );
