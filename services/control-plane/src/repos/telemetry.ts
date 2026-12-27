/**
 * The telemetry table (`pk`/`sk`, `ttl`): rollups, error groups, uptime,
 * alert history, cost, the trace and session lists, the processor's ledger
 * and the stages' flags documents. Every module reads and writes it here, and
 * reads decode with the row schemas below.
 *
 * Rows are written by `ADD`, so a counter a row never got is absent: it
 * decodes as 0. Item shapes are the writers' (core telemetry.ts and
 * telemetry/aggregate.ts); these schemas only read them.
 */
import {
  ErrorGroup,
  LATENCY_BUCKETS_MS,
  VITAL_SPECS,
  type Vital,
  vitalAttr,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Schema, Stream, Struct } from 'effect';
import { Aws } from '../aws/clients.ts';
import type { BatchWrite, Conditioned, Item, Key, Page, QueryInput, Table } from '../aws/dynamodb.ts';
import type { AwsError } from '../aws/error.ts';
import { Settings } from '../config.ts';

/** A counter: absent until something added to it. */
export const Counter = Schema.Finite.pipe(Schema.withDecodingDefault(Effect.succeed(0)));
/** A label written with `SET`, absent on rows from before it was. */
const Label = Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed('')));

/** Buckets of a latency histogram: `l0`…`l12` (`LATENCY_BUCKETS_MS`, and one past the last). */
export const HIST_LEN = LATENCY_BUCKETS_MS.length + 1;
const counters = <const K extends string>(keys: ReadonlyArray<K>) =>
  Object.fromEntries(keys.map((k) => [k, Counter])) as { readonly [P in K]: typeof Counter };
const histKeys = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12'] as const;
// One key per bucket: a bucket added to `LATENCY_BUCKETS_MS` needs its key here.
histKeys satisfies { readonly length: typeof LATENCY_BUCKETS_MS.length extends 12 ? 13 : never };
const Histogram = counters(histKeys);
export type Histogram = { readonly [K in `l${number}`]?: number };

/** Buckets of every vital's histogram (`vitalAttr`): each vital has as many. */
export const VITAL_HIST_LEN = VITAL_SPECS.lcp.bounds.length + 1;
const VITALS = Object.keys(VITAL_SPECS) as Vital[];
const vitalKeys = VITALS.flatMap((v) => Array.from({ length: VITAL_HIST_LEN }, (_, i) => vitalAttr(v, i)));
const VitalHistograms = counters(vitalKeys);

const skField = { sk: Schema.String };

/** `m#<app>#<stage>#<res>`, sk the bucket time: a stage's requests and server starts. */
export const StageRow = Schema.Struct({
  ...skField,
  ...counters(['req', 's4xx', 's5xx', 'cold', 'webInits', 'webInitMs', 'errors']),
  /** Absent on rows from before 2xx and 3xx were counted: the rest of their requests were 2xx. */
  s2xx: Schema.optional(Schema.Finite),
  s3xx: Schema.optional(Schema.Finite),
  /** Summed handling time; rows from before it was kept have none (their histogram stands in). */
  dur: Schema.optional(Schema.Finite),
  ...Histogram,
});
export type StageRow = typeof StageRow.Type;

/** `r#…`, sk `<time>#<METHOD> <route>`. */
export const RouteRow = Schema.Struct({
  ...skField,
  method: Label,
  route: Schema.optional(Schema.String),
  ...counters(['req', 's4xx', 's5xx', 'cold']),
  s2xx: Schema.optional(Schema.Finite),
  s3xx: Schema.optional(Schema.Finite),
  dur: Schema.optional(Schema.Finite),
  ...Histogram,
});
export type RouteRow = typeof RouteRow.Type;

/** `j#…`, sk `<time>#<kind>:<name>`. `kind` is checked by readers: removed kinds' rows linger until their TTL. */
export const JobRow = Schema.Struct({
  ...skField,
  kind: Schema.optional(Schema.String),
  name: Label,
  ...counters(['ok', 'error', 'lastRun']),
  dur: Schema.optional(Schema.Finite),
  ...Histogram,
});
export type JobRow = typeof JobRow.Type;

