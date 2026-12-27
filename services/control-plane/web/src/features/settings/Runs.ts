/**
 * What a stage runs, as `plat.config.ts` declares it: its live deployment's config in a row each,
 * read here and changed by a deploy, each value leading to the page of what it names. An app that
 * has never deployed has one line instead, saying what its first deploy will do.
 */
import { type AppSummary, PROD_STAGE, type ResolvedManifest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { hostsOf, liveOn, prodHostOf, stagesUp } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { fmtNum, shortId } from '#domain/format';
import { isProtected } from '#domain/status';
import { Here, mapHref, pageHref, settingsHref, trafficHref } from '../../links.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListCollections } from '../../queries/data.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { awaited, heldHeights, heldRoom, HoldsBoxes, HoldsHeights, Slots } from '../../ui/held.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Link, QuietLink, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Term } from '../../ui/Term.ts';
import { SettingMeta, SettingRow, SettingRows } from './rows.ts';

const RunsMessage = UiSchema.TaggedEnum({ PickedStage: { stage: Schema.String } });
type H = Html.H<typeof RunsMessage.Type>;

/** A few stages are a choice in view; more of them, a menu. */
const SEGMENTS_MAX = 3;

/** How tall a row is until this browser has drawn the stage's. */
const ROW = 39;

const deployed = (summary: AppSummary | undefined): ReadonlyArray<string> =>
  stagesUp(summary).flatMap((s) => (s.currentDeployment === undefined ? [] : [s.stage]));

/** The stage in view: the one picked, the page's, or the first that has something live. */
const shownOf = (stages: ReadonlyArray<string>, picked: string | null, here: string | undefined) =>
  [picked, here, PROD_STAGE].find((stage) => stage != null && stages.includes(stage)) ?? stages[0];

export const Runs = Html.component({
  name: 'StageRuns',
  props: Schema.Struct({ app: AppName, here: Here }),
  model: Schema.Struct({ picked: Schema.NullOr(Schema.String) }),
  message: RunsMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, model, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const shown = shownOf(deployed(queries.summary.value), model.picked, props.here.stage);
        return shown === undefined ? undefined : liveOn(queries.summary, shown);
      },
      // Another stage's config in its place would be read as this one's.
      dropPrevious: true,
    },
    data: {
      query: ListCollections,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.live) && queries.live.value.manifest?.db === true
          ? { app: props.app, stage: StageName.make(queries.live.value.stage) }
          : undefined,
    },
  },
}).make({
  init: () => ({ picked: null }),
  update: { PickedStage: ($, { stage }) => $.evolve({ picked: stage }) },
  view: (h, model) => {
    const { app, here } = h.props;
    const { summary, live, data } = h.queries;
    const record = AsyncResult.isSuccess(summary) ? summary.value : undefined;
    const stages = deployed(record);
    if (record !== undefined && stages.length === 0) return firstDeploy(h, app, here, record);
    const shown = shownOf(stages, model.picked, here.stage) ?? here.stage ?? PROD_STAGE;
    const held = `${app}/${shown}/runs`;
    const deployment = AsyncResult.isSuccess(live) ? live.value : undefined;
    const failure = failureOf(live);
    const collections = AsyncResult.isSuccess(data) ? data.value.collections.map((c) => c.name) : undefined;
    return Section(h, {
      title: `What ${shown} runs`,
      note: SettingMeta(h, {
        held,
        usual: 132,
        words:
          deployment === undefined
            ? failure === undefined
              ? undefined
              : null
            : h.span
                .class('mono')
                .children(
                  [shortId(deployment.id), deployment.commit?.slice(0, 7)].filter(Boolean).join(' · '),
                ),
        help: {
          label: `About what ${shown} runs`,
          text: 'Set in code. Change plat.config.ts and push; the deploy applies it to the stage.',
        },
      }),
      end: [
        h.div
          .key('stage')
          .class('contents')
          .onMount(HoldsBoxes({ key: `${app}/runs-stage`, reading: AsyncResult.isInitial(summary) }))
          .children(
            Slots(h, {
              key: `${app}/runs-stage`,
              look: 'buttons',
              items: [
                AsyncResult.isInitial(summary)
                  ? undefined
                  : stages.length < 2
                    ? null
                    : stagePick(h, stages, shown),
              ],
            }),
          ),
      ],
      children:
        deployment?.manifest === undefined
          ? failure !== undefined || deployment !== undefined
            ? [
                ErrorState(h, {
                  key: 'failed',
                  props: {
                    title: `Couldn’t load what ${shown} runs`,
                    inline: true,
                    ...(failure === undefined ? {} : { failure }),
                  },
                }),
              ]
            : [reading(h, held)]
          : [
              SettingRows(
                h,
                declared(
                  h,
                  app,
                  { ...here, stage: deployment.stage as StageName },
                  deployment.manifest,
                  record,
                  { names: collections, reading: awaited(data) },
                ),
                {
                  read: true,
                },
              ).onMount(HoldsHeights({ key: held, parts: '.set-row' })),
            ],
    }).class('set-section');
  },
});

