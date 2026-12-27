/** An app's bill shared out to the nodes of a stage's map. */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { costByNode, NodeCost, NodeWork, serviceWords, workOf } from '#domain/cost';
import { ApiFailure } from '#domain/errors';
import { GetCost } from './cost.ts';
import { GetStorageUsage } from './data.ts';
import { GetRoutes, GetSeries } from './observe.ts';
import { ListJobStats } from './traces.ts';
import { GetUses } from './uses.ts';
import { ConsoleTag, windowArgs } from './window.ts';

/** What the nodes did over the last day is what the month's bill is shared by. */
const DAY = windowArgs({ range: '24h' }, 0);

/**
 * The month's bill by node of a stage's map, for the Cost page and the map's cost lens. The bill is
 * the app's, whichever of its stages ran it up; the stage's work is what it's shared by.
 */
export class GetNodeCosts extends Query.Service<GetNodeCosts>()('console/cost/GetNodeCosts', {
  args: { app: AppName, stage: StageName },
  success: Schema.Struct({
    nodes: Schema.Array(NodeCost),
    rest: Schema.Array(NodeCost),
    work: Schema.Array(NodeWork),
    monthToDateUsd: Schema.Finite,
  }),
  error: ApiFailure,
  staleTime: '15 minutes',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(({ app, stage }) =>
    Effect.gen(function* () {
      const at = { app, stage, window: DAY };
      const cost = yield* GetCost.get({ app });
      const services = (cost.services ?? []).map((s) => ({ service: s.service, usd: s.monthToDateUsd }));
      const billed = new Set(services.filter((s) => s.usd > 0).map((s) => serviceWords(s.service).name));
      const { routes, jobs, typical, uses, stores } = yield* Effect.all(
        {
          routes: GetRoutes.get(at),
          jobs: ListJobStats.get(at),
          typical: GetSeries.get({
            ...at,
            query: { metric: 'job_duration', stat: 'p50', groupBy: 'job' },
          }),
          uses: GetUses.get(at),
          // Counting a store's files lists them, so only for an app S3 bills.
          stores: billed.has('S3')
            ? Effect.map(GetStorageUsage.get({ app, stage }), (usage) => usage.stores)
            : Effect.succeed([]),
        },
        { concurrency: 'unbounded' },
      );
      const work = workOf({
        routes: routes.value,
        jobs: jobs.jobs,
        typical: new Map(
          typical.value.series.flatMap((s) => {
            const runs = s.samples ?? [];
            const all = s.values.reduce<number>((n, v, i) => (v === null ? n : n + (runs[i] ?? 1)), 0);
            const busy = s.values.reduce<number>((n, v, i) => n + (v ?? 0) * (runs[i] ?? 1), 0);
            return all === 0 ? [] : [[s.key, busy / all] as const];
          }),
        ),
        uses: uses.uses,
        stores: stores.map((s) => ({ store: s.store, bytes: s.total.bytes })),
      });
      return { ...costByNode(services, work), work, monthToDateUsd: cost.monthToDateUsd };
    }),
  );
}

export const NodeCostsLive = GetNodeCosts.layer.pipe(
  Layer.provide([
    GetCost.layer,
    GetUses.layer,
    GetRoutes.layer,
    GetSeries.layer,
    GetStorageUsage.layer,
    ListJobStats.layer,
  ]),
);
