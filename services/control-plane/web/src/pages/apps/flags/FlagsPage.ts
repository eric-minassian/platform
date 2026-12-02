/**
 * A stage's feature flags: every flag the live deployment declares (and the
 * kept rules of ones it dropped), each with its switch, who gets what, the
 * users it pins, its last day's exposures by variant and its running
 * experiment. Changes reach servers and browsers within 30 seconds, without a
 * deploy.
 */
import type { FlagSummary } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { relTime } from '#domain/format';
import {
  DeleteFlag,
  Exposures,
  FlagSwitch,
  overridesText,
  rulesText,
  variantsOf,
} from '../../../features/flags/parts.ts';
import { flagHref, type Here, hereOf, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { ListFlags } from '../../../queries/flags.ts';
import { AppRoute } from '../../../routes.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';

const FlagsRoute = AppRoute.subset(['Flags']);

const FlagsMessage = UiSchema.TaggedEnum({ OpenedFlag: { flag: Schema.String } });

export const FlagsPage = Html.component({
  name: 'FlagsPage',
  props: Schema.Struct({ route: FlagsRoute }),
  model: Schema.Null,
  message: FlagsMessage,
  queries: {
    flags: {
      query: ListFlags,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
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
  init: () => null,
  update: ($, { flag }) => {
    const { params, search } = $.props.route;
    return $.run(
      Router.push(
        AppRoute,
        AppRoute.Flag({
          params: { app: params.app, flag },
          search: { stage: search.stage, range: search.range, from: search.from, to: search.to },
        }),
      ).pipe(Command.asNoop),
    );
  },
  head: ({ props }) => [Head.title(pageTitle('Flags', props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const here = hereOf(route);
    const result = h.queries.flags;
    const failure = failureOf(result);
    // A stage whose deployment declares no flags gets the layout's message once its manifest is read:
    // until then a read without declared flags holds the skeleton, rather than an empty table first.
    const undecided = AsyncResult.isInitial(h.queries.live) || AsyncResult.isInitial(h.queries.summary);
    const flags = AsyncResult.isSuccess(result) ? result.value.flags : undefined;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Flags',
          about: [
            'Declared in ',
            h.code.class('mono').children('plat.config.ts'),
            '. Changes here reach the stage’s servers and browsers within 30 seconds, without a deploy.',
          ],
        }),
        Panel(h, {
          label: 'Flags',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          children: [
            flags === undefined || (undecided && !flags.some((f) => f.declared))
              ? failure !== undefined && flags === undefined
                ? h.p.class('t-secondary px-5 py-6').attr('role', 'alert').children(failureMessage(failure))
                : flagsLoading(h)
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
        }),
      ],
    });
  },
});

const flagsTable = (
  h: Html.H<typeof FlagsMessage.Type>,
  flags: ReadonlyArray<FlagSummary>,
  options: { readonly app: AppName; readonly stage: StageName; readonly here: Here },
) => {
  const { app, stage, here } = options;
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
          h.th
            .class('max-sm:hidden')
            .attr('data-shrink', '')
            .children(h.span.class('sr-only').children('Actions')),
        ),
      ),
      h.tbody.children(
        flags.map((f) => {
          const open = FlagsMessage.OpenedFlag({ flag: f.name });
          // The name cell holds the flag's links (its page, its experiment); the rest of the row opens
          // the flag here, but for its switch and its delete.
          const cell = () => h.td.on('click', open);
          return h.tr
            .key(f.name)
            .attrs({ 'data-clickable': '', 'aria-label': f.name })
            .children(
              h.td.class('max-sm:max-w-0').children(
                h.div.class('flag-name').children(
                  h.span.class('flag-name-line').children(
                    h.a
                      .class('link mono truncate font-medium')
                      .attrs({ href: flagHref(app, here, f.name), 'data-plain': '' })
                      .children(f.name),
                    f.declared ? null : Badge(h, 'Not declared', 'warn'),
                    f.state.experiment === undefined
                      ? null
                      : h.a
                          .class('shrink-0')
                          .attr('href', flagHref(app, here, f.name, f.state.experiment.id))
                          .children(Badge(h, 'Experiment running', 'info')),
                  ),
                  h.span
                    .class('t-small t-secondary truncate max-sm:hidden')
                    .children(f.variants === undefined ? 'On or off' : variantsOf(f).join(' · ')),
                  // A phone shows who gets what here, in place of its own column.
                  h.span.class('t-small t-secondary truncate sm:hidden').children(rulesText(f.state)),
                ),
              ),
              h.td.children(
                FlagSwitch(h, { key: `switch:${f.name}`, props: { app, stage, flag: f, stacked: true } }),
              ),
              cell()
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
              cell()
                .class('max-sm:hidden max-w-0')
                .children(
                  h.div
                    .class('w-full max-w-64')
                    .children(Exposures(h, { variants: variantsOf(f), exposures: f.exposures })),
                ),
              cell()
                .class('max-wide:hidden')
                .children(
                  f.updatedAt === undefined
                    ? h.span.class('t-secondary').children('Never')
                    : h.span.class('flex flex-col whitespace-nowrap').children(
                        h.span.class('t-secondary').children(relTime(f.updatedAt)),
                        // Who changed it, on a line of its own: the same two lines whether or not it says.
                        h.span.class('t-small t-secondary truncate').children(f.updatedBy ?? '​'),
                      ),
                ),
              // On a phone a flag's page has its Delete.
              h.td
                .class('max-sm:hidden')
                .attr('data-shrink', '')
                .children(
                  f.declared
                    ? null
                    : DeleteFlag(h, {
                        key: `delete:${f.name}`,
                        props: { app, stage, name: f.name, size: 's' },
                      }),
                ),
            );
        }),
      ),
    );
};

const flagsLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('flex flex-col')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: 4 }, (_, i) =>
        h.div
          .key(String(i))
          .class('flex h-[62px] items-center gap-6 border-b border-[var(--divider-2)] px-5')
          .children(
            h.div.class('grid w-48 gap-1.5').children(Skeleton(h, 'h-3.5 w-32'), Skeleton(h, 'h-3 w-24')),
            Skeleton(h, 'h-4 w-16'),
            Skeleton(h, 'h-3.5 w-36 max-sm:hidden'),
            Skeleton(h, 'h-1.5 w-48 max-sm:hidden'),
          ),
      ),
    );