/** Which stage's config is shown. */
const stagePick = (h: H, stages: ReadonlyArray<string>, shown: string) =>
  stages.length <= SEGMENTS_MAX
    ? Segments(h, {
        label: 'Stage',
        value: shown,
        choices: stages.map((stage) => ({ value: stage, label: stage, stage: true })),
        onPick: (stage) => RunsMessage.PickedStage({ stage }),
      })
    : MenuButton(h, {
        key: 'stage',
        props: {
          look: 'button',
          size: 's',
          align: 'end',
          text: shown,
          stage: true,
          label: `Stage: ${shown}`,
          entries: stages.map((stage) => ({
            value: stage,
            label: stage,
            stage: true,
            selected: stage === shown,
          })),
        },
        onEmit: { Picked: ({ value }) => RunsMessage.PickedStage({ stage: value }) },
      });

/** The rows as they stood when this browser last drew them, or as many as an app commonly has. */
const reading = (h: H, held: string) =>
  h.div
    .class('set-rows')
    .attrs({ 'aria-busy': 'true', 'data-read': '' })
    .children(
      (heldHeights(held) ?? Array.from({ length: 6 }, () => ROW)).map((height, i) =>
        h.div
          .key(String(i))
          .class('set-row')
          .style({ minHeight: `${height}px` })
          .children(
            h.div.class('set-label').children(Skeleton(h, 'h-3 w-16')),
            h.div
              .class('set-value')
              .children(Skeleton(h, `h-3 ${i % 3 === 0 ? 'w-40' : i % 3 === 1 ? 'w-56' : 'w-28'}`)),
          ),
      ),
    );

type Words = ReadonlyArray<View.Content<typeof RunsMessage.Type> | string>;

const mono = (h: H, text: string) => h.span.class('mono').children(text);

/** Identifiers in a line, a comma between: `sources`, `items`, `users`. */
const names = (h: H, all: ReadonlyArray<string>): Words =>
  all.flatMap((name, i) => [...(i === 0 ? [] : [', ']), mono(h, name).key(name)]);

