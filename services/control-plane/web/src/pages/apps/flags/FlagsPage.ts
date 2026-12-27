/**
 * An app's flags, each worked from its row on production and on a preview beside it: a preview's
 * change is made at once, with Undo, and production's wait together for one review. How often each was
 * read on production, who changed it last, and what changed lately on any of them.
 */
import '../../../styles/flags.css';
import { type FlagSummary, flagVariants, PROD_STAGE } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { agoFormat, fmtNum } from '#domain/format';
import { ConfigLink } from '../../../features/deployments/ConfigLink.ts';
import { PROD } from '../../../features/flags/changes.ts';
import { FlagCommandsLive } from '../../../features/flags/commands.ts';
import { EvaluatedCell, evaluationsOf } from '../../../features/flags/Evaluated.ts';
import { FlagControl } from '../../../features/flags/FlagControl.ts';
import { RecentFlagChanges } from '../../../features/flags/Recent.ts';
import { FlagReview } from '../../../features/flags/Review.ts';
import { variantLabel } from '../../../features/flags/settings.ts';
import { previewBeside } from '../../../features/flags/stages.ts';
import { flagHref, hereOf, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { FlagsLive, ListFlags } from '../../../queries/flags.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { IndexTable, IndexTools, TwoLines } from '../../../ui/IndexTable.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, WithCode } from '../../../ui/parts.ts';

const FlagsRoute = AppRoute.subset(['Flags']);

const FlagsMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  ClearedFilters: {},
});
type FlagsMessage = typeof FlagsMessage.Type;

/** One flag, on each stage that has it. */
interface FlagRow {
  readonly name: string;
  /** As either stage says it: production's where it has it. */
  readonly any: FlagSummary;
  readonly on: Readonly<Record<string, FlagSummary | undefined>>;
}

/** Every flag of either stage: the declared ones first, each stage's order kept. */
const rowsOf = (
  stages: ReadonlyArray<{ readonly stage: string; readonly flags: ReadonlyArray<FlagSummary> }>,
): ReadonlyArray<FlagRow> => {
  const names = [...new Set(stages.flatMap(({ flags }) => flags.map((flag) => flag.name)))];
  return names
    .map((name) => {
      const on = Object.fromEntries(
        stages.map(({ stage, flags }) => [stage, flags.find((flag) => flag.name === name)]),
      );
      const known = Object.values(on).filter((flag) => flag !== undefined);
      return { name, on, any: known.find((flag) => flag.declared) ?? known[0]! };
    })
    .toSorted((a, b) => Number(b.any.declared) - Number(a.any.declared));
};

const HELP =
  'Flags are declared in plat.config.ts. What they serve is set here for each stage, and reaches its servers and browsers within 30 seconds, without a deploy. A preview changes at once; changes on prod are reviewed first.';

