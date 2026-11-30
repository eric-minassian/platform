/**
 * Telemetry processor core (pure). Turns a batch of platform telemetry lines
 * into DynamoDB `ADD` updates for the rollup series and error-group upserts.
 * Aggregating per batch first keeps writes proportional to series × buckets,
 * not to requests: a batch is a whole Firehose buffer, every log group's
 * lines of it added to one `Accumulator`.
 */
import {
  BROWSER_DIMENSIONS,
  type BrowserDimension,
  bucketStart,
  EdgeLogRecord,
  HEALTH_PATH,
  isPageView,
  latencyBucket,
  normalizePath,
  type PlatformConfig,
  resolveHost,
  RESOLUTION_TTL_DAYS,
  type Resolution,
  SYSTEM_EVENTS,
  TelemetryEvent,
  telemetryKeys,
  type Vital,
  vitalAttr,
  vitalBucket,
} from '@ericminassian/platform-core';
import { Option, Predicate, Schema } from 'effect';

/**
 * Every series at every resolution: the explorer charts and alert rules watch
 * routes, jobs, custom metrics and rate limits by the minute too. A batch
 * writes one row per series and bucket, so writes follow traffic and an idle
 * stage writes nothing.
 */
const RESOLUTIONS: readonly Resolution[] = ['1m', '1h', '1d'];

/**
 * Browser pages, dimensions and flag exposures are read over hours and days
 * (tables, not alert rules), and minute rows of them would multiply writes.
 */
const COARSE: readonly Resolution[] = ['1h', '1d'];

/** Characters of a dimension value, page or event name kept in a rollup key. */
export const MAX_LABEL = 100;
const label = (v: string) => v.slice(0, MAX_LABEL);

/** What the stage's live deployment declares, which browser and product lines are checked against. */
export interface StageAnalytics {
  /** `analytics.events`; the platform's own `SYSTEM_EVENTS` count too. */
  readonly events: ReadonlySet<string>;
  /** `flags` and each one's variants (`false`, `true` for an on/off flag). */
  readonly flags: ReadonlyMap<string, ReadonlyArray<string>>;
}

/** The stage's declarations; undefined when its live deployment has no analytics (or it has none). */
export type AnalyticsLookup = (app: string, stage: string) => StageAnalytics | undefined;

const SYSTEM_EVENT_NAMES: ReadonlySet<string> = new Set(SYSTEM_EVENTS);

/** Dimensions a view line carries on every view of a session (the rest only on its first). */
const VIEW_DIMENSIONS: ReadonlySet<BrowserDimension> = new Set(['country', 'device', 'browser', 'os']);

/**
 * Dimensions whose bounces can be taken back: the take-back line names the
 * session's channel (`unb.ch`) and carries its own country, device, browser
 * and OS, but not the referrer or UTM tags of the session's first view, so
 * those rows count no bounces.
 */
const BOUNCE_DIMENSIONS: ReadonlySet<BrowserDimension> = new Set([
  'channel',
  'country',
  'device',
  'browser',
  'os',
]);

/** A vital's histogram bucket as counters to add: `{ lcp3: 1 }`. */
function vitalAdds(values: Partial<Record<Vital, number | undefined>>): Record<string, number> {
  const add: Record<string, number> = {};
  for (const [vital, value] of Object.entries(values) as Array<[Vital, number | undefined]>) {
    if (value === undefined || !Number.isFinite(value) || value < 0) continue;
    add[vitalAttr(vital, vitalBucket(vital, value))] = 1;
  }
  return add;
}

export interface RollupUpdate {
  pk: string;
  sk: string;
  /** Numeric attributes to `ADD`. */
  add: Record<string, number>;
  /** Attributes to `SET` (labels, last-run times). */
  set: Record<string, string | number>;
  /** Attributes that keep the largest value written (custom metrics' `max`); see `rollupUpdateInput`. */
  max?: Record<string, number>;
  /** Epoch seconds (DynamoDB TTL attribute `ttl`). */
  ttl: number;
}

