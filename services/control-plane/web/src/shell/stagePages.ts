/**
 * Which of an app's pages its stage has: the pages of the parts its live
 * deployment declares, known from the manifest, else from the summary or the
 * app list, else from what this browser remembered of the stage, else not yet.
 */
import {
  type AppSummary,
  type DeploymentRecord,
  type StageFeature,
  stageFeatures,
} from '@ericminassian/platform-core';
import { Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command } from 'effect/ui';
import { type ApiFailure, failureOf } from '#domain/errors';
import { type AppNavTag, pagesOf } from '#domain/nav';
import { stageOf } from '../links.ts';
import { type AppRoute, isAppPage } from '../routes.ts';

const PAGES_KEY = 'platform-console:pages';

const AppNavTagSchema = Schema.Literals([
  'Overview',
  'Deployments',
  'Logs',
  'Traces',
  'Metrics',
  'Errors',
  'Vitals',
  'Alerts',
  'Analytics',
  'Events',
  'Sessions',
  'Flags',
  'Jobs',
  'Email',
  'Realtime',
  'Database',
  'Storage',
  'Secrets',
  'Cost',
  'Settings',
]);
export const Remembered = Schema.Record(Schema.String, Schema.Array(AppNavTagSchema));
export type Remembered = typeof Remembered.Type;
const decodeRemembered = Schema.decodeUnknownOption(Schema.fromJsonString(Remembered));

/** The pages each app/stage had when this browser last saw it. Without storage, a first visit's wait. */
export const readRememberedPages = (): Remembered => {
  try {
    return Option.getOrElse(
      decodeRemembered(globalThis.localStorage?.getItem(PAGES_KEY) ?? '{}'),
      () => ({}),
    );
  } catch {
    return {};
  }
};

export const RememberPages = Command.make(
  'RememberPages',
  { args: { key: Schema.String, pages: Schema.Array(AppNavTagSchema) } },
  ({ key, pages }) =>
    Effect.sync(() => {
      try {
        const all = readRememberedPages();
        globalThis.localStorage?.setItem(PAGES_KEY, JSON.stringify({ ...all, [key]: pages }));
      } catch {
        // Without storage the pages wait for the manifest, as on a first visit.
      }
    }),
);

/** The stage's pages, from its live manifest, else what the summary or the list knows, else nothing yet. */
const knownPages = (
  summary: AppSummary | undefined,
  listed: AppSummary | undefined,
  manifestFeatures: ReadonlyArray<StageFeature> | undefined,
  stage: string,
): ReadonlyArray<AppNavTag> | undefined => {
  if (manifestFeatures !== undefined) return pagesOf(manifestFeatures);
  const features = summary?.features?.[stage] ?? listed?.features?.[stage];
  return features === undefined ? undefined : pagesOf(features);
};

/**
 * What the stage's navigation lists (`shown`), and what's known for certain (`known`, which this
 * browser then remembers under `key`).
 */
export const stagePages = (
  route: AppRoute,
  queries: {
    readonly summary: AsyncResult.AsyncResult<AppSummary, unknown>;
    readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, unknown>;
    readonly live: AsyncResult.AsyncResult<DeploymentRecord, unknown>;
  },
  remembered: Remembered,
): {
  readonly key: string;
  readonly known: ReadonlyArray<AppNavTag> | undefined;
  readonly shown: ReadonlyArray<AppNavTag> | undefined;
} => {
  if (!isAppPage(route)) return { key: '', known: undefined, shown: undefined };
  const app = route.params.app;
  const stage = stageOf(route);
  const key = `${app}/${stage}`;
  const summary = AsyncResult.isSuccess(queries.summary) ? queries.summary.value : undefined;
  const listed = AsyncResult.isSuccess(queries.apps)
    ? queries.apps.value.find((a) => a.app.name === app)
    : undefined;
  const live = AsyncResult.isSuccess(queries.live) ? queries.live.value : undefined;
  const manifest = live?.manifest;
  const known = knownPages(
    summary,
    listed,
    manifest === undefined ? undefined : stageFeatures(manifest),
    stage,
  );
  // Nothing is live on the stage: no part's page.
  const nothingLive =
    summary !== undefined && summary.stages.find((s) => s.stage === stage)?.currentDeployment === undefined;
  const failed = AsyncResult.isFailure(queries.summary) && summary === undefined;
  const shown = known ?? (nothingLive ? [] : (remembered[key] ?? (failed ? [] : undefined)));
  return { key, known: known ?? (nothingLive ? [] : undefined), shown };
};

/** The live deployment of the route's stage, once the summary names it: what a stage-pages read waits on. */
export const liveArgs = (
  route: AppRoute,
  summary: AsyncResult.AsyncResult<AppSummary, unknown>,
): { readonly id: string } | undefined => {
  if (!isAppPage(route) || !AsyncResult.isSuccess(summary)) return undefined;
  const id = summary.value.stages.find((s) => s.stage === stageOf(route))?.currentDeployment;
  return id === undefined ? undefined : { id };
};

/**
 * The route names an app there's no such app of (`/apps/nope`): the shell then draws the platform's
 * navigation, a neutral switcher and no time controls around the page's "No app nope".
 */
export const isUnknownApp = (
  route: AppRoute,
  summary: AsyncResult.AsyncResult<AppSummary, ApiFailure>,
): boolean => isAppPage(route) && AsyncResult.isFailure(summary) && failureOf(summary)?.kind === 'not_found';
