/**
 * The telemetry table as the demo has it. Rollups, error groups, uptime and
 * cost are generated from `data.ts`'s functions of time as they're read, so
 * the real queries over them answer what the demo's minutes add up to.
 * Everything else (alert history, activity, flags documents) is kept in memory
 * like the state table, and a write to a generated row keeps that row in memory
 * from then on, over what was generated: triaging an error group, a cron run by
 * hand.
 */
import {
  latencyBucket,
  RESOLUTION_MS,
  RESOLUTION_TTL_DAYS,
  type Resolution,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Effect, Layer, Option, Schema } from 'effect';
import type { Item } from '../aws/dynamodb.ts';
import { PLATFORM_COST_KEY, TOTAL_COST_KEY } from '../jobs/cost.ts';
import { type RangeOptions, type RowSchema, TelemetryTable } from '../repos/telemetry.ts';
import { browserErrorGroups, browserRow, eventRows } from './analytics.ts';
import {
  accountCostServices,
  accountCostUsd,
  appCostServices,
  appCostUsd,
  APPS,
  bucketTraffic,
  type DemoApp,
  EDGE_PER_SERVER_REQUEST,
  findApp,
  inIncident,
  jobBucket,
  type MinuteRoute,
  noise,
  nowMinute,
  PAGE_VIEW_SHARE,
  sharedCostServices,
  sharedCostUsd,
  stageScale,
  diurnal,
  T0,
} from './data.ts';
import { messagesIn, messageRow } from './emails.ts';
import { RunByHand, runsByHandKey } from './jobs.ts';
import { errorGroups } from './observe.ts';
import { useRow } from './uses.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The pinger's marks: every five minutes, rows kept 35 days. */
const UPTIME_STEP = 5 * MIN;
const UPTIME_DAYS = 35;
/** Cost rows: a day each, kept as long as the daily rollups. */
const COST_DAYS = RESOLUTION_TTL_DAYS['1d'];

/** A row as generated: its sort key and attributes (the key `pk` is added as it's read). */
type GeneratedRow = Item & { readonly sk: string };

/**
 * How a partition's rows are generated: a bucket's rows at a time (sort keys
 * starting with the bucket's time), for `horizon` ms back from now; or the
 * whole partition at once.
 */
type Generator =
  | {
      readonly kind: 'buckets';
      readonly step: number;
      readonly horizon: number;
      /** The sort key of the bucket starting at `t`, before any `#<name>`. */
      readonly time?: (t: number) => string;
      readonly rows: (t: number) => ReadonlyArray<GeneratedRow>;
    }
  | { readonly kind: 'whole'; readonly rows: () => ReadonlyArray<GeneratedRow> };

const histAttrs = (hist: readonly number[]) => Object.fromEntries(hist.map((n, i) => [`l${i}`, n]));

const trafficAttrs = (m: MinuteRoute) => ({
  req: m.req,
  s2xx: m.s2xx,
  s3xx: m.s3xx,
  s4xx: m.s4xx,
  s5xx: m.s5xx,
  cold: m.cold,
  ...histAttrs(m.hist),
});

const scaled = (m: MinuteRoute, k: number): MinuteRoute => {
  const s = (n: number) => Math.round(n * k);
  return {
    req: s(m.req),
    s2xx: s(m.s2xx),
    s3xx: s(m.s3xx),
    s4xx: s(m.s4xx),
    s5xx: s(m.s5xx),
    cold: s(m.cold),
    hist: m.hist.map(s),
  };
};

const isResolution = (res: string | undefined): res is Resolution =>
  res !== undefined && res in RESOLUTION_MS;

/** A rollup family's buckets of `res`: each bucket's rows, kept as long as the platform keeps them. */
const rollup = (
  res: Resolution,
  rows: (t: number, step: number) => ReadonlyArray<GeneratedRow>,
): Generator => {
  const step = RESOLUTION_MS[res];
  return { kind: 'buckets', step, horizon: RESOLUTION_TTL_DAYS[res] * DAY, rows: (t) => rows(t, step) };
};