export interface ErrorGroupUpdate {
  pk: string;
  /** Fingerprint. */
  sk: string;
  app: string;
  stage: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  name: string;
  message: string;
  source: string;
  sample: {
    stack?: string;
    route?: string;
    job?: string;
    trace?: string;
    rev?: string;
    path?: string;
    sid?: string;
    view?: string;
    br?: string;
    os?: string;
    dev?: string;
  };
}

export interface Aggregation {
  rollups: RollupUpdate[];
  errors: ErrorGroupUpdate[];
  /** Platform events seen in the batch. */
  events: number;
}

const decodeEvent = Schema.decodeUnknownOption(TelemetryEvent);

/**
 * Extracts a platform telemetry event from one CloudWatch Logs message. Handles
 * raw JSON lines, lines with a Lambda text-format prefix (`<ts>\t<reqid>\tINFO\t{...}`),
 * and Lambda JSON-format envelopes (`{"message": ...}`). A line that isn't a
 * valid event (an older or foreign shape) is not telemetry.
 */
export function parseLogMessage(message: string): TelemetryEvent | null {
  const start = message.indexOf('{');
  if (start === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.slice(start));
  } catch {
    return null;
  }
  const event = decodeEvent(parsed);
  if (Option.isSome(event)) return event.value;
  const inner = Predicate.hasProperty(parsed, 'message') ? parsed.message : undefined;
  if (typeof inner === 'string') return parseLogMessage(inner);
  return Option.getOrNull(decodeEvent(inner));
}

const ttlFor = (bucket: number, res: Resolution) =>
  Math.floor(bucket / 1000) + RESOLUTION_TTL_DAYS[res] * 86_400;

const statusClass = (status: number): string | null =>
  status >= 200 && status < 600 ? `s${Math.floor(status / 100)}xx` : null;

/**
 * The rows and error groups a batch adds to, keyed by row, as its lines are added (`addLines`,
 * `addEdgeLines`); `accumulated` reads them out. `bump` adds counters, labels and maxima to a row.
 */
export interface Accumulator {
  readonly rollups: Map<string, RollupUpdate>;
  readonly errors: Map<string, ErrorGroupUpdate>;
  /** Platform events added so far. */
  events: number;
  readonly bump: (
    pk: string,
    sk: string,
    res: Resolution,
    bucket: number,
    add: Record<string, number>,
    set?: Record<string, string | number>,
    max?: Record<string, number>,
  ) => void;
}

export function accumulator(): Accumulator {
  const rollups = new Map<string, RollupUpdate>();
  const bump = (
    pk: string,
    sk: string,
    res: Resolution,
    bucket: number,
    add: Record<string, number>,
    set: Record<string, string | number> = {},
    max: Record<string, number> = {},
  ) => {
    const key = `${pk}\u0000${sk}`;
    let u = rollups.get(key);
    if (!u) {
      u = { pk, sk, add: {}, set: {}, ttl: ttlFor(bucket, res) };
      rollups.set(key, u);
    }
    for (const [k, v] of Object.entries(add)) u.add[k] = (u.add[k] ?? 0) + v;
    for (const [k, v] of Object.entries(max)) {
      u.max ??= {};
      u.max[k] = Math.max(u.max[k] ?? v, v);
    }
    for (const [k, v] of Object.entries(set)) {
      // For timestamps keep the latest; for labels the value is constant anyway.
      const prev = u.set[k];
      if (typeof v === 'number' && typeof prev === 'number') u.set[k] = Math.max(prev, v);
      else u.set[k] = v;
    }
  };
  return { rollups, errors: new Map(), events: 0, bump };
}

/** What an accumulator's lines add up to. */
export function accumulated(acc: Accumulator): Aggregation {
  return { rollups: [...acc.rollups.values()], errors: [...acc.errors.values()], events: acc.events };
}

type Line<T extends TelemetryEvent['t']> = Extract<TelemetryEvent, { t: T }>;

/** A batch of lines as rollups and error groups (`addLines`). */
export function aggregate(events: readonly TelemetryEvent[], analyticsOf: AnalyticsLookup): Aggregation {
  const acc = accumulator();
  addLines(acc, events, analyticsOf);
  return accumulated(acc);
}

