/**
 * What calls what inside a stage. Every request and job line carries a tally of the calls it made
 * (`CallTally`), and the telemetry processor adds them up by minute and hour, so the console
 * can draw the stage's map, say which routes read a collection, and split its cost, without reading traces. The
 * flags a request or job evaluated are tallied with its calls (`FLAG_EVALUATION`), and added up apart.
 *
 * A node of the map has an id: its kind, a colon and its name (`NodeKind`): `route:GET /api/items/:id`,
 * `queue:refresh`, `cron:digest`, `event:source.updated`, `invoke:rebuild`, `collection:items`,
 * `store:covers`, `channel:board/*`, `host:api.example.com`, and `email` alone.
 */
import { Schema } from 'effect';

/** Calls of one kind to one thing during one request or run. */
export const CallTally = Schema.Struct({
  /** The span's `op`: `db.query`, `storage.put`, `queue.send`, `fetch`, … */
  op: Schema.String,
  /** The span's `name`: the collection, store, queue or channel, or `GET api.example.com`. */
  name: Schema.optional(Schema.String),
  n: Schema.Finite,
  /** Ms, summed. */
  ms: Schema.Finite,
  err: Schema.optional(Schema.Finite),
  /** For `fetch`: answers of 400 and up, by status. */
  st: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
});
export type CallTally = typeof CallTally.Type;

/**
 * Tallies a line keeps, the most called first: those to parts of the stage before those to other
 * hosts, of which the ones past it are one tally, `OTHER_HOSTS`.
 */
export const MAX_CALL_TALLIES = 20;
/**
 * The `op` of a flag's tally, whose `name` is the flag and `n` how often it was evaluated. A line has
 * one for each flag, beside its `MAX_CALL_TALLIES`: a flag isn't called, and is no node of the map.
 */
export const FLAG_EVALUATION = 'flags.evaluate';
/** The `fetch` tally of calls to the hosts a line has no room to name: any method, any host. */
export const OTHER_HOSTS = '* *';

export const NODE_KINDS = [
  'route',
  'queue',
  'event',
  'cron',
  'invoke',
  'collection',
  'store',
  'channel',
  'host',
  'email',
] as const;
export const NodeKind = Schema.Literals(NODE_KINDS);
export type NodeKind = typeof NodeKind.Type;

export const nodeId = (kind: NodeKind, name = ''): string => (name === '' ? kind : `${kind}:${name}`);

/** A node id's kind and name; undefined for a string that isn't one. */
export function parseNodeId(id: string): { readonly kind: NodeKind; readonly name: string } | undefined {
  const at = id.indexOf(':');
  const kind = at === -1 ? id : id.slice(0, at);
  return (NODE_KINDS as readonly string[]).includes(kind)
    ? { kind: kind as NodeKind, name: at === -1 ? '' : id.slice(at + 1) }
    : undefined;
}

/** What a call does to the thing it's made to. */
export const UseMode = Schema.Literals(['read', 'write', 'send', 'call']);
export type UseMode = typeof UseMode.Type;

/**
 * The nodes a call tally was made to, and how: one, but for a transaction, whose name lists every
 * collection it wrote (`items,sources`). None for a span that isn't a call to a part of the stage or
 * another host (an app's own `Effect.withSpan`, a flag's evaluation, a rate-limit check).
 */
export function usesOf(
  tally: Pick<CallTally, 'op' | 'name'>,
): ReadonlyArray<{ readonly to: string; readonly mode: UseMode }> {
  const { op, name = '' } = tally;
  const [service = '', verb = ''] = op.split('.');
  const one = (kind: NodeKind, mode: UseMode) => (name === '' ? [] : [{ to: nodeId(kind, name), mode }]);
  switch (service) {
    case 'db':
      return name
        .split(',')
        .filter((collection) => collection !== '')
        .map((collection) => ({
          to: nodeId('collection', collection),
          mode: verb === 'get' || verb === 'query' ? 'read' : 'write',
        }));
    case 'storage':
      return one('store', verb === 'put' || verb === 'delete' ? 'write' : 'read');
    case 'queue':
      return one('queue', 'send');
    case 'events':
      return one('event', 'send');
    case 'jobs':
      return one('invoke', 'send');
    case 'realtime':
      return one('channel', 'send');
    case 'email':
      return [{ to: nodeId('email'), mode: 'send' }];
    case 'fetch': {
      const host = name.split(' ')[1];
      return host ? [{ to: nodeId('host', host), mode: 'call' }] : [];
    }
    default:
      return [];
  }
}

