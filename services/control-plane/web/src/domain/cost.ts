/**
 * What an app's bill says: a month against the one before it, what the month
 * comes to at the rate of its last days, each AWS service in the words the
 * console uses, and the bill shared out to the nodes of the map.
 *
 * AWS bills a service, not a route or a collection, so a node's cost is an
 * estimate: its share of the services it uses, by what it did (`costByNode`).
 */
import type { CostResponse } from '@ericminassian/platform-core';
import { nodeId } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { monthName } from './format.ts';

export interface ServiceWords {
  readonly name: string;
  /** What of a stage it bills for. Unknown for a service the platform doesn't use itself. */
  readonly what: string | undefined;
}

/** Cost Explorer's names for the services an app's resources are billed under. */
const SERVICES: Readonly<Record<string, ServiceWords>> = {
  'AWS Lambda': { name: 'Lambda', what: 'Server requests and job runs' },
  'Amazon DynamoDB': { name: 'DynamoDB', what: 'Reads, writes and stored items' },
  'Amazon Simple Storage Service': { name: 'S3', what: 'Stored files, reads and writes' },
  'Amazon Simple Queue Service': { name: 'SQS', what: 'Queue messages' },
  'Amazon CloudFront': { name: 'CloudFront', what: 'The edge: requests and data out' },
  'AWS AppSync': { name: 'AppSync', what: 'Realtime connections and messages' },
  'Amazon Simple Email Service': { name: 'SES', what: 'Sent email' },
  AmazonCloudWatch: { name: 'CloudWatch', what: 'Logs, alarms and metrics' },
  'Amazon Kinesis Firehose': { name: 'Firehose', what: 'Logs, traces and analytics in' },
  'Amazon EventBridge': { name: 'EventBridge', what: 'Events and schedules' },
  'AWS Key Management Service': { name: 'KMS', what: 'Encryption keys' },
  'Amazon Route 53': { name: 'Route 53', what: 'DNS' },
  'Amazon Cognito': { name: 'Cognito', what: 'Sign-in' },
  'AWS WAF': { name: 'WAF', what: 'Rate limits at the edge' },
};

export const serviceWords = (service: string): ServiceWords =>
  SERVICES[service] ?? { name: service.replace(/^(Amazon|AWS) ?/, ''), what: undefined };

/** What tells a bill's parts apart, the largest first. */
export const GREYS = ['var(--cost-z1)', 'var(--cost-z2)', 'var(--cost-z3)', 'var(--cost-z4)'] as const;
/** What the services past the named ones are drawn in, together. */
export const OTHER_COLOR = GREYS[3];
/**
 * The colours of a bill's services, by their names, the largest first: greys, and one hue. It's the
 * database's in every app, so two apps' bills read side by side.
 */
export function serviceColors(names: ReadonlyArray<string>): ReadonlyArray<string> {
  let grey = 0;
  return names.map((name) => (name === 'DynamoDB' ? 'var(--series-1)' : (GREYS[grey++] ?? OTHER_COLOR)));
}

const DAY = 86_400_000;
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sum = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0);
const mean = (values: ReadonlyArray<number>) => sum(values) / values.length;

/** Whole days the current rate is the average of. */
const RATE_DAYS = 7;

export interface MonthCost {
  /** The month's name, in UTC as the bill is, and its first day. */
  readonly name: string;
  readonly start: number;
  readonly days: number;
  readonly spent: number;
  /** Days of it the bill has, the last of which may still be counted. */
  readonly counted: number;
  /** A day at the rate of the last week, and the whole month at it. Unknown before a day is whole. */
  readonly rate: number | undefined;
  readonly forecast: number | undefined;
  /** The month before, from its first day the bill has. `whole`: from the 1st. */
  readonly before:
    | {
        readonly name: string;
        readonly usd: number;
        readonly perDay: number;
        readonly since: string;
        readonly whole: boolean;
      }
    | undefined;
}