/**
 * Adds lines to a batch's rollups and error groups, whichever log group they're from (each line
 * names its app and stage). `analyticsOf` answers what each stage's live deployment declares:
 * `track` lines of events it didn't declare (other than the platform's `$` ones) and exposures of
 * flags or variants it didn't declare are dropped, so a page can't add rows at will.
 */
export function addLines(
  acc: Accumulator,
  events: readonly TelemetryEvent[],
  analyticsOf: AnalyticsLookup,
): void {
  const { bump, errors } = acc;

  const browser = (app: string, stage: string, ts: number, add: Record<string, number>) => {
    for (const res of RESOLUTIONS) {
      const b = bucketStart(ts, res);
      bump(telemetryKeys.browser(app, stage, res), telemetryKeys.time(b), res, b, add);
    }
  };
  const page = (app: string, stage: string, ts: number, route: string, add: Record<string, number>) => {
    for (const res of COARSE) {
      const b = bucketStart(ts, res);
      bump(telemetryKeys.browserPage(app, stage, res), `${telemetryKeys.time(b)}#${route}`, res, b, add, {
        route,
      });
    }
  };
  const dimension = (
    app: string,
    stage: string,
    ts: number,
    dim: BrowserDimension,
    value: string,
    add: Record<string, number>,
  ) => {
    for (const res of COARSE) {
      const b = bucketStart(ts, res);
      bump(
        telemetryKeys.browserDim(app, stage, res),
        `${telemetryKeys.time(b)}#${dim}#${value}`,
        res,
        b,
        add,
        { dim, value },
      );
    }
  };
  /** The value a line carries for a dimension, as a rollup keys it. */
  const valueOf = (e: TelemetryEvent, dim: BrowserDimension): string | undefined => {
    const v = (e as Readonly<Record<string, unknown>>)[BROWSER_DIMENSIONS[dim]];
    return typeof v === 'string' && v !== '' ? label(v) : undefined;
  };
  /**
   * Takes back a session's bounce where it was counted: in the bucket it
   * started in (`unb.at`; the line's own time for an ingest that doesn't say),
   * its entry page and its dimensions' rows.
   */
  const unbounce = (e: Line<'view' | 'leave' | 'track'>) => {
    if (!e.unb) return;
    const { app, stage } = e;
    const at = e.unb.at ?? e.ts;
    browser(app, stage, at, { bounces: -1 });
    page(app, stage, at, label(e.unb.entry), { bounces: -1 });
    dimension(app, stage, at, 'channel', label(e.unb.ch), { bounces: -1 });
    for (const dim of BOUNCE_DIMENSIONS) {
      const value = dim === 'channel' ? undefined : valueOf(e, dim);
      if (value) dimension(app, stage, at, dim, value, { bounces: -1 });
    }
  };

  for (const e of events) {
    const { app, stage, ts } = e;
    switch (e.t) {
      case 'req': {
        // The platform's own probes of the health path (the uptime pinger, deploys waiting for the
        // edge) aren't traffic. The pinger reads a stage's traffic as its uptime, so a probe it
        // counted would make a silent stage look served, or a failed probe look like a quiet minute.
        if (e.route === HEALTH_PATH) break;
        const cls = statusClass(e.status);
        // `dur` sums handling time: the compute chooser's concurrency and billed duration.
        const add: Record<string, number> = { req: 1, dur: e.dur, [`l${latencyBucket(e.dur)}`]: 1 };
        if (cls) add[cls] = 1;
        if (e.cold) add.cold = 1;
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(telemetryKeys.stage(app, stage, res), telemetryKeys.time(b), res, b, add);
        }
        const routeAdd: Record<string, number> = { req: 1, [`l${latencyBucket(e.dur)}`]: 1 };
        if (cls) routeAdd[cls] = 1;
        if (e.cold) routeAdd.cold = 1;
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.route(app, stage, res),
            `${telemetryKeys.time(b)}#${e.method} ${e.route}`,
            res,
            b,
            routeAdd,
            { method: e.method, route: e.route },
          );
        }
        break;
      }
      case 'job': {
        // `dur` sums the runs' durations, so a bucket of one run can say exactly how long it took.
        const add: Record<string, number> = {
          [e.status === 'ok' ? 'ok' : 'error']: 1,
          [`l${latencyBucket(e.dur)}`]: 1,
          dur: e.dur,
        };
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.job(app, stage, res),
            `${telemetryKeys.time(b)}#${e.kind}:${e.name}`,
            res,
            b,
            add,
            {
              kind: e.kind,
              name: e.name,
              lastRun: ts,
            },
          );
        }
        break;
      }
      case 'metric': {
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.metric(app, stage, res),
            `${telemetryKeys.time(b)}#${e.name}`,
            res,
            b,
            { count: 1, sum: e.value },
            { name: e.name, ...(e.unit ? { unit: e.unit } : {}) },
            { max: e.value },
          );
        }
        break;
      }
      case 'limit': {
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.limit(app, stage, res),
            `${telemetryKeys.time(b)}#${e.name}`,
            res,
            b,
            { [e.ok ? 'allowed' : 'denied']: 1 },
            { name: e.name },
          );
        }
        break;
      }
      case 'env': {
        if (e.event !== 'start') break;
        const field = { web: 'webStarts', worker: 'workerStarts' }[e.runtime];
        // A server's INIT, for the compute chooser's cold starts.
        const init: Record<string, number> =
          e.runtime === 'web' && e.initMs !== undefined ? { webInitMs: e.initMs, webInits: 1 } : {};
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(telemetryKeys.stage(app, stage, res), telemetryKeys.time(b), res, b, { [field]: 1, ...init });
        }
        break;
      }
      case 'err': {
        // A page's error counts with the browser's numbers and its page's; the stage's are the server's.
        if (e.source === 'browser') {
          browser(app, stage, ts, { errors: 1 });
          const route = e.route ?? (e.path ? normalizePath(e.path) : undefined);
          if (route) page(app, stage, ts, label(route), { errors: 1 });
        } else {
          for (const res of RESOLUTIONS) {
            const b = bucketStart(ts, res);
            bump(telemetryKeys.stage(app, stage, res), telemetryKeys.time(b), res, b, { errors: 1 });
          }
        }
        const pk = telemetryKeys.errors(app, stage);
        const key = `${pk}\u0000${e.fingerprint}`;
        const iso = new Date(ts).toISOString();
        const sample = {
          ...(e.stack ? { stack: e.stack } : {}),
          ...(e.route ? { route: e.route } : {}),
          ...(e.job ? { job: e.job } : {}),
          ...(e.trace ? { trace: e.trace } : {}),
          rev: e.rev,
          // A browser error's group links the session it happened in (timeline, replay).
          ...(e.path ? { path: e.path } : {}),
          ...(e.sid ? { sid: e.sid } : {}),
          ...(e.view ? { view: e.view } : {}),
          ...(e.br ? { br: e.br } : {}),
          ...(e.os ? { os: e.os } : {}),
          ...(e.dev ? { dev: e.dev } : {}),
        };
        const prev = errors.get(key);
        if (!prev) {
          errors.set(key, {
            pk,
            sk: e.fingerprint,
            app,
            stage,
            count: 1,
            firstSeen: iso,
            lastSeen: iso,
            name: e.name,
            message: e.message,
            source: e.source,
            sample,
          });
        } else {
          prev.count += 1;
          if (iso < prev.firstSeen) prev.firstSeen = iso;
          if (iso >= prev.lastSeen) {
            prev.lastSeen = iso;
            prev.message = e.message;
            prev.sample = sample;
          }
        }
        break;
      }
      case 'view': {
        const start = e.n === 1;
        const vitals = vitalAdds({ ttfb: e.ttfb, fcp: e.fcp });
        browser(app, stage, ts, {
          views: 1,
          ...(start ? { sessions: 1, bounces: 1 } : {}),
          ...(e.nv ? { visitors: 1 } : {}),
          ...(e.nu ? { users: 1 } : {}),
          ...vitals,
        });
        page(app, stage, ts, label(e.route), {
          views: 1,
          ...(start ? { entries: 1, bounces: 1 } : {}),
          ...vitals,
        });
        for (const dim of Object.keys(BROWSER_DIMENSIONS) as BrowserDimension[]) {
          const value = valueOf(e, dim);
          if (!value) continue;
          const add: Record<string, number> = {};
          if (VIEW_DIMENSIONS.has(dim)) add.views = 1;
          if (start) {
            add.sessions = 1;
            if (BOUNCE_DIMENSIONS.has(dim)) add.bounces = 1;
            if (e.nv) add.visitors = 1;
          }
          // Vitals by device (the Vitals page's split); other dimensions would multiply rows.
          if (dim === 'device') Object.assign(add, vitals);
          if (Object.keys(add).length) dimension(app, stage, ts, dim, value, add);
        }
        unbounce(e);
        break;
      }
      case 'leave': {
        // A view can end in several `leave` lines (each time the page is hidden): their time and
        // clicks add up, and each vital is on one of them.
        const vitals = vitalAdds({ lcp: e.lcp, inp: e.inp, cls: e.cls });
        const visMs = Number.isFinite(e.ms) ? Math.max(0, e.ms) : 0;
        browser(app, stage, ts, {
          visMs,
          ...(e.rage ? { rage: e.rage } : {}),
          ...(e.dead ? { dead: e.dead } : {}),
          ...vitals,
        });
        page(app, stage, ts, label(e.route), { visMs, ...vitals });
        const device = valueOf(e, 'device');
        if (device && Object.keys(vitals).length) dimension(app, stage, ts, 'device', device, vitals);
        unbounce(e);
        break;
      }
      case 'track': {
        // The ingest took the bounce back whatever the event; only declared names get a row.
        unbounce(e);
        if (!SYSTEM_EVENT_NAMES.has(e.name) && !analyticsOf(app, stage)?.events.has(e.name)) break;
        // The agent reports frustration as the platform's own events (props `{ el }`): the stage's
        // counters count them too, beside any `leave` line's own `rage` and `dead`.
        if (e.name === '$rage_click') browser(app, stage, ts, { rage: 1 });
        if (e.name === '$dead_click') browser(app, stage, ts, { dead: 1 });
        for (const res of RESOLUTIONS) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.browserEvent(app, stage, res),
            `${telemetryKeys.time(b)}#${e.name}`,
            res,
            b,
            { count: 1 },
            { name: e.name },
          );
        }
        break;
      }
      case 'call':
        browser(app, stage, ts, { calls: 1 });
        break;
      case 'exposure': {
        if (!analyticsOf(app, stage)?.flags.get(e.flag)?.includes(e.variant)) break;
        for (const res of COARSE) {
          const b = bucketStart(ts, res);
          bump(
            telemetryKeys.browserExposure(app, stage, res),
            `${telemetryKeys.time(b)}#${e.flag}#${e.variant}`,
            res,
            b,
            { count: 1 },
            { flag: e.flag, variant: e.variant },
          );
        }
        break;
      }
      // Logs and spans are read back from CloudWatch Logs (search, traces), not rolled up; replay
      // chunks are listed from their bucket (the subscription doesn't forward their lines).
      case 'log':
      case 'span':
      case 'replay':
        break;
    }
  }
  acc.events += events.length;
}