export const FlagsPage = Html.component({
  name: 'FlagsPage',
  props: Schema.Struct({ route: FlagsRoute }),
  model: Schema.Null,
  message: FlagsMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    prod: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: PROD }),
    },
    uses: { query: GetUses, args: ({ props }) => evaluationsOf(props.route.params.app, PROD) },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    preview: {
      query: ListFlags,
      args: ({ props, queries }) => {
        const stage = previewBeside(
          AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined,
          stageOf(props.route),
        );
        return stage === undefined ? undefined : { app: props.route.params.app, stage };
      },
      // What a control sets starts from what its own stage serves, never another's.
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) =>
      $.run(
        Router.patchSearch(
          FlagsRoute,
          $.props.route,
          { q: message._tag === 'ChangedText' && message.text !== '' ? message.text : undefined },
          { history: 'replace' },
        ).pipe(Command.asNoop),
      ),
    head: ({ props }) => [Head.title(pageTitle('Flags', props.route))],
    view: (h) => {
      const ago = agoFormat(h.reads.prefs?.utc === true);
      const { route } = h.props;
      const { app } = route.params;
      const { q = '' } = route.search;
      const stage = stageOf(route);
      const here = hereOf(route);
      const { prod, preview } = h.queries;
      const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
      const beside = previewBeside(summary, stage);
      // Which preview goes beside production is known with the app's stages: rows without it would
      // take their columns' widths, then give them up.
      const decided = beside !== undefined || !AsyncResult.isInitial(h.queries.summary);
      const onProd = AsyncResult.isSuccess(prod) ? prod.value.flags : undefined;
      const onPreview =
        beside !== undefined && AsyncResult.isSuccess(preview) ? preview.value.flags : undefined;
      // Rows from the preview alone would say nothing of production, so its answer is waited for; and
      // the preview's, which may have more: a row that came later would push the others down.
      const all =
        !decided ||
        onProd === undefined ||
        (beside !== undefined && onPreview === undefined && !AsyncResult.isFailure(preview))
          ? undefined
          : rowsOf([
              { stage: PROD_STAGE, flags: onProd },
              ...(beside === undefined ? [] : [{ stage: beside, flags: onPreview ?? [] }]),
            ]);
      const text = q.trim().toLowerCase();
      const rows = all?.filter(({ name, any }) =>
        `${name} ${any.description ?? ''} ${(any.variants ?? []).join(' ')}`.toLowerCase().includes(text),
      );
      const none = all !== undefined && all.length === 0;
      const besides = { width: 160, yields: stage === PROD ? 4 : undefined, card: 'line' } as const;
      const control = (on: StageName, failure: ApiFailure | undefined) => (row: FlagRow) => {
        const flag = row.on[on];
        // Its name says it's declared nowhere: each stage saying it again would add nothing.
        if (!row.any.declared) return h.span.class('flag-none flag-nowhere').children('—');
        return flag !== undefined
          ? FlagControl(h, { key: `${on}:${row.name}`, props: { app, stage: on, flag } })
          : failure !== undefined
            ? UnreadCell(h, `Couldn’t load the flags on ${on}`)
            : h.span.class('flag-none').attr('title', `${on} doesn’t declare it`).children('Not declared');
      };
      return Page(h, {
        title: 'Flags',
        children: [
          none
            ? null
            : IndexTools(h, {
                children: [
                  FilterField(h, {
                    value: q,
                    label: 'Filter flags',
                    onInput: (value) => FlagsMessage.ChangedText({ text: value }),
                  }),
                  text !== '' && rows !== undefined && rows.length > 0
                    ? ClearFilters(h, FlagsMessage.ClearedFilters())
                    : null,
                ],
                end: [
                  HelpTip(h, { key: 'help', props: { label: 'About flags', text: HELP } }),
                  ConfigLink(h, { summary: h.queries.summary, app, stage, here, what: 'flags' }),
                ],
              }).key('tools'),
          IndexTable(h, {
            label: 'Flags',
            noun: 'the flags',
            held: app,
            filling: awaited(h.queries.uses, h.queries.summary, preview),
            waiting: AsyncResult.isSuccess(prod) && prod.waiting && !AsyncResult.isInitial(preview),
            rows,
            failure: failureOf(prod),
            id: (row) => row.name,
            name: {
              label: 'Flag',
              mono: true,
              wraps: true,
              least: 240,
              // A sentence of what it's for.
              room: 336,
              href: ({ name, on }) =>
                flagHref(
                  app,
                  // On the stage it's opened from, unless only the other one has it.
                  on[stage] !== undefined || beside === undefined
                    ? here
                    : { ...here, stage: stage === PROD ? beside : PROD },
                  name,
                ),
              text: (row) => row.name,
              beside: ({ any }) =>
                any.declared
                  ? any.variants === undefined
                    ? null
                    : h.span.class('flag-kind').children(any.variants.join(' · '))
                  : Badge(h, 'Not declared', 'warn'),
              sub: ({ any }) =>
                any.description ??
                (any.declared ? 'No description' : 'No longer declared; its rules are kept'),
            },
            columns: [
              {
                key: PROD_STAGE,
                label: PROD_STAGE,
                stage: true,
                width: 160,
                yields: stage === PROD ? undefined : 4,
                card: 'line',
                cell: control(PROD, undefined),
              },
              ...(beside === undefined
                ? // Its place is kept until the app's stages say whether there's one.
                  decided
                  ? []
                  : [{ key: 'preview', label: '', ...besides, cell: () => null }]
                : [
                    {
                      key: 'preview',
                      label: beside,
                      stage: true,
                      ...besides,
                      cell: control(beside, failureOf(preview)),
                    },
                  ]),
              {
                key: 'exposures',
                label: 'Exposures on prod, last 24 hours',
                title: 'Reads of the flag by a request or a page view, by what it answered',
                width: [208, 216],
                yields: 2,
                cell: (row) => exposuresOf(h, row.on[PROD_STAGE]),
              },
              {
                key: 'evaluated',
                label: 'Evaluated in',
                title: 'The routes and jobs that evaluated it on prod, last 7 days',
                width: 160,
                yields: 1,
                cell: (row) => EvaluatedCell(h, { uses: h.queries.uses, stage: PROD, flag: row.name }),
              },
              {
                key: 'changed',
                label: 'Changed',
                width: 124,
                yields: 3,
                cell: (row) => changedOf(h, row, ago),
              },
            ],
            empty: none
              ? EmptyState(h, {
                  icon: 'flag',
                  title: 'No flags declared',
                  children: WithCode(
                    h,
                    'Declare them under `flags` in `plat.config.ts` and deploy, then choose here who gets each.',
                  ),
                })
              : NoMatches(h, {
                  title: `No flags match “${q.trim()}”`,
                  onClear: FlagsMessage.ClearedFilters(),
                }),
          }),
          none ? null : RecentFlagChanges(h, { key: 'recent', props: { app, here } }),
          onProd === undefined ? null : FlagReview(h, { key: 'review', props: { app, flags: onProd } }),
        ],
      });
    },
  })
  .pipe(Component.provide([FlagCommandsLive, FlagsLive, UsesLive]));