/** A row for each part the config declares, in its order. */
const declared = (
  h: H,
  app: AppName,
  here: Here,
  manifest: ResolvedManifest,
  summary: AppSummary | undefined,
  collections: { readonly names: ReadonlyArray<string> | undefined; readonly reading: boolean },
) => {
  const database = `${app}/${here.stage}/runs:database`;
  const record = summary?.stages.find((stage) => stage.stage === here.stage);
  const { web } = manifest;
  const crons = Object.keys(manifest.crons);
  const queues = Object.keys(manifest.queues);
  const flags = Object.keys(manifest.flags);
  const env = Object.keys(manifest.env);
  const jobs: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = (
    [
      ['queue ', queues],
      ['event ', manifest.events],
      ['cron ', crons],
    ] as const
  ).filter(([, list]) => list.length > 0);
  const link = (href: string, words: Words) => h.a.class('set-config').attr('href', href).children(words);
  const row = (label: string, value: View.Content<typeof RunsMessage.Type> | string | null, help?: string) =>
    value === null ? null : SettingRow(h, { label, help, children: [value] });
  return [
    row(
      'Server',
      web?.server === undefined
        ? null
        : h.span.children(
            link(mapHref(app, here), [mono(h, web.server)]),
            ...(web.static === undefined ? [] : [', answers ', ...names(h, web.serverRoutes)]),
            ...(record?.compute === undefined
              ? []
              : [' · ', Term(h, { key: 'compute', props: { term: record.compute } })]),
          ),
    ),
    row(
      'Site',
      web?.static === undefined
        ? null
        : link(mapHref(app, here), [
            mono(h, web.static),
            web.spa ? ', served by the edge as one page' : ', served by the edge',
          ]),
    ),
    row(
      'Domains',
      summary === undefined
        ? SkeletonText(h, `${app}.example.com`)
        : record === undefined
          ? null
          : link(settingsHref(app, here, 'domains'), [hostsOf(summary, record).join(', ')]),
    ),
    row(
      'Sign-in',
      manifest.auth.enabled
        ? manifest.auth.required
          ? 'Everyone signs in before the app opens'
          : 'The app asks for it'
        : null,
    ),
    row(
      'Secrets',
      manifest.secrets.length === 0
        ? null
        : link(settingsHref(app, here, 'secrets'), names(h, manifest.secrets)),
    ),
    row('Environment', env.length === 0 ? null : h.span.children(names(h, env))),
    row(
      'Database',
      manifest.db
        ? link(
            pageHref(app, 'Database', here),
            // The config says there's one; its collections are what the app has written.
            collections.reading
              ? [SkeletonText(h, 'items, sources, users')]
              : collections.names === undefined || collections.names.length === 0
                ? ['Documents']
                : names(h, collections.names),
          )
        : null,
    )
      ?.style(heldRoom(database, collections.reading))
      .onMount(HoldsHeights({ key: database, reading: collections.reading })),
    row(
      'Jobs',
      jobs.length === 0
        ? null
        : link(
            pageHref(app, 'Jobs', here),
            jobs.flatMap(([kind, list], i) => [i === 0 ? kind : `, ${kind}`, ...names(h, list)]),
          ),
    ),
    row('Flags', flags.length === 0 ? null : link(pageHref(app, 'Flags', here), names(h, flags))),
    row(
      'Storage',
      manifest.storage.length === 0
        ? null
        : link(
            pageHref(app, 'Storage', here),
            manifest.storage.flatMap((store, i) => [
              ...(i === 0 ? [] : [' · ']),
              mono(h, store).key(store),
              manifest.storageOptions[store]?.public === true ? ', public' : ', private',
            ]),
          ),
    ),
    row(
      'Email',
      manifest.email === undefined
        ? null
        : link(pageHref(app, 'Email', here), [`Up to ${fmtNum(manifest.email.dailyLimit)} a day`]),
    ),
    row(
      'Realtime',
      manifest.realtime === undefined
        ? null
        : link(pageHref(app, 'Realtime', here), names(h, manifest.realtime.channels)),
    ),
    row(
      'Analytics',
      manifest.analytics === undefined
        ? null
        : link(trafficHref(app, here), [
            manifest.analytics.replay > 0
              ? 'Visitors, vitals, events and sessions'
              : 'Visitors, vitals and events',
          ]),
    ),
    row(
      'Directory',
      here.stage !== PROD_STAGE
        ? null
        : summary !== undefined && isProtected(summary.app, PROD_STAGE)
          ? 'Not listed: prod is protected'
          : manifest.listed
            ? h.span.children(
                'Listed at ',
                Link(h, '/v1/public/apps', { server: true }).class('mono').children('/v1/public/apps'),
              )
            : 'Not listed',
      'What anyone can read of a listed app: its description, address and daily page views. listed: false in plat.config.ts takes it out.',
    ),
  ];
};

/** Nothing runs yet: what the first deploy does, and where to see how it's made. */
const firstDeploy = (h: H, app: AppName, here: Here, summary: AppSummary) =>
  Section(h, {
    title: 'What prod runs',
    note: 'No deployments yet',
    children: [
      h.div
        .class('set-first')
        .children(
          h.p.children(
            'The first deploy reads ',
            mono(h, 'plat.config.ts'),
            ' and creates prod',
            prodHostOf(summary) === undefined ? '.' : ` at ${prodHostOf(summary)!}.`,
          ),
          QuietLink(h, pageHref(app, 'Deployments', here), 'Deployments'),
        ),
    ],
  }).class('set-section');
