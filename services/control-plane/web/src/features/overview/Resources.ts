/**
 * What the stage is made of: a row for each part `plat.config.ts` declares, with how much it holds
 * and its last 24 hours of use, each opening its page; then the parts it doesn't declare, which the
 * map shows the place of. The rows are drawn as soon as the config is read; their figures land
 * after, in their place.
 */
import {
  type DeploymentRecord,
  type MetricsView,
  parseNodeId,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { DAY, DAY_RES } from '#domain/day';
import { liveOn } from '#domain/deployments';
import { type ApiFailure, failureOf } from '#domain/errors';
import { shortId } from '#domain/format';
import { type Resource, type ReadOr, resourcesOf } from '#domain/resources';
import { timeFormat } from '#domain/time';
import { collectionHref, Here, mapHref, metricsHref, nodeHref, pageHref } from '../../links.ts';
import { GetAnalyticsSummary, GetVitals } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListIssues } from '../../queries/changes.ts';
import { GetStorageUsage, ListCollections } from '../../queries/data.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ListFlags } from '../../queries/flags.ts';
import { ListDeadLetters } from '../../queries/jobs.ts';
import { GetLimits } from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { GetUses } from '../../queries/uses.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState, UnreadCell } from '../../ui/ErrorState.ts';
import { awaited, HoldsSections, sectionRoom } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { SkeletonText, Status } from '../../ui/parts.ts';
import { undeclaredOf } from '../map/undeclared.ts';
import { Card, CardFailed, CardList, CardReading } from './Card.ts';

type Read = { readonly title: string; readonly result: AsyncResult.AsyncResult<unknown, ApiFailure> };

/** What a read came to: undefined while it's out, null when it failed with nothing kept. */
const readOr = <A>(result: AsyncResult.AsyncResult<A, unknown>): ReadOr<A> =>
  AsyncResult.isSuccess(result) ? result.value : AsyncResult.isFailure(result) ? null : undefined;

/** The live deployment's config; undefined until it's read, and for a stage with nothing live. */
const manifestOf = (live: AsyncResult.AsyncResult<DeploymentRecord, unknown>): ResolvedManifest | undefined =>
  AsyncResult.isSuccess(live) ? live.value.manifest : undefined;

type Declares = 'db' | 'storage' | 'jobs' | 'flags' | 'analytics' | 'calls';

/** Whether its reads are worth asking: only for what the live config declares. */
const declares = (live: AsyncResult.AsyncResult<DeploymentRecord, unknown>, what: Declares): boolean => {
  const manifest = manifestOf(live);
  if (manifest === undefined) return false;
  switch (what) {
    case 'db':
      return manifest.db;
    case 'storage':
      return manifest.storage.length > 0;
    case 'jobs':
      return (
        Object.keys(manifest.queues).length + manifest.events.length + Object.keys(manifest.crons).length > 0
      );
    case 'flags':
      return Object.keys(manifest.flags).length > 0;
    case 'analytics':
      return manifest.analytics !== undefined;
    case 'calls':
    default:
      return (
        manifest.db ||
        manifest.storage.length > 0 ||
        manifest.email !== undefined ||
        manifest.realtime !== undefined
      );
  }
};