export function monthCost(days: CostResponse['days'], now: number): MonthCost {
  const today = new Date(now);
  const [year, month] = [today.getUTCFullYear(), today.getUTCMonth()];
  const start = Date.UTC(year, month, 1);
  const length = Math.round((Date.UTC(year, month + 1, 1) - start) / DAY);
  const [from, previous] = [dateOf(start), dateOf(Date.UTC(year, month - 1, 1))];
  const current = days.filter((d) => d.date >= from);
  const earlier = days.filter((d) => d.date >= previous && d.date < from);
  // The latest day's figures are still coming in, so the rate and the forecast leave it out.
  const whole = days.slice(0, -1);
  const rate = whole.length === 0 ? undefined : mean(whole.slice(-RATE_DAYS).map((d) => d.usd));
  const spent = sum(current.map((d) => d.usd));
  const settled = whole.filter((d) => d.date >= from);
  return {
    name: monthName(start),
    start,
    days: length,
    spent,
    counted: current.length,
    rate,
    forecast:
      rate === undefined
        ? undefined
        : Math.max(spent, sum(settled.map((d) => d.usd)) + rate * (length - settled.length)),
    before:
      earlier.length === 0
        ? undefined
        : {
            name: monthName(Date.parse(previous)),
            usd: sum(earlier.map((d) => d.usd)),
            perDay: mean(earlier.map((d) => d.usd)),
            since: earlier[0]!.date,
            whole: earlier[0]!.date === previous,
          },
  };
}

/** The share of a day's change one service has to make for it to be called most of it. */
const MOST = 0.6;
/** The change in a day's cost worth a sentence, as a share of what a day cost. */
const WORTH_SAYING = 0.1;

/** The service behind most of the change from last month, with what it costs a day now and then. */
export function movedMost(
  cost: Pick<CostResponse, 'days' | 'services'>,
  now: number,
): { readonly service: string; readonly now: number; readonly before: number } | undefined {
  const { start } = monthCost(cost.days, now);
  const from = dateOf(start);
  const previous = dateOf(Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() - 1, 1));
  const at = (keep: (date: string, i: number) => boolean) =>
    cost.days.flatMap((d, i) => (keep(d.date, i) ? [i] : []));
  const current = at((date, i) => date >= from && i < cost.days.length - 1);
  const earlier = at((date) => date >= previous && date < from);
  // A few days either way are noise, not a change.
  if (current.length < 3 || earlier.length < RATE_DAYS) return undefined;
  const perDay = (usd: ReadonlyArray<number>, days: ReadonlyArray<number>) =>
    mean(days.map((i) => usd[i] ?? 0));
  const usd = cost.days.map((d) => d.usd);
  const [was, is] = [perDay(usd, earlier), perDay(usd, current)];
  const change = is - was;
  if (was === 0 || Math.abs(change) / was < WORTH_SAYING) return undefined;
  const moved = (cost.services ?? [])
    .map((s) => ({ service: s.service, now: perDay(s.usd, current), before: perDay(s.usd, earlier) }))
    .find((s) => (s.now - s.before) / change >= MOST);
  return moved;
}

/** The parts of a bill that aren't a node's own: the edge in front of the stage, and what watches it. */
export const EDGE = 'edge';
export const TELEMETRY = 'telemetry';

/** What a node did over the last day: what its share of a service is by, and what its row says. */
export const NodeWork = Schema.Struct({
  id: Schema.String,
  requests: Schema.optional(Schema.Finite),
  runs: Schema.optional(Schema.Finite),
  failed: Schema.optional(Schema.Finite),
  p95: Schema.optional(Schema.Finite),
  /** Ms its requests or runs took, together. */
  busy: Schema.optional(Schema.Finite),
  reads: Schema.optional(Schema.Finite),
  writes: Schema.optional(Schema.Finite),
  sent: Schema.optional(Schema.Finite),
  bytes: Schema.optional(Schema.Finite),
});
export type NodeWork = typeof NodeWork.Type;

/** A put costs what about 12 reads do at S3's prices, and a write 5 reads at DynamoDB's. */
const S3_PUT = 0.005 / 1000;
const S3_GET = 0.0004 / 1000;
const S3_GB_MONTH = 0.023;
const DYNAMO_WRITE = 5;

const kindOf = (id: string) => id.split(':', 1)[0]!;
const ofKind = (...kinds: ReadonlyArray<string>) => {
  const wanted = new Set(kinds);
  return (work: NodeWork) => wanted.has(kindOf(work.id));
};

/** How each service's bill is shared: among which nodes, by what of theirs. */
const SHARES: Readonly<
  Record<string, { readonly among: (work: NodeWork) => boolean; readonly by: (work: NodeWork) => number }>
> = {
  Lambda: { among: ofKind('route', 'queue', 'event', 'cron', 'invoke'), by: (w) => w.busy ?? 0 },
  DynamoDB: {
    among: ofKind('collection'),
    by: (w) => (w.reads ?? 0) + (w.writes ?? 0) * DYNAMO_WRITE,
  },
  S3: {
    among: ofKind('store'),
    by: (w) =>
      ((w.bytes ?? 0) / 1e9) * S3_GB_MONTH + 30 * ((w.reads ?? 0) * S3_GET + (w.writes ?? 0) * S3_PUT),
  },
  SQS: { among: ofKind('queue'), by: (w) => w.runs ?? 0 },
  EventBridge: { among: ofKind('event', 'cron'), by: (w) => w.runs ?? 0 },
  AppSync: { among: ofKind('channel'), by: (w) => w.sent ?? 0 },
  SES: { among: ofKind('email'), by: () => 1 },
};