/** Calls from one node to another over a range. */
export const Use = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  mode: UseMode,
  calls: Schema.Finite,
  errors: Schema.Finite,
  /** Ms the calls took, summed. */
  ms: Schema.Finite,
  /** For calls to a host: its answers of 400 and up, by status. */
  status: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
});
export type Use = typeof Use.Type;

/**
 * The attributes of a row of calls (`telemetryKeys.uses`, `usesMinute`), whose values the processor adds to:
 * calls (`n`), errors (`e`) and ms (`m`) of each pair, and answers by status of each host.
 */
const part = (s: string) => s.replaceAll('%', '%25').replaceAll('|', '%7C');
const unpart = (s: string) => s.replaceAll('%7C', '|').replaceAll('%25', '%');
export const useAttribute = (
  figure: 'n' | 'e' | 'm',
  use: { readonly from: string; readonly to: string; readonly mode: UseMode },
): string => `${figure}|${part(use.from)}|${use.mode}|${part(use.to)}`;
export const useStatusAttribute = (
  use: { readonly from: string; readonly to: string },
  status: string,
): string => `s|${part(use.from)}|${status}|${part(use.to)}`;

const isUseMode = Schema.is(UseMode);

/** What the `x#` rows of a range add up to, the most called first. */
export function usesOfRows(rows: Iterable<Readonly<Record<string, unknown>>>): Use[] {
  const uses = new Map<string, { -readonly [K in keyof Use]: Use[K] }>();
  const statuses: Array<{ from: string; to: string; status: string; n: number }> = [];
  for (const row of rows)
    for (const [attribute, n] of Object.entries(row)) {
      const [figure, from, third, to] = attribute.split('|');
      if (typeof n !== 'number' || from === undefined || third === undefined || to === undefined) continue;
      if (figure === 's') {
        statuses.push({ from: unpart(from), to: unpart(to), status: third, n });
        continue;
      }
      if (!isUseMode(third)) continue;
      const key = `${from}|${third}|${to}`;
      const use = uses.get(key) ?? {
        from: unpart(from),
        to: unpart(to),
        mode: third,
        calls: 0,
        errors: 0,
        ms: 0,
      };
      if (figure === 'n') use.calls += n;
      else if (figure === 'e') use.errors += n;
      else if (figure === 'm') use.ms += n;
      uses.set(key, use);
    }
  const all = [...uses.values()];
  for (const { from, to, status, n } of statuses) {
    const use = all.find((u) => u.from === from && u.to === to && u.mode === 'call');
    if (use) use.status = { ...use.status, [status]: (use.status?.[status] ?? 0) + n };
  }
  return all.toSorted((a, b) => b.calls - a.calls);
}

/** A flag a route or job evaluated over a range, on the server: a page's own evaluations aren't counted. */
export const FlagUse = Schema.Struct({
  flag: Schema.String,
  /** The route or job, by its node id. */
  from: Schema.String,
  n: Schema.Finite,
});
export type FlagUse = typeof FlagUse.Type;

/** The attribute of a row of calls that counts them: three parts, so not one of a pair's. */
export const flagUseAttribute = (use: Pick<FlagUse, 'flag' | 'from'>): string =>
  `f|${part(use.from)}|${part(use.flag)}`;