export const Resources = Html.component({
  name: 'OverviewResources',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, props.stage),
    },
    collections: {
      query: ListCollections,
      args: ({ props, queries }) =>
        declares(queries.live, 'db') ? { app: props.app, stage: props.stage } : undefined,
    },
    storage: {
      query: GetStorageUsage,
      args: ({ props, queries }) =>
        declares(queries.live, 'storage') ? { app: props.app, stage: props.stage } : undefined,
    },
    uses: {
      query: GetUses,
      args: ({ props, queries }) =>
        declares(queries.live, 'calls')
          ? { app: props.app, stage: props.stage, window: windowArgs(DAY, 0) }
          : undefined,
    },
    jobs: {
      query: ListJobStats,
      args: ({ props, reads, queries }) =>
        declares(queries.live, 'jobs')
          ? { app: props.app, stage: props.stage, window: windowArgs(DAY, reads.prefs.refreshMs) }
          : undefined,
    },
    letters: {
      query: ListDeadLetters,
      args: ({ props, queries }) =>
        declares(queries.live, 'jobs') ? { app: props.app, stage: props.stage } : undefined,
    },
    flags: {
      query: ListFlags,
      args: ({ props, queries }) =>
        declares(queries.live, 'flags') ? { app: props.app, stage: props.stage } : undefined,
    },
    limits: {
      query: GetLimits,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(DAY, reads.prefs.refreshMs),
      }),
    },
    visitors: {
      query: GetAnalyticsSummary,
      args: ({ props, reads, queries }) =>
        declares(queries.live, 'analytics')
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(DAY, reads.prefs.refreshMs),
              res: DAY_RES,
            }
          : undefined,
    },
    vitals: {
      query: GetVitals,
      args: ({ props, reads, queries }) =>
        declares(queries.live, 'analytics')
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(DAY, reads.prefs.refreshMs),
              res: DAY_RES,
            }
          : undefined,
    },
    issues: { query: ListIssues, args: ({ props }) => ({ app: props.app, status: 'open' as const }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, here } = h.props;
    const held = `overview-resources:${app}/${stage}`;
    const manifest = manifestOf(h.queries.live);
    const now = Date.now();
    const time = timeFormat(h.reads.prefs.utc, { hour: '2-digit', minute: '2-digit' });
    const dayAndTime = timeFormat(h.reads.prefs.utc, {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    const q = h.queries;
    const groups =
      manifest === undefined
        ? undefined
        : resourcesOf({
            manifest,
            collections: readOr(q.collections),
            storage: readOr(q.storage),
            uses: readOr(q.uses),
            jobs: readOr(q.jobs),
            letters: readOr(q.letters),
            flags: readOr(q.flags),
            limits: AsyncResult.isSuccess(q.limits)
              ? q.limits.value.value.limits
              : AsyncResult.isFailure(q.limits)
                ? null
                : undefined,
            visitors: readOr(q.visitors),
            vitals: readOr(q.vitals),
            issues: AsyncResult.isSuccess(q.issues)
              ? q.issues.value.issues.filter((issue) => issue.stage === stage)
              : [],
            now,
            clock: (at) => (at - now > 86_400_000 ? dayAndTime(at) : time(at)),
          });
    const record = AsyncResult.isSuccess(q.summary)
      ? q.summary.value.stages.find((each) => each.stage === stage)
      : undefined;
    // What there'll be no rows of, rather than rows still to come.
    const none =
      groups !== undefined
        ? undefined
        : record !== undefined && record.currentDeployment === undefined
          ? 'Listed once a deployment is live.'
          : AsyncResult.isSuccess(q.live)
            ? `The config of ${shortId(q.live.value.id)} wasn’t kept.`
            : undefined;
    // Its rows stand on their own once the config is read, but for the collections, which the code
    // defines: until they're read the list isn't whole, and holds the room it had.
    const waiting = groups === undefined || (manifest?.db === true && AsyncResult.isInitial(q.collections));
    const figuring = awaited(
      q.collections,
      q.storage,
      q.uses,
      q.jobs,
      q.letters,
      q.flags,
      q.limits,
      q.visitors,
      q.vitals,
      q.issues,
    );
    const failures = (
      [
        { title: 'Couldn’t load the collections', result: q.collections },
        { title: 'Couldn’t load the stores', result: q.storage },
        { title: 'Couldn’t load the reads and writes', result: q.uses },
        { title: 'Couldn’t load the jobs', result: q.jobs },
        { title: 'Couldn’t load the flags', result: q.flags },
        { title: 'Couldn’t load the rate limits', result: q.limits },
        { title: 'Couldn’t load the visitors', result: q.visitors },
      ] as ReadonlyArray<Read>
    ).filter(({ result }) => AsyncResult.isFailure(result));
    const undeclared = undeclaredOf(manifest);
    return Card(h, {
      part: 'resources',
      title: 'Resources',
      count: waiting ? undefined : groups.reduce((n, group) => n + group.rows.length, 0),
      beside: [
        HelpTip(h, {
          key: 'help',
          props: {
            label: 'About resources',
            text: 'What plat.config.ts declares, with the last 24 hours of use',
          },
        }),
      ],
      end: [
        h.a
          .class('link-quiet')
          .attr('href', mapHref(app, here))
          .children(Icon(h, 'waypoints', 's'), 'View as map'),
      ],
      children: [
        waiting
          ? none !== undefined
            ? h.p.class('ov-none').children(none)
            : AsyncResult.isFailure(q.summary) || AsyncResult.isFailure(q.live)
              ? CardFailed(
                  h,
                  'Couldn’t load what it declares',
                  AsyncResult.isFailure(q.summary) ? q.summary : q.live,
                )
              : CardReading(h, held, { rows: 6 })
          : CardList(h, held, [
              ...failures.map(({ title, result }) =>
                h.div
                  .key(title)
                  .class('ov-failed')
                  .children(
                    ErrorState(h, {
                      key: 'error',
                      props: { title, inline: true, failure: failureOf(result) },
                    }),
                  ),
              ),
              // Each row as tall as it last was from the first: on a phone its figures wrap as they land.
              h.div
                .key('rows')
                .class('contents')
                .onMount(HoldsSections({ key: held, reading: figuring }))
                .children(
                  groups.flatMap(({ group, rows }) => [
                    h.h3.key(group).class('ov-group').children(group),
                    ...rows.map((each) =>
                      row(h, app, here, each)
                        .attr('data-held', each.id)
                        .style(sectionRoom(held, each.id, figuring)),
                    ),
                  ]),
                ),
              groups.length === 0
                ? h.p
                    .key('none')
                    .class('ov-none')
                    .children('It only serves requests: plat.config.ts declares nothing else.')
                : null,
              undeclared.length === 0
                ? null
                : h.p
                    .key('undeclared')
                    .class('ov-undeclared')
                    .children(
                      h.span.children('Not declared'),
                      ...undeclared.map((part) =>
                        h.a
                          .key(part.id)
                          .attrs({
                            href: mapHref(app, here, { item: part.id }),
                            title: `What declaring ${part.noun} adds`,
                          })
                          .children(Icon(h, part.icon, 's'), part.name),
                      ),
                    ),
            ]),
      ],
    });
  },
});