/** One row per bucket, when it has anything to count. */
const single = (t: number, attrs: Item | undefined): ReadonlyArray<GeneratedRow> =>
  attrs ? [{ sk: iso(t), ...attrs }] : [];

/** Rows of one bucket keyed by name (`<time>#<name>`), in sort key order. */
const named = (t: number, rows: ReadonlyArray<readonly [string, Item]>): ReadonlyArray<GeneratedRow> =>
  rows
    .map(([name, attrs]) => ({ sk: `${iso(t)}#${name}`, ...attrs }))
    .toSorted((a, b) => a.sk.localeCompare(b.sk));

/** An app's custom metrics in a bucket, as `Metrics.count`/`value` add them up. */
function metricRows(app: DemoApp, stage: string, t: number, step: number) {
  const k = stageScale(stage);
  return app.metrics.flatMap((m) => {
    const count = Math.round(
      m.perMinute * (step / MIN) * diurnal(t) * (0.7 + 0.6 * noise(t, m.name.length)) * k,
    );
    if (count === 0) return [];
    const each = m.value ?? 1;
    return [
      [
        m.name,
        { name: m.name, ...(m.unit ? { unit: m.unit } : {}), count, sum: count * each, max: each * 1.9 },
      ] as const,
    ];
  });
}

/** An app's rate limits' checks in a bucket: the incident's flood was denied more often. */
function limitRows(app: DemoApp, stage: string, t: number, step: number) {
  const k = stageScale(stage);
  return app.limits.flatMap((name, i) => {
    const salt = 3 + i;
    const allowed = Math.round(app.peak * 0.3 * (step / MIN) * diurnal(t) * (0.7 + 0.6 * noise(t, salt)) * k);
    const denied = Math.round(allowed * (inIncident(t) ? 0.08 : 0.005) * (noise(t, salt + 1) * 2));
    return allowed + denied > 0 ? [[name, { name, allowed, denied }] as const] : [];
  });
}

/** An app's jobs' runs in a bucket, as the job rollups keep them: their schedules' and those run by hand. */
function jobRows(app: DemoApp, stage: string, t: number, step: number, byHand: ReadonlyArray<RunByHand>) {
  const now = Date.now();
  return app.jobs.flatMap((j) => {
    const scheduled = jobBucket(j, t, step, stage);
    const b = { ...scheduled, hist: [...scheduled.hist] };
    for (const run of byHand) {
      if (run.kind !== j.kind || run.name !== j.name || run.at < t || run.at >= t + step || run.at > now)
        continue;
      b.ok++;
      b.dur += run.dur;
      b.hist[latencyBucket(run.dur)]!++;
      b.last = Math.max(b.last, run.at);
    }
    if (b.ok + b.error === 0) return [];
    return [
      [
        `${j.kind}:${j.name}`,
        {
          kind: j.kind,
          name: j.name,
          ok: b.ok,
          error: b.error,
          dur: b.dur,
          lastRun: b.last,
          ...histAttrs(b.hist),
        },
      ] as const,
    ];
  });
}

/**
 * The pinger's view of prod at a five-minute mark: the traffic of the ten
 * minutes before it when there was some, a health check when there wasn't.
 */
function uptimeRow(app: DemoApp, t: number): GeneratedRow {
  const traffic = bucketTraffic(app, app.routes, t - 10 * MIN, 10 * MIN, 'prod');
  return traffic.req > 0
    ? {
        sk: iso(t),
        ok: !(traffic.req >= 3 && traffic.s5xx * 2 >= traffic.req),
        source: 'traffic',
        req: traffic.req,
        s5xx: traffic.s5xx,
      }
    : { sk: iso(t), ok: true, source: 'check', status: 200, ms: 140 };
}