/** `c#…`, sk `<time>#<name>`: a custom metric's values. */
export const MetricRow = Schema.Struct({
  ...skField,
  name: Schema.optional(Schema.String),
  unit: Schema.optional(Schema.String),
  ...counters(['count', 'sum']),
  max: Schema.optional(Schema.Finite),
});
export type MetricRow = typeof MetricRow.Type;

/** `l#…`, sk `<time>#<name>`: a rate limit's checks. */
export const LimitRow = Schema.Struct({
  ...skField,
  name: Schema.optional(Schema.String),
  ...counters(['allowed', 'denied']),
});
export type LimitRow = typeof LimitRow.Type;

/** `v#…`: the edge's page views and requests. */
export const EdgeRow = Schema.Struct({
  ...skField,
  ...counters(['pages', 'req', 's4xx', 's5xx', 'hits']),
  s2xx: Schema.optional(Schema.Finite),
  s3xx: Schema.optional(Schema.Finite),
});
export type EdgeRow = typeof EdgeRow.Type;

/** `b#…`: a stage's browser sessions, views, errors, calls and vitals. */
export const BrowserRow = Schema.Struct({
  ...skField,
  ...counters([
    'views',
    'sessions',
    'bounces',
    'visitors',
    'users',
    'errors',
    'rage',
    'dead',
    'calls',
    'visMs',
  ]),
  ...VitalHistograms,
});
export type BrowserRow = typeof BrowserRow.Type;

/** `bp#…`, sk `<time>#<route>`: a page's views, entries, bounces, errors and vitals. */
export const BrowserPageRow = Schema.Struct({
  ...skField,
  route: Label,
  ...counters(['views', 'entries', 'bounces', 'visMs', 'errors']),
  ...VitalHistograms,
});

/** `bd#…`, sk `<time>#<dim>#<value>`: one value of a dimension (country, device, channel…). */
export const BrowserDimRow = Schema.Struct({
  ...skField,
  dim: Label,
  value: Label,
  ...counters(['views', 'sessions', 'bounces', 'visitors', 'users', 'visMs']),
  ...VitalHistograms,
});

/** `bx#…`, sk `<time>#<flag>#<variant>`: a flag variant's exposures. */
export const BrowserExposureRow = Schema.Struct({
  ...skField,
  flag: Label,
  variant: Label,
  ...counters(['count']),
});

/** `be#…`, sk `<time>#<event>`. */
export const BrowserEventRow = Schema.Struct({
  ...skField,
  name: Schema.optional(Schema.String),
  ...counters(['count']),
});
export type BrowserEventRow = typeof BrowserEventRow.Type;

/** `e#<app>#<stage>`, sk the fingerprint: an error group. */
export const ErrorGroupRow = Schema.Struct({
  ...skField,
  stage: Label,
  name: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed('Error'))),
  message: Label,
  source: Label,
  count: Counter,
  firstSeen: Label,
  lastSeen: Label,
  /** Triage; anything else (or none) is open. */
  status: Schema.optional(Schema.String),
  sample: ErrorGroup.fields.sample.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
export type ErrorGroupRow = typeof ErrorGroupRow.Type;

/** `u#<app>#<stage>`, sk the time: a health check (`status`, `ms`) or a minute of traffic (`source: traffic`). */
export const UptimeRow = Schema.Struct({
  ...skField,
  ok: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  source: Schema.optional(Schema.String),
  ...counters(['req', 's5xx', 'status', 'ms']),
});
export type UptimeRow = typeof UptimeRow.Type;

/** `cost#<app>`, sk the day. */
export const CostRow = Schema.Struct({
  ...skField,
  ...counters(['usd']),
  /** The day by AWS service; absent from days recorded before the job asked for it. */
  services: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
});
export type CostRow = typeof CostRow.Type;