const row = (h: Html.H<never>, app: AppName, here: Here, resource: Resource) => {
  const { figure, use, incomplete } = resource;
  return h.a
    .key(resource.id)
    .class('ov-res')
    .attr('href', hrefOf(app, here, resource))
    .children(
      Icon(h, resource.icon),
      h.span.class('ov-res-name').children(
        h.b
          .class(resource.plain ? undefined : 'mono')
          .attr('title', resource.name)
          .children(resource.name),
        h.span.class('ov-res-kind').children(resource.kind),
      ),
      h.span
        .class('ov-res-figure')
        .attr('data-alone', use === '' ? '' : undefined)
        .children(
          h.span
            .class('ov-res-words')
            .children(
              figure === undefined
                ? SkeletonText(h, '48,210 documents')
                : figure === null
                  ? UnreadCell(h, 'Couldn’t load it')
                  : figure.map((part, i) =>
                      typeof part === 'string'
                        ? h.span.key(String(i)).children(part)
                        : h.span.key(String(i)).class('mono').children(part.id),
                    ),
            ),
          incomplete === undefined
            ? null
            : h.span
                .class('ov-warn')
                .children(
                  h.span.class('dot').attrs({ 'data-tone': 'warn', 'aria-hidden': 'true' }),
                  h.span.children(
                    h.span.class('mono').children(incomplete.document),
                    ' has no ',
                    h.span.class('mono').children(incomplete.field),
                  ),
                ),
        ),
      use === ''
        ? null
        : h.span
            .class('ov-res-use')
            .children(
              use === undefined
                ? SkeletonText(h, '118K reads · 573 writes')
                : use === null
                  ? UnreadCell(h, 'Couldn’t load it')
                  : use,
            ),
      h.span
        .class('ov-res-end')
        .children(
          resource.firing ? Status(h, 'bad', 'Firing', { live: true }) : null,
          Icon(h, 'chevron-right', 's'),
        ),
    );
};

/** What a rate limit let through and what it turned away, on Metrics. */
const limitView = (name: string): MetricsView => ({
  kind: 'metrics',
  chart: 'bar',
  queries: [{ id: 'a', metric: 'rate_limit', stat: 'count', groupBy: 'outcome', filter: { names: [name] } }],
});

/** Each part's own page; a collection with a document to mend opens on it. */
const hrefOf = (app: AppName, here: Here, { id, name, incomplete }: Resource): string | undefined => {
  if (incomplete !== undefined) return collectionHref(app, here, name, { item: incomplete.document });
  if (parseNodeId(id) !== undefined) return nodeHref(app, here, id);
  if (id === 'flags') return pageHref(app, 'Flags', here);
  if (id === 'analytics') return pageHref(app, 'Traffic', here);
  return metricsHref(app, { ...here, time: DAY }, limitView(name));
};