/** Whose bill is one node's whole. */
const WHOLE: Readonly<Record<string, string>> = {
  CloudFront: EDGE,
  WAF: EDGE,
  CloudWatch: TELEMETRY,
  Firehose: TELEMETRY,
};

export const NodeCost = Schema.Struct({ id: Schema.String, usd: Schema.Finite });
export type NodeCost = typeof NodeCost.Type;

/**
 * The bill shared out to the nodes of the map, and what's left of it: services no node uses, or
 * whose nodes did nothing to share it by. The parts add up to the bill.
 */
export function costByNode(
  services: ReadonlyArray<{ readonly service: string; readonly usd: number }>,
  work: ReadonlyArray<NodeWork>,
): { readonly nodes: ReadonlyArray<NodeCost>; readonly rest: ReadonlyArray<NodeCost> } {
  const nodes = new Map<string, number>();
  const rest: NodeCost[] = [];
  const add = (id: string, usd: number) => nodes.set(id, (nodes.get(id) ?? 0) + usd);
  for (const { service, usd } of services) {
    if (usd <= 0) continue;
    const { name } = serviceWords(service);
    const whole = WHOLE[name];
    if (whole !== undefined) {
      add(whole, usd);
      continue;
    }
    const share = SHARES[name];
    const among = share === undefined ? [] : work.filter(share.among);
    const total = share === undefined ? 0 : sum(among.map(share.by));
    if (share === undefined || total === 0) rest.push({ id: service, usd });
    else for (const node of among) if (share.by(node) > 0) add(node.id, (usd * share.by(node)) / total);
  }
  return {
    nodes: [...nodes].map(([id, usd]) => ({ id, usd })).toSorted((a, b) => b.usd - a.usd),
    rest,
  };
}

/** What the nodes of a stage did, from the answers that count it. */
export function workOf(read: {
  readonly routes: ReadonlyArray<{
    readonly method: string;
    readonly route: string;
    readonly req: number;
    readonly p50: number | null;
    readonly p95: number | null;
  }>;
  readonly jobs: ReadonlyArray<{
    readonly kind: string;
    readonly name: string;
    readonly ok: number;
    readonly error: number;
    readonly p95: number | null;
  }>;
  /** Each job's typical run, ms, by `kind:name`. */
  readonly typical: ReadonlyMap<string, number>;
  readonly uses: ReadonlyArray<{ readonly to: string; readonly mode: string; readonly calls: number }>;
  readonly stores: ReadonlyArray<{ readonly store: string; readonly bytes: number }>;
}): NodeWork[] {
  const called = new Map<string, { reads: number; writes: number; sent: number }>();
  for (const { to, mode, calls } of read.uses) {
    const node = called.get(to) ?? { reads: 0, writes: 0, sent: 0 };
    if (mode === 'read') node.reads += calls;
    else if (mode === 'write') node.writes += calls;
    else if (mode === 'send') node.sent += calls;
    called.set(to, node);
  }
  const bytes = new Map(read.stores.map((s) => [nodeId('store', s.store), s.bytes]));
  for (const id of bytes.keys()) if (!called.has(id)) called.set(id, { reads: 0, writes: 0, sent: 0 });
  return [
    ...read.routes.map((r) => ({
      id: nodeId('route', `${r.method} ${r.route}`),
      requests: r.req,
      ...(r.p95 === null ? {} : { p95: r.p95 }),
      busy: r.req * (r.p50 ?? r.p95 ?? 0),
    })),
    ...read.jobs.map((j) => {
      const id = `${j.kind}:${j.name}`;
      const runs = j.ok + j.error;
      return {
        id,
        runs,
        failed: j.error,
        ...(j.p95 === null ? {} : { p95: j.p95 }),
        busy: runs * (read.typical.get(id) ?? j.p95 ?? 0),
      };
    }),
    ...[...called].flatMap(([id, c]): NodeWork[] => {
      switch (kindOf(id)) {
        case 'collection':
          return [{ id, reads: c.reads, writes: c.writes }];
        case 'store': {
          const size = bytes.get(id);
          return [{ id, reads: c.reads, writes: c.writes, ...(size === undefined ? {} : { bytes: size }) }];
        }
        case 'channel':
        case 'email':
          return [{ id, sent: c.sent }];
        default:
          return [];
      }
    }),
  ];
}