const decodeEdgeRecord = Schema.decodeUnknownOption(EdgeLogRecord);

/** One message of the router's access log as a record, or null when it isn't one. */
export function parseEdgeMessage(message: string): EdgeLogRecord | null {
  try {
    return Option.getOrNull(decodeEdgeRecord(JSON.parse(message)));
  } catch {
    return null;
  }
}

/** The router's access log as edge rollups (`addEdgeLines`). */
export function aggregateEdge(
  messages: readonly string[],
  platform: Pick<PlatformConfig, 'domain' | 'hosts'>,
  serves: (app: string, stage: string) => boolean,
): Aggregation {
  const acc = accumulator();
  addEdgeLines(acc, messages, platform, serves);
  return accumulated(acc);
}

/**
 * Adds the router's access log (`platformNames.edgeLogGroup`) to a batch as edge rollups
 * (`telemetryKeys.edge`) of the stages its hosts name: each request, by status class, and whether it
 * loaded a page. Health checks aren't traffic (as in `addLines`). A host in platform.config.ts
 * `hosts` counts for the stage it serves or redirects to. Only stages the platform `serves` count:
 * a host that names none (a typo, a scan of made-up names, the edge host itself) gets a 404 and no
 * rows.
 */
export function addEdgeLines(
  acc: Accumulator,
  messages: readonly string[],
  platform: Pick<PlatformConfig, 'domain' | 'hosts'>,
  serves: (app: string, stage: string) => boolean,
): void {
  const { bump } = acc;
  for (const message of messages) {
    const r = parseEdgeMessage(message);
    if (!r) continue;
    const ts = Number(r['timestamp(ms)']);
    const status = Number(r['sc-status']);
    if (!Number.isFinite(ts) || !Number.isFinite(status)) continue;
    const uri = r['cs-uri-stem'];
    if (uri === HEALTH_PATH) continue;
    const target = resolveHost(r['x-host-header'], platform.domain, platform.hosts);
    if (!target || !serves(target.app, target.stage)) continue;
    acc.events++;
    const add: Record<string, number> = { req: 1 };
    const cls = statusClass(status);
    if (cls) add[cls] = 1;
    if (isPageView(r['cs-method'], uri, status, r['sc-content-type'])) add.pages = 1;
    for (const res of RESOLUTIONS) {
      const b = bucketStart(ts, res);
      bump(telemetryKeys.edge(target.app, target.stage, res), telemetryKeys.time(b), res, b, add);
    }
  }
}