interface DemoCost {
  readonly usd: (day: number) => number;
  readonly services: (day: number) => Readonly<Record<string, number>>;
}
const COST_OF: Readonly<Record<string, DemoCost>> = {
  [TOTAL_COST_KEY]: { usd: accountCostUsd, services: accountCostServices },
  [PLATFORM_COST_KEY]: { usd: sharedCostUsd, services: sharedCostServices },
  ...Object.fromEntries(
    APPS.filter((a) => a.stages.length).map(({ record: { name } }): [string, DemoCost] => [
      name,
      { usd: (day) => appCostUsd(name, day), services: (day) => appCostServices(name, day) },
    ]),
  ),
};

/** Of the edge's requests a server doesn't answer, how many its cache does. */
const EDGE_CACHED = 0.93;
/** Of the edge's requests, how many are for a file of a public store, and how many of those the cache has. */
const STORE_SHARE = 0.38;
const STORE_CACHED = 0.94;

/** What the edge answered in a bucket: a server's requests and the page's files beside them. */
function edgeRow(app: DemoApp, stage: string, t: number, step: number): Item | undefined {
  const m = scaled(bucketTraffic(app, app.routes, t, step, stage), EDGE_PER_SERVER_REQUEST);
  if (m.req === 0) return undefined;
  const { cold: _cold, hist: _hist, ...counts } = m;
  const stores = (app.publicStorage ?? []).flatMap((store) => {
    const n = Math.round(m.req * STORE_SHARE * (0.9 + 0.2 * noise(t, 95)));
    return [
      [`store:${store}`, n],
      [`storehit:${store}`, Math.round(n * STORE_CACHED * (0.98 + 0.04 * noise(t, 96)))],
    ] as const;
  });
  return {
    ...counts,
    pages: Math.round(m.req * PAGE_VIEW_SHARE),
    hits: Math.round(m.req * (1 - 1 / EDGE_PER_SERVER_REQUEST) * EDGE_CACHED * (0.97 + 0.06 * noise(t, 94))),
    ...Object.fromEntries(stores),
  };
}

/**
 * How the rows of `pk` are generated (with the runs started by hand on its stage); none for a partition kept
 * in memory.
 */
function generatorOf(pk: string, byHand: ReadonlyArray<RunByHand> = []): Generator | undefined {
  const [family = '', name = '', stage = '', res] = pk.split('#');
  if (family === 'cost') {
    const cost = COST_OF[name];
    return cost
      ? {
          kind: 'buckets',
          step: DAY,
          horizon: COST_DAYS * DAY,
          time: (t) => iso(t).slice(0, 10),
          rows: (t) => [{ sk: iso(t).slice(0, 10), usd: cost.usd(t), services: cost.services(t) }],
        }
      : undefined;
  }
  const app = findApp(name);
  if (!app) return undefined;
  if (pk === telemetryKeys.errors(name, stage))
    return {
      kind: 'whole',
      rows: () =>
        [...errorGroups(app, stage), ...browserErrorGroups(app, stage)]
          .map(({ fingerprint, ...group }) => ({ sk: fingerprint, ...group }))
          .toSorted((a, b) => a.sk.localeCompare(b.sk)),
    };
  if (pk === telemetryKeys.uptime(name, stage))
    return {
      kind: 'buckets',
      step: UPTIME_STEP,
      horizon: UPTIME_DAYS * DAY,
      rows: (t) => (stage === 'prod' ? [uptimeRow(app, t)] : []),
    };
  if (pk === telemetryKeys.usesMinute(name, stage))
    return rollup('1m', (t, step) => single(t, useRow(app, stage, t, step)));
  if (pk === telemetryKeys.uses(name, stage))
    return rollup('1h', (t, step) => single(t, useRow(app, stage, t, step)));
  if (!isResolution(res)) return undefined;
  switch (family) {
    case 'm':
      return rollup(res, (t, step) => {
        const m = bucketTraffic(app, app.routes, t, step, stage);
        return single(t, m.req > 0 ? trafficAttrs(m) : undefined);
      });
    case 'r':
      return rollup(res, (t, step) =>
        named(
          t,
          app.routes.flatMap((r) => {
            const m = bucketTraffic(app, [r], t, step, stage);
            return m.req > 0
              ? [
                  [
                    `${r.method} ${r.route}`,
                    { method: r.method, route: r.route, ...trafficAttrs(m) },
                  ] as const,
                ]
              : [];
          }),
        ),
      );
    case 'j':
      return rollup(res, (t, step) => named(t, jobRows(app, stage, t, step, byHand)));
    case 'c':
      return rollup(res, (t, step) => named(t, metricRows(app, stage, t, step)));
    case 'l':
      return rollup(res, (t, step) => named(t, limitRows(app, stage, t, step)));
    case 'v':
      return rollup(res, (t, step) => single(t, edgeRow(app, stage, t, step)));
    case 'b':
      return rollup(res, (t, step) => single(t, browserRow(app, stage, t, step)));
    case 'be':
      return rollup(res, (t, step) =>
        named(
          t,
          eventRows(app, stage, t, step).map((e) => [e.name, e] as const),
        ),
      );
    default:
      return undefined;
  }
}