/** The flags evaluated in the `x#` rows of a range, the most evaluated first. */
export function flagUsesOfRows(rows: Iterable<Readonly<Record<string, unknown>>>): FlagUse[] {
  const uses = new Map<string, { -readonly [K in keyof FlagUse]: FlagUse[K] }>();
  for (const row of rows)
    for (const [attribute, n] of Object.entries(row)) {
      const [figure, from, flag] = attribute.split('|');
      if (figure !== 'f' || typeof n !== 'number' || from === undefined || flag === undefined) continue;
      const use = uses.get(attribute);
      if (use) use.n += n;
      else uses.set(attribute, { flag: unpart(flag), from: unpart(from), n });
    }
  return [...uses.values()].toSorted((a, b) => b.n - a.n);
}

/**
 * What was called in one minute, hour or day, one of a chart's bars: calls that read a node and calls that
 * wrote (or sent) to it.
 */
export const UsesBucket = Schema.Struct({
  /** When it starts. */
  time: Schema.String,
  reads: Schema.Finite,
  writes: Schema.Finite,
  /** How many of them failed, when any did. */
  failed: Schema.optional(Schema.Finite),
});
export type UsesBucket = typeof UsesBucket.Type;

/** A bucket's row (`usesOfRows`) as the calls made to `node`, or those `from` one part made to it. */
export const usesBucket = (
  time: string,
  row: Readonly<Record<string, unknown>>,
  node: string,
  from?: string,
): UsesBucket => {
  const calls = usesOfRows([row]).filter(
    (use) => use.to === node && (from === undefined || use.from === from),
  );
  const sum = (read: boolean) =>
    calls.reduce((n, use) => ((use.mode === 'read') === read ? n + use.calls : n), 0);
  const failed = calls.reduce((n, use) => n + use.errors, 0);
  return { time, reads: sum(true), writes: sum(false), ...(failed > 0 ? { failed } : {}) };
};

/** Hosts one caller's calls are kept apart for in a batch of lines; calls to the rest are to `host:*`. */
export const MAX_HOSTS_PER_CALLER = 12;

/** `GET /v1/apps/:app/uses`: a stage's calls over a range, in whole buckets (`res`). */
export const UsesResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  /** What it covers: the buckets the range touches, up to now where the last isn't over. */
  from: Schema.String,
  to: Schema.String,
  /**
   * What each entry of `buckets` covers: a minute up to six hours (while those are kept, three days), an
   * hour up to two days, and a UTC day past that.
   */
  res: Schema.Literals(['1m', '1h', '1d']),
  /**
   * The live deployment's SDK and the first that writes tallies: with an older one there are none,
   * however busy the stage is.
   */
  sdk: Schema.Struct({
    live: Schema.optional(Schema.String),
    min: Schema.String,
    counts: Schema.Boolean,
    /**
     * Since when there are any, where that's inside the range or after it: the stage began to tally then, or
     * what it tallied before has expired.
     */
    since: Schema.optional(Schema.String),
  }),
  uses: Schema.Array(Use),
  /** Which routes and jobs evaluated which flags; with `?node=`, those of that one. */
  flags: Schema.Array(FlagUse),
  /**
   * With `?node=`: the calls made to it (`&caller=`: by that part), by `res`. A bucket without any isn't
   * there.
   */
  buckets: Schema.optional(Schema.Array(UsesBucket)),
  /** What the edge answered for the stage: every request, those from its cache, and its public stores'. */
  edge: Schema.Struct({
    requests: Schema.Finite,
    hits: Schema.Finite,
    stores: Schema.Array(
      Schema.Struct({ store: Schema.String, requests: Schema.Finite, hits: Schema.Finite }),
    ),
    /**
     * With a store's `?node=`: what the edge answered for it, by `res`. A bucket without any isn't there.
     */
    buckets: Schema.optional(
      Schema.Array(
        Schema.Struct({
          /** When it starts. */
          time: Schema.String,
          requests: Schema.Finite,
          hits: Schema.Finite,
        }),
      ),
    ),
  }),
});
export type UsesResponse = typeof UsesResponse.Type;