/**
 * DynamoDB UpdateItem input for one rollup: `SET ttl, labels ADD counters`.
 * An update can't keep a maximum, so `max` attributes are only set when the
 * row has none, and the update returns the row: `maxFollowUps` then raises
 * those the batch beat, which after a bucket's first few batches is rare.
 */
export function rollupUpdateInput(table: string, u: RollupUpdate) {
  const names: Record<string, string> = { '#ttl': 'ttl' };
  const values: Record<string, unknown> = { ':ttl': u.ttl };
  const adds: string[] = [];
  const sets: string[] = ['#ttl = :ttl'];
  Object.entries(u.add).forEach(([k, v], i) => {
    names[`#a${i}`] = k;
    values[`:a${i}`] = v;
    adds.push(`#a${i} :a${i}`);
  });
  Object.entries(u.set).forEach(([k, v], i) => {
    names[`#s${i}`] = k;
    values[`:s${i}`] = v;
    sets.push(`#s${i} = :s${i}`);
  });
  const max = Object.entries(u.max ?? {});
  max.forEach(([k, v], i) => {
    names[`#x${i}`] = k;
    values[`:x${i}`] = v;
    sets.push(`#x${i} = if_not_exists(#x${i}, :x${i})`);
  });
  return {
    TableName: table,
    Key: { pk: u.pk, sk: u.sk },
    UpdateExpression: `SET ${sets.join(', ')}${adds.length ? ` ADD ${adds.join(', ')}` : ''}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ...(max.length ? { ReturnValues: 'ALL_NEW' as const } : {}),
  };
}

/**
 * The updates that raise a rollup's `max` attributes to the batch's, given
 * the row `rollupUpdateInput` returned. Each applies only while the stored
 * value is still lower, so concurrent batches keep the largest.
 */
export function maxFollowUps(table: string, u: RollupUpdate, row: Record<string, unknown> | undefined) {
  return Object.entries(u.max ?? {})
    .filter(([k, v]) => {
      const stored = row?.[k];
      return typeof stored === 'number' && stored < v;
    })
    .map(([k, v]) => ({
      TableName: table,
      Key: { pk: u.pk, sk: u.sk },
      UpdateExpression: 'SET #m = :m',
      ConditionExpression: '#m < :m',
      ExpressionAttributeNames: { '#m': k },
      ExpressionAttributeValues: { ':m': v },
    }));
}