/** The time at the start of a sort key (`<iso>`, `<iso>#…`, `YYYY-MM-DD`); none for another. */
function timeOf(sk: string): number | undefined {
  const t = Date.parse(/^[\d\-T:.Z]+/.exec(sk)?.[0] ?? '');
  return Number.isNaN(t) ? undefined : t;
}

/**
 * The generated rows of a partition with sort keys from `from` to `to` (both
 * included) in the order asked, up to `limit`.
 */
function generate(
  g: Generator,
  from: string,
  to: string,
  newestFirst: boolean,
  limit: number,
): GeneratedRow[] {
  const within = (r: GeneratedRow) => r.sk >= from && r.sk <= to;
  if (g.kind === 'whole') {
    const rows = g.rows().filter(within);
    return (newestFirst ? rows.toReversed() : rows).slice(0, limit);
  }
  const now = nowMinute();
  const lo = Math.max(timeOf(from) ?? Number.NEGATIVE_INFINITY, now - g.horizon);
  const hi = Math.min(timeOf(to) ?? Number.POSITIVE_INFINITY, now);
  const first = Math.floor(lo / g.step) * g.step;
  const last = Math.floor(hi / g.step) * g.step;
  const out: GeneratedRow[] = [];
  for (let i = 0; first + i * g.step <= last && out.length < limit; i++) {
    const t = newestFirst ? last - i * g.step : first + i * g.step;
    const rows = g.rows(t).filter(within);
    out.push(...(newestFirst ? rows.toReversed() : rows));
  }
  return out.slice(0, limit);
}

/** Sorts before every generated row's key: DynamoDB takes no empty string for a bound. */
const FIRST_SK = '0';

/** Rows as stored, whatever their attributes: the in-memory part, merged with what's generated. */
const StoredRow = Schema.Record(Schema.String, Schema.Unknown);

/**
 * The real table (over the demo's in-memory DynamoDB) with the generated
 * partitions laid under it: a row kept in memory is read in place of the one
 * generated with its key.
 */