/**
 * Any rollup row as the explorer's series read it: only the attributes a
 * query projected are there, so every one is optional.
 */
export type SeriesRow = { readonly sk: string } & Partial<
  Omit<StageRow & RouteRow & JobRow & MetricRow & LimitRow & EdgeRow & BrowserRow & BrowserEventRow, 'sk'>
>;

/** `ix#<list>`: since when a list has every row (epoch ms). */
export const ListedSinceRow = Schema.Struct({ since: Schema.optional(Schema.Finite) });

/** Any browser analytics rollup row (`b#`, `bp#`, `bd#`, `be#`, `bx#`), as the analytics' readers take them. */
export type AnalyticsRow = { readonly sk: string } & Partial<
  Omit<
    BrowserRow &
      typeof BrowserPageRow.Type &
      typeof BrowserDimRow.Type &
      BrowserEventRow &
      typeof BrowserExposureRow.Type,
    'sk'
  >
>;

/** A row as stored: its keys and attributes. */
export type Row = Item & { readonly pk: string; readonly sk: string };

/** A row schema (any of the above, or a module's own). */
export type RowSchema<A> = Schema.Codec<A, unknown>;

/**
 * `row` with only `attributes` (and `sk`): what a read that projects those
 * decodes with, so a wide read of few attributes decodes few.
 */
export const pick = <S extends Schema.Struct<Schema.Struct.Fields>>(
  row: S,
  attributes: ReadonlyArray<keyof S['fields'] & string>,
) => row.mapFields(Struct.pick(['sk', ...attributes]));

export interface RangeOptions {
  /** Rows read at most (default all). */
  readonly limit?: number;
  readonly newestFirst?: boolean;
  /** Sees every write made before it, for twice the read units. */
  readonly consistent?: boolean;
  /** Reads only these attributes (and the keys): a `ProjectionExpression`. */
  readonly attributes?: ReadonlyArray<string>;
  readonly filter?: Pick<
    QueryInput,
    'FilterExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'
  >;
}

export class TelemetryTable extends Context.Service<
  TelemetryTable,
  {
    /** Rows of `pk` with sort keys from `from` to `to` (both included), decoded as `row`. */
    range<A>(
      row: RowSchema<A>,
      pk: string,
      from: string,
      to: string,
      options?: RangeOptions,
    ): Effect.Effect<ReadonlyArray<A>, AwsError>;
    /** Every row of `pk` (or those before `before`), decoded as `row`. */
    partition<A>(
      row: RowSchema<A>,
      pk: string,
      options?: RangeOptions & { readonly before?: string },
    ): Effect.Effect<ReadonlyArray<A>, AwsError>;
    /**
     * One page of `pk` between two sort keys, from `start` (a previous page's
     * `next`), as stored: for the trace and session lists and the activity,
     * which skip rows they can't read rather than fail on them. `limit` counts
     * the rows read (`scanned`), whether or not the `filter` keeps them; a page
     * of large rows ends before it.
     */
    page(
      pk: string,
      from: string,
      to: string,
      options: {
        readonly limit?: number;
        readonly newestFirst: boolean;
        readonly start?: Key | undefined;
        readonly filter?: RangeOptions['filter'];
      },
    ): Effect.Effect<Page, AwsError>;
    /** One row as stored. */
    item(
      pk: string,
      sk: string,
      options?: { readonly consistent?: boolean },
    ): Effect.Effect<Option.Option<Item>, AwsError>;
    get<A>(
      row: RowSchema<A>,
      pk: string,
      sk: string,
      options?: { readonly consistent?: boolean },
    ): Effect.Effect<Option.Option<A>, AwsError>;
    put<I extends Omit<Parameters<Table['put']>[0], 'Item'> & { readonly Item: Row }>(
      input: I,
    ): Effect.Effect<void, AwsError | Conditioned<I>>;
    update<I extends Parameters<Table['update']>[0]>(
      input: I,
    ): Effect.Effect<Option.Option<Item>, AwsError | Conditioned<I>>;
    delete(key: Key): Effect.Effect<void, AwsError>;
    batchWrite(writes: ReadonlyArray<BatchWrite>): Effect.Effect<void, AwsError>;
  }