/** How many reads got something else than its default, of all of them: how far it really reaches. */
const exposuresOf = (h: Html.H<FlagsMessage>, flag: FlagSummary | undefined) => {
  const counts = Object.entries(flag?.exposures ?? {}).filter(([, n]) => n > 0);
  const total = counts.reduce((sum, [, n]) => sum + n, 0);
  if (flag === undefined) return h.span.class('t-secondary').children('—');
  if (total === 0) return h.span.class('flag-none').children('None');
  const [off = ''] = flagVariants(flag);
  const [only] = counts;
  const said = (variant: string) => variantLabel(flag, variant);
  // All one variant: which, rather than a bar that's full either way.
  const on = total - (flag.exposures[off] ?? 0);
  const [share, words] =
    counts.length === 1 && only !== undefined
      ? [flag.variants === undefined && only[0] === off ? 0 : 1, `all ${said(only[0])} · ${fmtNum(total)}`]
      : flag.variants === undefined
        ? [on / total, undefined]
        : [on / total, counts.map(([variant, n]) => `${variant} ${fmtNum(n)}`).join(' · ')];
  return h.div.class('flag-share').children(
    h.div
      .class('meter')
      .attr('aria-hidden', 'true')
      .children(h.span.style({ width: `${(share * 100).toFixed(1)}%` })),
    h.div.class('flag-share-words').children(words ?? [h.b.children(fmtNum(on)), ` of ${fmtNum(total)} on`]),
  );
};

/** When it was last changed on either stage, and by whom. */
const changedOf = (h: Html.H<FlagsMessage>, row: FlagRow, ago: (iso: string) => string) => {
  const last = Object.values(row.on)
    .filter((flag) => flag?.updatedAt !== undefined)
    .toSorted((a, b) => b!.updatedAt!.localeCompare(a!.updatedAt!))[0];
  return last?.updatedAt === undefined
    ? h.span.class('flag-none').children('Never set')
    : TwoLines(h, ago(last.updatedAt), last.updatedBy ?? '');
};
