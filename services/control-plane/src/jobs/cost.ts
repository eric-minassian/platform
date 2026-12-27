/**
 * Daily cost collector: Cost Explorer grouped by the `platform:app` cost
 * allocation tag and by service, last 35 days, written as `cost#<app>` /
 * `YYYY-MM-DD` items: the day's total and each service's part of it.
 * Untagged spend (the platform's shared resources) is recorded as `_platform`,
 * and the account total as `_total`. Each page of Cost Explorer's answer is a
 * call, ≈ $0.01.
 */
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import { TAGS } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Stream } from 'effect';
import { Aws } from '../aws/clients.ts';
import { pagedItems } from '../aws/paginate.ts';
import { TelemetryTable } from '../repos/telemetry.ts';
import { costKey } from '../telemetry/query.ts';

export const PLATFORM_COST_KEY = '_platform';
export const TOTAL_COST_KEY = '_total';

/** A day's cost, and each AWS service's part of it. */
export interface DayCost {
  readonly usd: number;
  readonly services: Readonly<Record<string, number>>;
}

/** `{ app → { date → cost } }` from Cost Explorer results (pure). */
export function parseCostResults(results: readonly ResultByTime[]): Map<string, Map<string, DayCost>> {
  const out = new Map<string, Map<string, DayCost>>();
  const add = (app: string, date: string, service: string, usd: number) => {
    const days = out.get(app) ?? new Map<string, DayCost>();
    out.set(app, days);
    const { usd: total, services } = days.get(date) ?? { usd: 0, services: {} };
    days.set(date, {
      usd: total + usd,
      services: { ...services, [service]: (services[service] ?? 0) + usd },
    });
  };
  for (const r of results) {
    const date = r.TimePeriod?.Start;
    if (!date) continue;
    for (const g of r.Groups ?? []) {
      const [key = '', service = 'Other'] = g.Keys ?? [];
      // Tag group keys look like `platform:app$foo`; an empty value means untagged.
      const value = key.includes('$') ? key.slice(key.indexOf('$') + 1) : key;
      const usd = Number(g.Metrics?.UnblendedCost?.Amount ?? 0);
      add(value || PLATFORM_COST_KEY, date, service, usd);
      add(TOTAL_COST_KEY, date, service, usd);
    }
  }
  return out;
}

// Loaded on the job's first run: the API server imports this module for the cost keys above.

/** Dollars, to a hundredth of a cent. */
const cents = (usd: number) => Math.round(usd * 10_000) / 10_000;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class CostCollector extends Context.Service<
  CostCollector,
  {
    /** Pulls the last `days` days (default 35) and answers how many cost keys were written. */
    run(days?: number): Effect.Effect<{ readonly apps: number }>;
  }
>()('@ericminassian/platform-control-plane/CostCollector') {
  static readonly layer: Layer.Layer<CostCollector, never, Aws | TelemetryTable> = Layer.effect(
    CostCollector,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const telemetry = yield* TelemetryTable;

      const run = Effect.fn('CostCollector.run')(function* (days = 35) {
        const now = yield* Clock.currentTimeMillis;
        const results = yield* pagedItems(
          (NextPageToken) =>
            aws.ce.send(
              (m) =>
                new m.GetCostAndUsageCommand({
                  TimePeriod: { Start: day(now - days * 86_400_000), End: day(now) },
                  Granularity: 'DAILY',
                  Metrics: ['UnblendedCost'],
                  GroupBy: [
                    { Type: 'TAG', Key: TAGS.app },
                    { Type: 'DIMENSION', Key: 'SERVICE' },
                  ],
                  NextPageToken,
                }),
            ),
          (page) => page.NextPageToken,
          (page) => page.ResultsByTime,
        ).pipe(Stream.runCollect);

        const parsed = parseCostResults(results);
        const items = [...parsed].flatMap(([app, byDate]) =>
          [...byDate].map(([date, cost]) => ({ app, date, cost })),
        );
        yield* Effect.forEach(
          items,
          ({ app, date, cost }) =>
            telemetry.put({
              Item: {
                pk: costKey(app),
                sk: date,
                usd: cents(cost.usd),
                services: Object.fromEntries(
                  Object.entries(cost.services).flatMap(([service, usd]) =>
                    cents(usd) ? [[service, cents(usd)]] : [],
                  ),
                ),
                ttl: Math.floor(Date.parse(date) / 1000) + 400 * 86_400,
              },
            }),
          { concurrency: 8, discard: true },
        );
        return { apps: parsed.size };
      }, Effect.orDie);

      return CostCollector.of({ run });
    }),
  );
}