>()('@ericminassian/platform-control-plane/TelemetryTable') {
  static readonly layer: Layer.Layer<TelemetryTable, never, Aws | Settings> = Layer.effect(
    TelemetryTable,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const table = aws.ddb.table(Effect.map(settings.runtime, (r) => r.telemetryTable));
      return TelemetryTable.of(make(table));
    }),
  );
}

const projection = (attributes: ReadonlyArray<string> | undefined, names: Record<string, string> = {}) => {
  if (!attributes) return {};
  const all = ['pk', 'sk', ...attributes];
  const ExpressionAttributeNames = { ...names, ...Object.fromEntries(all.map((a, i) => [`#p${i}`, a])) };
  return { ProjectionExpression: all.map((_, i) => `#p${i}`).join(', '), ExpressionAttributeNames };
};

/** A query's rows decoded as `row`; a row that doesn't decode is a defect. */
const decoded = <A>(row: RowSchema<A>, rows: Stream.Stream<Item, AwsError>, limit?: number) => {
  const decode = Schema.decodeUnknownEffect(row);
  return (limit === undefined ? rows : Stream.take(rows, limit)).pipe(
    Stream.mapEffect((item) => Effect.orDie(decode(item))),
    Stream.runCollect,
  );
};

const make = (table: Table): TelemetryTable['Service'] => {
  const query = (pk: string, keyCondition: string, values: Record<string, unknown>, o: RangeOptions = {}) =>
    table.query({
      KeyConditionExpression: keyCondition,
      ...o.filter,
      ...projection(o.attributes, { ...o.filter?.ExpressionAttributeNames }),
      ExpressionAttributeValues: { ':pk': pk, ...values, ...o.filter?.ExpressionAttributeValues },
      ...(o.newestFirst ? { ScanIndexForward: false } : {}),
      ...(o.consistent ? { ConsistentRead: true } : {}),
      ...(o.limit !== undefined && !o.filter ? { Limit: o.limit } : {}),
    });

  return {
    range: (row, pk, from, to, options) =>
      decoded(
        row,
        query(pk, 'pk = :pk AND sk BETWEEN :a AND :b', { ':a': from, ':b': to }, options),
        options?.limit,
      ),
    partition: (row, pk, options) =>
      decoded(
        row,
        options?.before === undefined
          ? query(pk, 'pk = :pk', {}, options)
          : query(pk, 'pk = :pk AND sk < :before', { ':before': options.before }, options),
        options?.limit,
      ),
    page: (pk, from, to, o) =>
      table.queryPage(
        {
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
          ...o.filter,
          ExpressionAttributeValues: {
            ':pk': pk,
            ':a': from,
            ':b': to,
            ...o.filter?.ExpressionAttributeValues,
          },
          ScanIndexForward: !o.newestFirst,
          ...(o.limit ? { Limit: o.limit } : {}),
        },
        o.start,
      ),
    item: (pk, sk, options) => table.get({ pk, sk }, { consistent: options?.consistent ?? false }),
    get: (row, pk, sk, options) =>
      Effect.flatMap(table.get({ pk, sk }, { consistent: options?.consistent ?? false }), (item) =>
        Option.isNone(item)
          ? Effect.succeedNone
          : Effect.asSome(Effect.orDie(Schema.decodeEffect(row)(item.value))),
      ),
    put: <I extends Parameters<Table['put']>[0]>(input: I) => Effect.asVoid(table.put<I>(input)),
    update: <I extends Parameters<Table['update']>[0]>(input: I) =>
      Effect.map(table.update<I>(input), (res) => Option.fromNullishOr(res.Attributes)),
    delete: (key) => Effect.asVoid(table.delete<{ readonly Key: Key }>({ Key: key })),
    batchWrite: (writes) => table.batchWrite(writes),
  };
};