function withGenerated(memory: TelemetryTable['Service']): TelemetryTable['Service'] {
  /** How `pk` is generated: a stage's job rollups count the runs started by hand on it. */
  const generatorFor = (pk: string) => {
    const [family, app = '', stage = ''] = pk.split('#');
    return family === 'j'
      ? Effect.map(memory.partition(RunByHand, runsByHandKey(app, stage)), (runs) => generatorOf(pk, runs))
      : Effect.succeed(generatorOf(pk));
  };

  /** A generated partition's rows from `from` to `to` (`to` itself only when `upTo`), decoded as `row`. */
  const read = Effect.fnUntraced(function* <A>(
    g: Generator,
    row: RowSchema<A>,
    pk: string,
    from: string,
    to: string,
    options: RangeOptions & { readonly upTo?: boolean },
  ) {
    if (options.filter)
      return yield* Effect.die(new Error(`the demo's generated rows of ${pk} take no filter`));
    const newestFirst = options.newestFirst ?? false;
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const upTo = options.upTo ?? true;
    const kept = yield* memory.range(StoredRow, pk, from, to, { newestFirst });
    const rows = new Map<string, Item>(
      generate(g, from, to, newestFirst, upTo ? limit : limit + 1).map((r) => [r.sk, { pk, ...r }]),
    );
    for (const k of kept) rows.set(String(k.sk), k);
    const ordered = [...rows.entries()]
      .filter(([sk]) => upTo || sk < to)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([, item]) => item);
    const decode = Schema.decodeUnknownEffect(row);
    return yield* Effect.forEach((newestFirst ? ordered.toReversed() : ordered).slice(0, limit), (i) =>
      Effect.orDie(decode(i)),
    );
  });

  /** Keeps a generated row in memory before it's written to, so the write lands on what was read. */
  const keep = Effect.fnUntraced(function* (key: Item) {
    const pk = String(key.pk);
    const sk = String(key.sk);
    const g = yield* generatorFor(pk);
    if (!g) return;
    const [generated] = generate(g, sk, sk, false, 1);
    if (!generated) return;
    const kept = yield* memory.get(StoredRow, pk, sk, { consistent: true });
    if (Option.isNone(kept)) yield* memory.put({ Item: { pk, ...generated } });
  }, Effect.orDie);

  /**
   * Writes what a stage has sent since the demo started before its messages are read, as the worker
   * would when SES says so (`seedDemo` wrote those before, up to an event that was still to come).
   */
  const deliver = (pk: string) => {
    const [family, name = '', stage = ''] = pk.split('#');
    const app = family === 'em' ? findApp(name) : undefined;
    return app
      ? Effect.forEach(
          messagesIn(app, stage, T0 - 2 * 60 * MIN, Date.now()),
          (m) => memory.put({ Item: messageRow(app, stage, m) }),
          { discard: true },
        ).pipe(Effect.orDie)
      : Effect.void;
  };

  return TelemetryTable.of({
    range: (row, pk, from, to, options) =>
      Effect.flatMap(generatorFor(pk), (g) =>
        g ? read(g, row, pk, from, to, options ?? {}) : memory.range(row, pk, from, to, options),
      ),
    partition: (row, pk, options) =>
      Effect.flatMap(generatorFor(pk), (g) => {
        if (!g) return memory.partition(row, pk, options);
        const { before, ...rest } = options ?? {};
        return before === undefined
          ? read(g, row, pk, FIRST_SK, '\uffff', rest)
          : read(g, row, pk, FIRST_SK, before, { ...rest, upTo: false });
      }),
    page: (pk, from, to, options) => Effect.andThen(deliver(pk), memory.page(pk, from, to, options)),
    item: (pk, sk, options) => memory.item(pk, sk, options),
    get: (row, pk, sk, options) =>
      Effect.flatMap(generatorFor(pk), (g) =>
        g
          ? Effect.map(read(g, row, pk, sk, sk, { limit: 1 }), (rows) => Option.fromNullishOr(rows[0]))
          : memory.get(row, pk, sk, options),
      ),
    put: (input) => memory.put(input),
    update: (input) => Effect.andThen(keep(input.Key ?? {}), memory.update(input)),
    delete: (key) => memory.delete(key),
    batchWrite: (writes) => memory.batchWrite(writes),
  });
}

/** The demo's telemetry table: generated partitions under the real table over its in-memory DynamoDB. */
export const DemoTelemetryTable: Layer.Layer<TelemetryTable, never, TelemetryTable> = Layer.effect(
  TelemetryTable,
  Effect.gen(function* () {
    return withGenerated(yield* TelemetryTable);
  }),
);
